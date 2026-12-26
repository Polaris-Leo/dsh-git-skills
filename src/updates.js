import { availableName, binding, declaredName } from './names.js'
import { occupants } from './conflicts.js'
import { projectUpdate } from './project-links.js'
import { check, Notice } from './git.js'

const sourceKey = ({ url, ref, subdir }) => JSON.stringify([url, ref, subdir])
const limit = '本批更新超过容量限制，请按仓库分别检查。'

// One batch occupies one preview slot. Only retain changed, previously installed
// directories, never whole per-repository cat-file buffers.
export class UpdateBatch {
  entries = new Map()
  bytes = 0
  count = 0
  done = 0

  constructor(installed, name) {
    const target = installed.find((i) => i.name === name)
    check(name === undefined || target, '该技能已移除，请刷新列表。')
    const groups = new Map()
    for (const old of installed) {
      const key = sourceKey(old.source)
      if (target && key !== sourceKey(target.source)) continue
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(old)
    }
    this.groups = [...groups.values()]
    check(this.groups.length, '当前没有已安装的技能。')
  }
  get complete() {
    return this.done === this.groups.length
  }

  async advance(fetch, signal) {
    check(!this.complete, '已完成检查，请查看更新结果。')
    const group = this.groups[this.done]
    let scan
    try {
      scan = await fetch(group[0].source)
    } catch (e) {
      signal?.throwIfAborted()
      for (const old of group)
        this.entries.set(old.name, {
          old,
          reason: e instanceof Notice ? e.message : '读取仓库失败，请检查来源和权限。',
        })
      this.done++
      return
    }
    for (const old of group) {
      const found = scan.items.find((i) => i.path === old.path && i.name === declaredName(old))
      // Never reallocate an installed command or mistake a normalized rename for an update.
      const item = found && { ...found, ...binding(old) }
      if (!item) {
        this.entries.set(old.name, { old, reason: '原位置未找到有效的同名技能，可能已改名、移动或被跳过。' })
      } else if (item.tree === old.tree) {
        this.entries.set(old.name, { old })
      } else {
        const size = item.files.reduce((n, f) => n + f.size, 0)
        if (this.bytes + size > 64 * 1024 * 1024 || this.count + item.files.length > 10000) {
          this.entries.set(old.name, { old, reason: limit })
          continue
        }
        this.bytes += size
        this.count += item.files.length
        const objects = new Map()
        for (const { oid } of item.files)
          if (!objects.has(oid)) objects.set(oid, Buffer.from(scan.objects.get(oid)))
        this.entries.set(old.name, { old, item, objects, source: old.source, commit: scan.commit })
      }
    }
    this.done++
  }

  // Keys are the commands shown in this preview. Keep the original install
  // record and row order when changing a key, including for root-level skills.
  replaceItems(changes) {
    this.entries = new Map(
      Array.from(this.entries, ([key, entry]) => {
        const next = changes.get(entry.item)
        return next ? [next.name, { ...entry, item: next }] : [key, entry]
      }),
    )
  }

  describe(external, used) {
    return Array.from(this.entries.values(), ({ old, item, commit, reason }) => {
      const linked = item && item.name === old.name && projectUpdate(external, old)
      const blocked = item && external?.has(item.name) && !linked
      const suggestion = blocked && availableName(item.name, used)
      if (suggestion) used.add(suggestion)
      return {
        ...binding(item ?? old),
        ...(item ? { updateFrom: old.name } : {}),
        path: old.path,
        source: old.source,
        enabled: old.enabled,
        previous: old.commit,
        commit,
        reason,
        ...(linked ? { projectLink: true } : {}),
        ...(blocked ? { occupants: occupants(item.name, external), suggestion } : {}),
        status: reason ? 'skipped' : !item ? 'same' : !external ? 'pending' : blocked ? 'conflict' : 'update',
      }
    })
  }
}
