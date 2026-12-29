export function filterSkills(items, query, disabledOnly = false) {
  const q = query.trim().toLowerCase()
  if (!q) return disabledOnly ? items.filter((item) => !item.enabled) : items.slice()
  return items.filter(
    (i) =>
      (!disabledOnly || !i.enabled) &&
      [
        i.name,
        i.originalName,
        '/' + i.name,
        i.updateFrom && '/' + i.updateFrom,
        i.description,
        i.path,
        i.source?.url,
      ]
        .join(' ')
        .toLowerCase()
        .includes(q),
  )
}

export function splitSelection(chosen, visible) {
  const shown = new Set(visible.map((i) => i.path))
  return {
    visible: chosen.filter((p) => shown.has(p)),
    hidden: chosen.filter((p) => !shown.has(p)),
  }
}

// Index the complete scan, including rows hidden by the current filter.
export function indexSelection(items, chosen, hiddenPaths = []) {
  const checked = new Set(chosen)
  const hidden = new Set(hiddenPaths)
  const first = new Map()
  const duplicates = new Set()
  const selected = new Map()
  for (const { name, path } of items) {
    if (!first.has(name)) first.set(name, path)
    else if (first.get(name) !== path) duplicates.add(name)
    if (checked.has(path) && !selected.has(name)) selected.set(name, path)
  }
  function replacementPath(item) {
    return checked.has(item.path) ? '' : selected.get(item.name) || ''
  }
  function replacementNotice(item) {
    const path = replacementPath(item)
    if (!path) return ''
    return (
      '勾选后将替换已选项（路径：' +
      (path === '.' ? '仓库根目录' : path) +
      (hidden.has(path) ? '；当前被筛选隐藏）' : '）')
    )
  }
  return { checked, duplicates, replacementPath, replacementNotice }
}

export function visibleRemoval(pending, items, query, disabledOnly = false) {
  return pending && filterSkills(items, query, disabledOnly).some((i) => i.name === pending) ? pending : ''
}

export function updateNames(result) {
  return result.items.filter((i) => i.status === 'update').map((i) => i.name)
}

// Default to all updates only on the first usable batch. Undo/redo can
// restore an explicitly empty selection even when every item is blocked.
export function selectionForRecheck(scan, chosen) {
  if (scan.retrySelection) return scan.retrySelection
  if (!scan.batch || scan.canUndo || scan.canRedo || (scan.catalogReady && updateNames(scan).length))
    return chosen
  return undefined
}

// Recheck, undo and redo return a fresh catalog. Keys refer to the bindings
// in that preview, including manual aliases and paths hidden by a filter.
export function restoreSelection(result, chosen) {
  const valid = new Set(
    result.batch
      ? updateNames(result)
      : result.items.filter((i) => i.status === 'new' || i.status === 'update').map((i) => i.path),
  )
  return chosen.filter((key) => valid.has(key))
}

// The server owns the history cursor and exact bindings. Keep only panel
// state here, with separate snapshots for edits made between recommendations.
export function recordSuggestionStep(scan, next, kind, before, selection) {
  if (!next.canUndo) return next
  const steps = scan.steps?.slice(0, scan.undoCount) ?? []
  steps.push({ kind, before, after: { chosen: selection, query: '' } })
  return { ...next, steps: steps.slice(-next.undoCount) }
}

export function restoreSuggestionStep(scan, next, redo) {
  const step = scan.steps[redo ? scan.undoCount : scan.undoCount - 1]
  const target = redo ? step.after : step.before
  const chosen = restoreSelection(next, target.chosen)
  return {
    scan: { ...next, steps: scan.steps },
    chosen,
    query: target.query,
    skipped: target.chosen.length - chosen.length,
  }
}

