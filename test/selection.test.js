import '../scripts/isolated-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  afterSaveConflict,
  afterScanSuggestions,
  afterUpdateAlias,
  afterUpdateAliases,
  enabledUpdateChoice,
  enabledUpdateNames,
  filterSkills,
  installSuggestions,
  keepRetryScope,
  noEnabledUpdates,
  recordSuggestionStep,
  indexSelection,
  restoreSelection,
  restoreSuggestionStep,
  selectionForRecheck,
  splitSelection,
  updateNames,
  updateSuggestions,
  visibleRemoval,
} from '../src/selection.js'

const replacementPath = (row, items, chosen) => indexSelection(items, chosen).replacementPath(row)
const replacementNotice = (row, items, chosen, hidden) => indexSelection(items, chosen, hidden).replacementNotice(row)

test('a scan indexes hidden choices once and never treats an unselected default as a replacement', () => {
  const rows = [{ name: 'a', path: 'one' }, { name: 'a', path: 'two' }, { name: 'b', path: 'three' }]
  const index = indexSelection(rows, ['one'], ['one'])
  assert.deepEqual([...index.duplicates], ['a'])
  assert.deepEqual([...index.checked], ['one'])
  assert.match(index.replacementNotice(rows[1]), /one.*隐藏/)
  assert.equal(index.replacementNotice(rows[2]), '')
  assert.equal(index.replacementNotice(rows[0]), '')
})

const item = (name, extra = {}) => ({
  name,
  path: 'skills/' + name,
  description: name + ' fixture',
  ...extra,
})
const items = [
  item('alpha-skill'),
  item('apricot-skill'),
  item('banana-skill'),
  item('blueberry-skill'),
  item('cherry-skill'),
  item('date-skill'),
]
const paths = (...names) => names.map((name) => 'skills/' + name)

test('recheck preserves an empty history selection when all upgrades were blocked', () => {
  const scan = { batch: true, catalogReady: true, items: [item('used', { status: 'conflict' })] }
  assert.equal(selectionForRecheck(scan, []), undefined)
  assert.deepEqual(selectionForRecheck({ ...scan, canRedo: true }, []), [])
  assert.deepEqual(selectionForRecheck({ ...scan, canUndo: true }, []), [])
  assert.deepEqual(selectionForRecheck({ ...scan, retrySelection: [] }, ['used']), [])
  assert.deepEqual(selectionForRecheck({ ...scan, retrySelection: ['used'] }, []), ['used'])
  assert.deepEqual(selectionForRecheck({ ...scan, batch: false }, []), [])
  assert.deepEqual(selectionForRecheck({ ...scan, items: [item('used', { status: 'update' })] }, []), [])
})

test('filter matches name, description, path and source URL without case or outer whitespace sensitivity', () => {
  const special = [
    item('alpha-skill'),
    item('plain-skill', { description: 'Unique Description Token' }),
    item('ref-skill', { path: 'skills/ref-skill/references/guide.md' }),
    item('source-skill', { source: { url: 'https://git.example.invalid/Owner/Repo.git' } }),
  ]
  assert.deepEqual(filterSkills(special, '  ALPHA '), [special[0]])
  assert.deepEqual(filterSkills(special, 'description token'), [special[1]])
  assert.deepEqual(filterSkills(special, 'REFERENCES'), [special[2]])
  assert.deepEqual(filterSkills(special, 'owner/repo'), [special[3]])
  assert.deepEqual(filterSkills(special, ''), special)
  assert.deepEqual(filterSkills(special, '   '), special)
  assert.deepEqual(filterSkills(special, 'missing'), [])
})

test('disabled-only filtering intersects with search and drops an item as soon as it is re-enabled', () => {
  const installed = [
    item('alpha-enabled', { path: 'skills/alpha', enabled: true }),
    item('alpha-disabled', { path: 'skills/alpha-off', enabled: false }),
    item('beta-disabled', { path: 'skills/beta', enabled: false }),
    item('other-disabled', { description: 'Unique disabled token', enabled: false }),
  ]
  assert.deepEqual(filterSkills(installed, '', true), installed.slice(1))
  assert.deepEqual(filterSkills(installed, '  ALPHA ', true), [installed[1]])
  assert.deepEqual(filterSkills(installed, 'BETA', true), [installed[2]])
  assert.deepEqual(filterSkills(installed, 'unique disabled', true), [installed[3]])
  assert.deepEqual(filterSkills(installed, 'alpha', false), [installed[0], installed[1]])
  assert.deepEqual(filterSkills(installed, 'missing', true), [])
  const reenabled = installed.map((i) => (i.name === 'alpha-disabled' ? { ...i, enabled: true } : i))
  assert.deepEqual(filterSkills(reenabled, 'alpha', true), [])
  assert.deepEqual(
    filterSkills(reenabled, 'alpha', false).map((i) => i.name),
    ['alpha-enabled', 'alpha-disabled'],
  )
})

