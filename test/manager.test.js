import { test } from 'node:test'
import { satisfies } from 'semver'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Manager, endpoint } from '../src/manager.js'
import { sourceOf, scanGit } from '../src/git.js'
import { enabledUpdateNames } from '../src/selection.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'git skills-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'source')
  const dir = join(root, 'profile')
  mkdirSync(repo)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo },
    )
      .toString()
      .trim()
  git('init', '-q', '-b', 'main')
  const commit = () => {
    git('add', '.')
    git('commit', '-qm', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  const write = (path, text) => {
    mkdirSync(join(repo, path, '..'), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  const skill = (name) =>
    '---\nname: ' +
    name +
    '\ndescription: >-\n  test description\ndisable-model-invocation: true\n---\nInstructions for ' +
    name
  write('skills/a/SKILL.md', skill('alpha'))
  write('skills/a/refs/help.txt', 'one')
  write('skills/b/SKILL.md', skill('beta'))
  const first = commit()
  return { repo, dir, first, commit, write, skill, git }
}
test('preview, selective install at pinned commit, restart, toggle, update assets, remove', async (t) => {
  const { repo, dir, write, commit, first } = fixture(t)
  let m = new Manager(dir)
  const scan = () => m.run('scan', { url: repo, subdir: 'skills' })
  const install = (s, paths) => m.run('install', { token: s.token, paths, revision: m.state.revision })
  const change = (action, extra = {}) =>
    m.run(action, { name: 'alpha', revision: m.state.revision, ...extra })
  const s = await scan()
  assert.equal(s.items.length, 2)
  assert.deepEqual(await m.provider.list(), [])
  write('skills/a/refs/help.txt', 'two')
  const next = commit()
  await install(s, ['skills/a'])
  m = new Manager(dir)
  const [candidate] = await m.provider.list()
  assert.equal((await m.provider.list()).length, 1)
  assert.equal(candidate.invocation.modelInvocable, false)
  assert.equal((await m.provider.get(candidate)).content, 'Instructions for alpha')
  const resource = async () =>
    readFileSync(join((await m.provider.list())[0].resourceBase.path, 'refs/help.txt'), 'utf8')
  assert.equal(await resource(), 'one')
  assert.equal(m.state.items[0].commit, first)
  await change('toggle', { enabled: false })
  assert.deepEqual(await m.provider.list(), [])
  assert.equal(await m.provider.get(candidate), undefined)
  const update = await scan()
  assert.equal(update.items[0].status, 'update')
  await install(update, ['skills/a'])
  assert.equal(m.state.items[0].enabled, false)
  await change('toggle', { enabled: true })
  assert.equal(await resource(), 'two')
  assert.equal(m.state.items[0].commit, next)
  write('README.md', 'unrelated')
  commit()
  assert.equal((await scan()).items[0].status, 'same')
  await change('remove')
  assert.deepEqual(await new Manager(dir).provider.list(), [])
  assert.equal(readFileSync(join(repo, 'skills/a/refs/help.txt'), 'utf8'), 'two')
})
test('input boundaries and GitHub tree', () => {
  assert.deepEqual(sourceOf({ url: 'https://github.com/org/repo/tree/main/skills/x' }), {
    url: 'https://github.com/org/repo.git',
    ref: 'main',
    subdir: 'skills/x',
  })
  for (const url of [
    '-u',
    'ext::sh',
    'https://secret@host/a',
    'https://host/a?token=x',
    'git@-host:repo',
    'ssh://-host/repo',
  ])
    assert.throws(() => sourceOf({ url }))
  for (const ref of ['--all', 'a:b', '..', 'a b']) assert.throws(() => sourceOf({ url: 'org/repo', ref }))
  assert.throws(() => sourceOf({ url: 'org/repo', subdir: '../tmp' }))
})

test('reject unsafe trees and invalid policy but keep valid siblings', async (t) => {
  const { repo, dir, write, skill, commit } = fixture(t)
  write('skills/a/bad-link-target', 'ok')
  symlinkSync('../b/SKILL.md', join(repo, 'skills/a/link'))
  write('skills/c/SKILL.md', skill('bad').replace('true', 'maybe'))
  write('skills/d/SKILL.md', skill('bad').replace('disable-model-invocation', 'disableModelInvocation'))
  write('skills/e/SKILL.md', skill('bad').replace('bad', 'Upper Case'))
  write('skills/f/SKILL.md', '---\nname: missing\n---')
  commit()
  const m = new Manager(dir)
  const result = await m.run('scan', { url: repo, compatibleNames: false })
  assert.deepEqual(
    result.items.map((i) => i.name),
    ['beta'],
  )
  assert.equal(result.warnings.length, 5)
  assert.equal(await m.run('preview', { token: result.token, path: 'skills/b' }), skill('beta'))
  await assert.rejects(
    m.run('install', { revision: 'initial', token: result.token, paths: ['skills/b', 'skills/a'] }),
  )
  assert.equal(new Manager(dir).state.items.length, 0)
})

test('root skill, tag, explicit commit, duplicates, nested path and external conflict', async (t) => {
  const { repo, dir, write, skill, git, commit, first } = fixture(t)
  git('tag', 'preview', first)
  write('SKILL.md', skill('root-skill'))
  write('more/SKILL.md', skill('alpha'))
  commit()
  const m = new Manager(dir, async () => new Set(['beta']))
  for (const ref of ['preview', first]) {
    const scan = await m.run('scan', { url: repo, ref, subdir: 'skills/a' })
    assert.equal(scan.commit, first)
    assert.equal(scan.items.length, 1)
    assert.match(scan.items[0].tree, /^[0-9a-f]{40}$/)
  }
  const { items, token } = await m.run('scan', { url: repo })
  const select = (paths) => m.run('install', { token, revision: 'initial', paths })
  assert.equal(items.find((i) => i.name === 'beta').status, 'conflict')
  await assert.rejects(select(['skills/b']), /同名/)
  await assert.rejects(select(['skills/a', 'more']), /重复/)
  await assert.rejects(select(['.', '../oops']))
  assert.deepEqual(
    (await select(['.'])).items.map((i) => i.name),
    ['root-skill'],
  )
})

test('stale tokens, profile isolation and invalidation', async (t) => {
  const { repo, dir } = fixture(t)
  const m = new Manager(dir)
  let changes = 0
  m.invalidate = () => changes++
  const scan = () => m.run('scan', { url: repo })
  const old = await scan()
  const current = await scan()
  const select = (token) => m.run('install', { token, revision: 'initial', paths: ['skills/a', 'skills/b'] })
  assert.match(await m.run('preview', { token: old.token, path: 'skills/b' }), /Instructions for beta/)
  const peer = new Manager(dir)
  await select(current.token)
  await assert.rejects(m.run('preview', { token: old.token, path: 'skills/b' }), /过期/)
  assert.equal(changes, 1)
  await assert.rejects(peer.run('remove', { revision: 'initial', name: 'alpha' }), /刷新/)
  assert.equal((await peer.run('list')).items.length, 2)
  assert.equal((await new Manager(dir + '-other').run('list')).items.length, 0)
  assert.match(await m.run('preview', { name: 'alpha' }), /Instructions/)
})

test('owner, read-only and disposal gates precede Git access', async () => {
  const stop = new AbortController()
  const events = []
  const call = endpoint({ run: (a) => events.push(a) }, () => false, stop.signal)
  const owner = { principal: { kind: 'owner' } }
  const req = (action, peer = owner) => call(action, {}, new AbortController().signal, peer)
  assert.equal((await req('list', {})).ok, false)
  assert.equal((await req('list')).ok, true)
  for (const op of ['scan', 'install', 'remove', 'toggle']) assert.equal((await req(op)).ok, false)
  stop.abort()
  assert.equal((await req('preview')).ok, false)
  assert.deepEqual(events, ['list'])
})

test('a file path cannot masquerade as the complete skill directory', async (t) => {
  const { repo, dir } = fixture(t)
  await assert.rejects(new Manager(dir).run('scan', { url: repo, subdir: 'skills/a/SKILL.md' }), /子目录/)
})

test('failures use the DSH connection envelope and preserve the actionable error', async (t) => {
  const { repo, dir } = fixture(t)
  const lifetime = new AbortController()
  const call = endpoint(new Manager(dir), () => true, lifetime.signal)
  const peer = { principal: { kind: 'owner' } }
  const result = await call('scan', { url: repo, subdir: 'unknown' }, lifetime.signal, peer)
  assert.equal(result.ok, false)
  assert.equal(typeof result.error.code, 'string')
  assert.match(result.error.message, /子目录/)
  assert.deepEqual(result.error.details, {})
  const invalid = await call('scan', { url: 'https://secret:password@host/repo' }, lifetime.signal, peer)
  assert.doesNotMatch(JSON.stringify(invalid), /secret|password/)
})

async function host(t, snapshot = async () => ({ complete: true, skills: [] })) {
  const { apply } = await import('../src/index.js')
  const files = fixture(t)
  const { dir } = files
  const events = []
  const lifetime = new AbortController()
  let request
  const ctx = {
    profileContext: { dir },
    agents: { list: () => [] },
    workingDirectory: {},
    on: () => {},
    skills: {
      snapshot,
      registerProvider: (create) =>
        create({ invalidate: () => events.push('host'), signal: lifetime.signal }),
    },
    emit: (event) => events.push(event),
    inject: (services, fn) => fn(ctx),
    extend: () => ctx,
    settings: { writable: true },
    get: () => ({
      rpc: {
        handle: (_, handler) => {
          request = handler
        },
      },
    }),
  }
  apply(ctx)
  t.after(() => lifetime.abort())
  const rpc = (action, input = {}, signal = lifetime.signal) =>
    request(action, input, signal, { principal: { kind: 'owner' } })
  const call = async (...args) => (await rpc(...args)).value
  return { ...files, call, rpc, events, ctx }
}

// rc.5 exposes only the winning summary per name in a snapshot. Model the
// full set of candidates separately so a lower-ranked collision stays visible.
async function projectHost(t) {
  const scopes = []
  const f = await host(t, async ({ scope }) => ({
    complete: true,
    skills: scope ? scope.candidates.slice(0, 1) : [],
  }))
  const { ctx, call, repo, dir } = f
  ctx.agents.list = () => scopes
  ctx.workingDirectory.get = (session) => session
  ctx.skills.layers = { global: { candidates: [] }, chainLayers: (scope) => (scope ? [scope] : []) }
  ctx.skills.listLayerCandidates = async (layer) => ({
    cacheable: true,
    entries: layer.candidates.map((candidate) => ({ candidate, provider: { name: candidate.provider } })),
  })
  function project(source = repo, scope) {
    const root = scope ? '.agents' : '.dsh'
    if (!scope) {
      scope = { session: join(dir, 'workspace-' + scopes.length), candidates: [] }
      scopes.push(scope)
    }
    const skills = join(scope.session, root, 'skills')
    mkdirSync(skills, { recursive: true })
    const link = join(skills, 'alpha')
    symlinkSync(join(source, 'skills/a'), link, 'dir')
    scope.candidates.push({
      name: 'alpha',
      provider: 'filesystem',
      source: root === '.dsh' ? 'project-dsh' : 'project-agents',
      resourceBase: { kind: 'directory', path: link },
      path: realpathSync(join(link, 'SKILL.md')),
    })
    return scope
  }
  async function installed() {
    const { token } = await call('scan', { url: repo })
    const state = await call('install', { token, revision: 'initial', paths: ['skills/a'] })
    f.write('skills/a/refs/help.txt', 'two')
    const commit = f.commit()
    return { ...state, commit }
  }
  return { ...f, project, installed }
}

for (const batch of [true, false]) {
  test('project symlink permits a bound update via ' + (batch ? 'updates' : 'scan'), async (t) => {
    const { repo, dir, call, project, installed } = await projectHost(t)
    const { revision, items, commit } = await installed()
    const scope = project()
    const scan = batch ? await call('updates', { revision }) : await call('scan', { url: repo })
    assert.equal(scan.items.find((i) => i.name === 'alpha').status, 'update')
    assert.equal(scan.items.find((i) => i.name === 'alpha').projectLink, true)
    const input = { revision, token: scan.token }
    const next = batch
      ? await call('update', { ...input, names: ['alpha'] })
      : await call('install', { ...input, paths: ['skills/a'] })
    assert.equal(next.items[0].commit, commit)
    assert.notEqual(next.items[0].id, items[0].id)
    assert.equal(
      readFileSync(join(dir, 'git-skills/snapshots', next.items[0].id, 'refs/help.txt'), 'utf8'),
      'two',
    )
    assert.equal(realpathSync(scope.candidates[0].resourceBase.path), realpathSync(join(repo, 'skills/a')))
  })
}

test('project symlink still reserves the command for first install and rename', async (t) => {
  const { project, call, rpc, repo } = await projectHost(t)
  project()
  const scan = await call('scan', { url: repo })
  assert.equal(scan.items.find((i) => i.name === 'alpha').status, 'conflict')
  const input = { token: scan.token, revision: 'initial' }
  assert.equal((await rpc('install', { ...input, paths: ['skills/a'] })).ok, false)
  const { revision, items } = await call('install', { ...input, paths: ['skills/b'] })
  const rename = await rpc('rename', { revision, id: items[0].id, name: 'beta', alias: 'alpha' })
  assert.equal(rename.ok, false)
  assert.equal((await call('list')).revision, revision)
})

test('project symlink cannot mask an unrelated skill in the same or another scope', async (t) => {
  const { installed, project, call, rpc, ctx } = await projectHost(t)
  const other = fixture(t)
  const { revision } = await installed()
  const scope = project()
  const { token, items } = await call('updates', { revision })
  assert.equal(items[0].status, 'update')
  const blocked = async () => {
    assert.equal((await call('recheck', { token })).items[0].status, 'conflict')
    assert.equal((await rpc('update', { token, revision, names: ['alpha'] })).ok, false)
    assert.equal((await call('list')).revision, revision)
  }
  project(other.repo, scope)
  await blocked()
  const hidden = scope.candidates.pop()
  rmSync(hidden.resourceBase.path)
  const foreign = project(other.repo)
  await blocked()
  ctx.agents.list = () => [foreign, scope]
  await blocked()
})

test('project symlink retargeted during staging rolls back despite cached host paths', async (t) => {
  const { installed, project, call, rpc, ctx, dir, events } = await projectHost(t)
  const other = fixture(t)
  const { revision, items } = await installed()
  const link = project().candidates[0].resourceBase.path
  const scan = await call('updates', { revision })
  assert.equal(scan.items[0].status, 'update')
  const snapshots = join(dir, 'git-skills/snapshots')
  const snapshot = ctx.skills.snapshot
  let changed = false
  ctx.skills.snapshot = async (options) => {
    if (!changed && readdirSync(snapshots).length === 2) {
      rmSync(link)
      symlinkSync(join(other.repo, 'skills/a'), link, 'dir')
      changed = true
    }
    return snapshot(options)
  }
  events.length = 0
  const result = await rpc('update', { revision, token: scan.token, names: ['alpha'] })
  assert.equal(changed, true)
  assert.equal(result.ok, false)
  assert.deepEqual(result.error.details, {
    conflict: 'alpha',
    suggestion: 'alpha-2',
    occupants: [{ kind: 'project', label: '工作区 · workspace-0', location: '.dsh/skills/alpha' }],
  })
  assert.equal((await call('list')).revision, revision)
  assert.deepEqual(readdirSync(snapshots), [items[0].id])
  assert.deepEqual(events, [])
})

test('an incomplete catalog keeps the pinned preview and rechecks without another Git fetch', async (t) => {
  let complete = false
  let reads = 0
  const { repo, first, skill, rpc, call, events } = await host(t, async () => {
    reads++
    return { complete, skills: [{ name: 'beta', provider: 'other' }] }
  })
  const scan = await call('scan', { url: repo })
  assert.equal(scan.catalogReady, false)
  assert.equal(reads, 3)
  assert.deepEqual(
    scan.items.map((i) => i.status),
    ['pending', 'pending'],
  )
  const { token } = scan
  const install = (paths) => rpc('install', { token, paths, revision: 'initial' })
  rmSync(repo, { recursive: true })
  assert.equal(await call('preview', { token, path: 'skills/a' }), skill('alpha'))
  assert.match((await install(['skills/a'])).error.message, /目录/)
  assert.deepEqual(events, [])
  assert.deepEqual((await call('list')).items, [])
  complete = true
  const checked = await call('recheck', { token })
  assert.equal(checked.token, token)
  assert.equal(checked.catalogReady, true)
  assert.deepEqual(
    checked.items.map((i) => i.status),
    ['new', 'conflict'],
  )
  assert.match((await install(['skills/a', 'skills/b'])).error.message, /同名/)
  assert.equal((await install(['skills/a'])).value.items[0].commit, first)
  assert.match((await rpc('recheck', { token })).error.message, /过期/)
})

test('catalog retries recover from a temporary failure and fail closed if the final snapshot fails', async (t) => {
  let reads = 0
  const { repo, call, rpc, events, dir } = await host(t, async () => {
    reads++
    if (reads === 1 || reads >= 5) throw Error('private-host-detail')
    return { complete: reads !== 2, skills: [] }
  })
  const scan = await call('scan', { url: repo })
  assert.equal(scan.catalogReady, true)
  assert.equal(reads, 3)
  const result = await rpc('install', {
    token: scan.token,
    revision: 'initial',
    paths: ['skills/a', 'skills/b'],
  })
  assert.match(result.error.message, /目录/)
  assert.doesNotMatch(JSON.stringify(result), /private-host-detail/)
  assert.equal(reads, 7)
  assert.deepEqual(events, [])
  assert.deepEqual((await call('list')).items, [])
  assert.deepEqual(readdirSync(join(dir, 'git-skills', 'snapshots')), [])
  assert.equal((await call('recheck', { token: scan.token })).catalogReady, false)
})

test('scan, recheck and blocked writes report only current failing providers', async (t) => {
  let ready = false
  const { repo, ctx, rpc, call, events } = await host(t, async () => ({ complete: ready, skills: [] }))
  let probes = 0
  const provider = {
    name: 'windows-addon',
    list() {
      probes++
      throw Object.assign(new Error('private-host-detail'), { code: 'EPERM' })
    },
  }
  ctx.skills.layers = { global: { providers: new Map([[provider.name, { provider }]]) } }
  const scan = await call('scan', { url: repo })
  assert.deepEqual(scan.issues, [{ source: provider.name, kind: 'error', code: 'EPERM' }])
  assert.equal(probes, 1)
  ready = true
  const checked = await call('recheck', { token: scan.token })
  assert.deepEqual(checked.issues, [])
  assert.equal(probes, 1)
  ready = false
  const result = await rpc('install', { token: scan.token, paths: ['skills/a'], revision: 'initial' })
  assert.equal(result.ok, false)
  assert.deepEqual(result.error.details.issues, scan.issues)
  assert.doesNotMatch(JSON.stringify(result), /private-host-detail/)
  assert.deepEqual(events, [])
  assert.deepEqual((await call('list')).items, [])
})

test('cancelled catalog lookups do not retry or return a usable scan', async (t) => {
  const controller = new AbortController()
  let calls = 0
  const { repo, rpc } = await host(t, async () => {
    calls++
    controller.abort()
    return { complete: false, skills: [] }
  })
  assert.equal((await rpc('scan', { url: repo }, controller.signal)).ok, false)
  assert.equal(calls, 1)
})

test('only committed changes invalidate both host and existing session catalogs', async (t) => {
  const { repo, call, events } = await host(t)
  let state = await call('list')
  const { token } = await call('scan', { url: repo })
  await call('install', { token, paths: ['skills/a'], revision: 'stale' })
  assert.deepEqual(events, [])
  for (const [op, args] of [
    ['install', { token, paths: ['skills/a'] }],
    ['toggle', { enabled: false }],
    ['toggle', { enabled: true }],
    ['remove', {}],
  ]) {
    state = await call(op, { ...args, name: 'alpha', revision: state.revision })
    assert.deepEqual(events.splice(0), ['host', 'plugin-manager/changed'])
  }
})

async function installPair(m, repo) {
  const { token } = await m.run('scan', { url: repo })
  return m.run('install', { token, paths: ['skills/a', 'skills/b'], revision: 'initial' })
}

test('a dead writer releases its lock, a live one excludes other writers', async (t) => {
  const { repo, dir } = fixture(t)
  const holder = new Manager(dir)
  const m = new Manager(dir)
  const scan = await m.run('scan', { url: repo })
  const write = () => m.run('install', { token: scan.token, paths: ['skills/a'], revision: 'initial' })
  mkdirSync(join(dir, '.lock'), { recursive: true })
  const moduleURL = new URL('../src/manager.js', import.meta.url)
  execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
 import {Manager} from '${moduleURL}'
 const writer=new Manager(${JSON.stringify(dir)})
 writer.lock()
 process.exit(0)
 `,
  ])
  const live = holder.lock()
  try {
    await assert.rejects(write(), /锁定/)
  } finally {
    live.close()
  }
  await write()
  assert.equal(m.state.items.length, 1)
})

test('even unrelated fetched objects count against the temporary pack budget', async (t) => {
  const { repo, write, commit } = fixture(t)
  const { randomBytes } = await import('node:crypto')
  write('unrelated.bin', randomBytes(2 * 1024 * 1024))
  commit()
  await assert.rejects(
    scanGit(sourceOf({ url: repo, subdir: 'skills/a' }), undefined, 1024 * 1024),
    /仓库过大/,
  )
})

test('skip Windows device paths and forbidden characters, preserving valid neighbours', async (t) => {
  const { repo, write, commit, dir } = fixture(t)
  for (const component of [
    'CON',
    'Nul.txt',
    'dir/COM1.ps1',
    'lpt².x',
    'a*',
    'a|b',
    'x"',
    'a<b',
    'aux .js',
    'a?',
  ]) {
    assert.throws(() => sourceOf({ url: repo, subdir: 'ok/' + component }), /目录/)
  }
  write('skills/a/PRN.txt', 'bad')
  write('skills/b/CONSOLE.txt', 'ok')
  commit()
  const s = await new Manager(dir).run('scan', { url: repo })
  assert.deepEqual(
    s.items.map((i) => i.name),
    ['beta'],
  )
  assert.equal(s.warnings.length, 1)
})

test('a host registration during staging cancels the entire install', async (t) => {
  const { repo, dir } = fixture(t)
  let calls = 0
  const m = new Manager(dir, async () => new Set(++calls >= 3 ? ['beta'] : []))
  await assert.rejects(installPair(m, repo), /同名/)
  assert.deepEqual(new Manager(dir).state.items, [])
})

test('provider sees peer commits and only reports current snapshot failures', async (t) => {
  const { repo, dir } = fixture(t)
  const writer = new Manager(dir)
  const reader = new Manager(dir)
  const warnings = []
  reader.warn = (message) => warnings.push(message)
  let invalidations = 0
  reader.invalidate = () => invalidations++
  await installPair(writer, repo)
  const [a, b] = await reader.provider.list()
  assert.equal(invalidations, 1)
  const current = reader.provider.get(a)
  const next = {
    ...writer.state,
    revision: 'changed',
    items: writer.state.items.filter((i) => i.id === a.locator),
  }
  writeFileSync(reader.file, JSON.stringify(next))
  reader.refresh()
  assert.equal((await current).content, 'Instructions for alpha')
  assert.equal(await reader.provider.get(b), undefined)
  assert.equal(warnings.length, 0)
  writeFileSync(a.path, 'not a skill')
  assert.equal(await reader.provider.get(a), undefined)
  rmSync(a.path)
  assert.equal(await reader.provider.get(a), undefined)
  assert.equal(warnings.length, 2)
  assert.match(warnings[1], /alpha/)
  assert.match(await reader.run('preview', { name: 'alpha' }), /移除后重新安装/)
  await reader.run('remove', { revision: 'changed', name: 'alpha' })
  assert.equal(await writer.provider.get(a), undefined)
  assert.deepEqual(await writer.provider.list(), [])
})

test('concurrent previews have separate expiry and bounded capacity', async (t) => {
  const { repo, dir, skill } = fixture(t)
  const m = new Manager(dir)
  t.after(() => m.dispose())
  const scan = () => m.run('scan', { url: repo })
  const a = await scan()
  const b = await scan()
  const preview = ({ token }) => m.run('preview', { token, path: 'skills/b' })
  assert.equal(await preview(a), skill('beta'))
  await m.run('discard', { token: a.token })
  await assert.rejects(preview(a), /过期/)
  assert.equal(await preview(b), skill('beta'))
  for (let i = 0; i < 3; i++) await scan()
  await assert.rejects(scan(), /扫描结果/)
  assert.equal(await preview(b), skill('beta'))
})

test('a registration during the final registry read prevents publication', async (t) => {
  const { repo, dir } = fixture(t)
  let calls = 0
  const m = new Manager(dir, async () => {
    if (++calls === 3) m.registryVersion++
    return new Set()
  })
  await assert.rejects(installPair(m, repo), /刷新/)
  assert.deepEqual(new Manager(dir).state.items, [])
})

test('a cached host observes another writer without polling the RPC list', { timeout: 5000 }, async (t) => {
  const { repo, dir } = fixture(t)
  const reader = new Manager(dir)
  t.after(() => reader.dispose())
  const changed = new Promise((resolve) => {
    reader.invalidate = resolve
  })
  reader.watch()
  await installPair(new Manager(dir), repo)
  await Promise.race([
    changed,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(Error('no invalidation')), 3500)
      t.after(() => clearTimeout(timer))
    }),
  ])
  assert.equal(reader.state.items.length, 2)
})

test('manifest and lockfile admit supported DSH releases and exclude other prerelease lines', () => {
  const read = (name) => JSON.parse(readFileSync(new URL('../' + name, import.meta.url)))
  const { version, engines } = read('package.json')
  const lock = read('package-lock.json').packages['']
  assert.equal(lock.version, version)
  assert.deepEqual(lock.engines, engines)
  for (const v of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0', '0.3.1', '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0', '0.4.1'])
    assert(satisfies(v, engines.dsh), v)
  for (const v of ['0.2.2', '0.3.0-alpha.1', '0.3.0-rc.0', '0.3.1-rc.1', '0.4.0-alpha.3', '0.4.0-rc.0', '0.4.1-rc.1', '0.5.0-rc.1', '0.5.0'])
    assert(!satisfies(v, engines.dsh), v)
})

async function checkUpdates(m, name) {
  let result = await m.run('updates', { revision: m.state.revision, name })
  while (result.more) result = await m.run('updates', { revision: m.state.revision, token: result.token })
  return result
}
async function installFrom(m, repo, paths) {
  const { token } = await m.run('scan', { url: repo })
  return m.run('install', { token, paths, revision: m.state.revision })
}

test('batch updates group by source, ignore new skills, pin files, and preserve disabled state', async (t) => {
  const a = fixture(t),
    b = fixture(t)
  b.write('skills/a/SKILL.md', b.skill('gamma'))
  b.commit()
  const m = new Manager(a.dir)
  await installPair(m, a.repo)
  await installFrom(m, b.repo, ['skills/a'])
  await m.run('toggle', { revision: m.state.revision, name: 'alpha', enabled: false })
  a.write('skills/a/refs/help.txt', 'pinned')
  a.write('skills/c/SKILL.md', a.skill('unrequested'))
  const commit = a.commit()
  b.write('skills/a/SKILL.md', b.skill('gamma') + ' changed')
  const second = b.commit()
  const before = m.state
  let changes = 0
  m.invalidate = () => changes++
  const single = await checkUpdates(m, 'alpha')
  assert.deepEqual(
    single.items.map((x) => [x.name, x.status]),
    [
      ['alpha', 'update'],
      ['beta', 'same'],
    ],
  )
  const revision = m.state.revision
  const part = await m.run('updates', { revision })
  assert.equal(part.more, true)
  assert.equal(part.total, 2)
  await assert.rejects(m.run('update', { revision, token: part.token, names: ['alpha'] }))
  const { token, items } = await m.run('updates', { revision, token: part.token })
  assert.deepEqual(
    items
      .filter((i) => i.status === 'update')
      .map((i) => i.name)
      .sort(),
    ['alpha', 'gamma'],
  )
  assert.deepEqual(m.state, before)
  rmSync(a.repo, { recursive: true })
  rmSync(b.repo, { recursive: true })
  assert.match(await m.run('preview', { token, name: 'gamma' }), /gamma changed/)
  const update = (names) => m.run('update', { revision, token, names })
  for (const names of [['alpha', 'alpha'], ['unrequested'], ['beta'], []]) await assert.rejects(update(names))
  await assert.rejects(m.run('install', { revision, token, paths: ['skills/a'] }))
  const next = await update(['gamma', 'alpha'])
  assert.equal(changes, 1)
  assert.equal(next.items.length, 3)
  assert.equal(next.items[0].enabled, false)
  assert.equal(next.items[0].commit, commit)
  assert.equal(next.items[1].id, before.items[1].id)
  assert.equal(next.items[2].commit, second)
  assert.equal(readFileSync(join(m.location(next.items[0].id), 'refs/help.txt'), 'utf8'), 'pinned')
  assert.deepEqual(
    (await m.provider.list()).map((x) => x.name),
    ['beta', 'gamma'],
  )
})
test('batch excludes a moved skill and a failed repository while allowing selective update', async (t) => {
  const a = fixture(t),
    b = fixture(t)
  const m = new Manager(a.dir)
  await installPair(m, a.repo)
  b.write('skills/c/SKILL.md', b.skill('gamma'))
  b.commit()
  await installFrom(m, b.repo, ['skills/c'])
  const before = m.state.items
  a.git('mv', 'skills/b', 'skills/moved')
  a.write('skills/a/SKILL.md', a.skill('alpha') + ' edited')
  a.commit()
  rmSync(b.repo, { recursive: true })
  const scan = await checkUpdates(m)
  assert.deepEqual(
    scan.items.map((i) => i.status),
    ['update', 'skipped', 'skipped'],
  )
  const revision = m.state.revision
  const update = (names) => m.run('update', { revision, token: scan.token, names })
  await assert.rejects(update(['alpha', 'beta']))
  const next = await update(['alpha'])
  assert.deepEqual(next.items.slice(1), before.slice(1))
})

test('enabled-only update choices update enabled skills and keep disabled versions and states', async (t) => {
  const a = fixture(t),
    b = fixture(t)
  b.write('skills/a/SKILL.md', b.skill('gamma'))
  b.commit()
  const m = new Manager(a.dir)
  await installPair(m, a.repo)
  await installFrom(m, b.repo, ['skills/a'])
  await m.run('toggle', { revision: m.state.revision, name: 'alpha', enabled: false })
  const before = m.state.items
  a.write('skills/a/refs/help.txt', 'enabled-only')
  a.commit()
  b.write('skills/a/SKILL.md', b.skill('gamma') + ' enabled-only')
  const nextCommit = b.commit()
  const scan = await checkUpdates(m)
  const names = enabledUpdateNames(scan)
  assert.deepEqual(names, ['gamma'])
  const next = await m.run('update', { revision: m.state.revision, token: scan.token, names })
  assert.deepEqual(
    next.items.map((i) => [i.name, i.enabled]),
    [
      ['alpha', false],
      ['beta', true],
      ['gamma', true],
    ],
  )
  assert.deepEqual(next.items[0], before[0])
  assert.deepEqual(next.items[1], before[1])
  assert.equal(next.items[2].commit, nextCommit)
  assert.equal(readFileSync(join(m.location(next.items[0].id), 'refs/help.txt'), 'utf8'), 'one')
  assert.match(readFileSync(join(m.location(next.items[2].id), 'SKILL.md'), 'utf8'), /enabled-only/)
})
test('batch rechecks without Git, refuses conflicts, and discards stale results', async (t) => {
  const a = fixture(t)
  let catalog = new Set()
  const m = new Manager(a.dir, async () => catalog)
  await installPair(m, a.repo)
  for (const k of ['a', 'b']) a.write('skills/' + k + '/ref.txt', 'new')
  a.commit()
  catalog = null
  const batch = await checkUpdates(m)
  assert.deepEqual(
    batch.items.map((i) => i.status),
    ['pending', 'pending'],
  )
  const token = batch.token,
    revision = m.state.revision
  const apply = () => m.run('update', { revision, token, names: ['alpha', 'beta'] })
  await assert.rejects(apply(), /目录/)
  rmSync(a.repo, { recursive: true })
  catalog = new Set(['beta'])
  assert.deepEqual(
    (await m.run('recheck', { token })).items.map((i) => i.status),
    ['update', 'conflict'],
  )
  await assert.rejects(apply(), /同名/)
  assert.equal(m.state.revision, revision)
  await new Manager(a.dir).run('toggle', { revision, name: 'alpha', enabled: false })
  await assert.rejects(apply(), /刷新|过期/)
})

test('batch rolls back if the final check fails and can retry just one selected skill', async (t) => {
  const a = fixture(t)
  const m = new Manager(a.dir)
  const before = await installPair(m, a.repo)
  const persisted = m.load()
  for (const k of ['a', 'b']) a.write('skills/' + k + '/ref.txt', 'new')
  const commit = a.commit()
  const { token } = await checkUpdates(m)
  const update = (names) => m.run('update', { revision: before.revision, token, names })
  let calls = 0
  m.external = async () => (++calls === 2 ? null : new Set())
  await assert.rejects(update(['alpha', 'beta']), /目录/)
  assert.equal(calls, 2)
  assert.deepEqual(m.load(), persisted)
  assert.deepEqual(readdirSync(join(a.dir, 'snapshots')).sort(), before.items.map((i) => i.id).sort())
  const next = await update(['beta'])
  assert.deepEqual(next.items[0], before.items[0])
  assert.equal(next.items[1].commit, commit)
})

test('more than four sources share one preview, released on discard', async (t) => {
  const m = new Manager(fixture(t).dir)
  for (let n = 1; n <= 5; n++) {
    const f = fixture(t)
    f.write('skills/a/SKILL.md', f.skill('skill-' + n))
    f.commit()
    await installFrom(m, f.repo, ['skills/a'])
  }
  const scan = await checkUpdates(m)
  assert.equal(scan.total, 5)
  assert.equal(m.pending.size, 1)
  assert.equal(scan.items.filter((i) => i.status === 'same').length, 5)
  await m.run('discard', { token: scan.token })
  assert.equal(m.pending.size, 0)
})

const featureFile = 'skills/a/git-skill-settings.json'
const featureSpec = {
  version: 1,
  settings: [
    { key: 'notes', type: 'toggle', label: '项目备注', default: 'off' },
    {
      key: 'strategy',
      type: 'choice',
      label: '处理方式',
      default: 'off',
      options: [
        { value: 'off', label: '关闭' },
        { value: 'local', label: '仅本地' },
        { value: 'pr', label: '同步', description: '需授权' },
      ],
    },
  ],
}

test('declarative controls are scoped, persistent, revalidated and carried across compatible updates', async (t) => {
  const f = fixture(t)
  const write = (spec) => {
    f.write(featureFile, JSON.stringify(spec))
    f.commit()
  }
  write(featureSpec)
  const m = new Manager(f.dir)
  await installPair(m, f.repo)
  const view = async () => (await m.run('list')).items[0].features
  const initial = await m.run('list')
  assert.equal(initial.items[1].features, undefined)
  assert.deepEqual(
    (await view()).map((i) => i.value),
    ['off', 'off'],
  )
  const first = initial.items[0]
  const input = {
    name: 'alpha',
    key: 'strategy',
    value: 'local',
    revision: initial.revision,
    id: first.id,
    previous: 'off',
  }
  const set = (extra = {}) => m.run('setFeature', { ...input, ...extra })
  for (const attempt of [
    { key: '../escape' },
    { name: 'beta' },
    { value: 'bad' },
    { id: 'invalid' },
    { revision: 'stale' },
    { value: true },
  ])
    await assert.rejects(set(attempt))
  const ReadOnly = endpoint(m, () => false, new AbortController().signal)
  assert.equal(
    (await ReadOnly('setFeature', input, new AbortController().signal, { principal: { kind: 'owner' } })).ok,
    false,
  )
  const untrusted = endpoint(m, () => true, new AbortController().signal)
  assert.equal(
    (await untrusted('setFeature', input, new AbortController().signal, { principal: { kind: 'guest' } })).ok,
    false,
  )
  await set()
  await assert.rejects(set({ value: 'pr' }))
  await set({ key: 'notes', value: 'on' })
  assert.deepEqual(
    (await new Manager(f.dir).run('list')).items[0].features.map((i) => i.value),
    ['on', 'local'],
  )
  assert.equal(m.state.revision, initial.revision)
  const pref = join(f.dir, 'preferences', first.id)
  assert.equal(readFileSync(join(pref, 'feature-strategy.txt'), 'utf8').trim(), 'local')
  f.write('skills/a/ref.txt', 'updated')
  f.commit()
  const update = async () => {
    const { token } = await checkUpdates(m)
    await m.run('update', { names: ['alpha'], token, revision: m.state.revision })
  }
  await update()
  assert.deepEqual(
    (await view()).map((i) => i.value),
    ['on', 'local'],
  )
  assert.equal(readdirSync(join(f.dir, 'preferences')).includes(first.id), false)
  const reduced = structuredClone(featureSpec)
  reduced.settings[1].options.splice(1, 1)
  write(reduced)
  await update()
  assert.deepEqual(
    (await view()).map((i) => i.value),
    ['on', 'off'],
  )
  await m.run('remove', { name: 'alpha', revision: m.state.revision })
  assert.deepEqual(readdirSync(join(f.dir, 'preferences')), [])
})

test('invalid optional declarations never prevent installation, loading or removal', async (t) => {
  const f = fixture(t)
  const m = new Manager(f.dir)
  const toggle = featureSpec.settings[0]
  for (const spec of [
    '{',
    ' '.repeat(17000),
    { ...featureSpec, version: 2 },
    { ...featureSpec, command: 'echo unsafe' },
    { version: 1, settings: [toggle, toggle] },
    { version: 1, settings: [{ ...toggle, key: '../../state' }] },
    { version: 1, settings: [{ ...toggle, type: 'script' }] },
    { version: 1, settings: [{ ...featureSpec.settings[1], default: 'invalid' }] },
  ]) {
    f.write(featureFile, typeof spec === 'string' ? spec : JSON.stringify(spec))
    f.commit()
    await installFrom(m, f.repo, ['skills/a'])
    const [item] = (await m.run('list')).items
    assert.equal(item.features, undefined)
    assert.ok(item.featureError)
    assert.ok(await m.provider.get((await m.provider.list())[0]))
    await assert.rejects(
      m.run('setFeature', {
        name: 'alpha',
        id: item.id,
        key: 'notes',
        value: 'on',
        previous: 'off',
        revision: m.state.revision,
      }),
    )
    await m.run('remove', { name: 'alpha', revision: m.state.revision })
  }
})

test('rolled-back updates keep only the original preferences; bad preference paths are isolated', async (t) => {
  const f = fixture(t)
  f.write(featureFile, JSON.stringify(featureSpec))
  f.commit()
  const m = new Manager(f.dir)
  const initial = await installPair(m, f.repo)
  const { name, id } = initial.items[0]
  const revision = initial.revision
  await m.run('setFeature', { name, id, revision, key: 'notes', previous: 'off', value: 'on' })
  f.write('skills/a/ref.md', 'updated')
  f.commit()
  const { token } = await checkUpdates(m)
  let calls = 0
  m.external = async () => (++calls === 2 ? null : new Set())
  await assert.rejects(m.run('update', { token, revision, names: [name] }), /目录/)
  const dir = join(f.dir, 'preferences')
  assert.deepEqual(readdirSync(dir), [id])
  assert.equal((await m.run('list')).items[0].features[0].value, 'on')
  if (process.platform !== 'win32') {
    const file = join(dir, id, 'feature-notes.txt')
    rmSync(file)
    symlinkSync(join(f.dir, 'state.json'), file)
    assert.ok((await m.run('list')).items[0].featureError)
    await assert.rejects(
      m.run('setFeature', { name, id, revision, key: 'notes', previous: 'on', value: 'off' }),
    )
    assert.equal(m.load().revision, revision)
  }
})

test('display keys follow the profile and Git source rather than one installed snapshot', async (t) => {
  const { repo, dir, write, commit } = fixture(t)
  const install = async (profile, ref = 'HEAD', subdir = '') => {
    const manager = new Manager(profile)
    const s = await manager.run('scan', { url: repo, ref, subdir })
    return manager.run('install', {
      revision: manager.state.revision,
      token: s.token,
      paths: ['skills/a', 'skills/b'],
    })
  }
  const first = await install(dir)
  const id = first.repoIds.alpha
  assert.equal(id, first.repoIds.beta)
  assert.match(id, /^[a-f0-9]{64}$/)
  assert.equal(new Manager(dir).list().repoIds.alpha, id)
  assert.notEqual((await install(dir + '-other')).repoIds.alpha, id)
  const m = new Manager(dir)
  const source = first.items[0].source
  m.state.items[0].source = { ...source, ref: 'main' }
  assert.notEqual(m.list().repoIds.alpha, id)
  m.state.items[0].source = { ...source, subdir: 'skills' }
  assert.notEqual(m.list().repoIds.alpha, id)
  write('skills/a/refs/help.txt', 'new snapshot')
  commit()
  const reloaded = new Manager(dir)
  const scan = await reloaded.run('scan', { url: repo })
  const next = await reloaded.run('install', {
    revision: reloaded.state.revision,
    token: scan.token,
    paths: ['skills/a'],
  })
  assert.notEqual(next.items[0].id, first.items[0].id)
  assert.equal(next.repoIds.alpha, id)
  assert(!readFileSync(join(dir, 'state.json'), 'utf8').includes(id))
})

test('compatibility maps names without changing source, aliases or capabilities on restart and update', async (t) => {
  const { repo, dir, write, commit, skill, git } = fixture(t)
  const raw = skill('MyTools').replace('Instructions for MyTools', 'First body')
  write('A/SKILL.md', raw)
  write('A/data/info.txt', 'asset')
  write('B/SKILL.md', skill('my_tools'))
  write('C/SKILL.md', skill('my-tools'))
  write('D/SKILL.md', skill('my-tools-2'))
  const tip = commit()
  const external = new Set(['my-tools-3'])
  let m = new Manager(dir, async () => external)
  const open = () => m.run('scan', { url: repo })
  const scan = await open()
  const a = scan.items.find((i) => i.path === 'A'),
    b = scan.items.find((i) => i.path === 'B')
  assert.equal(a.originalName, 'MyTools')
  assert.equal(a.name, 'my-tools-4')
  assert.equal(b.name, 'my-tools-5')
  assert.equal(scan.items.find((i) => i.path === 'C').name, 'my-tools')
  assert.equal(await m.run('preview', { token: scan.token, path: 'A' }), raw)
  await m.run('install', { token: scan.token, revision: m.state.revision, paths: ['A', 'B', 'C'] })
  const [first] = m.state.items.filter((i) => i.name === a.name)
  assert.equal(readFileSync(join(m.location(first.id), 'SKILL.md'), 'utf8'), raw)
  assert.equal(readFileSync(join(m.location(first.id), 'data/info.txt'), 'utf8'), 'asset')
  assert.equal(git('rev-parse', 'HEAD'), tip)
  assert.equal(git('status', '--porcelain'), '')
  const candidate = (await m.provider.list()).find((i) => i.name === a.name)
  assert.equal(candidate.invocation.modelInvocable, false)
  assert.equal((await m.provider.get(candidate)).content, 'First body')
  assert.equal((await m.provider.get(candidate)).name, a.name)
  await m.run('toggle', { revision: m.state.revision, name: a.name, enabled: false })
  await m.run('remove', { revision: m.state.revision, name: b.name })
  await m.run('remove', { revision: m.state.revision, name: 'my-tools' })
  external.clear()
  m = new Manager(dir, async () => external)
  git('rm', '-qr', 'B', 'C', 'D')
  write('A/SKILL.md', raw.replace('First', 'Second'))
  commit()
  const rescan = await open()
  assert.equal(rescan.items.find((i) => i.path === 'A').name, a.name)
  const update = await checkUpdates(m)
  assert.equal(update.items[0].originalName, 'MyTools')
  assert.equal(update.items[0].status, 'update')
  const after = await m.run('update', { revision: m.state.revision, token: update.token, names: [a.name] })
  assert.equal(after.items[0].name, a.name)
  assert.equal(after.items[0].enabled, false)
  assert.equal(after.items[0].originalName, 'MyTools')
  assert.equal(await m.run('preview', { name: a.name }), raw.replace('First', 'Second'))
  write('A/SKILL.md', skill('MY_TOOLS'))
  commit()
  assert.equal((await checkUpdates(m)).items[0].status, 'skipped')
  const renamed = await open()
  assert.equal(renamed.items.find((i) => i.path === 'A').status, 'conflict')
  await assert.rejects(
    m.run('install', { token: renamed.token, paths: ['A'], revision: m.state.revision }),
    /冲突|同名|改名|名称/,
  )
  assert.equal(m.state.items.length, 1)
})

test('compatibility is optional, does not accept malformed manifests and keeps strict duplicate policy', async (t) => {
  const { repo, dir, write, commit, skill } = fixture(t)
  write('A/SKILL.md', skill('HTTPServer_API'))
  write('B/SKILL.md', skill('中文工具'))
  write('C/SKILL.md', skill('Foo').replace('name: Foo', 'name: [Foo]'))
  write('D/SKILL.md', skill('alpha'))
  write('E/SKILL.md', skill('A'.repeat(129)))
  write('F/SKILL.md', skill('a\u202eb'))
  write('G/SKILL.md', skill('Foo').replace('name: Foo', 'name: ""'))
  commit()
  const m = new Manager(dir)
  const strict = await m.run('scan', { url: repo, compatibleNames: false })
  assert.equal(strict.items.length, 3)
  assert.equal(strict.warnings.length, 6)
  await assert.rejects(m.run('install', { token: strict.token, paths: ['A'], revision: m.state.revision }))
  const scan = await m.run('scan', { url: repo })
  assert.equal(scan.warnings.length, 4)
  assert.equal(scan.items.find((i) => i.path === 'A').name, 'http-server-api')
  assert.match(scan.items.find((i) => i.path === 'B').name, /^skill-[a-f0-9]+$/)
  assert.equal(scan.items.filter((i) => i.name === 'alpha').length, 2)
})

test('pending names avoid active local agent skills and never silently change on submit', async (t) => {
  let complete = false
  const taken = new Set(['foo-bar'])
  const { ctx, call, rpc, repo, write, commit, dir } = await host(t, async ({ scope, cwd }) => {
    if (!scope) return { complete: true, skills: [] }
    assert.equal(cwd, '/test')
    return { complete, skills: [...taken].map((name) => ({ name, provider: 'project' })) }
  })
  ctx.agents = { list: () => [{ session: 'active' }] }
  ctx.workingDirectory = { get: () => '/test' }
  write('Test/SKILL.md', '---\nname: Foo_Bar\ndescription: demo\n---\nTest')
  commit()
  const s = await call('scan', { url: repo })
  assert.equal(s.catalogReady, false)
  complete = true
  const retry = await call('recheck', { token: s.token })
  const item = retry.items.find((i) => i.path === 'Test')
  assert.equal(item.name, 'foo-bar-2')
  taken.add(item.name)
  assert.equal((await rpc('install', { token: s.token, paths: ['Test'], revision: 'initial' })).ok, false)
  assert.equal(new Manager(join(dir, 'git-skills')).state.items.length, 0)
  assert.equal(
    (await call('recheck', { token: s.token })).items.find((i) => i.path === 'Test').status,
    'conflict',
  )
})

test('custom command for Chinese name, pinned preview, rescan, disabled update and restore', async (t) => {
  const f = fixture(t)
  f.write('zh/SKILL.md', f.skill('中文工具'))
  f.write('dup/SKILL.md', f.skill('alpha'))
  f.commit()
  const external = new Set(['dsh-doc'])
  let m = new Manager(f.dir, async () => external)
  const run = (action, p = {}) => m.run(action, { revision: m.state.revision, ...p })
  let scan = await run('scan', { url: f.repo })
  const row = (path) => scan.items.find((i) => i.path === path)
  const original = row('zh').name
  const edit = (path, alias) => run('setScanAlias', { token: scan.token, path, name: row(path).name, alias })
  await assert.rejects(edit('zh', 'beta'), /占用/)
  await assert.rejects(edit('zh', 'dsh-doc'), /占用/)
  await assert.rejects(edit('zh', 'BAD!'), /小写/)
  const oldToken = scan.token
  scan = await edit('zh', '/gong-ju')
  await assert.rejects(run('install', { token: oldToken, paths: ['zh'] }), /过期/)
  assert.equal(row('zh').defaultName, original)
  assert.equal(row('zh').originalName, '中文工具')
  assert.equal(m.state.items.length, 0)
  await assert.rejects(edit('dup', 'gong-ju'), /占用/)
  scan = await edit('dup', 'alpha-2')
  scan = await run('recheck', { token: scan.token })
  assert.equal(row('zh').name, 'gong-ju')
  await run('install', { token: scan.token, paths: ['zh', 'skills/a', 'dup'] })
  assert.equal(await run('preview', { name: 'gong-ju' }), f.skill('中文工具'))
  await run('toggle', { name: 'gong-ju', enabled: false })
  m = new Manager(f.dir, async () => external)
  f.write('zh/SKILL.md', f.skill('中文工具') + ' v2')
  f.write('dup/SKILL.md', f.skill('alpha') + ' other')
  f.commit()
  scan = await run('scan', { url: f.repo })
  assert.equal(row('dup').name, 'alpha-2')
  assert.equal(row('dup').status, 'update')
  assert.equal(row('zh').name, 'gong-ju')
  await assert.rejects(edit('zh', 'other'), /已安装/)
  await run('install', { token: scan.token, paths: ['dup'] })
  const b = await checkUpdates(m)
  assert.equal(b.items.find((i) => i.name === 'gong-ju').defaultName, original)
  await run('update', { token: b.token, names: ['gong-ju'] })
  const current = m.state.items.find((i) => i.name === 'gong-ju')
  assert.equal(current.enabled, false)
  assert.equal(current.originalName, '中文工具')
  assert.equal(await run('preview', { name: 'gong-ju' }), f.skill('中文工具') + ' v2')
  external.add(original)
  await assert.rejects(run('rename', { id: current.id, name: 'gong-ju', alias: null }), /占用/)
  external.clear()
  const after = await run('rename', { id: current.id, name: 'gong-ju', alias: null })
  const restored = after.items.find((i) => i.name === original)
  assert.equal(restored.defaultName, undefined)
  assert.equal(restored.originalName, '中文工具')
  assert.equal(restored.enabled, false)
  assert.equal(after.items.length, 3)
})

test('rename rejects stale candidates but preserves snapshots, flags and features through updates', async (t) => {
  const f = fixture(t)
  f.write(featureFile, JSON.stringify(featureSpec))
  f.commit()
  const m = new Manager(f.dir)
  await installPair(m, f.repo)
  const [a, b] = await m.provider.list()
  const second = new Manager(f.dir)
  let changed = 0
  m.invalidate = () => changed++
  const revision = m.state.revision
  await m.run('setFeature', {
    id: a.locator,
    name: 'alpha',
    key: 'notes',
    previous: 'off',
    value: 'on',
    revision,
  })
  const preview = await m.run('scan', { url: f.repo })
  const before = readFileSync(join(m.location(a.locator), 'SKILL.md'))
  const input = { name: 'alpha', id: a.locator, alias: 'easy', revision }
  const result = await m.run('rename', input)
  assert.equal(changed, 1)
  assert.equal(await second.provider.get(a), undefined)
  assert.equal(await m.provider.get(a), undefined)
  assert.ok(await m.provider.get(b))
  const next = (await second.provider.list()).find((i) => i.name === 'easy')
  assert.equal(next.locator, a.locator)
  assert.equal((await second.provider.get(next)).content, 'Instructions for alpha')
  assert.deepEqual(readFileSync(join(m.location(a.locator), 'SKILL.md')), before)
  const item = result.items.find((i) => i.name === 'easy')
  assert.equal(item.originalName, 'alpha')
  assert.equal(item.defaultName, 'alpha')
  assert.equal(item.features[0].value, 'on')
  assert.equal(item.invocation.modelInvocable, false)
  await assert.rejects(m.run('rename', input), /刷新/)
  await assert.rejects(m.run('preview', { token: preview.token, path: 'skills/a' }), /过期/)
  f.write('skills/a/refs/help.txt', 'v2')
  f.commit()
  const scan = await m.run('scan', { url: f.repo, subdir: 'skills', compatibleNames: false })
  const entry = scan.items.find((i) => i.name === 'easy')
  assert.equal(entry.status, 'update')
  const updated = await m.run('install', {
    token: scan.token,
    paths: ['skills/a'],
    revision: result.revision,
  })
  const current = updated.items.find((i) => i.name === 'easy')
  assert.equal(current.defaultName, 'alpha')
  assert.equal(current.features[0].value, 'on')
  assert.equal(readFileSync(join(m.location(current.id), 'refs/help.txt'), 'utf8'), 'v2')
  f.write('skills/a/SKILL.md', f.skill('easy'))
  f.commit()
  assert.equal((await checkUpdates(m)).items.find((i) => i.name === 'easy').status, 'skipped')
  const conflict = await m.run('scan', { url: f.repo })
  assert.equal(conflict.items.find((i) => i.path === 'skills/a').status, 'conflict')
  await assert.rejects(
    m.run('setScanAlias', {
      revision: updated.revision,
      token: conflict.token,
      path: 'skills/a',
      name: 'easy',
      alias: 'other',
    }),
    /已安装/,
  )
  const restored = await m.run('rename', {
    revision: updated.revision,
    id: current.id,
    name: 'easy',
    alias: null,
  })
  assert.equal(restored.items[0].name, 'alpha')
  assert.equal(restored.items[0].originalName, undefined)
})

test('rename blocks disabled, external, incomplete, invalid or late collisions without partial writes', async (t) => {
  const f = fixture(t)
  const m = new Manager(f.dir)
  await installPair(m, f.repo)
  await m.run('toggle', { name: 'beta', enabled: false, revision: m.state.revision })
  const original = readFileSync(m.file)
  const [item] = m.state.items
  const input = { name: item.name, id: item.id, revision: m.state.revision, alias: 'ok' }
  const rename = (p) => m.run('rename', { ...input, ...p })
  for (const alias of [
    'beta',
    'alpha',
    'A',
    'x--y',
    '-bad',
    'x-',
    '中文',
    'a_b',
    'x/abc',
    '//ok',
    'x'.repeat(65),
    '',
    null,
    {},
    undefined,
  ])
    await assert.rejects(rename({ alias }))
  await assert.rejects(rename({ id: 'wrong' }))
  const guest = endpoint(m, () => true, new AbortController().signal)
  assert.equal(
    (await guest('rename', input, new AbortController().signal, { principal: { kind: 'guest' } })).ok,
    false,
  )
  const readOnly = endpoint(m, () => false, new AbortController().signal)
  assert.equal(
    (await readOnly('rename', input, new AbortController().signal, { principal: { kind: 'owner' } })).ok,
    false,
  )
  m.external = async () => null
  await assert.rejects(rename({}), /目录/)
  let calls = 0
  m.external = async () => (++calls === 1 ? new Set() : new Set(['ok']))
  await assert.rejects(rename({}), /占用|同名/)
  assert.equal(calls, 2)
  assert.deepEqual(readFileSync(m.file), original)
  assert.equal(m.state.revision, input.revision)
})

test('suggestions avoid the current name, inactive aliases, other candidates and host commands', async (t) => {
  const f = fixture(t)
  f.write('c/SKILL.md', f.skill('alpha-3'))
  f.commit()
  const m = new Manager(f.dir, async () => new Set(['alpha-2']))
  const { items } = await installFrom(m, f.repo, ['skills/a'])
  await m.run('toggle', { name: 'alpha', enabled: false, revision: m.state.revision })
  const revision = m.state.revision
  const rpc = endpoint(m, () => true, new AbortController().signal)
  const scan = await m.run('scan', { url: f.repo })
  const attempt = { token: scan.token, revision, path: 'skills/b', name: 'beta', alias: 'alpha' }
  const rejected = await rpc('setScanAlias', attempt, new AbortController().signal, {
    principal: { kind: 'owner' },
  })
  assert.equal(rejected.error.details.suggestion, 'alpha-4')
  const next = await m.run('setScanAlias', { ...attempt, alias: rejected.error.details.suggestion })
  const renamed = await m.run('install', { revision, token: next.token, paths: ['skills/b'] })
  const target = renamed.items.find((i) => i.name === 'alpha-4')
  assert.equal(target.originalName, 'beta')
  assert.equal(target.defaultName, 'beta')
  const reset = await m.run('rename', {
    revision: renamed.revision,
    id: target.id,
    name: target.name,
    alias: null,
  })
  assert.equal(reset.items[0].id, items[0].id)
  assert.equal(reset.items[0].enabled, false)
  assert.equal(reset.items[1].name, 'beta')
  assert.equal(reset.items[1].originalName, undefined)
})

test('eight controls remain independent across skills, reordered settings and upgrades', async (t) => {
  const f = fixture(t)
  const settings = Array.from({ length: 8 }, (_, i) => ({ ...featureSpec.settings[i % 2], key: 'item-' + i }))
  const spec = () => JSON.stringify({ version: 1, settings })
  f.write(featureFile, spec())
  f.write('skills/b/git-skill-settings.json', spec())
  f.commit()
  const m = new Manager(f.dir)
  await installPair(m, f.repo)
  const { items, revision } = await m.run('list')
  const { id, name } = items.find((i) => i.name === 'alpha')
  // Different values within each control type expose accidental positional migration.
  const values = ['on', 'local', 'off', 'pr', 'on', 'local', 'off', 'pr']
  const expected = new Map(settings.map((c, i) => [c.key, values[i]]))
  for (const c of settings) {
    if (expected.get(c.key) === c.default) continue
    await m.run('setFeature', {
      id,
      name,
      revision,
      key: c.key,
      previous: 'off',
      value: expected.get(c.key),
    })
  }
  // Swap pairs of toggles and pairs of choices, leaving their types in the same slots.
  settings.push(...settings.splice(0, 2))
  f.write(featureFile, spec())
  f.commit()
  const { token } = await checkUpdates(m)
  await m.run('update', { names: [name], token, revision })
  const next = await new Manager(f.dir).run('list')
  const alpha = next.items.find((i) => i.name === name)
  assert.notEqual(alpha.id, id)
  assert.deepEqual(
    alpha.features.map((c) => [c.key, c.value]),
    settings.map((c) => [c.key, expected.get(c.key)]),
  )
  assert.deepEqual(
    next.items.find((i) => i.name === 'beta').features.map((c) => c.value),
    Array(8).fill('off'),
  )
})

test('conflicts identify the actual workspace entry, including hidden vetoes, and disappear on recheck', async (t) => {
  const { installed, project, call, rpc } = await projectHost(t)
  const { revision } = await installed()
  const scope = project()
  const other = fixture(t)
  project(other.repo, scope)
  const scan = await call('updates', { revision })
  const blocked = [{ kind: 'project', label: '工作区 · workspace-0', location: '.agents/skills/alpha' }]
  assert.deepEqual(scan.items[0].occupants, blocked)
  const failed = await rpc('update', { revision, token: scan.token, names: ['alpha'] })
  assert.deepEqual(failed.error.details.occupants, blocked)
  rmSync(scope.candidates.pop().resourceBase.path)
  const [item] = (await call('recheck', { token: scan.token })).items
  assert.equal(item.status, 'update')
  assert.equal(item.projectLink, true)
  assert(!('occupants' in item))
})

test('collision sources distinguish installed Git, preview, provider and a reused install path', async (t) => {
  const sources = []
  const { repo, call, rpc, write, commit, skill } = await host(t, async () => ({
    complete: true,
    skills: sources,
  }))
  const first = await call('scan', { url: repo })
  const state = await call('install', { token: first.token, paths: ['skills/a'], revision: 'initial' })
  const { revision } = await call('toggle', { name: 'alpha', enabled: false, revision: state.revision })
  const other = fixture(t)
  sources.push({
    name: 'alpha',
    provider: 'local-skills',
    source: 'custom',
    locator: 'secret',
    path: '/secret/SKILL.md',
  })
  const scan = await call('scan', { url: other.repo })
  const alpha = scan.items.find((i) => i.name === 'alpha')
  assert.equal(alpha.status, 'conflict')
  assert.deepEqual(alpha.occupants, [
    { kind: 'git', label: 'Git 技能 · 已停用', location: 'source · HEAD · skills/a' },
    { kind: 'local', label: '本地技能' },
  ])
  const alias = await rpc('setScanAlias', {
    revision,
    token: scan.token,
    path: 'skills/b',
    name: 'beta',
    alias: 'alpha',
  })
  assert.equal(alias.error.details.suggestion, 'alpha-2')
  assert.deepEqual(
    alias.error.details.occupants.map((i) => i.kind),
    ['git', 'local', 'scan'],
  )
  const rename = await rpc('rename', { revision, id: state.items[0].id, name: 'alpha', alias: 'occupied' })
  assert.equal(rename.ok, true)
  write('skills/a/SKILL.md', skill('new-name'))
  commit()
  const again = await call('scan', { url: repo })
  const reused = again.items.find((i) => i.name === 'new-name')
  assert.equal(reused.status, 'conflict')
  assert.deepEqual(reused.occupants, [
    { kind: 'location', label: '已安装位置 · /occupied', location: 'source · HEAD · skills/a' },
  ])
})

test('late alias conflict reports the new provider while retaining the suggestion and original state', async (t) => {
  let reads = 0
  const { repo, call, rpc } = await host(t, async () => ({
    complete: true,
    skills: ++reads === 5 ? [{ name: 'other', provider: '@tools/shared' }] : [],
  }))
  const { token } = await call('scan', { url: repo })
  const { items, revision } = await call('install', { token, revision: 'initial', paths: ['skills/b'] })
  const result = await rpc('rename', { name: 'beta', alias: 'other', revision, id: items[0].id })
  assert.equal(reads, 5)
  assert.deepEqual(result.error.details, {
    suggestion: 'other-2',
    occupants: [{ kind: 'provider', label: '技能源 · @tools/shared' }],
  })
  assert.equal((await call('list')).revision, revision)
})

test('a changed upstream name and a separate occupant of the new name are both explained', async (t) => {
  const { repo, call, write, commit, skill } = await host(t)
  const first = await call('scan', { url: repo })
  await call('install', { token: first.token, paths: ['skills/a', 'skills/b'], revision: 'initial' })
  write('skills/a/SKILL.md', skill('beta'))
  commit()
  const scan = await call('scan', { url: repo })
  const moved = scan.items.find((i) => i.path === 'skills/a')
  assert.deepEqual(
    moved.occupants.map((s) => s.kind),
    ['location', 'git'],
  )
  assert.match(moved.occupants[0].label, /alpha/)
  assert.match(moved.occupants[1].location, /skills\/b/)
  assert.equal(scan.items.find((i) => i.path === 'skills/b').status, 'same')
})

function editUpdate(m, scan, name, alias) {
  const { path } = scan.items.find((i) => i.name === name)
  return m.run('setUpdateAlias', { token: scan.token, revision: m.state.revision, path, name, alias })
}

test('inline update alias commits only with the pinned upgrade and preserves settings and disabled state', async (t) => {
  const f = fixture(t)
  f.write(featureFile, JSON.stringify(featureSpec))
  f.commit()
  const external = new Set()
  const m = new Manager(f.dir, async () => external)
  const initial = await installPair(m, f.repo)
  const { name, id } = initial.items[0]
  await m.run('setFeature', {
    name,
    id,
    revision: initial.revision,
    key: 'notes',
    previous: 'off',
    value: 'on',
  })
  const { revision } = await m.run('toggle', { name, enabled: false, revision: initial.revision })
  const before = m.load()
  f.write('skills/a/SKILL.md', f.skill(name) + ' v2')
  const commit = f.commit()
  external.add(name)
  const scan = await checkUpdates(m, name)
  const item = scan.items.find((i) => i.name === name)
  assert.equal(item.status, 'conflict')
  assert.equal(item.suggestion, 'alpha-2')
  let changes = 0
  m.invalidate = () => changes++
  rmSync(f.repo, { recursive: true })
  const edited = await editUpdate(m, scan, name, item.suggestion)
  assert.notEqual(edited.token, scan.token)
  await assert.rejects(m.run('update', { revision, token: scan.token, names: [name] }), /过期/)
  const rechecked = await m.run('recheck', { token: edited.token })
  const row = rechecked.items.find((i) => i.updateFrom === name)
  assert.equal(row.status, 'update')
  assert.equal(row.name, 'alpha-2')
  assert.equal(row.commit, commit)
  assert.equal(row.occupants, undefined)
  assert.equal(await m.run('preview', { token: rechecked.token, name: row.name }), f.skill(name) + ' v2')
  assert.deepEqual(m.load(), before)
  assert.equal(changes, 0)
  await m.run('update', { token: rechecked.token, revision, names: [row.name] })
  assert.equal(changes, 1)
  const after = await new Manager(f.dir).run('list')
  assert.deepEqual(
    after.items.map((i) => i.name),
    ['alpha-2', 'beta'],
  )
  const [renamed, untouched] = after.items
  assert.equal(untouched.id, initial.items[1].id)
  assert.notEqual(renamed.id, id)
  assert.equal(renamed.enabled, false)
  assert.equal(renamed.features[0].value, 'on')
  assert.equal(renamed.originalName, name)
  assert.equal(renamed.defaultName, name)
  assert.equal(renamed.commit, commit)
  assert.deepEqual(readdirSync(join(f.dir, 'preferences')), [renamed.id])
  assert.equal(await m.run('preview', { name: renamed.name }), f.skill(name) + ' v2')
})

test('inline update aliases avoid disabled commands, external names and other pending aliases across sources', async (t) => {
  const a = fixture(t),
    b = fixture(t)
  a.write('skills/b/SKILL.md', a.skill('alpha-2'))
  a.commit()
  b.write('skills/a/SKILL.md', b.skill('gamma'))
  b.commit()
  const external = new Set()
  const m = new Manager(a.dir, async () => external)
  const first = await installPair(m, a.repo)
  const second = await installFrom(m, b.repo, ['skills/a'])
  const { revision } = await m.run('toggle', { name: 'alpha-2', enabled: false, revision: second.revision })
  for (const f of [a, b]) f.write('skills/a/refs/help.txt', 'updated')
  const commit = a.commit()
  b.commit()
  for (const name of ['alpha', 'alpha-3', 'gamma']) external.add(name)
  let scan = await checkUpdates(m)
  const alpha = () => scan.items.find((i) => i.updateFrom === 'alpha')
  assert.equal(scan.total, 2)
  assert.equal(alpha().suggestion, 'alpha-4')
  scan = await editUpdate(m, scan, 'gamma', 'alpha-4')
  assert.equal(alpha().suggestion, 'alpha-5')
  for (const taken of ['alpha-2', 'alpha-3', 'alpha-4']) {
    await assert.rejects(editUpdate(m, scan, 'alpha', taken), (error) => {
      assert.match(error.message, /占用/)
      assert.ok(error.occupants.length)
      assert.ok(error.suggestion && !external.has(error.suggestion))
      assert.ok(!scan.items.some((item) => item.name === error.suggestion))
      return true
    })
  }
  scan = await editUpdate(m, scan, 'alpha', alpha().suggestion)
  assert.equal(alpha().name, 'alpha-5')
  assert.equal(alpha().source.url, a.repo)
  const result = await m.run('update', { token: scan.token, revision, names: ['alpha-5'] })
  assert.deepEqual(
    result.items.map((i) => i.name),
    ['alpha-2', 'alpha-5', 'gamma'],
  )
  const [disabled, selected, unselected] = result.items
  assert.equal(disabled.id, first.items[1].id)
  assert.equal(disabled.enabled, false)
  assert.equal(selected.source.url, a.repo)
  assert.equal(selected.commit, commit)
  assert.equal(unselected.id, second.items.find((i) => i.name === 'gamma').id)
  assert.equal(unselected.source.url, b.repo)
})

test('inline update alias in a repository scan preserves a previous custom binding and avoids new candidates', async (t) => {
  const f = fixture(t)
  const external = new Set()
  const m = new Manager(f.dir, async () => external)
  const current = await installFrom(m, f.repo, ['skills/a'])
  const { revision } = await m.run('rename', {
    id: current.items[0].id,
    name: 'alpha',
    alias: 'tools',
    revision: current.revision,
  })
  f.write('skills/a/SKILL.md', f.skill('alpha') + ' v2')
  f.write('dup/SKILL.md', f.skill('tools-2'))
  const commit = f.commit()
  external.add('tools')
  let scan = await m.run('scan', { url: f.repo })
  const updated = () => scan.items.find((i) => i.path === 'skills/a')
  assert.equal(updated().status, 'conflict')
  assert.equal(updated().suggestion, 'tools-3')
  await assert.rejects(editUpdate(m, scan, 'beta', 'invalid-target'))
  await assert.rejects(editUpdate(m, scan, 'tools', 'tools-2'), /占用/)
  const original = scan.token
  scan = await editUpdate(m, scan, 'tools', '/tools-v2')
  assert.equal(updated().updateFrom, 'tools')
  assert.equal(updated().name, 'tools-v2')
  assert.equal(updated().status, 'update')
  await assert.rejects(m.run('install', { token: original, revision, paths: ['skills/a'] }), /过期/)
  await assert.rejects(
    m.run('setScanAlias', {
      token: scan.token,
      revision,
      name: 'beta',
      path: 'skills/b',
      alias: 'tools-v2',
    }),
    /占用/,
  )
  const result = await m.run('install', { token: scan.token, revision, paths: ['skills/a', 'skills/b'] })
  assert.deepEqual(
    result.items.map((i) => i.name),
    ['beta', 'tools-v2'],
  )
  assert.equal(result.items[1].commit, commit)
  assert.equal(result.items[1].originalName, 'alpha')
  assert.equal(result.items[1].defaultName, 'alpha')
  f.write('skills/a/refs/help.txt', 'next')
  f.commit()
  const next = await checkUpdates(new Manager(f.dir, async () => external))
  assert.equal(next.items.find((i) => i.name === 'tools-v2').status, 'update')
})

test('inline update aliases can be edited, reverted or discarded without extending the preview lifetime', async (t) => {
  const f = fixture(t)
  const external = new Set()
  const m = new Manager(f.dir, async () => external)
  t.after(() => m.dispose())
  const { revision } = await installPair(m, f.repo)
  const before = m.load()
  f.write('skills/a/refs/help.txt', 'next')
  f.commit()
  external.add('alpha')
  const first = await checkUpdates(m)
  const second = await checkUpdates(m)
  const until = m.lookup(first.token).until
  await assert.rejects(editUpdate(m, first, 'beta', 'not-an-upgrade'))
  await assert.rejects(editUpdate(m, first, 'alpha', 'BAD!'), /小写/)
  let scan = await editUpdate(m, first, 'alpha', 'one')
  scan = await editUpdate(m, scan, 'one', 'two')
  assert.equal(m.lookup(scan.token).until, until)
  assert.equal(scan.items.find((i) => i.name === 'two').updateFrom, 'alpha')
  scan = await editUpdate(m, scan, 'two', null)
  const reverted = scan.items.find((i) => i.name === 'alpha')
  assert.equal(reverted.status, 'conflict')
  assert.equal(reverted.suggestion, 'alpha-2')
  scan = await editUpdate(m, scan, 'alpha', 'discard-me')
  await m.run('discard', { token: scan.token })
  await assert.rejects(m.run('update', { token: scan.token, revision, names: ['discard-me'] }), /过期/)
  const pending = await m.run('recheck', { token: second.token })
  assert.equal(pending.items.find((i) => i.name === 'alpha').status, 'conflict')
  m.lookup(second.token).until = Date.now() - 1
  await assert.rejects(editUpdate(m, second, 'alpha', 'expired'), /过期/)
  assert.deepEqual(m.load(), before)
})

test('inline update alias blocked during staging rolls back the whole batch and can be repaired in place', async (t) => {
  const f = fixture(t)
  f.write(featureFile, JSON.stringify(featureSpec))
  f.commit()
  const external = new Set()
  const m = new Manager(f.dir, async () => external)
  const { revision, items } = await installPair(m, f.repo)
  const { id, name } = items[0]
  await m.run('setFeature', { revision, id, name, key: 'notes', previous: 'off', value: 'on' })
  const before = m.load()
  for (const k of ['a', 'b']) f.write('skills/' + k + '/v2.md', 'next')
  const expected = f.commit()
  external.add('alpha')
  const scan = await checkUpdates(m)
  const edit = await editUpdate(m, scan, 'alpha', 'new-alpha')
  rmSync(f.repo, { recursive: true })
  const snapshots = join(f.dir, 'snapshots')
  m.external = async () => {
    if (readdirSync(snapshots).length > items.length && !external.has('new-alpha')) {
      external.add('new-alpha')
      m.registryVersion++
    }
    return external
  }
  const rpc = endpoint(m, () => true, new AbortController().signal)
  const failed = await rpc(
    'update',
    { revision, token: edit.token, names: ['beta', 'new-alpha'] },
    new AbortController().signal,
    { principal: { kind: 'owner' } },
  )
  assert.equal(failed.ok, false)
  const { conflict, suggestion, occupants } = failed.error.details
  assert.match(failed.error.message, /直接换用新标识/)
  assert.equal(conflict, 'new-alpha')
  assert.equal(suggestion, 'new-alpha-2')
  assert.ok(occupants.length)
  assert.deepEqual(m.load(), before)
  assert.deepEqual(readdirSync(snapshots).sort(), items.map((i) => i.id).sort())
  assert.deepEqual(readdirSync(join(f.dir, 'preferences')), [id])
  const repaired = await editUpdate(m, edit, conflict, suggestion)
  const result = await m.run('update', { revision, token: repaired.token, names: ['beta', suggestion] })
  assert.deepEqual(
    result.items.map((i) => i.name),
    ['beta', suggestion],
  )
  assert.ok(result.items.every((i) => i.commit === expected))
  assert.equal(result.items[1].features[0].value, 'on')
})

test('inline update alias rejects a missing catalog, changed upstream identity or stale installation', async (t) => {
  const f = fixture(t)
  const m = new Manager(f.dir)
  const { revision } = await installPair(m, f.repo)
  const before = m.load()
  f.write('skills/a/refs/help.txt', 'next')
  f.write('skills/b/SKILL.md', f.skill('different'))
  f.commit()
  const external = new Set(['alpha', 'different'])
  m.external = async () => external
  const scan = await m.run('scan', { url: f.repo })
  await assert.rejects(editUpdate(m, scan, 'different', 'not-an-upgrade'))
  const batch = await checkUpdates(m)
  m.external = async () => null
  await assert.rejects(editUpdate(m, batch, 'alpha', 'other'), /目录/)
  assert.deepEqual(m.load(), before)
  m.external = async () => external
  const edited = await editUpdate(m, batch, 'alpha', 'other')
  const peer = new Manager(f.dir)
  await peer.run('toggle', { revision, name: 'alpha', enabled: false })
  await assert.rejects(m.run('update', { revision, token: edited.token, names: ['other'] }), /刷新|过期/)
  const state = m.load()
  assert.deepEqual(
    state.items.map((i) => i.name),
    ['alpha', 'beta'],
  )
  assert.equal(state.items[0].enabled, false)
})

test('an update preview expiring during the final catalog check cannot commit a rename', async (t) => {
  const f = fixture(t)
  const m = new Manager(f.dir)
  const { revision } = await installPair(m, f.repo)
  const before = m.load()
  f.write('skills/a/refs/help.txt', 'next')
  f.commit()
  m.external = async () => new Set(['alpha'])
  const scan = await checkUpdates(m)
  const edited = await editUpdate(m, scan, 'alpha', 'changed')
  let reads = 0
  m.external = async () => {
    if (++reads === 2) m.lookup(edited.token).until = Date.now() - 1
    return new Set(['alpha'])
  }
  await assert.rejects(m.run('update', { revision, token: edited.token, names: ['changed'] }), /过期/)
  assert.deepEqual(m.load(), before)
  assert.deepEqual(readdirSync(join(f.dir, 'snapshots')).sort(), before.items.map((i) => i.id).sort())
})

test('bulk suggestions share one fresh catalog and reserve truncated names across repositories', async (t) => {
  const a = fixture(t),
    b = fixture(t)
  // Both names need the same 62-character stem when a suffix is appended.
  const stem = 's'.repeat(62)
  const left = stem + 'a',
    right = stem + 'b'
  a.write('skills/a/SKILL.md', a.skill(left))
  a.write('skills/b/SKILL.md', a.skill(stem + '-2'))
  b.write('skills/a/SKILL.md', b.skill(right))
  a.commit()
  b.commit()
  const m = new Manager(a.dir)
  await installPair(m, a.repo)
  const second = await installFrom(m, b.repo, ['skills/a', 'skills/b'])
  const { revision } = await m.run('toggle', { revision: second.revision, name: stem + '-2', enabled: false })
  const before = m.load()
  for (const f of [a, b]) f.write('skills/a/refs/help.txt', 'next')
  b.write('skills/b/v2.md', 'next')
  const commits = [a.commit(), b.commit()]
  const external = new Set([left, right, 'beta'])
  m.external = async () => external
  const scan = await editUpdate(m, await checkUpdates(m), 'beta', stem + '-3')
  const { token } = scan
  const until = m.lookup(token).until
  const targets = scan.items.filter((i) => i.suggestion).map((i) => i.updateFrom)
  assert.deepEqual(new Set(targets), new Set([left, right]))
  external.add(stem + '-4')
  let reads = 0
  m.external = async () => {
    reads++
    return external
  }
  m.fetchSource = async () => assert.fail('must reuse the checked files')
  const result = await m.run('applyUpdateSuggestions', { revision, token, targets })
  assert.equal(reads, 1)
  assert.notEqual(result.token, token)
  assert.equal(m.lookup(result.token).until, until)
  await assert.rejects(m.run('recheck', { token }), /过期/)
  const rows = [left, right].map((name) => result.items.find((i) => i.updateFrom === name))
  const names = rows.map((i) => i.name)
  assert.deepEqual(names.slice().sort(), [stem + '-5', stem + '-6'])
  assert.ok(rows.every((i) => i.path === 'skills/a' && i.status === 'update' && !i.occupants))
  assert.equal(result.items.find((i) => i.updateFrom === 'beta').name, stem + '-3')
  assert.deepEqual(m.load(), before)
  const save = () => m.run('update', { revision, token: result.token, names })
  external.add(names[1])
  await assert.rejects(save(), /冲突/)
  assert.deepEqual(m.load(), before)
  external.delete(names[1])
  const { items } = await save()
  assert.deepEqual(
    names.map((name) => items.find((i) => i.name === name).commit),
    commits,
  )
  for (const old of before.items.filter((i) => !targets.includes(i.name)))
    assert.equal(items.find((i) => i.name === old.name).id, old.id)
})

test('bulk history restores each repository at identical paths and rechecks occupied aliases on redo', async (t) => {
  const a = fixture(t),
    b = fixture(t)
  b.write('skills/a/SKILL.md', b.skill('gamma'))
  b.commit()
  const taken = new Set()
  const m = new Manager(a.dir, async () => taken)
  for (const f of [a, b]) {
    await installFrom(m, f.repo, ['skills/a'])
    f.write('skills/a/refs/help.txt', 'updated')
    f.commit()
  }
  const before = m.load()
  const { revision } = before
  const manual = await editUpdate(m, await checkUpdates(m), 'alpha', 'custom')
  taken.add('custom')
  taken.add('gamma')
  const scan = await m.run('recheck', { token: manual.token })
  m.fetchSource = async () => assert.fail('must reuse the checked files')
  const edited = await m.run('applyUpdateSuggestions', {
    token: scan.token,
    revision,
    targets: ['alpha', 'gamma'],
    rememberUndo: true,
  })
  assert.equal(edited.canUndo, true)
  assert.deepEqual(
    edited.items.map((i) => i.name),
    ['custom-2', 'gamma-2'],
  )
  const restored = await m.run('undoSuggestions', { token: edited.token, revision })
  assert.equal(restored.canUndo, false)
  assert.equal(restored.canRedo, true)
  assert.deepEqual(restored.items, scan.items)
  taken.add('custom-2')
  const replay = await m.run('redoSuggestions', { token: restored.token, revision })
  assert.equal(replay.items[0].name, 'custom-2')
  assert.equal(replay.items[0].status, 'conflict')
  assert.deepEqual(replay.items[1], edited.items[1])
  await assert.rejects(m.run('update', { token: replay.token, revision, names: ['custom-2'] }), /冲突/)
  assert.deepEqual(m.load(), before)
  taken.clear()
  const reverted = await m.run('undoSuggestions', { token: replay.token, revision })
  const saved = await m.run('update', { token: reverted.token, revision, names: ['custom'] })
  assert.equal(saved.items.find((i) => i.name === 'custom').source.url, a.repo)
  assert.equal(saved.items.find((i) => i.name === 'gamma').id, before.items[1].id)
})

test('a mixed scan can undo both groups, redo each in order and commit the pinned results', async (t) => {
  const f = fixture(t)
  const m = new Manager(f.dir)
  const { revision } = await installPair(m, f.repo)
  for (const k of ['a', 'b']) f.write('skills/' + k + '/next.md', 'v2')
  f.write('skills/c/SKILL.md', f.skill('gamma'))
  f.write('skills/d/SKILL.md', f.skill('gamma'))
  f.commit()
  const targets = ['alpha', 'beta']
  m.external = async () => new Set(targets)
  const scan = await m.run('scan', { url: f.repo })
  const before = m.load()
  m.fetchSource = async () => assert.fail('history must not rescan')
  const bulk = { revision, rememberUndo: true }
  const paths = ['skills/c', 'skills/d']
  const installs = await m.run('applyScanSuggestions', { ...bulk, token: scan.token, paths })
  const updates = await m.run('applyUpdateSuggestions', { ...bulk, token: installs.token, targets })
  assert.equal(installs.canUndo, true)
  assert.equal(updates.canUndo, true)
  assert.ok(updates.items.every((i) => i.status === 'new' || i.status === 'update'))
  let current = await m.run('recheck', { token: updates.token })
  assert.deepEqual([current.undoCount, current.redoCount], [2, 0])
  for (const [action, expected, undoCount, redoCount] of [
    ['undoSuggestions', installs, 1, 1],
    ['undoSuggestions', scan, 0, 2],
    ['redoSuggestions', installs, 1, 1],
    ['redoSuggestions', updates, 2, 0],
  ]) {
    const { token } = current
    current = await m.run(action, { token, revision })
    await assert.rejects(m.run('recheck', { token }), /过期/)
    assert.deepEqual(current.items, expected.items)
    assert.deepEqual([current.undoCount, current.redoCount], [undoCount, redoCount])
    assert.equal(current.canUndo, undoCount > 0)
    assert.equal(current.canRedo, redoCount > 0)
    assert.deepEqual(m.load(), before)
  }
  await assert.rejects(m.run('redoSuggestions', { token: current.token, revision }))
  const saved = await m.run('install', {
    token: current.token,
    revision,
    paths: current.items.map((i) => i.path),
  })
  assert.deepEqual(
    saved.items.map((i) => i.name),
    ['alpha-2', 'beta-2', 'gamma', 'gamma-2'],
  )
  assert.ok(saved.items.every((i) => i.commit === scan.commit))
  await assert.rejects(m.run('undoSuggestions', { token: current.token, revision: saved.revision }), /过期/)
})

test('bulk suggestions in a scan reject invalid targets atomically and skip unrelated rows', async (t) => {
  const f = fixture(t)
  f.write('skills/c/SKILL.md', f.skill('gamma'))
  f.commit()
  const m = new Manager(f.dir)
  const { revision } = await installFrom(m, f.repo, ['skills/a', 'skills/b', 'skills/c'])
  const before = m.load()
  for (const k of ['a', 'b']) f.write('skills/' + k + '/next.md', 'v2')
  f.write('skills/c/SKILL.md', f.skill('changed'))
  f.write('other/SKILL.md', f.skill('alpha-2'))
  f.commit()
  const external = new Set(['alpha', 'beta', 'changed'])
  m.external = async () => external
  const scan = await m.run('scan', { url: f.repo })
  const { token } = await editUpdate(m, scan, 'beta', 'custom')
  external.add('custom')
  const { items } = await m.run('recheck', { token })
  const apply = (targets) => m.run('applyUpdateSuggestions', { token, revision, targets })
  for (const targets of [
    [],
    ['alpha', 'alpha'],
    ['alpha', 'custom'],
    ['alpha', 'gamma'],
    ['alpha', 'changed'],
    ['alpha', 'alpha-2'],
  ])
    await assert.rejects(apply(targets))
  m.external = async () => null
  await assert.rejects(apply(['alpha', 'beta']), /目录/)
  m.external = async () => external
  assert.deepEqual((await m.run('recheck', { token })).items, items)
  const edited = await apply(['alpha', 'beta'])
  const row = (path) => edited.items.find((i) => i.path === path)
  assert.equal(row('skills/a').name, 'alpha-3')
  assert.equal(row('skills/b').name, 'custom-2')
  assert.equal(row('skills/b').updateFrom, 'beta')
  assert.equal(row('skills/c').status, 'conflict')
  assert.equal(row('other').status, 'new')
  assert.deepEqual(m.load(), before)
  await assert.rejects(m.run('install', { revision, token, paths: ['skills/a'] }), /过期/)
  const result = await m.run('install', { revision, token: edited.token, paths: ['skills/a', 'skills/b'] })
  assert.deepEqual(
    result.items.map((i) => i.name),
    ['alpha-3', 'custom-2', 'gamma'],
  )
})

test('bulk suggestions retain a now-unblocked project link and only rename remaining conflicts', async (t) => {
  const f = await projectHost(t)
  const initial = await f.call('scan', { url: f.repo })
  const { revision } = await f.call('install', {
    token: initial.token,
    revision: 'initial',
    paths: ['skills/a', 'skills/b'],
  })
  for (const k of ['a', 'b']) f.write('skills/' + k + '/next.md', 'v2')
  f.commit()
  const scope = f.project()
  f.project(fixture(t).repo, scope)
  const snapshot = f.ctx.skills.snapshot
  f.ctx.skills.snapshot = async (opts) =>
    opts.scope ? snapshot(opts) : { complete: true, skills: [{ name: 'beta', provider: 'other' }] }
  const { token, items } = await f.call('updates', { revision })
  assert.ok(items.every((i) => i.status === 'conflict'))
  rmSync(scope.candidates.pop().resourceBase.path)
  const response = await f.rpc('applyUpdateSuggestions', { revision, token, targets: ['alpha', 'beta'] })
  assert.equal(response.ok, true, response.error?.message)
  const updated = response.value
  assert.deepEqual(
    updated.items.map((i) => i.name),
    ['alpha', 'beta-2'],
  )
  assert.equal(updated.items[0].projectLink, true)
  assert.ok(updated.items.every((i) => i.status === 'update'))
})

test('both save checks report every late conflict for one bulk retry without fetching', async (t) => {
  const f = fixture(t)
  const m = new Manager(f.dir)
  const { revision, items } = await installPair(m, f.repo)
  const before = m.load()
  for (const k of ['a', 'b']) f.write('skills/' + k + '/v2.md', 'next')
  const commit = f.commit()
  const { token } = await checkUpdates(m)
  m.fetchSource = async () => assert.fail('unexpected fetch')
  const signal = new AbortController().signal
  const rpc = endpoint(m, () => true, signal)
  const names = ['alpha', 'beta']
  const taken = new Set([...names, 'beta-2'])
  for (const blockAt of [1, 2]) {
    let reads = 0
    m.external = async () => (++reads >= blockAt ? taken : new Set())
    const result = await rpc('update', { revision, token, names }, signal, { principal: { kind: 'owner' } })
    assert.equal(result.ok, false)
    const { conflict, conflicts } = result.error.details
    assert.equal(conflict, 'alpha')
    assert.deepEqual(
      conflicts?.map((i) => i.conflict),
      names,
    )
    assert.deepEqual(
      conflicts.map((i) => i.suggestion),
      ['alpha-2', 'beta-3'],
    )
    assert.ok(conflicts.every((i) => i.occupants.length))
    assert.deepEqual(m.load(), before)
    assert.deepEqual(readdirSync(join(f.dir, 'snapshots')).sort(), items.map((i) => i.id).sort())
  }
  const next = await m.run('applyUpdateSuggestions', { token, revision, targets: names })
  const updated = await m.run('update', { revision, token: next.token, names: ['alpha-2', 'beta-3'] })
  assert.ok(updated.items.every((i) => i.commit === commit))
})

test('install suggestions keep active and inactive snapshots and bind new aliases through updates', async (t) => {
  const old = fixture(t),
    f = fixture(t)
  const m = new Manager(old.dir)
  const installed = await installPair(m, old.repo)
  const { revision } = await m.run('toggle', { name: 'beta', enabled: false, revision: installed.revision })
  const before = m.load()
  f.write('skills/a/SKILL.md', f.skill('alpha') + ' other')
  f.write('reserve/SKILL.md', f.skill('alpha-2'))
  const pinned = f.commit()
  const paths = ['skills/a', 'skills/b']
  const { items, token } = await m.run('scan', { url: f.repo })
  assert.deepEqual(
    items.filter((i) => i.canRename && i.status === 'conflict').map((i) => i.suggestion),
    ['alpha-3', 'beta-2'],
  )
  const until = m.lookup(token).until
  f.write('skills/a/SKILL.md', f.skill('alpha') + ' latest')
  const latest = f.commit()
  let reads = 0
  m.external = async () => {
    reads++
    return new Set(['alpha-3'])
  }
  const next = await m.run('applyScanSuggestions', { token, revision, paths })
  assert.equal(reads, 1)
  assert.equal(m.lookup(next.token).until, until)
  assert.deepEqual(m.load(), before)
  await assert.rejects(m.run('install', { token, revision, paths }), /过期/)
  const saved = await m.run('install', { token: next.token, revision, paths })
  assert.equal(saved.items.length, 4)
  for (const i of before.items) {
    assert.deepEqual(
      m.load().items.find((row) => row.id === i.id),
      i,
    )
    assert.equal(await m.run('preview', { name: i.name }), old.skill(i.name))
  }
  for (const [alias, name] of [
    ['alpha-4', 'alpha'],
    ['beta-2', 'beta'],
  ]) {
    const row = saved.items.find((i) => i.name === alias)
    assert.equal(row.commit, pinned)
    assert.equal(row.originalName, name)
    assert.equal(row.defaultName, name)
    assert.equal(row.enabled, true)
  }
  const restarted = new Manager(old.dir)
  assert.equal(await restarted.run('preview', { name: 'alpha-4' }), f.skill('alpha') + ' other')
  const update = await checkUpdates(restarted)
  const result = await restarted.run('update', {
    token: update.token,
    revision: saved.revision,
    names: ['alpha-4'],
  })
  assert.equal(result.items.find((i) => i.name === 'alpha-4').commit, latest)
  assert.equal(await restarted.run('preview', { name: 'alpha' }), old.skill('alpha'))
})

test('install suggestions reserve a duplicate group for its selected path or the first path', async (t) => {
  const f = fixture(t)
  f.write('skills/c/SKILL.md', f.skill('alpha'))
  f.write('skills/d/SKILL.md', f.skill('alpha'))
  f.write('skills/e/SKILL.md', f.skill('alpha-2'))
  f.commit()
  const m = new Manager(f.dir)
  const revision = m.state.revision
  const paths = ['skills/d', 'skills/c', 'skills/a']
  for (const chosen of [[], ['skills/d']]) {
    const { token } = await m.run('scan', { url: f.repo })
    const next = await m.run('applyScanSuggestions', { token, revision, paths, chosen })
    const names = new Map(next.items.map((i) => [i.path, i.name]))
    assert.equal(names.get(chosen[0] ?? 'skills/a'), 'alpha')
    assert.deepEqual(paths.map((p) => names.get(p)).sort(), ['alpha', 'alpha-3', 'alpha-4'])
    assert.equal(names.get('skills/b'), 'beta')
    assert.equal(names.get('skills/e'), 'alpha-2')
    if (chosen.length) {
      const result = await m.run('install', { token: next.token, revision, paths })
      assert.equal(result.items.length, 3)
      assert.equal(result.items.find((i) => i.name === 'alpha').path, chosen[0])
    }
  }
})

test('bulk history handles unavailable catalogs, stale tokens and the original deadline', async (t) => {
  const f = fixture(t)
  f.write('skills/c/SKILL.md', f.skill('alpha'))
  f.commit()
  const m = new Manager(f.dir)
  const { revision } = m.state
  const scan = await m.run('scan', { url: f.repo })
  const until = m.lookup(scan.token).until
  const paths = ['skills/a', 'skills/c']
  const { token, items } = await m.run('applyScanSuggestions', {
    token: scan.token,
    revision,
    paths,
    chosen: ['skills/c'],
    rememberUndo: true,
  })
  const undo = (token) => m.run('undoSuggestions', { token, revision })
  assert.equal(items.find((i) => i.path === 'skills/a').name, 'alpha-2')
  await assert.rejects(undo(scan.token), /过期/)
  await assert.rejects(m.run('undoSuggestions', { token, revision: 'stale' }), /刷新/)
  m.external = async () => null
  await assert.rejects(undo(token), /目录/)
  m.external = async () => new Set(['beta'])
  assert.equal((await m.run('recheck', { token })).canUndo, true)
  const restored = await undo(token)
  assert.equal(m.lookup(restored.token).until, until)
  assert.deepEqual(
    restored.items.filter((i) => i.name === 'alpha'),
    scan.items.filter((i) => i.name === 'alpha'),
  )
  assert.equal(restored.items.find((i) => i.name === 'beta').status, 'conflict')
  assert.deepEqual(m.load().items, [])
  await assert.rejects(undo(token), /过期/)
  assert.equal(restored.canUndo, false)
  const redo = () => m.run('redoSuggestions', { token: restored.token, revision })
  m.external = async () => null
  await assert.rejects(redo(), /目录/)
  m.external = async () => new Set()
  assert.equal((await m.run('recheck', { token: restored.token })).canRedo, true)
  const replay = await redo()
  assert.equal(m.lookup(replay.token).until, until)
  assert.deepEqual(replay.items, items)
  await assert.rejects(redo(), /过期/)
})

test('selection-only changes can be replayed, new recommendations branch and single edits clear both directions', async (t) => {
  const f = fixture(t)
  const taken = new Set(['alpha', 'beta'])
  const m = new Manager(f.dir, async () => taken)
  const { revision } = m.state
  const scan = await m.run('scan', { url: f.repo })
  const paths = ['skills/a', 'skills/b']
  const apply = (token) => m.run('applyScanSuggestions', { token, revision, paths, rememberUndo: true })
  taken.clear()
  const released = await apply(scan.token)
  assert.equal(released.canUndo, true)
  const restored = await m.run('undoSuggestions', { token: released.token, revision })
  assert.deepEqual(restored.items, released.items)
  assert.equal(restored.canUndo, false)
  const replay = await m.run('redoSuggestions', { token: restored.token, revision })
  assert.deepEqual(replay.items, released.items)
  taken.add('alpha')
  const edited = await apply(replay.token)
  const previous = await m.run('undoSuggestions', { token: edited.token, revision })
  taken.add('alpha-2')
  const branch = await apply(previous.token)
  assert.equal(branch.items[0].name, 'alpha-3')
  assert.equal(branch.canRedo, false)
  await assert.rejects(m.run('redoSuggestions', { token: branch.token, revision }))
  const middle = await m.run('undoSuggestions', { token: branch.token, revision })
  const edit = (alias) =>
    m.run('setScanAlias', {
      token: middle.token,
      revision,
      path: 'skills/b',
      name: 'beta',
      alias,
    })
  await assert.rejects(edit('alpha'))
  const unchanged = await m.run('recheck', { token: middle.token })
  assert.deepEqual([unchanged.undoCount, unchanged.redoCount], [1, 1])
  const manual = await edit('custom')
  assert.equal(manual.canUndo, false)
  assert.equal(manual.canRedo, false)
  await assert.rejects(m.run('undoSuggestions', { token: manual.token, revision }))
  await assert.rejects(m.run('redoSuggestions', { token: manual.token, revision }))
})

test('bulk history retains the latest 20 steps, even for repeated edits to one path', async (t) => {
  const f = fixture(t)
  const taken = new Set()
  const m = new Manager(f.dir, async () => taken)
  const { revision } = m.state
  let current = await m.run('scan', { url: f.repo })
  const names = [current.items[0].name]
  for (let i = 0; i < 21; i++) {
    taken.add(current.items[0].name)
    current = await m.run('applyScanSuggestions', {
      token: current.token,
      revision,
      paths: ['skills/a'],
      rememberUndo: true,
    })
    names.push(current.items[0].name)
  }
  taken.clear()
  for (let i = 20; i > 0; i--) {
    current = await m.run('undoSuggestions', { token: current.token, revision })
    assert.equal(current.items[0].name, names[i])
  }
  assert.equal(current.canUndo, false)
  await assert.rejects(m.run('undoSuggestions', { token: current.token, revision }))
  for (const name of names.slice(2)) {
    current = await m.run('redoSuggestions', { token: current.token, revision })
    assert.equal(current.items[0].name, name)
  }
  assert.equal(current.canRedo, false)
  assert.equal(m.pending.size, 1)
})

test('install suggestions recover late collisions without a refetch and keep a released name', async (t) => {
  const f = fixture(t)
  const m = new Manager(f.dir)
  const { token } = await m.run('scan', { url: f.repo })
  m.fetchSource = async () => assert.fail('must reuse preview')
  const input = { token, revision: m.state.revision, paths: ['skills/a', 'skills/b'] }
  const external = new Set(['alpha', 'beta'])
  let reads = 0
  m.external = async () => (++reads === 1 ? new Set() : external)
  const signal = new AbortController().signal
  const rpc = endpoint(m, () => true, signal)
  const failed = await rpc('install', input, signal, { principal: { kind: 'owner' } })
  assert.equal(failed.ok, false)
  assert.deepEqual(
    failed.error.details.conflicts.map((i) => i.suggestion),
    ['alpha-2', 'beta-2'],
  )
  assert.deepEqual(m.load().items, [])
  assert.deepEqual(readdirSync(join(f.dir, 'snapshots')), [])
  external.delete('alpha')
  external.add('beta-2')
  const next = await m.run('applyScanSuggestions', input)
  const saved = await m.run('install', { ...input, token: next.token })
  assert.deepEqual(
    saved.items.map((i) => i.name),
    ['alpha', 'beta-3'],
  )
})

test('applying one recommendation respects the displayed suffix and clears pending redo', async (t) => {
  const f = fixture(t)
  f.write('skills/c/SKILL.md', f.skill('alpha'))
  f.commit()
  const m = new Manager(f.dir, async () => new Set(['alpha']))
  const scan = await m.run('scan', { url: f.repo })
  const target = scan.items.find((i) => i.path === 'skills/c')
  assert.equal(target.suggestion, 'alpha-3')
  const { revision } = m.state
  const all = await m.run('applyScanSuggestions', {
    revision,
    token: scan.token,
    paths: ['skills/a', 'skills/c'],
    rememberUndo: true,
  })
  const undone = await m.run('undoSuggestions', { token: all.token, revision })
  assert.equal(undone.canRedo, true)
  const edited = await m.run('applyScanSuggestions', {
    revision,
    token: undone.token,
    paths: [target.path],
  })
  assert.equal(edited.items.find((i) => i.path === target.path).name, target.suggestion)
  assert.equal(edited.items.find((i) => i.path === 'skills/a').name, 'alpha')
  assert.equal(edited.canUndo, false)
  assert.equal(edited.canRedo, false)
  await assert.rejects(m.run('undoSuggestions', { token: edited.token, revision }))
  await assert.rejects(m.run('redoSuggestions', { token: edited.token, revision }))
})

test('late occupation reserves suggestions in scan order even when only the last duplicate was submitted', async (t) => {
  const f = fixture(t)
  f.write('skills/c/SKILL.md', f.skill('alpha'))
  f.write('skills/d/SKILL.md', f.skill('alpha'))
  f.commit()
  const m = new Manager(f.dir)
  const { token } = await m.run('scan', { url: f.repo })
  const input = { token, revision: m.state.revision, paths: ['skills/d'] }
  m.external = async () => new Set(['alpha'])
  await assert.rejects(m.run('install', input), (e) => e.details?.suggestion === 'alpha-4')
  const next = await m.run('applyScanSuggestions', input)
  assert.deepEqual(
    next.items.filter((i) => i.name !== 'beta').map((i) => i.name),
    ['alpha', 'alpha', 'alpha-4'],
  )
  const saved = await m.run('install', { ...input, token: next.token })
  assert.deepEqual(
    saved.items.map((i) => i.path),
    input.paths,
  )
})

test('install suggestions reject invalid or installed paths and incomplete catalogs atomically', async (t) => {
  const f = fixture(t)
  const m = new Manager(f.dir)
  const { revision } = await installPair(m, f.repo)
  f.write('skills/a/next.md', 'update')
  f.write('skills/b/SKILL.md', f.skill('changed'))
  f.write('skills/c/SKILL.md', f.skill('gamma'))
  f.commit()
  const taken = new Set(['alpha', 'changed', 'gamma'])
  m.external = async () => taken
  const batch = await checkUpdates(m)
  const scan = await m.run('scan', { url: f.repo })
  const apply = (paths, token = scan.token) => m.run('applyScanSuggestions', { token, revision, paths })
  for (const path of ['skills/c', 'unknown', 'skills/a', 'skills/b']) {
    await assert.rejects(apply(['skills/c', path]))
  }
  await assert.rejects(apply(['skills/c'], batch.token))
  m.external = async () => null
  await assert.rejects(apply(['skills/c']), /目录/)
  m.external = async () => taken
  assert.deepEqual((await m.run('recheck', { token: scan.token })).items, scan.items)
  m.lookup(scan.token).until = Date.now() - 1
  await assert.rejects(apply(['skills/c']), /过期/)
})
