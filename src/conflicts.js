import { posix, win32 } from 'node:path'
import { credentialLike, safeName } from './diagnostics.js'

// Diagnostics are owner-visible, but catalog entries are untrusted. Only send
// short display labels. Never send a candidate, locator, real path or Git URL.
const maxSources = 8
// Distinguish identically named workspace roots without serializing their paths.
const workspaces = new WeakMap()
const unknown = { kind: 'unknown', label: 'DSH 未提供详细来源' }
const more = { kind: 'more', label: '还有其他同名来源' }

function part(s) {
  return typeof s === 'string' &&
    s.length <= 128 &&
    /^[\p{L}\p{N}\p{M}_ .()+~-]+$/u.test(s) &&
    !credentialLike(s) &&
    !/^\.{1,2}$/.test(s)
    ? s
    : ''
}

function shortPath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || !value.split('/').every(part)) return ''
  return value.length > 180 ? '…/' + posix.basename(value) : value
}

function repoName(url) {
  if (typeof url !== 'string' || credentialLike(url)) return ''
  if (posix.isAbsolute(url) || win32.isAbsolute(url)) return part(win32.basename(url))
  const match = url.match(
    /^(?:(?:https:\/\/|ssh:\/\/(?:[\w.-]+@)?)([\w.-]+(?::\d+)?)\/|git@([\w.-]+):)([\w./~-]+)$/,
  )
  const path = match && shortPath(match[3].replace(/\/$/, ''))
  return path ? (match[1] || match[2]) + '/' + path : ''
}

function gitLocation(source, path) {
  return [repoName(source.url), shortPath(source.ref), path === '.' ? '仓库根目录' : shortPath(path)]
    .filter(Boolean)
    .join(' · ')
}

export function gitOccupant(row, location = false) {
  return {
    kind: location ? 'location' : 'git',
    label: location ? '已安装位置 · /' + row.name : 'Git 技能 · ' + (row.enabled ? '已启用' : '已停用'),
    location: gitLocation(row.source, row.path),
  }
}

function fileSource(skill, cwd, project, folder) {
  const result = project ? { kind: 'project', label: '工作区' } : { kind: 'user', label: '用户技能目录' }
  const base = skill.resourceBase
  if (base?.kind !== 'directory' || base.host !== undefined || typeof base.path !== 'string') return result
  const path = /^[a-z]:[\\/]/i.test(base.path) ? win32 : posix
  const absolute = (s) =>
    typeof s === 'string' && path.isAbsolute(s) && path.normalize(s) === s && !s.startsWith('\\\\')
  if (!absolute(base.path)) return result
  // A directory entry can be a link. Its resolved SKILL.md is not the
  // workspace entry. A flat Markdown file instead shares its resource root.
  const flat = path.basename(base.path) === 'skills' && path.basename(path.dirname(base.path)) === folder
  const root = flat ? base.path : path.dirname(base.path)
  const parent = path.dirname(path.dirname(root))
  if (path.join(parent, folder, 'skills') !== root) return result
  if (project) {
    if (!absolute(cwd)) return result
    const rel = path.relative(parent, cwd)
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return result
    workspaces.set(result, parent)
    const workspace = part(path.basename(parent))
    if (workspace) result.label += ' · ' + workspace
  }
  const entry = flat
    ? absolute(skill.path) &&
      path.dirname(skill.path) === root &&
      /\.md$/i.test(skill.path) &&
      part(path.basename(skill.path))
    : part(path.basename(base.path))
  result.location = folder + '/skills' + (entry ? '/' + entry : '')
  return result
}

function describe(skill, cwd) {
  const provider = safeName(skill.provider)
  if (provider === 'local-skills') return { kind: 'local', label: '本地技能' }
  if (provider === 'filesystem') {
    const source = typeof skill.source === 'string' && skill.source.match(/^(project|user)-(dsh|agents)$/)
    if (source) return fileSource(skill, cwd, source[1] === 'project', '.' + source[2])
    return {
      kind: 'filesystem',
      label: skill.source === 'custom' ? '文件系统 · filesystem（自定义目录）' : '文件系统 · filesystem',
    }
  }
  if (skill.source === 'bundled')
    return { kind: 'builtin', label: provider ? '内置技能 · ' + provider : '内置技能' }
  return provider ? { kind: 'provider', label: '技能源 · ' + provider } : unknown
}

function append(list, source) {
  if (list.length > maxSources) return
  const root = workspaces.get(source)
  if (
    list.some(
      (s) =>
        s.kind === source.kind &&
        s.location === source.location &&
        (root ? workspaces.get(s) === root : s.label === source.label),
    )
  )
    return
  if (root) {
    const label = source.label
    for (let n = 2; list.some((s) => s.label === source.label && s.location === source.location); n++)
      source.label = label + '（' + n + '）'
  }
  list.push(list.length === maxSources ? more : source)
}

export function recordSource(map, skill, cwd) {
  const name = skill.name
  if (!map.has(name)) map.set(name, [])
  const entries = map.get(name)
  try {
    append(entries, describe(skill, cwd))
  } catch {
    // Missing or incompatible provider metadata must never release a name.
    append(entries, unknown)
  }
}

export function occupants(name, external, installed, scan) {
  const result = installed ? [gitOccupant(installed)] : []
  if (external?.has(name)) {
    for (const source of external.occupants?.get(name) ?? [unknown]) append(result, source)
  }
  if (scan?.batch) {
    const entry = scan.batch.entries.get(name)
    if (entry?.item && !installed)
      append(result, {
        kind: 'update',
        label: '本次更新',
        location: gitLocation(entry.source, entry.item.path),
      })
  } else if (scan) {
    for (const item of scan.items) {
      if (item.name !== name) continue
      if (
        installed &&
        installed.source.url === scan.source.url &&
        installed.source.ref === scan.source.ref &&
        installed.path === item.path
      )
        continue
      append(result, { kind: 'scan', label: '本次扫描', location: gitLocation(scan.source, item.path) })
    }
  }
  return result
}
