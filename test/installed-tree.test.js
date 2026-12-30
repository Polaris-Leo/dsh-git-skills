import '../scripts/isolated-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installedTree, filterTree, expanded, readLayout, writeLayout } from '../src/installed-tree.js'

const source = { url: 'https://example.com/demo.git', ref: 'HEAD', subdir: '' }
const item = (name, path, enabled = true, from = source) => ({ name, path, enabled, source: from })
const skills = [
  item('root', '.'),
  item('intro', 'guide'),
  item('query', 'packs/data/sql/query'),
  item('join', 'packs/data/sql/join', false),
  item('data', 'packs/data'),
  item('deploy', 'packs/web/deploy'),
  item('parse', 'packs/data/json/parse'),
]
const names = (node) => node.items.map((i) => i.name)
const paths = (node) => node.children.map((n) => n.path)

test('repository and nested collection counts include own skills and descendants exactly once', () => {
  const [repo] = installedTree(skills)
  assert.deepEqual(names(repo), ['root', 'intro'])
  assert.deepEqual([repo.total, repo.enabled], [7, 6])
  assert.deepEqual(paths(repo), ['packs'])
  const packs = repo.children[0]
  assert.deepEqual(paths(packs), ['packs/data', 'packs/web'])
  const [data, web] = packs.children
  assert.deepEqual(names(data), ['data'])
  assert.deepEqual([data.total, data.enabled], [4, 3])
  assert.deepEqual(paths(data), ['packs/data/json', 'packs/data/sql'])
  assert.deepEqual(names(data.children[1]), ['query', 'join'])
  assert.deepEqual(names(web), ['deploy'])
  assert.deepEqual(paths(web), [])
})

test('a configured subdirectory is a root, with distinct identities for refs and subtrees', () => {
  const from = { ...source, subdir: 'packs' }
  const other = { ...from, ref: 'main' }
  const tree = installedTree([
    item('pack', 'packs', true, from),
    item('test', 'packs/dev/api/test', true, from),
    item('alt', 'packs/dev/api/other', true, other),
    item('root', 'packs/dev/api/next'),
  ])
  assert.equal(tree.length, 3)
  assert.equal(new Set(tree.map((t) => t.key)).size, 3)
  assert.deepEqual(names(tree[0]), ['pack'])
  assert.deepEqual(paths(tree[0]), ['dev'])
  assert.deepEqual(paths(tree[0].children[0]), ['dev/api'])
  assert.deepEqual(names(tree[1]), ['alt'])
  assert.deepEqual(names(tree[2]), ['root'])
})

test('search preserves ancestors, excludes unrelated siblings and never changes saved expansion', () => {
  const roots = installedTree(skills)
  const [repo] = filterTree(roots, new Set(['join']))
  assert.deepEqual([repo.total, repo.enabled], [1, 0])
  const data = repo.children[0].children[0]
  assert.deepEqual(paths(data), ['packs/data/sql'])
  assert.deepEqual(names(data.children[0]), ['join'])
  assert.equal(roots[0].total, 7)
  const folds = new Map([
    ['', false],
    ['packs/data', false],
  ])
  assert.equal(expanded(repo, folds), false)
  assert.equal(expanded(data, folds), false)
  assert.equal(expanded(data, new Map(), true), true)
  assert.deepEqual(filterTree(roots, new Set()), [])
})

test('disabled-only results keep their ancestors and expand in spite of saved folds', () => {
  const roots = installedTree(skills)
  const disabledNames = new Set(skills.filter((i) => !i.enabled).map((i) => i.name))
  const [repo] = filterTree(roots, disabledNames)
  assert.deepEqual([repo.total, repo.enabled], [1, 0])
  const packs = repo.children[0]
  const data = packs.children[0]
  const sql = data.children[0]
  assert.deepEqual(paths(repo), ['packs'])
  assert.deepEqual(paths(packs), ['packs/data'])
  assert.deepEqual(paths(data), ['packs/data/sql'])
  assert.deepEqual(names(sql), ['join'])
  assert.deepEqual([packs.total, packs.enabled], [1, 0])
  assert.deepEqual([data.total, data.enabled], [1, 0])
  assert.deepEqual([sql.total, sql.enabled], [1, 0])
  const folds = new Map([
    ['', false],
    ['packs', false],
    ['packs/data', false],
    ['packs/data/sql', false],
  ])
  for (const node of [repo, packs, data, sql]) {
    assert.equal(expanded(node, folds), false, 'saved folds apply outside filtering')
    assert.equal(expanded(node, new Map(), true), true, 'filtering expands unless overridden')
    assert.equal(
      expanded(node, new Map([[node.path, false]]), true),
      false,
      'a temporary fold during filtering still collapses its own node',
    )
  }
  assert.deepEqual([roots[0].total, roots[0].enabled], [7, 6])
})

test('wide repositories default closed, small groups stay visible and overrides survive storage failures', () => {
  const [repo] = installedTree(
    Array.from({ length: 400 }, (_, i) => item('skill-' + i, 'pack' + (i % 20) + '/skill-' + i)),
  )
  assert.equal(repo.children.length, 20)
  assert.equal(expanded(repo, new Map()), false)
  assert.equal(expanded(repo.children[0], new Map()), false)
  assert.equal(expanded(repo, new Map([['', true]])), true)
  assert.equal(expanded(installedTree(skills.slice(0, 2))[0], new Map()), true)
  const values = new Map()
  const storage = { getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v) }
  const state = new Map([
    ['', true],
    ['pack0', false],
  ])
  writeLayout('id-a', state, storage)
  assert.deepEqual(readLayout('id-a', storage), state)
  assert.equal(readLayout('id-b', storage).size, 0)
  for (const k of values.keys()) values.set(k, 'bad json')
  assert.equal(readLayout('id-a', storage).size, 0)
  const denied = {
    getItem() {
      throw Error()
    },
    setItem() {
      throw Error()
    },
  }
  assert.doesNotThrow(() => writeLayout('id-a', state, denied))
  assert.equal(readLayout('id-a', denied).size, 0)
})
