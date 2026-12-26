import { createHash } from 'node:crypto'
import { occupants } from './conflicts.js'
import { check, Notice } from './git.js'
import { standard, limit, command, validCommand, commandHint } from './call-name.js'

const cut = (s, length) => s.slice(0, length).replace(/-+$/, '')
const digest = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10)

export function callName(raw) {
  if (standard.test(raw)) return raw
  const slug = raw
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
  if (!slug) return 'skill-' + digest(raw)
  if (slug.length <= limit) return slug
  return cut(slug, limit - 11) + '-' + digest(raw)
}

export const declaredName = (item) => item.originalName ?? item.name
export const sameLocation = (installed, source, path) =>
  installed.source.url === source.url && installed.source.ref === source.ref && installed.path === path

export function availableName(base, used) {
  if (!used.has(base)) return base
  for (let n = 2; ; n++) {
    const suffix = '-' + n
    const name = cut(base, limit - suffix.length) + suffix
    if (!used.has(name)) return name
  }
}

// Copy only the binding, never the old snapshot, tree or invocation policy.
export function binding(item) {
  const { name, originalName, aliasBase, defaultName } = item
  return {
    name,
    ...(originalName ? { originalName, aliasBase } : {}),
    ...(defaultName ? { defaultName } : {}),
  }
}

export function reservedNames(external, installed, scan) {
  const used = new Set(external)
  for (const row of installed) used.add(row.name)
  if (scan?.batch) {
    for (const name of scan.batch.entries.keys()) used.add(name)
  } else if (scan) {
    for (const item of scan.items) used.add(item.name)
  }
  return used
}

export function assertAvailable(name, external, installed, scan) {
  const used = reservedNames(external, installed, scan)
  if (!used.has(name)) return
  const conflict = new Notice('/' + name + ' 已被占用，请换一个调用标识。')
  conflict.suggestion = availableName(name, used)
  conflict.occupants = occupants(
    name,
    external,
    installed.find((row) => row.name === name),
    scan,
  )
  throw conflict
}

// Restore only the installed command. Keep the version, files and invocation
// policy pinned by the update preview, even after several alias edits.
export function restoreBinding(item, old) {
  const { name, originalName, aliasBase, defaultName, ...candidate } = item
  return { ...candidate, ...binding(old) }
}

export function withAlias(item, alias, external, installed, scan) {
  const name = alias === null ? (item.defaultName ?? item.name) : command(alias)
  check(alias === null || validCommand(name), commandHint)
  check(name !== item.name, '调用标识未改变。')
  assertAvailable(name, external, installed, scan)
  return bindName(item, name)
}

// Only use a validated alias or a name allocated from the preview's shared set.
export function bindName(item, name) {
  const raw = declaredName(item)
  const initial = item.defaultName ?? item.name
  const next = { ...item, name, originalName: raw, aliasBase: callName(raw), defaultName: initial }
  if (name === initial) {
    delete next.defaultName
    if (name === raw) {
      delete next.originalName
      delete next.aliasBase
    }
  }
  return next
}

// A subdirectory narrows discovery, but paths are already relative to the Git root.
// Preserve the installed binding even when the original collision no longer exists.
export function allocateNames(items, source, installed, external) {
  const used = new Set(external)
  for (const old of installed) used.add(old.name)
  for (const item of items) {
    const raw = declaredName(item)
    if (standard.test(raw)) used.add(raw)
  }
  // scanGit uses Git tree order. Allocate before filtering or selecting in the UI.
  return items.map((item) => {
    const raw = declaredName(item)
    const old = installed.find((row) => sameLocation(row, source, item.path) && declaredName(row) === raw)
    if (old) return { ...item, ...binding(old) }
    if (standard.test(raw)) return item
    const base = callName(raw)
    const name = availableName(base, used)
    used.add(name)
    return { ...item, originalName: raw, name, aliasBase: base }
  })
}

export function strictNames(scan) {
  scan.items = scan.items.filter((item) => {
    if (standard.test(item.name)) return true
    scan.warnings.push(item.path + ' · name 含非标准字符，请开启「兼容非标准名称」后重新扫描。')
    return false
  })
}
