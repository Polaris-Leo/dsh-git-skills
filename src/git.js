import { execFile } from 'node:child_process'
import { readdirSync, statSync, statfsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { applyProxy } from './proxy.js'

export class Notice extends Error {}
export function check(ok, message) {
  if (!ok) throw new Notice(message)
}
const MB = 1024 * 1024
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i
const safePath = (path) =>
  path.length < 1024 &&
  !/[\p{Cc}\p{Cf}\\:<>"|?*\uFFFD]/u.test(path) &&
  path
    .split('/')
    .every((s) => s && !device.test(s) && !/^(?:\.git|\.{1,2}|git~1)$/i.test(s) && !/[. ]$/.test(s))

export function sourceOf(input) {
  let url = input.url?.trim()
  let ref = input.ref?.trim() || ''
  let subdir = input.subdir?.trim() || ''
  const bad = '请输入 Git 仓库地址，不要在地址中包含密码、令牌或查询参数。'
  check(url && url.length < 2048 && !/[\p{Cc}\p{Cf}?#]/u.test(url), bad)
  if (/^[\w-]+\/[\w.-]+$/.test(url)) url = 'https://github.com/' + url
  if (url.startsWith('file:///')) url = fileURLToPath(url)
  if (!isAbsolute(url)) {
    const tree = url.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/tree\/([^/]+)(?:\/(.*))?$/)
    if (tree) {
      url = 'https://github.com/' + tree[1].replace(/\.git$/, '')
      ref ||= decodeURIComponent(tree[2])
      subdir ||= decodeURIComponent(tree[3] || '')
    }
    if (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(url))
      url = url.replace(/\/$/, '').replace(/\.git$/, '') + '.git'
    check(
      /^(?:(?:https:\/\/|ssh:\/\/(?:[\w][\w.-]*@)?)[\w][\w.-]*(?::\d+)?\/|git@[\w][\w.-]*:)[\w./~-]+$/.test(
        url,
      ),
      bad,
    )
  }
  ref ||= 'HEAD'
  check(
    /^[\p{L}\p{N}_][\p{L}\p{N}._/-]{0,254}$/u.test(ref) && !ref.includes('..') && safePath(ref),
    '分支、标签或提交号格式不正确。',
  )
  subdir = subdir.replace(/^\.\//, '').replace(/\/+$/, '')
  check(!subdir || safePath(subdir), '请填写仓库内的相对目录。')
  return { url, ref, subdir }
}

// Force even small fetches into a pack so unrelated objects are counted
// before ls-tree applies the skill/subdirectory limits.
function packBytes(cwd) {
  const dir = join(cwd, 'objects', 'pack')
  let bytes = 0
  for (const file of readdirSync(dir)) {
    bytes += statSync(join(dir, file), { throwIfNoEntry: false })?.size ?? 0
  }
  return bytes
}

function git(cwd, signal, args, input, budget, route) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: 'file:https:ssh',
      GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes',
      GIT_ASKPASS: '',
      SSH_ASKPASS_REQUIRE: 'never',
    }
    if (route) applyProxy(env, route.proxy, route.url)
    for (const key of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    ])
      delete env[key]
    const command = [
      '-c',
      'core.hooksPath=' + join(cwd, 'no-hooks'),
      '-c',
      'fetch.fsckObjects=true',
      '-c',
      'http.followRedirects=false',
      ...args,
    ]
    let program = 'git'
    let monitor,
      exceeded = false
    if (budget && process.platform !== 'win32') {
      // RLIMIT_FSIZE is inherited by index-pack, even after cancellation.
      // Pass all repository data as positional arguments, never shell code.
      program = '/bin/sh'
      command.unshift(
        '-c',
        'blocks=$1; shift; if [ -z "$BASH_VERSION" ]; then blocks=$((blocks*2)); fi; ulimit -f "$blocks" || exit 1; exec git "$@"',
        'git-fetch',
        String(Math.ceil(budget / 1024)),
      )
    }
    const child = execFile(
      program,
      command,
      { cwd, env, signal, timeout: 90000, maxBuffer: 68 * MB, encoding: 'buffer' },
      (error, out, stderr) => {
        clearInterval(monitor)
        if (budget) {
          try {
            exceeded ||=
              packBytes(cwd) >= budget ||
              (error && /file too large|file size limit|signal 25/i.test(stderr.toString()))
          } catch {
            return reject(new Notice('无法检查 Git 临时目录。'))
          }
          if (exceeded) return reject(new Notice('仓库过大，请使用仅含所需技能的仓库。'))
        }
        if (!error) return resolve(out)
        reject(
          new Notice(
            error.code === 'ENOENT'
              ? '找不到 Git，请先安装 Git。'
              : error.killed || signal?.aborted
                ? '扫描已取消或超时。'
                : route?.proxy?.url
                  ? 'Git 读取失败，请检查系统代理、仓库地址、分支和 Git 凭据。'
                  : 'Git 读取失败，请核对仓库、分支、网络及本机 Git 凭据。',
          ),
        )
      },
    )
    if (budget) {
      monitor = setInterval(() => {
        try {
          if (packBytes(cwd) < budget) return
        } catch {
          /* fail closed */
        }
        exceeded = true
        clearInterval(monitor)
        if (process.platform === 'win32' && child.pid) {
          execFile('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], () => child.kill())
        } else child.kill()
      }, 25)
    }
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

function flag(value, fallback) {
  if (value === undefined) return fallback
  if (/^(true|1|yes|on)$/i.test(String(value)) && typeof value !== 'object') return true
  if (/^(false|0|no|off)$/i.test(String(value)) && typeof value !== 'object') return false
  throw new Notice('调用权限必须是布尔值')
}

export function parseSkill(raw) {
  raw = raw.replace(/^\uFEFF/, '')
  const match = raw.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  check(match, '缺少 YAML 元数据')
  const data = parse(match[1], { maxAliasCount: 0, logLevel: 'silent' })
  const name = typeof data?.name === 'string' ? data.name.trim() : ''
  const description = data?.description?.trim()
  check(
    name && name.length <= 128 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name),
    'name 必须是 1 至 128 个字符的单行文本，不能含控制字符。',
  )
  check(description && description.length <= 4096, '缺少描述或描述过长')
  check(
    !['modelInvocable', 'userInvocable', 'disableModelInvocation'].some((k) => Object.hasOwn(data, k)),
    '请使用标准调用权限字段',
  )
  const invocation = {
    modelInvocable: !flag(data['disable-model-invocation'], false),
    userInvocable: flag(data['user-invocable'], true),
  }
  return {
    name,
    description,
    invocation,
    content: raw.slice(match[0].length).trim(),
    ...(typeof data.whenToUse === 'string' ? { whenToUse: data.whenToUse } : {}),
    ...(data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
      ? { metadata: data.metadata }
      : {}),
  }
}

// Read exact Git blobs without checkout, smudge filters, submodules or executable hooks.
async function blobs(run, files) {
  const unique = [...new Map(files.map((f) => [f.oid, f])).values()]
  const data = await run(['cat-file', '--batch'], unique.map((f) => f.oid + '\n').join(''))
  let offset = 0
  const result = new Map()
  for (const { oid, size } of unique) {
    const end = data.indexOf(10, offset)
    check(
      data.toString('ascii', offset, end) === oid + ' blob ' + size && end + size + 1 < data.length,
      'Git 文件不完整。',
    )
    result.set(oid, data.subarray(end + 1, end + 1 + size))
    offset = end + 2 + size
  }
  return result
}

export async function scanGit(source, signal, budget = 128 * MB, proxy) {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-git-skills-'))
  const run = (args, input) => git(cwd, signal, args, input)
  try {
    await run(['init', '--bare', '--template=', '.'])
    const disk = statfsSync(cwd)
    check(disk.bavail * disk.bsize >= budget + 64 * MB, '临时目录剩余空间不足，请清理后重试。')
    await git(
      cwd,
      signal,
      [
        '-c',
        'fetch.unpackLimit=1',
        '-c',
        'gc.auto=0',
        'fetch',
        '--depth=1',
        '--no-tags',
        '--no-recurse-submodules',
        '--',
        source.url,
        source.ref,
      ],
      undefined,
      budget,
      source.url.startsWith('https://') && proxy !== undefined ? { proxy, url: source.url } : undefined,
    )
    const rev = async (spec) => (await run(['rev-parse', '--verify', spec])).toString().trim()
    const commit = await rev('FETCH_HEAD^{commit}')
    const trees = new Map([['.', await rev('FETCH_HEAD^{tree}')]])
    const entries = []
    const listing = await run([
      'ls-tree',
      '-rtlz',
      commit,
      '--',
      ...(source.subdir ? [':(literal)' + source.subdir] : []),
    ])
    for (const line of listing.toString().split('\0')) {
      if (!line) continue
      const tab = line.indexOf('\t')
      const [mode, kind, oid, size] = line.slice(0, tab).split(/ +/)
      const path = line.slice(tab + 1)
      if (kind === 'tree') trees.set(path, oid)
      else entries.push({ mode, oid, size: Number(size), path })
    }
    check(!source.subdir || trees.has(source.subdir), '没有找到该子目录，请填写目录而非文件路径。')
    const roots = entries.filter((e) => /(^|\/)SKILL\.md$/.test(e.path))
    check(roots.length, '该提交或子目录中没有找到 SKILL.md。')
    check(roots.length <= 400, '技能超过 400 个，请缩小子目录范围。')
    const groups = [],
      warnings = []
    let total = 0,
      count = 0
    for (const root of roots) {
      const prefix = root.path.slice(0, -8)
      const path = prefix.slice(0, -1) || '.'
      const files = entries
        .filter((f) => f.path.startsWith(prefix))
        .map((f) => ({ ...f, path: f.path.slice(prefix.length) }))
      if (
        !safePath(root.path) ||
        files.some((f) => !['100644', '100755'].includes(f.mode) || !safePath(f.path)) ||
        root.size > MB
      ) {
        warnings.push(path + ' 含链接、子模块、不安全路径或超大说明文件')
        continue
      }
      total += files.reduce((sum, f) => sum + f.size, 0)
      count += files.length
      check(total <= 64 * MB && count <= 10000, '技能合计超过 64 MiB 或一万个文件，请缩小子目录范围。')
      groups.push({ path, tree: trees.get(path), files, root })
    }
    const objects = await blobs(
      run,
      groups.flatMap((g) => g.files),
    )
    const items = []
    for (const { path, tree, files, root } of groups) {
      try {
        const { name, description, invocation } = parseSkill(objects.get(root.oid).toString())
        items.push({ path, tree, files, name, description, invocation })
      } catch (e) {
        warnings.push(path + ' · ' + (e instanceof Notice ? e.message : '元数据格式无效'))
      }
    }
    return { items, warnings, commit, source, objects }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
