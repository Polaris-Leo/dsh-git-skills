import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, renameSync, watchFile, unwatchFile } from 'node:fs'
import { mkdir, rm, readFile, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { check, Notice, parseSkill, scanGit, sourceOf } from './git.js'
import { features, setFeature, carryFeatures, clearFeatures } from './features.js'
import {
  allocateNames,
  assertAvailable,
  availableName,
  bindName,
  declaredName,
  reservedNames,
  restoreBinding,
  sameLocation,
  strictNames,
  withAlias,
} from './names.js'
import { gitOccupant, occupants } from './conflicts.js'
import { projectUpdate } from './project-links.js'
import { UpdateBatch } from './updates.js'
import { detectProxy } from './proxy.js'

const stale = '列表已改变，请刷新后重试。'
const expired = '扫描已过期，请重新扫描。'
const provider = 'git-skills'
const historyLimit = 20
class CatalogUnavailable extends Notice {}
class NameConflict extends Notice {
  constructor(conflicts) {
    const first = conflicts[0]
    const subject = conflicts.length === 1 ? '/' + first.conflict + ' ' : conflicts.length + ' 个调用标识'
    const advice = conflicts.some((i) => i.suggestion)
      ? '可在冲突项中直接换用新标识，或处理占用后重新核对。'
      : '请按占用来源的提示处理后重新核对。'
    super(subject + '出现同名冲突，本次未保存。' + advice)
    // Older panels use the first conflict. New panels can resolve the whole set.
    this.details = conflicts.length === 1 ? first : { ...first, conflicts }
  }
}
const preview = (raw) => (raw.length > 65536 ? raw.slice(0, 65536) + '\n…（已截断）' : raw)

// A staged command can change. The installed snapshot is identified by
// repository, ref, path and declared name, never by a proposed command.
function classify(item, source, installed, external, final = false) {
  const location = installed.find((row) => sameLocation(row, source, item.path))
  const moved = location && declaredName(location) !== declaredName(item)
  const other = installed.find((row) => row !== location && row.name === item.name)
  const previous = moved ? undefined : location
  const linked = previous?.name === item.name && projectUpdate(external, previous, final)
  if (moved || other || (external?.has(item.name) && !linked)) {
    const sources = occupants(item.name, external, other)
    if (moved) sources.unshift(gitOccupant(location, true))
    return { status: 'conflict', occupants: sources, previous, canRename: !location }
  }
  if (!previous) return { status: external ? 'new' : 'pending', canRename: true }
  if (previous.tree === item.tree) return { status: 'same', previous }
  return { status: external ? 'update' : 'pending', previous, ...(linked ? { projectLink: true } : {}) }
}

// Reserve suffixes in scan order, including rows the user didn't submit.
// A late conflict and a subsequent retry must agree on the name for each path.
function describeScanItems(scan, installed, external, final = false) {
  const used = reservedNames(external, installed, scan)
  return scan.items.map(({ files, ...item }) => {
    const { previous, canRename, ...result } = classify(item, scan.source, installed, external, final)
    if (previous && previous.tree !== item.tree) result.updateFrom = previous.name
    if (external && result.status === 'conflict' && (canRename || result.updateFrom)) {
      result.suggestion = availableName(item.name, used)
      used.add(result.suggestion)
    }
    return { ...item, canRename: !!external && !!canRename, ...result }
  })
}

// Collect every conflict from the same catalog, even if all names became
// occupied after preview. At commit time only external occupancy can change.
function checkSelection(selected, scan, installed, external, final = false) {
  const conflicts = []
  const existing = new Map()
  let used
  let suggestions
  for (const { item, source } of selected) {
    if (final && !external.has(item.name)) continue
    const { status, occupants, previous } = classify(item, source, installed, external, final)
    if (status === 'conflict') {
      const conflict = { conflict: item.name, occupants }
      if (!scan.batch) {
        suggestions ??= new Map(
          describeScanItems(scan, installed, external, final).map((i) => [i.path, i.suggestion]),
        )
        if (suggestions.get(item.path)) conflict.suggestion = suggestions.get(item.path)
      } else if (previous && previous.tree !== item.tree) {
        used ??= reservedNames(external, installed, scan)
        conflict.suggestion = availableName(item.name, used)
        used.add(conflict.suggestion)
      }
      conflicts.push(conflict)
    } else {
      check(status === 'update' || (!scan.batch && status === 'new'), '技能已安装或与现有技能同名。')
      if (!final && previous) existing.set(item, previous)
    }
  }
  if (conflicts.length) throw new NameConflict(conflicts)
  return existing
}

export class Manager {
  pending = new Map()
  registryVersion = 0
  detectProxy = detectProxy
  diagnose = async () => []
  warn = (message) => console.warn(message)

  constructor(dir, external = async () => new Set()) {
    this.dir = dir
    this.external = external
    this.file = join(dir, 'state.json')
    this.proxyFile = join(dir, 'proxy.json')
    this.state = this.load()
    this.provider = {
      name: provider,
      list: async () => {
        this.refresh()
        return this.state.items
          .filter((i) => i.enabled)
          .map((i) => {
            const base = this.location(i.id)
            return {
              name: i.name,
              description: i.description,
              invocation: i.invocation,
              whenToUse: i.whenToUse,
              provider,
              source: 'custom',
              rank: 700,
              locator: i.id,
              path: join(base, 'SKILL.md'),
              resourceBase: { kind: 'directory', path: base },
            }
          })
      },
      get: async (candidate) => {
        const item = this.current(candidate.locator, candidate.name)
        if (!item) return
        try {
          const { content, metadata } = parseSkill(
            await readFile(join(this.location(item.id), 'SKILL.md'), 'utf8'),
          )
          if (!this.current(item.id, candidate.name)) return
          return { ...candidate, content, metadata }
        } catch (error) {
          if (this.current(item.id, candidate.name)) this.report(item, error)
          return undefined
        }
      },
    }
  }

  current(id, name) {
    this.refresh()
    return this.state.items.find((i) => i.id === id && i.name === name && i.enabled)
  }

  report(item, error) {
    const reason = error.code === 'ENOENT' ? '文件缺失' : '文件无法读取或格式无效'
    this.warn('技能 ' + item.name + ' 的 SKILL.md ' + reason + '，请移除后重新安装。')
  }

  // SQLite owns the OS lock only while this connection is open. A crash
  // releases it without having to guess the age or PID of another writer.
  lock() {
    let db
    try {
      db = new DatabaseSync(join(this.dir, 'writer.sqlite'))
      db.exec('BEGIN IMMEDIATE')
      return db
    } catch {
      db?.close()
      throw new Notice('无法锁定目录，请检查写入权限或稍后重试。')
    }
  }

  watch() {
    this.onChange = () => {
      try {
        this.refresh()
      } catch {
        this.warn('无法刷新 Git 技能目录，请检查状态文件。')
      }
    }
    watchFile(this.file, { persistent: false, interval: 350 }, this.onChange)
  }

  location(id) {
    check(/^[0-9a-f-]{36}$/.test(id), '快照编号无效。')
    return join(this.dir, 'snapshots', id)
  }
  load() {
    try {
      const state = JSON.parse(readFileSync(this.file, 'utf8'))
      check(typeof state.revision === 'string' && Array.isArray(state.items), '状态文件格式错误。')
      for (const i of state.items) this.location(i.id)
      return state
    } catch (e) {
      if (e.code === 'ENOENT') return { revision: 'initial', items: [] }
      throw e
    }
  }
  refresh() {
    const current = this.load()
    if (this.state.revision !== current.revision) {
      this.clearScans()
      this.state = current
      this.invalidate?.()
    }
  }
  expire(token) {
    clearTimeout(this.pending.get(token)?.timer)
    this.pending.delete(token)
  }
  clearScans() {
    for (const token of this.pending.keys()) this.expire(token)
  }
  dispose() {
    this.clearScans()
    if (this.onChange) unwatchFile(this.file, this.onChange)
  }
  lookup(token) {
    const scan = this.pending.get(token)
    check(scan && Date.now() < scan.until, expired)
    return scan
  }
  remember(scan) {
    check(this.pending.size < 4, '已有四份扫描结果，请关闭不需要的预览或等待过期。')
    const token = randomUUID()
    const until = scan.until ?? Date.now() + 600000
    this.pending.set(token, {
      ...scan,
      revision: this.state.revision,
      until,
      timer: setTimeout(() => this.expire(token), until - Date.now()).unref(),
    })
    return token
  }

  async fetchSource(source, signal) {
    let proxy
    if (source.url.startsWith('https://')) {
      proxy = (await this.proxyEnabled()) ? await this.detectProxy({ signal }) : null
      check(!proxy?.warning, proxy?.warning)
    }
    return scanGit(source, signal, undefined, proxy)
  }

  // One RPC per source keeps progress visible and avoids a long single request.
  async updates(input, signal) {
    check(input.revision === this.state.revision, stale)
    const token = input.token ?? this.remember({ batch: new UpdateBatch(this.state.items, input.name) })
    const { batch } = this.lookup(token)
    check(batch && !batch.complete, expired)
    try {
      await batch.advance((source) => this.fetchSource(sourceOf(source), signal), signal)
      signal?.throwIfAborted()
      this.refresh()
      this.lookup(token)
      if (!batch.complete) return { token, more: true, done: batch.done, total: batch.groups.length }
      return this.describe(token, await this.previewCatalog(signal, { batch }))
    } catch (error) {
      this.expire(token)
      throw error
    }
  }

  candidate(scan, key) {
    if (scan.batch) {
      const entry = scan.batch.entries.get(key)
      check(scan.batch.complete && entry?.item, expired)
      return entry
    }
    const item = scan.items.find((i) => i.path === key)
    check(item, expired)
    return { item, objects: scan.objects, source: scan.source, commit: scan.commit }
  }

  async requireCatalog(signal, targets) {
    const names = await this.external(signal, targets)
    if (!names) throw new CatalogUnavailable('DSH 技能目录暂不可用，未安装或更新任何技能。调用标识未改变。')
    return names
  }

  updateTargets(scan) {
    if (scan.batch) return [...scan.batch.entries.values()].filter((e) => e.item).map((e) => e.old)
    return this.state.items.filter((old) =>
      scan.items.some(
        (item) => sameLocation(old, scan.source, item.path) && declaredName(old) === declaredName(item),
      ),
    )
  }

  async previewCatalog(signal, scan) {
    const external = await this.external(signal, this.updateTargets(scan))
    const issues = external ? [] : await this.diagnose(signal)
    signal?.throwIfAborted()
    this.refresh()
    return { external, issues }
  }

  describe(token, { external, issues }) {
    const scan = this.lookup(token)
    const { batch, source, commit, warnings, history } = scan
    const undoCount = history?.position ?? 0
    const redoCount = (history?.steps.length ?? 0) - undoCount
    const preview = {
      token,
      issues,
      catalogReady: external !== null,
      undoCount,
      redoCount,
      canUndo: undoCount > 0,
      canRedo: redoCount > 0,
    }
    if (batch) {
      check(batch.complete, expired)
      return {
        ...preview,
        batch: true,
        total: batch.groups.length,
        items: batch.describe(external, reservedNames(external, this.state.items, scan)),
      }
    }
    // A partial catalog allows preview only. Pin the first complete assignment:
    // a new conflict at install time must never silently change a shown command.
    if (!scan.namesReady) {
      scan.items = allocateNames(scan.items, source, this.state.items, external)
      scan.namesReady = !!external
    }
    return {
      ...preview,
      source,
      commit,
      warnings,
      items: describeScanItems(scan, this.state.items, external),
    }
  }

  async setPreviewAlias(input, signal, updating) {
    const scan = this.lookup(input.token)
    check(scan.revision === input.revision && (scan.batch ? updating : scan.namesReady), expired)
    const { item, source } = this.candidate(scan, scan.batch ? input.name : input.path)
    check(item.name === input.name && item.path === input.path, expired)
    const old = this.state.items.find((row) => sameLocation(row, source, item.path))
    if (updating) {
      check(
        old && declaredName(old) === declaredName(item) && old.tree !== item.tree,
        '仅能为原位置、原名匹配且有更新的技能修改调用标识。',
      )
    } else {
      check(!old, '此位置已安装技能，请在已安装列表修改调用标识。')
    }
    const external = await this.requireCatalog(signal, this.updateTargets(scan))
    signal?.throwIfAborted()
    this.refresh()
    this.lookup(input.token)
    const next =
      updating && input.alias === null
        ? restoreBinding(item, old)
        : withAlias(item, input.alias, external, this.state.items, scan)
    return this.replacePreviewItems(input.token, new Map([[item, next]]), external)
  }

  async applyScanSuggestions({ token, revision, paths, chosen = [], rememberUndo }, signal) {
    const scan = this.lookup(token)
    check(scan.revision === revision && !scan.batch && scan.namesReady, expired)
    const invalid = '请选择本次扫描中尚未安装且可改名的技能。'
    check(Array.isArray(paths) && paths.length && paths.length <= scan.items.length, invalid)
    const targets = new Set(paths)
    const rows = scan.items.filter((i) => targets.has(i.path))
    check(targets.size === paths.length && rows.length === paths.length, invalid)
    check(
      Array.isArray(chosen) && chosen.length <= paths.length && chosen.every((p) => targets.has(p)),
      invalid,
    )
    const external = await this.requireCatalog(signal, this.updateTargets(scan))
    signal?.throwIfAborted()
    this.refresh()
    const current = this.describe(token, { external, issues: [] })
    const used = reservedNames(external, this.state.items, scan)
    const selected = new Set(chosen)
    // Reserve a free original command for the selected path, even if it is
    // hidden or comes last. Never take a name from a non-target preview row.
    const keep = new Map()
    const suggestions = new Map()
    for (const item of current.items) {
      // Keep per-row recommendations stable even when applying just one.
      if (item.suggestion) {
        suggestions.set(item.path, item.suggestion)
        used.add(item.suggestion)
      }
      if (!targets.has(item.path)) keep.set(item.name, item)
      else check(item.canRename, invalid)
    }
    for (const item of rows) {
      if (suggestions.has(item.path)) continue
      const owner = keep.get(item.name)
      if (!owner || (targets.has(owner.path) && selected.has(item.path))) keep.set(item.name, item)
    }
    const changes = new Map()
    for (const item of rows) {
      if (keep.get(item.name) === item) continue
      const name = suggestions.get(item.path) ?? availableName(item.name, used)
      used.add(name)
      changes.set(item, bindName(item, name))
    }
    return this.applySuggestions(token, changes, external, rememberUndo)
  }

  async applyUpdateSuggestions(input, signal) {
    const { token, targets } = input
    const scan = this.lookup(token)
    check(scan.revision === input.revision && (scan.batch ? scan.batch.complete : scan.namesReady), expired)
    const invalid = '请选择本次预览中可改名的升级项。'
    check(Array.isArray(targets) && targets.length && targets.length <= this.state.items.length, invalid)
    const pending = new Set(targets)
    check(pending.size === targets.length, invalid)

    // Use one fresh catalog for the whole preview. Never accept suggested
    // names from the client or rename newly blocked rows outside the request.
    const external = await this.requireCatalog(signal, this.updateTargets(scan))
    signal?.throwIfAborted()
    this.refresh()
    const current = this.describe(token, { external, issues: [] })
    const changes = new Map()
    for (const row of current.items) {
      if (!row.updateFrom || !pending.delete(row.updateFrom)) continue
      if (row.status === 'update') continue // The original command is free again.
      check(row.status === 'conflict' && row.suggestion, invalid)
      const { item } = this.candidate(scan, scan.batch ? row.name : row.path)
      changes.set(item, bindName(item, row.suggestion))
    }
    check(!pending.size, invalid)
    return this.applySuggestions(token, changes, external, input.rememberUndo)
  }

  applySuggestions(token, changes, external, rememberUndo) {
    if (rememberUndo !== true) return this.replacePreviewItems(token, changes, external)
    // Each map shares the pinned files with the preview. An empty map still
    // represents a selection change when an occupied command was released.
    const { history } = this.lookup(token)
    const steps = history ? history.steps.slice(0, history.position) : []
    steps.push(changes)
    if (steps.length > historyLimit) steps.shift()
    return this.replacePreviewItems(token, changes, external, { steps, position: steps.length })
  }

  async moveSuggestions({ token, revision }, signal, redo) {
    const scan = this.lookup(token)
    const { history } = scan
    check(scan.revision === revision && history, expired)
    const step = history.steps[redo ? history.position : history.position - 1]
    check(step, expired)
    const external = await this.requireCatalog(signal, this.updateTargets(scan))
    signal?.throwIfAborted()
    this.refresh()
    // Replay exact bindings, never reallocate a different suffix on redo.
    // describe() will flag any new conflicts against the fresh catalog.
    const changes = redo ? step : new Map(Array.from(step, ([before, after]) => [after, before]))
    return this.replacePreviewItems(token, changes, external, {
      steps: history.steps,
      position: history.position + (redo ? 1 : -1),
    })
  }

  // Rotate the token once, only after every edit has been validated.
  replacePreviewItems(token, changes, external, history) {
    const scan = this.lookup(token)
    scan.history = history
    if (scan.batch) scan.batch.replaceItems(changes)
    else scan.items = scan.items.map((row) => changes.get(row) ?? row)
    this.expire(token)
    return this.describe(this.remember(scan), { external, issues: [] })
  }

  async proxyEnabled() {
    try {
      const { enabled } = JSON.parse(await readFile(this.proxyFile, 'utf8'))
      check(typeof enabled === 'boolean', '代理开关配置无效，请重新保存。')
      return enabled
    } catch (error) {
      if (error.code === 'ENOENT') return true
      throw new Notice('无法读取代理开关配置，请检查文件和权限。')
    }
  }

  async proxyStatus(signal) {
    const { server, source, warning } = await this.detectProxy({ signal })
    return { enabled: await this.proxyEnabled(), server, source, warning }
  }

  async setProxy(enabled, signal) {
    check(typeof enabled === 'boolean', '代理开关值无效。')
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const temp = this.proxyFile + '.' + randomUUID()
    try {
      await writeFile(temp, JSON.stringify({ enabled }), { flag: 'wx', mode: 0o600 })
      signal?.throwIfAborted()
      renameSync(temp, this.proxyFile)
    } finally {
      await rm(temp, { force: true })
    }
    return this.proxyStatus(signal)
  }

  list() {
    return {
      revision: this.state.revision,
      // Keep local paths and repository URLs out of browser preference keys.
      repoIds: Object.fromEntries(
        this.state.items.map(({ name, source }) => [
          name,
          createHash('sha256')
            .update(JSON.stringify([this.dir, source.url, source.ref, source.subdir || '']))
            .digest('hex'),
        ]),
      ),
      items: this.state.items.map((item) => ({ ...item, ...features(this.dir, item) })),
    }
  }

  async run(action, input = {}, signal) {
    if (action === 'proxyStatus') return this.proxyStatus(signal)
    if (action === 'list') {
      this.refresh()
      return this.list()
    }
    if (action === 'discard') {
      this.expire(input.token)
      return true
    }
    if (action === 'preview') {
      this.refresh()
      if (input.token) {
        const scan = this.lookup(input.token)
        const { item, objects } = this.candidate(scan, scan.batch ? input.name : input.path)
        return preview(objects.get(item.files.find((f) => f.path === 'SKILL.md').oid).toString())
      }
      const item = this.state.items.find((i) => i.name === input.name)
      check(item, stale)
      try {
        const raw = await readFile(join(this.location(item.id), 'SKILL.md'), 'utf8')
        parseSkill(raw)
        return preview(raw)
      } catch (error) {
        this.refresh()
        check(
          this.state.items.some((i) => i.id === item.id),
          stale,
        )
        this.report(item, error)
        return 'SKILL.md 缺失、无法读取或格式无效，请移除后重新安装。'
      }
    }
    check(!this.busy, '另一个操作正在进行，请稍后重试。')
    this.busy = true
    try {
      if (action === 'setProxy') return await this.setProxy(input.enabled, signal)
      this.refresh()
      if (action === 'updates') return await this.updates(input, signal)
      if (action === 'recheck') {
        const scan = this.lookup(input.token)
        return this.describe(input.token, await this.previewCatalog(signal, scan))
      }
      if (action === 'scan') {
        check(this.pending.size < 4, '已有四份扫描结果，请关闭不需要的预览或等待过期。')
        const scan = await this.fetchSource(sourceOf(input), signal)
        if (input.compatibleNames === false) strictNames(scan)
        const catalog = await this.previewCatalog(signal, scan)
        const token = this.remember(scan)
        return this.describe(token, catalog)
      }
      check(input.revision === this.state.revision, stale)
      if (action === 'applyScanSuggestions') return await this.applyScanSuggestions(input, signal)
      if (action === 'applyUpdateSuggestions') return await this.applyUpdateSuggestions(input, signal)
      if (action === 'undoSuggestions' || action === 'redoSuggestions')
        return await this.moveSuggestions(input, signal, action === 'redoSuggestions')
      if (action === 'setScanAlias' || action === 'setUpdateAlias')
        return await this.setPreviewAlias(input, signal, action === 'setUpdateAlias')
      if (action === 'setFeature') {
        const lock = this.lock()
        try {
          const current = this.load()
          const item = current.items.find((i) => i.id === input.id && i.name === input.name)
          check(current.revision === input.revision && item, stale)
          signal?.throwIfAborted()
          setFeature(this.dir, item, input)
        } finally {
          lock.close()
        }
      } else await this.change(action, input, signal)
      return this.list()
    } catch (error) {
      // Only diagnose after change() rolls back staging and releases its write lock.
      if (error instanceof CatalogUnavailable) error.issues = await this.diagnose(signal)
      throw error
    } finally {
      this.busy = false
    }
  }

  async change(action, input, signal) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const lock = this.lock()
    const revision = randomUUID()
    const temp = this.file + '.' + revision
    const created = []
    let committed = false
    try {
      check(this.load().revision === input.revision, stale)
      const old = this.state.items
      let items = [...old]
      const names = new Set()
      let scan
      let selected
      if (action === 'install' || action === 'update') {
        scan = this.lookup(input.token)
        const updating = action === 'update'
        check(updating || scan.namesReady, '请先重新核对技能目录和调用标识。')
        check(scan.revision === input.revision && !!scan.batch === updating, expired)
        const keys = updating ? input.names : input.paths
        const max = updating ? scan.batch.entries.size : scan.items.length
        check(Array.isArray(keys) && keys.length && keys.length <= max, '请选择要安装或更新的技能。')
        selected = keys.map((key) => this.candidate(scan, key))
        for (const { item } of selected) names.add(item.name)
        check(names.size === selected.length, '请选择有效且名称不重复的技能。')
        const targets = old.filter((row) => names.has(row.name))
        const external = await this.requireCatalog(signal, targets)
        const existing = checkSelection(selected, scan, old, external)
        for (const { item, objects, source, commit } of selected) {
          const previous = existing.get(item)
          const id = randomUUID()
          const dir = this.location(id)
          await mkdir(dirname(dir), { recursive: true })
          await mkdir(dir)
          created.push({ dir, id })
          for (const f of item.files) {
            signal?.throwIfAborted()
            const dest = join(dir, f.path)
            await mkdir(dirname(dest), { recursive: true })
            await writeFile(dest, objects.get(f.oid), {
              flag: 'wx',
              mode: f.mode === '100755' ? 0o700 : 0o600,
            })
          }
          const { files, ...summary } = item
          if (previous) carryFeatures(this.dir, previous, { id })
          const { whenToUse } = parseSkill(await readFile(join(dir, 'SKILL.md'), 'utf8'))
          items = items.filter((i) => i !== previous)
          items.push({
            ...summary,
            id,
            whenToUse,
            enabled: previous?.enabled ?? true,
            commit,
            source,
          })
        }
      } else {
        const target = items.find((i) => i.name === input.name)
        check(target, stale)
        if (action === 'remove') items = items.filter((i) => i !== target)
        else if (action === 'rename') {
          check(target.id === input.id, stale)
          const next = withAlias(target, input.alias, await this.requireCatalog(signal), items)
          names.add(next.name)
          items = items.map((row) => (row === target ? next : row))
        } else {
          check(action === 'toggle' && typeof input.enabled === 'boolean', '无效操作。')
          items = items.map((i) => (i === target ? { ...i, enabled: input.enabled } : i))
        }
      }
      const next = { revision, items: items.sort((a, b) => a.name.localeCompare(b.name)) }
      await writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 })
      // Do all asynchronous staging first. No host callbacks can run between
      // the final version check and the synchronous atomic rename.
      if (names.size) {
        const version = this.registryVersion
        const targets = action === 'rename' ? [] : old.filter((row) => names.has(row.name))
        const external = await this.requireCatalog(signal, targets)
        // If a new registration also occupied the proposed name, surface that
        // actionable conflict first. Both cases still abort the entire write.
        if (action === 'rename') {
          for (const name of names) assertAvailable(name, external, old)
        } else checkSelection(selected, scan, old, external, true)
        check(version === this.registryVersion, stale)
      }
      if (scan) this.lookup(input.token)
      signal?.throwIfAborted()
      check(this.load().revision === input.revision, stale)
      renameSync(temp, this.file)
      committed = true
      this.state = next
      this.clearScans()
      this.invalidate?.()
      for (const i of old) {
        if (items.some((row) => row.id === i.id)) continue
        clearFeatures(this.dir, i.id)
        await rm(this.location(i.id), { recursive: true, force: true }).catch(() => {})
      }
      return next
    } finally {
      if (!committed)
        await Promise.allSettled([
          rm(temp, { force: true }),
          ...created.map(({ dir, id }) => {
            clearFeatures(this.dir, id)
            return rm(dir, { recursive: true, force: true })
          }),
        ])
      lock.close()
    }
  }
}

export function endpoint(manager, writable, lifetime) {
  return async (action, input, signal, peer) => {
    try {
      check(peer?.principal?.kind === 'owner', '仅 DSH 所有者可以管理技能。')
      check(['list', 'preview', 'proxyStatus'].includes(action) || writable(), '当前设置只读。')
      const stop = AbortSignal.any([signal, lifetime])
      stop.throwIfAborted()
      return { ok: true, value: await manager.run(action, input, stop) }
    } catch (e) {
      return {
        ok: false,
        error: {
          code: e instanceof Notice ? 'git-skills/rejected' : 'git-skills/internal',
          message: e instanceof Notice ? e.message : '操作失败，请检查仓库地址、文件格式及目录权限。',
          details:
            e instanceof CatalogUnavailable
              ? { issues: e.issues }
              : e instanceof NameConflict
                ? e.details
                : e instanceof Notice && e.suggestion
                  ? { suggestion: e.suggestion, occupants: e.occupants }
                  : {},
        },
      }
    }
  }
}
