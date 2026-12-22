import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isIPv6 } from 'node:net'
import { join } from 'node:path'

const execute = promisify(execFile)
async function readSettings(file, args, signal) {
  const { stdout } = await execute(file, args, {
    timeout: 1800,
    maxBuffer: 256 * 1024,
    windowsHide: true,
    signal,
  })
  return stdout
}

function address(host, port, socks = false) {
  if (!host || !/^\d+$/.test(port) || +port < 1 || +port > 65535) return ''
  if (isIPv6(host)) host = '[' + host + ']'
  if (!/^(?:[\w.-]+|\[[\da-f:]+\])$/i.test(host)) return ''
  return (socks ? 'socks5h' : 'http') + '://' + host + ':' + port
}

function apple(text) {
  const keys = Object.fromEntries(
    [...text.matchAll(/^\s*(\w+)\s+:\s+(.+)$/gm)].map((m) => [m[1], m[2].trim()]),
  )
  const bypass = Array.from(text.matchAll(/^\s*\d+\s+:\s+([^\n]+)/gm), (m) => m[1].trim())
  const get = (key) =>
    keys[key + 'Enable'] === '1' && address(keys[key + 'Proxy'], keys[key + 'Port'], key === 'SOCKS')
  return {
    url: get('HTTPS') || get('SOCKS') || get('HTTP'),
    bypass,
    simple: keys.ExcludeSimpleHostnames === '1',
    auto: keys.ProxyAutoConfigEnable === '1' || keys.ProxyAutoDiscoveryEnable === '1',
    manual: ['HTTPS', 'HTTP', 'SOCKS'].some((k) => keys[k + 'Enable'] === '1'),
  }
}

function windows(text) {
  const get = (key) => text.match(new RegExp('^\\s*' + key + '\\s+REG_\\w+\\s+(.+)$', 'im'))?.[1].trim() || ''
  const manual = Number(get('ProxyEnable')) === 1
  const list = manual ? get('ProxyServer') : ''
  const byType = Object.fromEntries(list.split(';').map((part) => part.trim().split('=')))
  const url = list.includes('=')
    ? byType.https || (byType.socks && 'socks5h://' + byType.socks) || byType.http
    : list
  const bypass = get('ProxyOverride')
    .split(';')
    .map((s) => s.trim())
  return { url, bypass, simple: bypass.includes('<local>'), auto: !!get('AutoConfigURL'), manual }
}

function gnome(text) {
  const get = (group, key) =>
    text
      .split('\n')
      .find((l) => l.startsWith('org.gnome.system.proxy' + group + ' ' + key + ' '))
      ?.trim()
      .split(/\s+/)
      .slice(2)
      .join(' ')
      .replace(/^'|'$/g, '')
  const mode = get('', 'mode')
  const server = (group) => address(get(group, 'host'), get(group, 'port'), group === '.socks')
  const url = mode === 'manual' && (server('.https') || server('.socks') || server('.http'))
  const bypass = Array.from((get('', 'ignore-hosts') || '').matchAll(/'([^']+)'/g), (m) => m[1])
  return { url, bypass, auto: mode === 'auto', manual: mode === 'manual' }
}

async function nativeProxy(platform, env, read, signal) {
  if (platform === 'darwin') return apple(await read('/usr/sbin/scutil', ['--proxy'], signal))
  if (platform === 'win32') {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    return windows(
      await read(join(env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'), ['query', key], signal),
    )
  }
  if (platform === 'linux' && /gnome|unity|cinnamon/i.test(env.XDG_CURRENT_DESKTOP || '')) {
    return gnome(await read('/usr/bin/gsettings', ['list-recursively', 'org.gnome.system.proxy'], signal))
  }
  return {}
}

// The URL may contain credentials. Only server, source and warning are public.
export async function detectProxy({
  platform = process.platform,
  env = process.env,
  read = readSettings,
  signal,
} = {}) {
  const system = await nativeProxy(platform, env, read, signal).catch(() => ({ failed: true }))
  signal?.throwIfAborted()
  const variable = ['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'http_proxy', 'HTTP_PROXY'].find(
    (k) => env[k]?.trim(),
  )
  const raw = system.url || (variable && env[variable].trim())
  const empty = { server: '', source: '', warning: '' }
  if (!raw) {
    if (system.auto)
      return { ...empty, warning: '仅检测到自动代理（PAC/WPAD），暂不支持。请配置手动代理或关闭此开关。' }
    if (system.manual || system.failed)
      return { ...empty, warning: '无法读取有效的系统代理，请检查代理设置或关闭此开关。' }
    return empty
  }
  try {
    if (/[\s\\?#]/.test(raw)) throw new Error()
    const u = new URL(raw.includes('://') ? raw : 'http://' + raw)
    if (
      !/^(?:https?|socks4a?|socks5h?):$/.test(u.protocol) ||
      !u.hostname ||
      u.port === '0' ||
      (u.pathname && u.pathname !== '/')
    )
      throw new Error()
    return {
      server: u.protocol + '//' + u.host,
      source: system.url ? '系统设置' : '环境变量',
      warning: '',
      url: u.href.replace(/\/$/, ''),
      bypass: system.bypass || [],
      simple: system.simple,
    }
  } catch {
    return { ...empty, warning: '代理地址格式不受支持，请检查系统设置或关闭此开关。' }
  }
}

// Only mutate the private environment of a single HTTPS fetch. Leave Git's
// dedicated proxy configuration, credential helpers and TLS verification intact.
export function applyProxy(env, proxy, url) {
  for (const key of Object.keys(env)) if (/^(?:https?|all)_proxy$/i.test(key)) delete env[key]
  if (!proxy?.url) return
  const host = new URL(url).hostname
  if (proxy.simple && !host.includes('.') && !host.includes(':')) return
  const bypass = proxy.bypass.filter((s) => s && s !== '<local>').map((s) => s.replace(/^\*\./, '.'))
  const exceptions = [env.no_proxy, env.NO_PROXY, ...bypass].filter(Boolean).join(',')
  if (exceptions) env.no_proxy = env.NO_PROXY = exceptions
  env.https_proxy = env.HTTPS_PROXY = proxy.url
}