test('split reports chosen paths hidden by the current query and keeps visible choices in order', () => {
  const chosen = paths('alpha-skill', 'banana-skill', 'blueberry-skill', 'cherry-skill')
  const snapshot = [...chosen]
  const visible = filterSkills(items, 'a')
  assert.deepEqual(
    visible.map((i) => i.name),
    ['alpha-skill', 'apricot-skill', 'banana-skill', 'date-skill'],
  )
  const result = splitSelection(chosen, visible)
  assert.deepEqual(result.visible, paths('alpha-skill', 'banana-skill'))
  assert.deepEqual(result.hidden, paths('blueberry-skill', 'cherry-skill'))
  assert.deepEqual(chosen, snapshot, 'input selection is not mutated')
  assert.deepEqual(splitSelection(result.visible, visible), { visible: result.visible, hidden: [] })
})

test('nothing is hidden without a filter or when every chosen item matches', () => {
  const chosen = paths('alpha-skill', 'banana-skill')
  assert.deepEqual(splitSelection(chosen, filterSkills(items, '')), { visible: chosen, hidden: [] })
  assert.deepEqual(splitSelection(chosen, filterSkills(items, 'a')), { visible: chosen, hidden: [] })
  const one = paths('blueberry-skill')
  assert.deepEqual(splitSelection(one, filterSkills(items, 'BLUEBERRY')), { visible: one, hidden: [] })
  assert.deepEqual(splitSelection([], items), { visible: [], hidden: [] })
})

test('all chosen items can be hidden, including by a query without any matches', () => {
  const chosen = paths('alpha-skill', 'banana-skill')
  assert.deepEqual(splitSelection(chosen, filterSkills(items, 'zzz')), { visible: [], hidden: chosen })
  assert.deepEqual(splitSelection(chosen, filterSkills(items, 'blueberry')), {
    visible: [],
    hidden: chosen,
  })
})

test('replacement names only the selected same-identifier path and clears after aliases diverge', () => {
  const duplicates = [
    item('shared', { path: 'one' }),
    item('shared', { path: 'two' }),
    item('unique', { path: 'three' }),
    item('shared', { path: 'four' }),
  ]
  assert.equal(replacementPath(duplicates[1], duplicates, ['one']), 'one')
  assert.equal(replacementPath(duplicates[3], duplicates, ['one']), 'one')
  assert.equal(replacementPath(duplicates[0], duplicates, ['one']), '')
  assert.equal(replacementPath(duplicates[2], duplicates, ['one']), '')
  assert.equal(replacementPath(duplicates[1], duplicates, []), '')
  assert.equal(replacementPath(duplicates[0], duplicates, ['two']), 'two')
  assert.equal(replacementPath(duplicates[0], duplicates, ['one', 'three']), '')
  assert.equal(replacementPath(duplicates[0], duplicates, ['missing']), '')

  const hidden = filterSkills(duplicates, 'two')
  assert.deepEqual(
    hidden.map((i) => i.path),
    ['two'],
  )
  assert.equal(
    replacementPath(hidden[0], duplicates, ['one']),
    'one',
    'full items keep the hidden selected path available to the warning',
  )

  const aliased = duplicates.map((i) => (i.path === 'two' ? { ...i, name: 'shared-two' } : i))
  assert.equal(replacementPath(aliased[1], aliased, ['one']), '')
  assert.equal(replacementPath(aliased[0], aliased, ['two']), '')
  assert.equal(replacementPath(aliased[1], aliased, ['one', 'two']), '')
})

