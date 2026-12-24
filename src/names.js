import { createHash } from 'node:crypto'

const standard = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const limit = 64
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
    if (standard.test(raw)) return item
    const old = installed.find((row) => sameLocation(row, source, item.path) && declaredName(row) === raw)
    const base = callName(raw)
    let name = old?.name ?? base
    if (!old) {
      for (let n = 2; used.has(name); n++) {
        const suffix = '-' + n
        name = cut(base, limit - suffix.length) + suffix
      }
    }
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
