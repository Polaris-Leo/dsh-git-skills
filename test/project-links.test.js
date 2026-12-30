import '../scripts/isolated-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { occupiedNames, projectUpdate } from '../src/project-links.js'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'git project-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'checkout')
  const skill = join(root, 'skills/demo')
  const cwd = join(dir, 'project')
  const link = join(cwd, '.agents/skills/demo')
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
      { cwd: root },
    )
  mkdirSync(skill, { recursive: true })
  mkdirSync(join(cwd, '.agents/skills'), { recursive: true })
  symlinkSync(skill, link, 'dir')
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: demo\ndescription: fixture\n---\nV1')
  git('init', '-q', '-b', 'main')
  git('add', '.')
  const row = {
    id: 'previous',
    name: 'demo',
    path: 'skills/demo',
    source: { url: 'https://github.com/Example/Tools.git', ref: 'HEAD' },
  }
  const summary = {
    name: 'demo',
    provider: 'filesystem',
    source: 'project-agents',
    path: realpathSync(join(link, 'SKILL.md')),
    resourceBase: { kind: 'directory', path: link },
  }
  const scope = {}
  const views = [{ skills: [summary], options: { cwd, scope } }]
  const registry = {
    layers: { global: {}, chainLayers: () => [scope] },
    listLayerCandidates: async (layer) => ({
      cacheable: true,
      entries: layer === scope ? [{ candidate: summary, provider: { name: 'filesystem' } }] : [],
    }),
  }
  const read = async () => {
    const names = await occupiedNames(
      registry,
      views,
      { name: 'git-skills' },
      [row],
      new AbortController().signal,
    )
    assert(names.has('demo'))
    return names
  }
  const allowed = async () => projectUpdate(await read(), row, true)
  return { row, root, link, dir, skill, git, read, allowed, summary, registry }
}

test('project origin must be a real Git endpoint with an unambiguous origin, matching path and checked out ref', async (t) => {
  const { row, git, allowed, skill } = setup(t)
  git('remote', 'add', 'origin', 'git@github.com:example/tools.git')
  assert.equal(await allowed(), false)
  git('commit', '-qm', 'initial')
  writeFileSync(join(skill, 'notes.md'), 'local edit')
  assert.equal(await allowed(), true)
  row.source.ref = 'main'
  assert.equal(await allowed(), true)
  row.source.ref = 'missing'
  assert.equal(await allowed(), false)
  row.source.ref = 'HEAD'
  row.path = 'other/demo'
  assert.equal(await allowed(), false)
  row.path = 'skills/demo'
  for (const origin of [
    'https://github.com/fork/Tools.git',
    'Example/Tools',
    'github:example/tools',
    'https://github.com/Example/Tools/tree/main',
    'https://github.com/Example/Tools-fork.git',
  ]) {
    git('remote', 'set-url', 'origin', origin)
    assert.equal(await allowed(), false, origin)
  }
  git('remote', 'set-url', 'origin', 'ssh://git@github.com/Example/Tools')
  assert.equal(await allowed(), true)
  git('config', '--add', 'remote.origin.url', 'https://github.com/other/example.git')
  assert.equal(await allowed(), false)
})

test('no exceptions for unknown or remote providers, aliases, partial layers or missing host support', async (t) => {
  const { row, root, git, allowed, summary, registry } = setup(t)
  git('commit', '-qm', 'first')
  row.source.url = root
  assert.equal(await allowed(), true)
  row.originalName = 'different'
  assert.equal(await allowed(), false)
  delete row.originalName
  summary.resourceBase.host = 'elsewhere'
  assert.equal(await allowed(), false)
  delete summary.resourceBase.host
  summary.provider = 'third-party'
  assert.equal(await allowed(), false)
  summary.provider = 'filesystem'
  summary.source = 'user-agents'
  assert.equal(await allowed(), false)
  summary.source = 'project-agents'
  registry.listLayerCandidates = async () => ({ cacheable: false, entries: [] })
  assert.equal(await allowed(), false)
  delete registry.listLayerCandidates
  assert.equal(await allowed(), false)
})
test('only the verified snapshot ID and a still intact symlink are eligible at commit time', async (t) => {
  const { row, root, git, dir, link, read } = setup(t)
  git('commit', '-qm', 'first')
  row.source.url = root
  const names = await read()
  assert(projectUpdate(names, row))
  assert(!projectUpdate(names, { ...row, id: 'different' }))
  rmSync(link)
  symlinkSync(dir, link, 'dir')
  assert(!projectUpdate(names, row, true))
})