test('replacement notice names the path, marks hidden targets, and stays empty without a collision', () => {
  const duplicates = [
    item('shared', { path: 'one' }),
    item('shared', { path: 'two' }),
    item('unique', { path: 'three' }),
  ]
  assert.equal(replacementNotice(duplicates[1], duplicates, ['one']), '勾选后将替换已选项（路径：one）')
  assert.equal(
    replacementNotice(duplicates[1], duplicates, ['one'], ['one']),
    '勾选后将替换已选项（路径：one；当前被筛选隐藏）',
  )
  assert.equal(replacementNotice(duplicates[1], duplicates, []), '')
  assert.equal(replacementNotice(duplicates[0], duplicates, ['one']), '')
  assert.equal(replacementNotice(duplicates[2], duplicates, ['one']), '')
  const root = [item('root-skill', { path: '.' }), item('root-skill', { path: 'nested' })]
  assert.equal(replacementNotice(root[1], root, ['.']), '勾选后将替换已选项（路径：仓库根目录）')
  assert.equal(
    replacementNotice(root[1], root, ['.'], ['.']),
    '勾选后将替换已选项（路径：仓库根目录；当前被筛选隐藏）',
  )
})

test('unselected matches are not reported and same-name visible items do not stand in for hidden choices', () => {
  const twin = item('blueberry-skill', { path: 'other/blueberry-skill' })
  const withTwin = [...items, twin]
  const chosen = paths('alpha-skill', 'blueberry-skill')
  const visible = filterSkills(withTwin, 'blueberry')
  assert.deepEqual(
    visible.map((i) => i.path),
    ['skills/blueberry-skill', 'other/blueberry-skill'],
  )
  assert.deepEqual(splitSelection(chosen, visible), {
    visible: paths('blueberry-skill'),
    hidden: paths('alpha-skill'),
  })
  const twinOnly = filterSkills(withTwin, 'other/')
  assert.deepEqual(
    twinOnly.map((i) => i.path),
    ['other/blueberry-skill'],
  )
  assert.deepEqual(splitSelection(paths('blueberry-skill'), twinOnly), {
    visible: [],
    hidden: paths('blueberry-skill'),
  })
  assert.deepEqual(splitSelection(paths('gone-skill'), items), {
    visible: [],
    hidden: paths('gone-skill'),
  })
})

test('pending removal survives only while its skill stays visible under the current filter', () => {
  assert.equal(visibleRemoval('alpha-skill', items, ''), 'alpha-skill')
  assert.equal(visibleRemoval('alpha-skill', items, 'alpha'), 'alpha-skill')
  assert.equal(visibleRemoval('alpha-skill', items, 'beta'), '')
  assert.equal(visibleRemoval('alpha-skill', items, 'zzz'), '')
  assert.equal(visibleRemoval('missing-skill', items, ''), '')
  assert.equal(visibleRemoval('', items, 'alpha'), '')
  const hidden = visibleRemoval('alpha-skill', items, 'beta')
  assert.equal(
    visibleRemoval(hidden, items, ''),
    '',
    'returning from a hidden filter requires a fresh confirmation',
  )
  const installed = [
    item('alpha-skill', { enabled: true }),
    item('alpha-off', { path: 'skills/alpha-off', enabled: false }),
    item('beta-off', { path: 'skills/beta-off', enabled: false }),
  ]
  assert.equal(visibleRemoval('alpha-skill', installed, '', true), '')
  assert.equal(visibleRemoval('alpha-off', installed, '', true), 'alpha-off')
  assert.equal(visibleRemoval('alpha-off', installed, 'alpha', true), 'alpha-off')
  assert.equal(visibleRemoval('alpha-off', installed, 'beta', true), '')
  assert.equal(visibleRemoval('beta-off', installed, 'alpha', true), '')
  assert.equal(visibleRemoval('alpha-skill', installed, 'alpha', false), 'alpha-skill')
})

test('update choices include only updatable skills and enabled choices exclude disabled ones', () => {
  const scan = {
    items: [
      { name: 'enabled-update', status: 'update', enabled: true },
      { name: 'disabled-update', status: 'update', enabled: false },
      { name: 'enabled-same', status: 'same', enabled: true },
      { name: 'disabled-same', status: 'same', enabled: false },
      { name: 'enabled-conflict', status: 'conflict', enabled: true },
      { name: 'disabled-skipped', status: 'skipped', enabled: false },
      { name: 'enabled-pending', status: 'pending', enabled: true },
      { name: 'missing-enabled', status: 'update' },
    ],
  }
  const snapshot = structuredClone(scan)
  assert.deepEqual(updateNames(scan), ['enabled-update', 'disabled-update', 'missing-enabled'])
  assert.deepEqual(enabledUpdateNames(scan), ['enabled-update'])
  assert.deepEqual(scan, snapshot, 'scan items are not mutated')
  assert.deepEqual(enabledUpdateNames({ items: [] }), [])
})

