import { join } from 'node:path'
import { Manager, endpoint } from './manager.js'

export const inject = ['profileContext', 'skills']
export function apply(ctx) {
  const manager = new Manager(join(ctx.profileContext.dir, 'git-skills'), async () => {
    const skills = await ctx.skills.list()
    return new Set(skills.filter((s) => s.provider !== manager.provider.name).map((s) => s.name))
  })
  ctx.skills.registerProvider((control) => {
    // DSH rc.4 caches slash candidates per session separately from its host registry.
    // Announce a plugin contribution change only after the new catalog is readable.
    manager.invalidate = () => {
      if (control.signal.aborted) return
      control.invalidate()
      ctx.emit('plugin-manager/changed', { reason: 'plugin', gitSkillsChanged: true })
    }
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
