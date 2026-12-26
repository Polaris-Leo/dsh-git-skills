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

// A batch can include several repositories with the same path. The installed
// name stays stable across edits, but only the new command can be submitted.
export function afterUpdateAlias(result, chosen, previous) {
  const key = (i) => (result.batch ? i.name : i.path)
  const selected = new Set(chosen)
  return result.items
    .filter((item) => {
      if (item.status !== 'update' && item.status !== 'new') return false
      const edited = result.batch ? item.updateFrom === previous.updateFrom : item.path === previous.path
      return edited ? previous.status === 'conflict' || selected.has(key(previous)) : selected.has(key(item))
    })
    .map(key)
}

export function enabledUpdateNames(result) {
  return result.items.filter((i) => i.status === 'update' && i.enabled === true).map((i) => i.name)
}

export const noEnabledUpdates = '没有已启用的技能可更新'

export function enabledUpdateChoice(result) {
  const names = enabledUpdateNames(result)
  return { names, notice: names.length ? '' : noEnabledUpdates }
}
