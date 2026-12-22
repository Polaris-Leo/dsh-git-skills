import { join } from 'node:path'
import { check } from './git.js'
import { Manager, endpoint } from './manager.js'

export const inject = ['profileContext', 'skills']
export function apply(ctx) {
  const manager = new Manager(join(ctx.profileContext.dir, 'git-skills'), async () => {
    const { skills, complete } = await ctx.skills.snapshot()
    check(complete, '技能目录尚未加载完整，请稍后重新扫描。')
    return new Set(skills.filter((s) => s.provider !== manager.provider.name).map((s) => s.name))
  })
  ctx.on('skills/change', () => {
    manager.registryVersion++
  })
  ctx.skills.registerProvider((control) => {
    // DSH caches slash candidates per session separately from its host registry.
    // Announce a plugin contribution change only after the new catalog is readable.
    manager.invalidate = () => {
      if (control.signal.aborted) return
      control.invalidate()
      ctx.emit('plugin-manager/changed', { reason: 'plugin', gitSkillsChanged: true })
    }
    manager.watch()
    control.signal.addEventListener('abort', () => manager.dispose(), { once: true })
    ctx.inject(['connection', 'webServer', 'settings'], (child) => {
      const web = child.extend({ webServer: child.get('webServer') })
      web.get('connection').rpc.handle(
        '/git-skills',
        endpoint(manager, () => web.settings.writable === true, control.signal),
      )
    })
    return manager.provider
  })
}