test('enabled update choices preserve the batch order and ignore non-update states', () => {
  const scan = {
    items: [
      { name: 'gamma', status: 'update', enabled: true },
      { name: 'alpha', status: 'update', enabled: false },
      { name: 'beta', status: 'update', enabled: true },
      { name: 'same', status: 'same', enabled: true },
    ],
  }
  assert.deepEqual(enabledUpdateNames(scan), ['gamma', 'beta'])
  assert.deepEqual(updateNames(scan), ['gamma', 'alpha', 'beta'])
})

test('enabled-only choice clears selection and reports when only disabled skills can update', () => {
  const scan = {
    items: [
      { name: 'enabled-same', status: 'same', enabled: true },
      { name: 'disabled-update', status: 'update', enabled: false },
      { name: 'disabled-update-2', status: 'update', enabled: false },
      { name: 'disabled-same', status: 'same', enabled: false },
    ],
  }
  const snapshot = structuredClone(scan)
  assert.deepEqual(updateNames(scan), ['disabled-update', 'disabled-update-2'])
  assert.deepEqual(enabledUpdateChoice(scan), { names: [], notice: noEnabledUpdates })
  assert.equal(noEnabledUpdates, '没有已启用的技能可更新')
  assert.deepEqual(scan, snapshot, 'scan items are not mutated')
})

test('enabled-only choice keeps mixed updates limited to enabled skills without a notice', () => {
  const scan = {
    items: [
      { name: 'enabled-update', status: 'update', enabled: true },
      { name: 'disabled-update', status: 'update', enabled: false },
      { name: 'enabled-update-2', status: 'update', enabled: true },
      { name: 'enabled-same', status: 'same', enabled: true },
    ],
  }
  const snapshot = structuredClone(scan)
  assert.deepEqual(enabledUpdateChoice(scan), {
    names: ['enabled-update', 'enabled-update-2'],
    notice: '',
  })
  assert.deepEqual(scan, snapshot, 'scan items are not mutated')
})

test('a resolved update selects only that item in addition to valid manual choices', () => {
  const conflict = item('alpha', { path: '.', updateFrom: 'alpha', status: 'conflict' })
  const next = {
    batch: true,
    items: [
      { ...conflict, name: 'alpha-3', status: 'update' },
      item('beta', { status: 'update', path: '.' }),
      item('gamma', { status: 'update', path: '.' }),
      item('delta', { status: 'conflict' }),
    ],
  }
  const chosen = ['beta', 'delta']
  assert.deepEqual(afterUpdateAlias(next, chosen, conflict), ['alpha-3', 'beta'])
  assert.deepEqual(chosen, ['beta', 'delta'])
  const staged = next.items[0]
  const edit = { ...next, items: [{ ...staged, name: 'again' }, ...next.items.slice(1)] }
  assert.deepEqual(afterUpdateAlias(edit, ['beta'], staged), ['beta'])
  assert.deepEqual(afterUpdateAlias(edit, ['alpha-3', 'beta'], staged), ['again', 'beta'])
  const undo = { ...next, items: [conflict, ...next.items.slice(1)] }
  assert.deepEqual(afterUpdateAlias(undo, ['alpha-3', 'beta'], staged), ['beta'])
})

test('scan updates stay keyed by path and searchable by the installed command after an edit', () => {
  const old = item('custom', { updateFrom: 'custom', status: 'conflict', path: 'one' })
  const resolved = { ...old, name: 'replacement', originalName: 'origin', status: 'update' }
  const next = {
    items: [
      resolved,
      item('beta', { path: 'two', status: 'new' }),
      item('gamma', { path: 'three', status: 'new' }),
    ],
  }
  assert.deepEqual(afterUpdateAlias(next, ['two'], old), ['one', 'two'])
  assert.deepEqual(afterUpdateAlias(next, ['two'], resolved), ['two'])
  assert.deepEqual(filterSkills(next.items, '/custom'), [resolved])
})

