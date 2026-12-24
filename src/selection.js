export function filterSkills(items, query) {
  const q = query.trim().toLowerCase()
  return items.filter((i) =>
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

export function visibleRemoval(pending, items, query) {
  return pending && filterSkills(items, query).some((i) => i.name === pending) ? pending : ''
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
