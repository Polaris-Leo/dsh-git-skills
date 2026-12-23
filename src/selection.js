export function filterSkills(items, query) {
  const q = query.trim().toLowerCase()
  return items.filter((i) =>
    [i.name, i.description, i.path, i.source?.url].join(' ').toLowerCase().includes(q),
  )
}

export function splitSelection(chosen, visible) {
  const shown = new Set(visible.map((i) => i.path))
  return {
    visible: chosen.filter((p) => shown.has(p)),
    hidden: chosen.filter((p) => !shown.has(p)),
  }
}
