import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { lstatSync, realpathSync } from 'node:fs'
import { recordSource } from './conflicts.js'
import { declaredName } from './names.js'

const run = promisify(execFile)

// Inspect the checkout only. Never fetch, run hooks or inherit a caller's Git directory.
async function git(cwd, signal, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  const { stdout } = await run('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', ...args], {
    cwd,
    signal,
    env,
    timeout: 1000,
    maxBuffer: 8192,
    windowsHide: true,
  })
  return stdout.replace(/\r?\n$/, '')
}

async function repository(url) {
  // A raw Git origin such as owner/repo is a relative file path, not
  // the GitHub shorthand accepted by the installation form.
  if (url !== url.trim() || /[\p{Cc}\p{Cf}?#]/u.test(url)) throw new Error('Invalid origin')
  if (isAbsolute(url)) return realpath(url)
  if (url.startsWith('file:///')) return realpath(fileURLToPath(url))
  // GitHub has interchangeable HTTPS and Git SSH clone URLs. Other hosts
  // can have case-sensitive paths or distinguish foo from foo.git.
  const match = url.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+)$/i,
  )
  return match ? 'github:' + match[1].replace(/\.git$/i, '').toLowerCase() : 'remote:' + url
}

async function checkoutMatches(dir, installed, signal) {
  const root = await realpath(await git(dir, signal, 'rev-parse', '--show-toplevel'))
  const path = relative(root, dir).split(sep).join('/') || '.'
  if (path !== installed.path) return false
  const file = await git(dir, signal, 'ls-tree', 'HEAD', '--', 'SKILL.md')
  if (!/^100(?:644|755) blob [0-9a-f]+\tSKILL\.md$/.test(file)) return false
  const { url, ref } = installed.source
  const expected = await repository(url)
  if (root !== expected) {
    const origin = await git(
      dir,
      signal,
      'config',
      '--local',
      '--no-includes',
      '--get-all',
      'remote.origin.url',
    )
    if (origin.includes('\n') || (await repository(origin)) !== expected) return false
  }
  if (ref === 'HEAD') return true
  const head = await git(dir, signal, 'rev-parse', '--verify', 'HEAD')
  return head === (await git(dir, signal, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}'))
}

function projectEntry(skill, cwd) {
  const base = skill.resourceBase
  const root = skill.source === 'project-dsh' ? '.dsh' : skill.source === 'project-agents' ? '.agents' : null
  if (
    !root ||
    typeof cwd !== 'string' ||
    !isAbsolute(cwd) ||
    skill.provider !== 'filesystem' ||
    base?.kind !== 'directory' ||
    base.host !== undefined
  )
    return false
  if (
    typeof base.path !== 'string' ||
    typeof skill.path !== 'string' ||
    !isAbsolute(base.path) ||
    !isAbsolute(skill.path)
  )
    return false
  const project = dirname(dirname(dirname(base.path)))
  const sub = relative(project, cwd)
  return (
    dirname(base.path) === join(project, root, 'skills') &&
    !isAbsolute(sub) &&
    sub !== '..' &&
    !sub.startsWith('..' + sep)
  )
}

async function sameLink(skill, installed, cache, links, signal) {
  const link = skill.resourceBase.path
  if (!(await lstat(link)).isSymbolicLink()) return false
  const dir = await realpath(link)
  const file = join(dir, 'SKILL.md')
  if (!(await lstat(file)).isFile() || (await realpath(skill.path)) !== file) return false
  // The cache lives only for one catalog read. Re-resolve links at every write barrier.
  const key = JSON.stringify([installed.id, dir])
  if (!cache.has(key)) cache.set(key, await checkoutMatches(dir, installed, signal))
  if (!cache.get(key)) return false
  if (!links.has(installed.id)) links.set(installed.id, new Map())
  const paths = links.get(installed.id)
  if (paths.has(link) && paths.get(link) !== dir) return false
  paths.set(link, dir)
  return true
}

// snapshot() reports winners only. A second, lower-ranked source must be able
// to veto an exception. Unsupported host internals never grant an exception.
async function checkLayers(registry, views, potential, own, signal, occupants) {
  const blockers = new Map()
  const cache = new Map()
  const links = new Map()
  for (const { options, skills } of views) {
    const seen = new Set()
    const layers = [registry.layers.global, ...registry.layers.chainLayers(options.scope)]
    for (const layer of layers) {
      const result = await registry.listLayerCandidates(layer, options)
      if (result.cacheable !== true) return
      for (const { candidate, provider } of result.entries) {
        const old = potential.get(candidate.name)
        if (!old || provider === own) continue
        if (
          provider?.name !== candidate.provider ||
          !projectEntry(candidate, options.cwd) ||
          !(await sameLink(candidate, old, cache, links, signal).catch(() => false))
        ) {
          recordSource(blockers, candidate, options.cwd)
        } else seen.add(candidate.resourceBase.path)
      }
    }
    for (const skill of skills) {
      const old = potential.get(skill.name)
      if (!old || skill.provider === own.name) continue
      if (
        !projectEntry(skill, options.cwd) ||
        !seen.has(skill.resourceBase.path) ||
        !(await sameLink(skill, old, cache, links, signal).catch(() => false))
      )
        recordSource(blockers, skill, options.cwd)
    }
  }
  // Narrow the visible sources only after a complete check. A valid link
  // may be the snapshot winner while a different entry vetoes its update.
  for (const [name, sources] of blockers) {
    occupants.set(name, sources)
    links.delete(potential.get(name).id)
  }
  return links
}

// Keep every occupied name reserved for installs and renames. Exceptions
// belong to the previous snapshot ID, never to the command name alone.
export async function occupiedNames(registry, views, own, targets, signal) {
  const names = new Set()
  names.occupants = new Map()
  const installed = new Map(targets.map((i) => [i.name, i]))
  const potential = new Map()
  for (const { options, skills } of views) {
    for (const skill of skills) {
      if (skill.provider === own.name) continue
      names.add(skill.name)
      recordSource(names.occupants, skill, options.cwd)
      const old = installed.get(skill.name)
      if (!old || declaredName(old) !== skill.name) continue
      if (projectEntry(skill, options.cwd)) potential.set(skill.name, old)
    }
  }
  if (potential.size) {
    names.projectLinks = await checkLayers(registry, views, potential, own, signal, names.occupants).catch(
      () => undefined,
    )
  }
  signal.throwIfAborted()
  return names
}

export function projectUpdate(external, previous, final = false) {
  const links = previous && external?.projectLinks?.get(previous.id)
  if (!links?.size) return false
  // Another scope's asynchronous discovery may have outlived a link change.
  // Do this last check in the same synchronous section as the state rename.
  if (final) {
    try {
      for (const [link, dir] of links) {
        if (
          !lstatSync(link).isSymbolicLink() ||
          realpathSync.native(link) !== dir ||
          !lstatSync(join(dir, 'SKILL.md')).isFile()
        )
          return false
      }
    } catch {
      return false
    }
  }
  return true
}