test('undo restores the selected duplicate and hidden manual choices, excluding new conflicts', () => {
  const restored = {
    items: [
      item('duo', { path: 'first', status: 'new' }),
      item('duo', { path: 'second', status: 'new' }),
      item('manual', { path: 'custom', status: 'new' }),
      item('blocked', { path: 'occupied', status: 'conflict' }),
      item('old', { path: 'upgrade', status: 'update' }),
      item('released', { path: 'free', status: 'new' }),
    ],
  }
  const before = ['second', 'custom', 'upgrade', 'occupied']
  assert.deepEqual(restoreSelection(restored, before), ['second', 'custom', 'upgrade'])
  assert.deepEqual(restoreSelection(restored, []), [])
})

test('mixed recommendations replay each selection and filter without recording later checkbox edits', () => {
  const rows = [
    item('manual', { path: 'a', status: 'new' }),
    item('tools-2', { path: 'b', status: 'new' }),
    item('upgrade-2', { path: 'c', status: 'update', updateFrom: 'upgrade' }),
  ]
  const initial = { undoCount: 0, items: rows }
  const install = { undoCount: 1, canUndo: true, items: rows }
  const upgrade = { undoCount: 2, canUndo: true, items: rows }
  const one = recordSuggestionStep(initial, install, '安装', { chosen: ['a'], query: '/manual' }, ['a', 'b'])
  const two = recordSuggestionStep(one, upgrade, '升级', { chosen: ['b'], query: '/tools-2' }, ['b', 'c'])
  const back = restoreSuggestionStep(two, install, false)
  assert.deepEqual(back.chosen, ['b'])
  assert.equal(back.query, '/tools-2')
  const start = restoreSuggestionStep(back.scan, initial, false)
  assert.deepEqual(start.chosen, ['a'])
  assert.equal(start.query, '/manual')
  const again = restoreSuggestionStep(start.scan, install, true)
  assert.deepEqual(again.chosen, ['a', 'b'])
  assert.equal(again.query, '')
  const conflict = { ...upgrade, items: [rows[0], rows[1], { ...rows[2], status: 'conflict' }] }
  const blocked = restoreSuggestionStep(again.scan, conflict, true)
  assert.deepEqual(blocked.chosen, ['b'])
  assert.equal(blocked.skipped, 1)
  const retry = restoreSuggestionStep(blocked.scan, install, false)
  assert.deepEqual(restoreSuggestionStep(retry.scan, upgrade, true).chosen, ['b', 'c'])
  const branch = recordSuggestionStep(start.scan, install, '升级', { chosen: [], query: '' }, ['c'])
  assert.deepEqual(
    branch.steps.map((s) => s.kind),
    ['升级'],
  )
  assert.equal(
    recordSuggestionStep(branch, initial, '安装', { chosen: [], query: '' }, ['a']).steps,
    undefined,
  )
})

test('the panel trims old selections at the server limit and restores an empty batch by name', () => {
  const result = {
    undoCount: 1,
    canUndo: true,
    batch: true,
    items: [item('a', { path: '.', status: 'update' }), item('b', { path: '.', status: 'update' })],
  }
  const first = recordSuggestionStep({}, result, '安装', { chosen: ['a'], query: '' }, ['a'])
  const latest = recordSuggestionStep(first, result, '升级', { chosen: [], query: '' }, ['b'])
  assert.deepEqual(
    latest.steps.map((s) => s.kind),
    ['升级'],
  )
  const back = restoreSuggestionStep(
    latest,
    { ...result, undoCount: 0, canUndo: false, canRedo: true },
    false,
  )
  assert.deepEqual(back.chosen, [])
  assert.deepEqual(restoreSuggestionStep(back.scan, result, true).chosen, ['b'])
})

test('undo distinguishes same-path updates by their command before the bulk edit', () => {
  const restored = {
    batch: true,
    items: [
      item('alpha', { path: '.', status: 'update' }),
      item('manual', { path: '.', status: 'update', updateFrom: 'beta' }),
      item('gamma', { path: '.', status: 'conflict' }),
    ],
  }
  assert.deepEqual(restoreSelection(restored, ['manual', 'gamma']), ['manual'])
  assert.deepEqual(restoreSelection(restored, []), [])
})

const blocked = (name, extra = {}) =>
  item(name, { status: 'conflict', updateFrom: name, suggestion: name + '-2', ...extra })

