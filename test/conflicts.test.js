import '../scripts/isolated-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gitOccupant, occupants } from '../src/conflicts.js'
import { occupiedNames } from '../src/project-links.js'

const project = (path, source = 'project-dsh') => ({
  name: 'demo',
  provider: 'filesystem',
  source,
  resourceBase: { kind: 'directory', path },
  path: '/private/target-directory/SKILL.md',
  locator: 'secret',
  description: 'secret',
})
const view = (cwd, ...skills) => ({ options: { cwd }, skills })
const read = async (...views) => {
  const names = await occupiedNames({}, views, { name: 'git-skills' }, [], new AbortController().signal)
  assert(names.has('demo'))
  return occupants('demo', names)
}
test('project entries stay relative, distinct across workspaces, and deduplicated across sessions', async () => {
  const scope = (dir) => view(dir + '/工具 箱/nested', project(dir + '/工具 箱/.dsh/skills/Alias_工具'))
  const sources = await read(
    scope('/private/a'),
    scope('/private/b'),
    scope('/private/a'),
    scope('/private/b'),
    view(
      'C:\\Users\\private\\work\\src',
      project('C:\\Users\\private\\work\\.agents\\skills\\Tool Kit', 'project-agents'),
    ),
  )
  assert.deepEqual(sources, [
    { kind: 'project', label: '工作区 · 工具 箱', location: '.dsh/skills/Alias_工具' },
    { kind: 'project', label: '工作区 · 工具 箱（2）', location: '.dsh/skills/Alias_工具' },
    { kind: 'project', label: '工作区 · work', location: '.agents/skills/Tool Kit' },
  ])
})
test('flat Markdown entries require a local direct child, user roots can be customized', async () => {
  const flat = project('/private/work/.dsh/skills')
  const sources = await read(
    view(
      '/private/work',
      { ...flat, path: flat.resourceBase.path + '/entry.md' },
      flat,
      project('/private/user/.agents/skills/beta', 'user-agents'),
      project('/private/custom/secret', 'user-dsh'),
    ),
  )
  assert.deepEqual(sources, [
    { kind: 'project', label: '工作区 · work', location: '.dsh/skills/entry.md' },
    { kind: 'project', label: '工作区 · work', location: '.dsh/skills' },
    { kind: 'user', label: '用户技能目录', location: '.agents/skills/beta' },
    { kind: 'user', label: '用户技能目录' },
  ])
})
test('providers cannot disclose private metadata or an unrelated directory via diagnostics', async () => {
  const remote = project('/private/work/.dsh/skills/secret')
  remote.resourceBase.host = 'secret'
  const opaque = { ...remote, resourceBase: { kind: 'url', url: 'https://secret.example' } }
  const sources = await read(
    view(
      '/private/work',
      remote,
      opaque,
      project('/other/secret/.dsh/skills/secret'),
      project('/private/work/.dsh/skills/../secret'),
      ...['@vendor/ghp_secret', 'https://secret:token@host', 'abc\u202esecret', 'sk-secret', undefined].map(
        (provider) => ({ name: 'demo', provider }),
      ),
      { ...remote, provider: 'dsh-office', source: 'bundled' },
      { ...remote, provider: '@org/tools' },
      { ...remote, provider: 'local-skills' },
      { ...remote, source: 'custom' },
      {
        ...remote,
        get source() {
          throw new Error('secret')
        },
      },
    ),
  )
  assert.deepEqual(
    sources.map((s) => s.kind),
    ['project', 'unknown', 'builtin', 'provider', 'local', 'filesystem'],
  )
  assert.doesNotMatch(JSON.stringify(sources), /secret|private|target-directory|https|token|locator|ghp_/i)
  assert.deepEqual(
    occupants('demo', new Set(['demo'])).map((s) => s.kind),
    ['unknown'],
  )
})
test('Git occupants show a repository, ref and directory without a login, local parent or credentials', () => {
  const info = (url) =>
    gitOccupant({ source: { url, ref: 'feature/new' }, path: 'tools/demo', enabled: true }).location
  assert.equal(info('git@github.com:org/tools.git'), 'github.com/org/tools.git · feature/new · tools/demo')
  assert.equal(
    info('ssh://user@git.example:1234/org/tools'),
    'git.example:1234/org/tools · feature/new · tools/demo',
  )
  assert.equal(info('C:\\Users\\private\\tools'), 'tools · feature/new · tools/demo')
  for (const url of [
    'https://secret@host/org/repo',
    'https://example.com/prefix-ghp_secret/repo',
    'https://ghp_secret.invalid/tools',
    'https://example.com/foo?secret=key',
    '/private/secret/\u202esecret',
  ])
    assert.doesNotMatch(info(url), /secret|private/)
})
test('many sources are bounded without losing the reserved name', async () => {
  const sources = await read(
    view(undefined, ...Array.from({ length: 24 }, (_, i) => ({ name: 'demo', provider: 'plugin-' + i }))),
  )
  assert.equal(sources.length, 9)
  assert.equal(sources.at(-1).kind, 'more')
})
