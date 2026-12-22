import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, readFile, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { check, Notice, parseSkill, scanGit, sourceOf } from './git.js'

const stale = '列表已改变，请刷新后重试。'
const expired = '扫描已过期，请重新扫描。'
const provider = 'git-skills'
const preview = (raw) => (raw.length > 65536 ? raw.slice(0, 65536) + '\n…（已截断）' : raw)

function classify(item, source, installed, external) {
  const old = installed.find((row) => row.name === item.name)
  if (!old) return external.has(item.name) ? 'conflict' : 'new'
  if (old.source.url !== source.url || old.source.ref !== source.ref || old.path !== item.path)
    return 'conflict'
  return old.tree === item.tree ? 'same' : 'update'
}

export class Manager {
  constructor(dir, external = async () => new Set()) {
    this.dir = dir
    this.external = external
    this.file = join(dir, 'state.json')
    this.state = this.load()
    this.provider = {
      name: provider,
      list: async () =>
        this.state.items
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
          }),
      get: async (candidate) => {
        const item = this.state.items.find((i) => i.id === candidate.locator && i.enabled)
        if (!item) return
        try {
          const { content, metadata } = parseSkill(
            await readFile(join(this.location(item.id), 'SKILL.md'), 'utf8'),
          )
          if (!this.state.items.includes(item)) return
          return { ...candidate, content, metadata }
        } catch {
          return undefined
        }
      },
    }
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
      this.state = current
      this.invalidate?.()
    }
  }
  dispose() {
    clearTimeout(this.expiry)
    this.pending = undefined
  }
  async run(action, input = {}, signal) {
    if (action === 'list') {
      this.refresh()
      return this.state
    }
    if (action === 'preview') {
      if (input.token) {
        const scan = this.pending
        check(scan && scan.token === input.token, expired)
        const item = scan.items.find((i) => i.path === input.path)
        check(item, expired)
        return preview(scan.objects.get(item.files.find((f) => f.path === 'SKILL.md').oid).toString())
      }
      const item = this.state.items.find((i) => i.name === input.name)
      check(item, stale)
      return preview(await readFile(join(this.location(item.id), 'SKILL.md'), 'utf8'))
    }
    check(!this.busy, '另一个操作正在进行，请稍后重试。')
    this.busy = true
    try {
      this.refresh()
      if (action === 'scan') {
        const source = sourceOf(input)
        const scan = await scanGit(source, signal)
        const external = await this.external()
        signal?.throwIfAborted()
        this.dispose()
        const token = randomUUID()
        this.pending = { ...scan, token, revision: this.state.revision }
        this.expiry = setTimeout(() => this.dispose(), 600000).unref()
        return {
          source,
          token,
          commit: scan.commit,
          warnings: scan.warnings,
          items: scan.items.map(({ files, ...i }) => ({
            ...i,
            status: classify(i, source, this.state.items, external),
          })),
        }
      }
      check(input.revision === this.state.revision, stale)
      return await this.change(action, input, signal)
    } finally {
      this.busy = false
    }
  }

  async change(action, input, signal) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const lock = join(this.dir, '.lock')
    await mkdir(lock).catch(() => {
      throw new Notice('无法锁定目录，请检查写入权限或稍后重试。')
    })
    const revision = randomUUID()
    const temp = this.file + '.' + revision
    const created = []
    let committed = false
    try {
      check(this.load().revision === input.revision, stale)
      const old = this.state.items
      let items = [...old]
      if (action === 'install') {
        const scan = this.pending
        check(scan && input.token === scan.token && scan.revision === input.revision, expired)
        check(
          Array.isArray(input.paths) && input.paths.length && input.paths.length <= scan.items.length,
          '请选择要安装的技能。',
        )
        const names = new Set()
        const external = await this.external()
        for (const path of input.paths) {
          const item = scan.items.find((i) => i.path === path)
          check(item && !names.has(item.name), '请选择有效且名称不重复的技能。')
          names.add(item.name)
          check(
            ['new', 'update'].includes(classify(item, scan.source, old, external)),
            '技能已安装或与现有技能同名。',
          )
          const id = randomUUID()
          const dir = this.location(id)
          await mkdir(dirname(dir), { recursive: true })
          await mkdir(dir)
          created.push(dir)
          for (const f of item.files) {
            signal?.throwIfAborted()
            const dest = join(dir, f.path)
            await mkdir(dirname(dest), { recursive: true })
            await writeFile(dest, scan.objects.get(f.oid), {
              flag: 'wx',
              mode: f.mode === '100755' ? 0o700 : 0o600,
            })
          }
          const { files, ...summary } = item
          const previous = old.find((i) => i.name === item.name)
          const { whenToUse } = parseSkill(await readFile(join(dir, 'SKILL.md'), 'utf8'))
          items = items.filter((i) => i.name !== item.name)
          items.push({
            ...summary,
            id,
            whenToUse,
            enabled: previous?.enabled ?? true,
            commit: scan.commit,
            source: scan.source,
          })
        }
      } else {
        const target = items.find((i) => i.name === input.name)
        check(target, stale)
        if (action === 'remove') items = items.filter((i) => i !== target)
        else {
          check(action === 'toggle' && typeof input.enabled === 'boolean', '无效操作。')
          items = items.map((i) => (i === target ? { ...i, enabled: input.enabled } : i))
        }
      }
      const next = { revision, items: items.sort((a, b) => a.name.localeCompare(b.name)) }
      await writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 })
      signal?.throwIfAborted()
      await rename(temp, this.file)
      committed = true
      this.state = next
      this.dispose()
      this.invalidate?.()
      for (const i of old) {
        if (!items.some((row) => row.id === i.id))
          await rm(this.location(i.id), { recursive: true, force: true }).catch(() => {})
      }
      return next
    } finally {
      if (!committed)
        await Promise.allSettled([
          rm(temp, { force: true }),
          ...created.map((dir) => rm(dir, { recursive: true, force: true })),
        ])
      await rm(lock, { recursive: true, force: true })
    }
  }
}

export function endpoint(manager, writable, lifetime) {
  return async (action, input, signal, peer) => {
    try {
      check(peer?.principal?.kind === 'owner', '仅 DSH 所有者可以管理技能。')
      check(['list', 'preview'].includes(action) || writable(), '当前设置只读。')
      const stop = AbortSignal.any([signal, lifetime])
      stop.throwIfAborted()
      return { ok: true, value: await manager.run(action, input, stop) }
    } catch (e) {
      return {
        ok: false,
        error: {
          code: e instanceof Notice ? 'git-skills/rejected' : 'git-skills/internal',
          message: e instanceof Notice ? e.message : '操作失败，请检查仓库地址、文件格式及目录权限。',
          details: {},
        },
      }
    }
  }
}