export function afterSaveConflict(scan, chosen, details, query) {
  const errors = new Map((details.conflicts ?? [details]).map((error) => [error.conflict, error]))
  const submitted = new Set(chosen)
  const excluded = new Map(scan.excluded)
  const blocked = []
  const items = scan.items.map((item) => {
    const error = errors.get(item.name)
    if (!error || (item.status !== 'update' && item.status !== 'new')) return item
    // All siblings are blocked, but only the submitted path gets the retry.
    const retry = scan.batch || submitted.has(item.path)
    if (retry) {
      blocked.push(item)
      excluded.delete(item.path)
    } else excluded.set(item.path, item.name)
    return {
      ...item,
      status: 'conflict',
      projectLink: false,
      occupants: error.occupants,
      suggestion: retry ? error.suggestion : undefined,
    }
  })
  const keys = new Set(blocked.map((i) => (scan.batch ? i.name : i.path)))
  if (!scan.batch && query && filterSkills(blocked, query).length < blocked.length) {
    query = errors.size === 1 ? '/' + details.conflict : ''
  }
  return { scan: { ...scan, items, excluded }, chosen: chosen.filter((key) => !keys.has(key)), query }
}

// A fresh description allocates suffixes for all siblings. Do not let a
// preview edit or history navigation turn an unsubmitted duplicate into a retry target.
export function keepRetryScope(scan, next) {
  if (!scan.excluded?.size) return next
  const items = next.items.map((i) =>
    i.status === 'conflict' && scan.excluded.get(i.path) === i.name ? { ...i, suggestion: undefined } : i,
  )
  return { ...next, items, excluded: scan.excluded }
}

function hiddenCount(conflicts, visible) {
  return splitSelection(
    conflicts.map((i) => i.path),
    visible,
  ).hidden.length
}

export function installSuggestions(scan, visible) {
  if (!scan?.catalogReady || scan.batch) return null
  // Same-name candidates may all be individually installable. Treat the
  // whole group as one choice irrespective of the active search.
  const counts = new Map()
  for (const item of scan.items) {
    if (item.status === 'new') counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
  }
  const conflicts = scan.items.filter(
    (i) =>
      i.canRename &&
      !i.updateFrom &&
      ((i.status === 'conflict' && i.suggestion) || (i.status === 'new' && counts.get(i.name) > 1)),
  )
  return conflicts.length ? { conflicts, hidden: hiddenCount(conflicts, visible) } : null
}

export function afterScanSuggestions(result, chosen, conflicts) {
  const before = new Map(conflicts.map((i) => [i.path, i.name]))
  const selected = new Set(chosen)
  const next = []
  let renamed = 0
  for (const item of result.items) {
    if (item.status !== 'new' && item.status !== 'update') continue
    if (item.status === 'new' && before.has(item.path)) {
      if (before.get(item.path) !== item.name) renamed++
    } else if (!selected.has(item.path)) continue
    next.push(item.path)
  }
  return { chosen: next, renamed }
}

export function updateSuggestions(scan, visible) {
  if (!scan?.catalogReady) return null
  const conflicts = scan.items.filter((i) => i.status === 'conflict' && i.updateFrom && i.suggestion)
  if (conflicts.length < 2) return null
  return { conflicts, hidden: scan.batch ? 0 : hiddenCount(conflicts, visible) }
}

// A batch can include several repositories with the same path. The installed
// name stays stable across edits, but only the new command can be submitted.
export function afterUpdateAliases(result, chosen, edits) {
  const key = (i) => (result.batch ? i.name : i.path)
  const identity = (i) => (result.batch ? i.updateFrom : i.path)
  const before = new Map(edits.map((i) => [identity(i), i]))
  const selected = new Set(chosen)
  const next = []
  let resolved = 0
  let renamed = 0
  for (const item of result.items) {
    if (item.status !== 'update' && item.status !== 'new') continue
    const previous = before.get(identity(item))
    if (previous?.status === 'conflict' && item.status === 'update') {
      resolved++
      if (item.name !== previous.name) renamed++
    } else if (!selected.has(key(previous ?? item))) continue
    next.push(key(item))
  }
  return { chosen: next, resolved, renamed }
}

export function afterUpdateAlias(result, chosen, previous) {
  return afterUpdateAliases(result, chosen, [previous]).chosen
}

export function enabledUpdateNames(result) {
  return result.items.filter((i) => i.status === 'update' && i.enabled === true).map((i) => i.name)
}

export const noEnabledUpdates = '没有已启用的技能可更新'

export function enabledUpdateChoice(result) {
  const names = enabledUpdateNames(result)
  return { names, notice: names.length ? '' : noEnabledUpdates }
}
