export function filterSkills(items, query, disabledOnly = false) {
  const q = query.trim().toLowerCase()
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

export function replacementPath(item, items, chosen) {
  if (chosen.includes(item.path)) return ''
  return (
    items.find((other) => other.path !== item.path && other.name === item.name && chosen.includes(other.path))
      ?.path || ''
  )
}

export function replacementNotice(item, items, chosen, hiddenPaths = []) {
  const path = replacementPath(item, items, chosen)
  if (!path) return ''
  return (
    '勾选后将替换已选项（路径：' +
    (path === '.' ? '仓库根目录' : path) +
    (hiddenPaths.includes(path) ? '；当前被筛选隐藏）' : '）')
  )
}

export function visibleRemoval(pending, items, query, disabledOnly = false) {
  return pending && filterSkills(items, query, disabledOnly).some((i) => i.name === pending) ? pending : ''
}

export function updateNames(result) {
  return result.items.filter((i) => i.status === 'update').map((i) => i.name)
}

export function afterSaveConflict(scan, chosen, details, query) {
  const errors = new Map((details.conflicts ?? [details]).map((error) => [error.conflict, error]))
  const blocked = []
  const items = scan.items.map((item) => {
    const error = errors.get(item.name)
    if (!error || (item.status !== 'update' && item.status !== 'new')) return item
    const { occupants, suggestion } = error
    blocked.push(item)
    return { ...item, status: 'conflict', projectLink: false, occupants, suggestion }
  })
  const keys = new Set(blocked.map((i) => (scan.batch ? i.name : i.path)))
  if (!scan.batch && query && filterSkills(blocked, query).length < blocked.length) {
    query = errors.size === 1 ? '/' + details.conflict : ''
  }
  return { scan: { ...scan, items }, chosen: chosen.filter((key) => !keys.has(key)), query }
}

export function updateSuggestions(scan, visible) {
  if (!scan?.catalogReady) return null
  const conflicts = scan.items.filter((i) => i.status === 'conflict' && i.updateFrom && i.suggestion)
  if (conflicts.length < 2) return null
  const hidden = scan.batch
    ? 0
    : splitSelection(
        conflicts.map((i) => i.path),
        visible,
      ).hidden.length
  return { conflicts, hidden }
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
