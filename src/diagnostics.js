// Only inspect the global providers used by snapshot({signal}). DSH rc.3/4 expose
// this registry internally. Never change it or use probe results to approve a write.
const knownCodes = new Set([
  'EACCES',
  'EPERM',
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'ENOSPC',
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
  'ENAMETOOLONG',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'ECONNRESET',
])
export const credentialLike = (text) => /(?:^|[^\p{L}\p{N}])(?:npm_|gh[pousr]_|github_pat_|sk-)/iu.test(text)
export function safeName(raw) {
  return typeof raw === 'string' &&
    raw.length <= 96 &&
    /^(?:@[\w.-]+\/)?[\p{L}\p{N}_.-]+$/u.test(raw) &&
    !credentialLike(raw)
    ? raw
    : ''
}

// Office suppresses repeated warnings. A recent code is only a hint when the
// same provider is still incomplete. Do not expose paths, log text or exceptions.
function recentCode(ctx, source) {
  const office = source === 'dsh-office'
  if (!office && source !== 'filesystem') return
  try {
    const now = Date.now()
    const log = ctx.logger?.buffer
    if (!Array.isArray(log)) return
    const record = log.findLast(
      ({ type, ts, name, args }) =>
        type === 'warn' &&
        ts <= now &&
        now - ts <= 300000 &&
        typeof args?.[0] === 'string' &&
        (office
          ? name === 'skill-office' && args[0].startsWith('skill-office: skill "office" is unavailable:')
          : name === 'skill-filesystem' &&
            /^(skill root "|skill-filesystem: (failed to watch|watcher for ))/.test(args[0])),
    )
    const code = record?.args[0].match(/\b(E[A-Z]+):/)?.[1]
    if (knownCodes.has(code)) return code
  } catch {
    // Older hosts can omit the log buffer.
  }
}

async function probe(ctx, provider, signal) {
  const source = safeName(provider.name)
  try {
    const result = await provider.list({ signal })
    if (Array.isArray(result)) return
    if (Array.isArray(result?.candidates)) {
      if (result.complete === true) return
      if (result.complete === false) {
        const hint = recentCode(ctx, source)
        return { source, kind: 'partial', ...(hint ? { hint } : {}) }
      }
    }
    return { source, kind: 'invalid' }
  } catch (error) {
    const code = error?.code
    return { source, kind: 'error', ...(knownCodes.has(code) ? { code } : {}) }
  }
}

export async function diagnoseCatalog(ctx, signal) {
  signal?.throwIfAborted()
  const unknown = [{ source: '', kind: 'unknown' }]
  try {
    const entries = ctx.skills.layers?.global?.providers
    if (typeof entries?.values !== 'function') return unknown
    const providers = []
    let truncated = false
    for (const entry of entries.values()) {
      if (providers.length >= 24) {
        truncated = true
        break
      }
      const p = entry?.provider
      if (typeof p?.list === 'function' && typeof p.name === 'string') providers.push(p)
    }
    // One shared budget also bounds providers that ignore cancellation.
    const deadline = AbortSignal.timeout(1200)
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
    const results = providers.map((p) => ({ source: safeName(p.name), kind: 'timeout' }))
    let finish
    const stopped = new Promise((resolve) => {
      finish = resolve
    })
    stop.addEventListener('abort', finish, { once: true })
    try {
      const pending = providers.map(async (p, i) => {
        const issue = await probe(ctx, p, stop)
        if (!stop.aborted) results[i] = issue
      })
      await Promise.race([Promise.all(pending), stopped])
    } finally {
      stop.removeEventListener('abort', finish)
    }
    signal?.throwIfAborted()
    const issues = results.filter(Boolean)
    if (truncated) issues.push({ source: '', kind: 'limit' })
    return issues.length ? issues : unknown
  } catch {
    signal?.throwIfAborted()
    return unknown
  }
}
