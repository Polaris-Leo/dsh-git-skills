export function filterSkills(items, query, disabledOnly = false) {
  const q = query.trim().toLowerCase()
  return items.filter(
    (i) =>
      (!disabledOnly || !i.enabled) &&
      [i.name, i.originalName, '/' + i.name, i.description, i.path, i.source?.url]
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

export function enabledUpdateNames(result) {
  return result.items.filter((i) => i.status === 'update' && i.enabled === true).map((i) => i.name)
}

export const noEnabledUpdates = '没有已启用的技能可更新'

export function enabledUpdateChoice(result) {
  const names = enabledUpdateNames(result)
  return { names, notice: names.length ? '' : noEnabledUpdates }
}
