import '../scripts/isolated-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { featureSummary, featuresOpen, rememberFeatures } from '../src/feature-layout.js'
import { readLayout, writeLayout } from '../src/installed-tree.js'

test('enhancements default closed and ignore tree folds, even at the same directory', () => {
  const values = new Map()
  const storage = { getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v) }
  const tree = new Map([['packs', true]])
  writeLayout('repo', tree, storage)
  assert.equal(featuresOpen('repo', 'packs', storage), false)
  rememberFeatures('repo', 'packs', true, storage)
  rememberFeatures('repo', 'packs/sub', true, storage)
  assert.equal(featuresOpen('repo', 'packs', storage), true)
  assert.equal(featuresOpen('another', 'packs', storage), false)
  rememberFeatures('repo', 'packs', false, storage)
  assert.equal(featuresOpen('repo', 'packs', storage), false)
  assert.equal(featuresOpen('repo', 'packs/sub', storage), true)
  assert.deepEqual(readLayout('repo', storage), tree)
})

test('missing storage identity, damaged or denied storage never prevent changing the panel', () => {
  const storage = {
    getItem: () => '{',
    setItem: () => {
      throw Error('denied')
    },
  }
  assert.equal(featuresOpen('repo', '.', storage), false)
  rememberFeatures('repo', '.', true, storage)
  const empty = { getItem: assert.fail, setItem: assert.fail }
  rememberFeatures(undefined, '.', true, empty)
  assert.equal(featuresOpen(undefined, '.', empty), false)
})

test('collapsed summary uses labels and current values in declaration order', () => {
  const controls = [
    { type: 'toggle', label: '生成摘要', value: 'off' },
    {
      type: 'choice',
      label: '输出风格',
      options: [
        { value: 'short', label: '精简' },
        { value: 'long', label: '详细' },
      ],
      value: 'long',
    },
  ]
  assert.equal(featureSummary(controls), '生成摘要 · 关闭　/　输出风格 · 详细')
  controls[0].value = 'on'
  assert.equal(featureSummary(controls), '生成摘要 · 开启　/　输出风格 · 详细')
})