test('bulk suggestions require multiple upgradable conflicts and a complete catalog', () => {
  const first = blocked('alpha')
  const second = blocked('beta', { enabled: false })
  const scan = {
    batch: true,
    catalogReady: true,
    items: [
      first,
      blocked('new', { updateFrom: undefined }),
      blocked('location', { suggestion: undefined }),
      blocked('pending', { status: 'pending' }),
      blocked('failed', { status: 'skipped' }),
      blocked('ready', { status: 'update' }),
    ],
  }
  assert.equal(updateSuggestions(scan, []), null)
  scan.items.push(second)
  assert.equal(updateSuggestions({ ...scan, catalogReady: false }, []), null)
  assert.deepEqual(updateSuggestions(scan, []), { conflicts: [first, second], hidden: 0 })
})

test('bulk selection follows installed identifiers across same-path sources and late releases', () => {
  const conflicts = [
    blocked('alpha', { path: '.' }),
    blocked('staged', { path: '.', updateFrom: 'beta' }),
    blocked('released', { path: '.' }),
  ]
  const batch = {
    batch: true,
    items: [
      { ...conflicts[0], name: 'alpha-3', status: 'update' },
      { ...conflicts[1], name: 'staged-2', status: 'update', enabled: false },
      { ...conflicts[2], status: 'update' },
      item('keep', { path: '.', updateFrom: 'old', status: 'update' }),
      item('unselected', { path: '.', status: 'update' }),
      blocked('new-conflict', { path: '.' }),
    ],
  }
  const chosen = ['keep', 'new-conflict']
  assert.deepEqual(afterUpdateAliases(batch, chosen, conflicts), {
    chosen: ['alpha-3', 'staged-2', 'released', 'keep'],
    renamed: 2,
    resolved: 3,
  })
  assert.deepEqual(chosen, ['keep', 'new-conflict'])
})

test('scan bulk suggestions count filtered conflicts and retain existing install choices by path', () => {
  const scan = {
    catalogReady: true,
    items: [
      blocked('alpha'),
      blocked('beta'),
      item('alpha', { path: 'another', status: 'new' }),
      item('fresh', { status: 'new' }),
      item('untouched', { status: 'update' }),
    ],
  }
  const { conflicts, hidden } = updateSuggestions(scan, filterSkills(scan.items, 'alpha'))
  assert.equal(hidden, 1)
  assert.equal(updateSuggestions(scan, []).hidden, 2)
  assert.deepEqual(
    conflicts.map((i) => i.updateFrom),
    ['alpha', 'beta'],
  )
  const next = {
    items: [
      { ...conflicts[0], name: 'alpha-2', status: 'update' },
      { ...conflicts[1], name: 'beta-2', status: 'update' },
      ...scan.items.slice(2),
    ],
  }
  assert.deepEqual(afterUpdateAliases(next, ['another'], conflicts), {
    chosen: [...paths('alpha', 'beta'), 'another'],
    renamed: 2,
    resolved: 2,
  })
})

const late = (conflict) => ({
  conflict,
  occupants: [{ kind: 'project', label: 'workspace-' + conflict }],
  suggestion: conflict + '-3',
})

test('simultaneous save conflicts mark every affected alias and expose bulk retry without a recheck', () => {
  const scan = {
    token: 'pinned',
    batch: true,
    catalogReady: true,
    items: [
      item('alpha-2', { path: '.', updateFrom: 'alpha', status: 'update' }),
      item('beta', { path: '.', updateFrom: 'beta', status: 'update', projectLink: true }),
      item('keep', { path: '.', status: 'update' }),
      item('unchecked', { path: '.', status: 'update' }),
    ],
  }
  const conflicts = [late('beta'), late('alpha-2')]
  const chosen = ['alpha-2', 'beta', 'keep']
  const result = afterSaveConflict(scan, chosen, { ...conflicts[0], conflicts }, '')
  assert.deepEqual(result.chosen, ['keep'])
  assert.equal(result.scan.token, 'pinned')
  const retry = updateSuggestions(result.scan, [])
  assert.deepEqual(
    retry.conflicts.map((i) => i.updateFrom),
    ['alpha', 'beta'],
  )
  for (const i of retry.conflicts) {
    const error = late(i.name)
    assert.deepEqual(i.occupants, error.occupants)
    assert.equal(i.suggestion, error.suggestion)
    assert.equal(i.projectLink, false)
  }
  assert.equal(scan.items[1].projectLink, true)
  assert.deepEqual(chosen, ['alpha-2', 'beta', 'keep'])
})

