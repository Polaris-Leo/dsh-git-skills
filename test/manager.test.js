import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Manager, endpoint } from '../src/manager.js'
import { sourceOf } from '../src/git.js'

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
    '\ndescription: >-\n  test description\ndisable-model-invocation: true\n---\nInstructions'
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
  assert.equal((await m.provider.get(candidate)).content, 'Instructions')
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
  const result = await m.run('scan', { url: repo })
  assert.deepEqual(
    result.items.map((i) => i.name),
    ['beta'],
  )
  assert.equal(result.warnings.length, 5)
  assert.match(await m.run('preview', { token: result.token, path: 'skills/b' }), /Instructions/)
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
  await assert.rejects(select(old.token), /过期/)
  const peer = new Manager(dir)
  await select(current.token)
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

test('only committed changes invalidate both host and existing session catalogs', async (t) => {
  const { apply } = await import('../src/index.js')
  const { repo, dir } = fixture(t)
  const events = []
  const lifetime = new AbortController()
  let request
  const ctx = {
    profileContext: { dir },
    skills: {
      list: async () => [],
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
  const call = async (action, input = {}) =>
    (await request(action, input, lifetime.signal, { principal: { kind: 'owner' } })).value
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
  lifetime.abort()
})
