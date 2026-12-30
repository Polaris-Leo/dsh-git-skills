import '../scripts/isolated-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Manager, endpoint } from '../src/manager.js'
import { detectProxy, applyProxy } from '../src/proxy.js'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'proxy test-'))
  const m = new Manager(dir)
  t.after(async () => {
    m.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  return m
}

test('owner controls the per-profile preference without persisting proxy credentials or invalidating skills', async (t) => {
  const m = await fixture(t)
  m.detectProxy = async () =>
    detectProxy({ platform: 'other', env: { HTTPS_PROXY: 'http://alice:private@127.0.0.1:8888' } })
  const stop = new AbortController()
  let writable = false
  const request = endpoint(m, () => writable, stop.signal)
  const rpc = (action, input = {}, kind = 'owner') =>
    request(action, input, stop.signal, { principal: { kind } })
  assert.equal((await rpc('proxyStatus', {}, 'guest')).ok, false)
  const result = await rpc('proxyStatus')
  assert.equal(result.value.enabled, true)
  assert.match(result.value.server, /127.0.0.1:8888/)
  assert.doesNotMatch(JSON.stringify(result), /alice|private/)
  assert.equal((await rpc('setProxy', { enabled: false })).ok, false)
  writable = true
  assert.equal((await rpc('setProxy', { enabled: 'false' })).ok, false)
  assert.equal((await rpc('setProxy', { enabled: false }, 'guest')).ok, false)
  const old = m.state.revision
  m.invalidate = () => assert.fail('no skill catalog change')
  assert.equal((await rpc('setProxy', { enabled: false })).value.enabled, false)
  assert.equal(m.state.revision, old)
  assert.deepEqual(JSON.parse(await readFile(join(m.dir, 'proxy.json'), 'utf8')), { enabled: false })
  const fresh = new Manager(m.dir)
  fresh.detectProxy = async () => detectProxy({ platform: 'other', env: {} })
  assert.equal((await fresh.run('proxyStatus')).enabled, false)
  assert.equal((await fresh.run('setProxy', { enabled: true })).enabled, true)
  assert.equal((await m.run('proxyStatus')).enabled, true)
})

test('platform detection respects enable flags, exception lists and environment fallback', async () => {
  const mac = await detectProxy({
    platform: 'darwin',
    env: {},
    read: async () => `<dictionary> {
    HTTPSEnable : 1
    HTTPSProxy : 127.0.0.1
    HTTPSPort : 8787
    SOCKSEnable : 1
    SOCKSProxy : myproxy
    SOCKSPort : 1080
    ExceptionsList : <array> {
      0 : *.example.org
      1 : 10.0.0.0/8
    }
    ExcludeSimpleHostnames : 1
  }`,
  })
  assert.equal(mac.server, 'http://127.0.0.1:8787')
  const env = { HTTPS_PROXY: 'old', all_proxy: 'stale', NO_PROXY: 'localhost' }
  applyProxy(env, mac, 'https://github.com/a/b')
  assert.equal(env.https_proxy, mac.server)
  assert.match(env.no_proxy, /example.org/)
  assert.match(env.no_proxy, /localhost/)
  assert.match(env.no_proxy, /10\.0\.0\.0\/8/)
  assert.equal(env.all_proxy, undefined)
  const local = {}
  applyProxy(local, mac, 'https://intranet/repo')
  assert.equal(local.https_proxy, undefined)
  const windows = await detectProxy({
    platform: 'win32',
    env: {},
    read: async () => `
   ProxyEnable    REG_DWORD    0x1
   ProxyServer    REG_SZ    http=local:3128;https=secure:8080
   ProxyOverride  REG_SZ    *.internal;<local>`,
  })
  assert.equal(windows.server, 'http://secure:8080')
  const linux = await detectProxy({
    platform: 'linux',
    env: { XDG_CURRENT_DESKTOP: 'GNOME' },
    read: async () => `
org.gnome.system.proxy mode 'manual'
org.gnome.system.proxy.socks host 'localhost'
org.gnome.system.proxy.socks port 1080`,
  })
  assert.equal(linux.server, 'socks5h://localhost:1080')
  const disabled = async () => 'HTTPSEnable : 0\nHTTPSProxy : localhost\nHTTPSPort : 8080'
  assert.equal((await detectProxy({ platform: 'darwin', env: {}, read: disabled })).server, '')
  const fallback = await detectProxy({
    platform: 'darwin',
    env: { ALL_PROXY: 'socks5h://localhost:1090' },
    read: disabled,
  })
  assert.equal(fallback.server, 'socks5h://localhost:1090')
  const pac = await detectProxy({
    platform: 'darwin',
    env: {},
    read: async () => 'ProxyAutoConfigEnable : 1',
  })
  assert.match(pac.warning, /PAC/)
  const bad = await detectProxy({ platform: 'other', env: { https_proxy: 'file:///private/token' } })
  assert.ok(bad.warning)
  assert.doesNotMatch(JSON.stringify(bad), /private|token/)
})

test('macOS SOCKS, detection errors and unsupported automatic settings', async (t) => {
  const m = await fixture(t)
  const mac = (text) => detectProxy({ platform: 'darwin', env: {}, read: async () => text })
  const socks = await mac('SOCKSEnable : 1\nSOCKSProxy : ::1\nSOCKSPort : 9050')
  assert.equal(socks.server, 'socks5h://[::1]:9050')
  assert.ok((await mac('HTTPSEnable : 1\nHTTPSProxy : localhost\nHTTPSPort : 70000')).warning)
  const failed = await detectProxy({
    platform: 'darwin',
    env: {},
    read: async () => {
      throw Error('secret')
    },
  })
  assert.ok(failed.warning)
  assert.doesNotMatch(JSON.stringify(failed), /secret/)
  m.detectProxy = () => mac('ProxyAutoDiscoveryEnable : 1')
  await assert.rejects(m.run('scan', { url: 'org/repo' }), /PAC/)
  m.detectProxy = () => assert.fail('local repositories do not need proxy detection')
  await assert.rejects(m.run('scan', { url: join(m.dir, 'missing') }), /Git 读取失败/)
})

test('real Git sends CONNECT through the selected proxy only while enabled and reloads detection', async (t) => {
  const m = await fixture(t)
  const hits = []
  const connections = []
  const listen = async () => {
    const proxy = createServer()
    proxy.on('connection', (socket) => connections.push(socket.localPort))
    proxy.on('connect', (req, socket) => {
      hits.push(req.url)
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    t.after(() => proxy.close())
    return proxy.address().port
  }
  const proxyPort = await listen()
  const directPort = await listen()
  const old = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
    Object.assign(process.env, old)
  })
  for (const key of Object.keys(process.env))
    if (/^(https?|all|no)_proxy$/i.test(key)) delete process.env[key]
  process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.HTTPS_PROXY = 'http://127.0.0.1:' + proxyPort
  let settings = 'HTTPSEnable : 0'
  m.detectProxy = () => detectProxy({ platform: 'darwin', env: process.env, read: async () => settings })
  const url = 'https://127.0.0.1:' + directPort + '/repo'
  const scan = () => m.run('scan', { url })
  await assert.rejects(scan(), /代理/)
  assert.deepEqual(hits, ['127.0.0.1:' + directPort])
  assert.deepEqual(connections, [proxyPort])
  await m.run('setProxy', { enabled: false })
  await assert.rejects(scan(), /Git 读取失败/)
  assert.equal(hits.length, 1)
  assert.equal(connections.at(-1), directPort)
  assert.equal(process.env.HTTPS_PROXY, 'http://127.0.0.1:' + proxyPort)
  await m.run('setProxy', { enabled: true })
  process.env.NO_PROXY = '127.0.0.1'
  await assert.rejects(scan())
  assert.equal(hits.length, 1)
  delete process.env.NO_PROXY
  const replacement = await listen()
  settings = 'HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : ' + replacement
  await assert.rejects(scan())
  assert.equal(hits.length, 2)
  assert.equal(connections.at(-1), replacement)
  assert.equal(process.env.HTTPS_PROXY, 'http://127.0.0.1:' + proxyPort)
})