test('a scan reveals hidden save conflicts but keeps installation and upgrade targets separate', () => {
  const scan = {
    catalogReady: true,
    items: [
      item('alpha', { status: 'update', updateFrom: 'alpha' }),
      item('beta', { status: 'new', canRename: true }),
      item('keep', { status: 'new' }),
      item('alpha', { path: 'other', status: 'same' }),
    ],
  }
  const chosen = paths('alpha', 'beta', 'keep')
  const conflicts = [late('alpha'), late('beta')]
  const result = afterSaveConflict(scan, chosen, { ...conflicts[0], conflicts }, '/alpha')
  assert.equal(result.query, '')
  assert.deepEqual(result.chosen, paths('keep'))
  assert.deepEqual(
    result.scan.items.map((i) => i.status),
    ['conflict', 'conflict', 'new', 'same'],
  )
  assert.equal(result.scan.items[1].canRename, true)
  assert.equal(updateSuggestions(result.scan, result.scan.items), null)
  assert.deepEqual(installSuggestions(result.scan, []), { conflicts: [result.scan.items[1]], hidden: 1 })
  const single = afterSaveConflict(scan, chosen, late('alpha'), 'other')
  assert.equal(single.query, '/alpha')
  assert.deepEqual(single.chosen, paths('beta', 'keep'))
  assert.equal(afterSaveConflict(scan, chosen, late('alpha'), 'ALPHA').query, 'ALPHA')
})

test('install suggestions include hidden duplicate paths, not updates, reused locations or unrelated new rows', () => {
  const first = item('tools', { path: 'a', status: 'new', canRename: true })
  const second = { ...first, path: 'b' }
  const external = item('host', { status: 'conflict', canRename: true, suggestion: 'host-2' })
  const scan = {
    catalogReady: true,
    items: [
      first,
      second,
      external,
      blocked('update'),
      blocked('moved', { updateFrom: undefined, canRename: false }),
      item('selected', { status: 'new', canRename: true }),
      item('other', { status: 'new', canRename: true }),
    ],
  }
  assert.equal(installSuggestions({ ...scan, catalogReady: false }, []), null)
  assert.equal(installSuggestions({ ...scan, batch: true }, []), null)
  assert.equal(installSuggestions({ ...scan, items: [first] }, []), null)
  const { conflicts, hidden } = installSuggestions(scan, [first])
  assert.deepEqual(conflicts, [first, second, external])
  assert.equal(hidden, 2)
  const next = {
    items: [
      { ...first, name: 'tools-2' },
      second,
      { ...external, name: 'host-3', status: 'new' },
      ...scan.items.slice(3),
    ],
  }
  assert.deepEqual(afterScanSuggestions(next, ['b', ...paths('selected')], conflicts), {
    chosen: ['a', 'b', ...paths('host', 'selected')],
    renamed: 2,
  })
  assert.equal(installSuggestions(next, []), null)
})

test('late install conflict only targets the submitted duplicate, leaving its unselected sibling alone', () => {
  const row = { name: 'tool', status: 'new', canRename: true }
  const scan = {
    catalogReady: true,
    items: [
      { ...row, path: 'first' },
      { ...row, path: 'another' },
      { ...row, path: 'second' },
    ],
  }
  const { scan: failed, chosen } = afterSaveConflict(scan, ['second'], late('tool'), '')
  assert.deepEqual(chosen, [])
  assert.deepEqual(
    installSuggestions(failed, []).conflicts.map((i) => i.path),
    ['second'],
  )
  assert.equal(failed.items[0].suggestion, undefined)
  assert.equal(failed.items[0].status, 'conflict')
  // The server reserves a recommendation for every path on each refresh.
  // Applying, undoing, then applying again must not expand the retry.
  const fresh = {
    catalogReady: true,
    items: failed.items.map((i, n) => ({ ...i, suggestion: 'tool-' + (n + 2) })),
  }
  const applied = keepRetryScope(failed, {
    ...fresh,
    items: [...fresh.items.slice(0, 2), { ...row, path: 'second', name: 'tool-4' }],
  })
  assert.equal(installSuggestions(applied, []), null)
  const undone = keepRetryScope(applied, fresh)
  const retry = installSuggestions(undone, []).conflicts
  assert.deepEqual(
    retry.map((i) => i.path),
    ['second'],
  )
  assert.deepEqual(afterScanSuggestions(applied, [], retry).chosen, ['second'])
  assert.equal(undone.items[2].suggestion, 'tool-4')
  assert.equal(fresh.items[0].suggestion, 'tool-2')
  assert.deepEqual(keepRetryScope(undone, scan).items, scan.items)
})
