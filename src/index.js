import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { occupiedNames } from './project-links.js'
import { Manager, endpoint } from './manager.js'
import { diagnoseCatalog } from './diagnostics.js'

export const inject = ['profileContext', 'skills', 'agents', 'workingDirectory']
export function apply(ctx) {
  const manager = new Manager(join(ctx.profileContext.dir, 'git-skills'), async (signal, targets = []) => {
    // A partial snapshot cannot rule out a collision. Retry only discovery, never the Git fetch.
    const timeout = AbortSignal.timeout(3000)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    for (const wait of [0, 150, 450]) {
      try {
        if (wait) await delay(wait, undefined, { signal: stop })
        stop.throwIfAborted()
        // Agent and project providers can expose commands absent from the global catalog.
        const lookups = [{}]
        for (const scope of ctx.agents.list()) {
          if (ctx.workingDirectory.host?.(scope.session)) continue
          lookups.push({ scope, cwd: ctx.workingDirectory.get(scope.session) })
        }
        const views = []
        for (const lookup of lookups) {
          const options = { ...lookup, signal: stop }
          const { skills, complete } = await ctx.skills.snapshot(options)
          stop.throwIfAborted()
          if (complete !== true) throw new Error('incomplete')
          views.push({ options, skills })
        }
        return await occupiedNames(ctx.skills, views, manager.provider, targets, stop)
      } catch {
        signal?.throwIfAborted()
        if (timeout.aborted) break
      }
    }
    return null
  })
  manager.diagnose = (signal) => diagnoseCatalog(ctx, signal)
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
