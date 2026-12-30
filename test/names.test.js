import '../scripts/isolated-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allocateNames, callName } from '../src/names.js'
import { filterSkills } from '../src/selection.js'

test('standard identifiers stay intact and new commands have safe bounded syntax', () => {
  for (const [raw, name] of [
    ['my-tools', 'my-tools'],
    ['MyTools', 'my-tools'],
    ['MY__Tools', 'my-tools'],
    ['XMLHttpRequest', 'xml-http-request'],
    ['Déjà_vu..3', 'deja-vu-3'],
    ['File 2 PDF', 'file-2-pdf'],
    ['ＭｙＴｏｏｌｓ', 'my-tools'],
  ]) {
    assert.equal(callName(raw), name)
  }
  for (const raw of ['中文', '🚀', '---', '工'.repeat(100), 'X'.repeat(100), 'MixedCase'.repeat(12)]) {
    const name = callName(raw)
    assert.ok(name.length <= 64)
    assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    assert.equal(callName(name), name)
  }
  assert.notEqual(callName('中文'), callName('工具'))
})

test('same-name aliases cannot overwrite another source, disabled items, or reserved names', () => {
  const source = { url: 'a', ref: 'HEAD' }
  const installed = [{ source, path: 'a', name: 'foo-bar', originalName: 'FooBar', enabled: false }]
  const inputs = [
    { path: 'a', name: 'FooBar' },
    { path: 'b', name: 'foo_bar' },
    { path: 'c', name: 'foo-bar-2' },
  ]
  const list = allocateNames(inputs, { ...source, url: 'b' }, installed, new Set(['foo-bar-3']))
  assert.deepEqual(
    list.map((i) => i.name),
    ['foo-bar-4', 'foo-bar-5', 'foo-bar-2'],
  )
  assert.deepEqual(allocateNames(inputs, { ...source, ref: 'test' }, installed, new Set(['foo-bar-3'])), list)
  assert.equal(allocateNames(inputs, source, installed, new Set())[0].name, 'foo-bar')
  assert.deepEqual(filterSkills(list, 'FooBar'), [list[0]])
  assert.deepEqual(filterSkills(list, '/foo-bar-5'), [list[1]])
  assert.deepEqual(filterSkills(list, 'FOO_BAR'), [list[1]])
})

test('400 colliding long names remain unique even when the suffix grows', () => {
  const items = Array.from({ length: 400 }, (_, i) => ({ path: String(i), name: 'Ab'.repeat(50) }))
  const names = allocateNames(items, {}, [], null).map((i) => i.name)
  assert.equal(new Set(names).size, items.length)
  assert(names.every((n) => n.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(n)))
})
