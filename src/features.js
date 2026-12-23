import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check } from './git.js'

const invalid = '功能声明格式无效或无法读取，普通技能功能不受影响。'
const unavailable = '无法保存技能设置，请检查当前配置目录的权限。'
const identifier = /^[a-z][a-z0-9-]{0,39}$/

function fields(obj, allowed) {
  check(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      Object.keys(obj).every((k) => allowed.includes(k)),
    invalid,
  )
}
function label(text, max) {
  check(
    typeof text === 'string' && text.trim() && text.length <= max && !/[\p{Cc}\p{Cf}]/u.test(text),
    invalid,
  )
}
function unique(value, seen) {
  check(typeof value === 'string' && identifier.test(value) && !seen.has(value), invalid)
  seen.add(value)
}
function parse(raw) {
  const spec = JSON.parse(raw)
  fields(spec, ['version', 'settings'])
  check(
    spec.version === 1 &&
      Array.isArray(spec.settings) &&
      spec.settings.length >= 1 &&
      spec.settings.length <= 8,
    invalid,
  )
  const keys = new Set()
  for (const control of spec.settings) {
    fields(control, ['key', 'type', 'label', 'description', 'default', 'options'])
    unique(control.key, keys)
    label(control.label, 40)
    if (control.description !== undefined) label(control.description, 200)
    const values = new Set()
    if (control.type === 'toggle') {
      check(control.options === undefined, invalid)
      values.add('on').add('off')
    } else {
      check(
        control.type === 'choice' &&
          Array.isArray(control.options) &&
          control.options.length >= 2 &&
          control.options.length <= 8,
        invalid,
      )
      for (const option of control.options) {
        fields(option, ['value', 'label', 'description'])
        unique(option.value, values)
        label(option.label, 40)
        if (option.description !== undefined) label(option.description, 200)
      }
    }
    check(values.has(control.default), invalid)
  }
  return spec.settings
}

const accepts = (control, value) =>
  control.type === 'toggle'
    ? value === 'on' || value === 'off'
    : control.options.some((o) => o.value === value)
const fileName = (key) => 'feature-' + key + '.txt'
function readSmall(file, limit) {
  const info = lstatSync(file)
  check(info.isFile() && info.size <= limit, invalid)
  return readFileSync(file, 'utf8')
}
function directory(path, create = false) {
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
  }
  check(lstatSync(path).isDirectory(), unavailable)
}
function folder(dir, id, create = false) {
  const base = join(dir, 'preferences')
  directory(base, create)
  const path = join(base, id)
  directory(path, create)
  return path
}

// Declarations can only describe controls. All storage paths belong to the host.
export function features(dir, item) {
  let controls
  try {
    const root = join(dir, 'snapshots', item.id)
    directory(root)
    controls = parse(readSmall(join(root, 'git-skill-settings.json'), 16384))
  } catch (e) {
    return e.code === 'ENOENT' ? {} : { featureError: invalid }
  }
  try {
    for (const control of controls) {
      control.value = control.default
      try {
        const value = readSmall(join(folder(dir, item.id), fileName(control.key)), 128).trim()
        if (accepts(control, value)) control.value = value
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
    }
    return { features: controls }
  } catch {
    return { featureError: '无法读取技能设置，请检查当前配置目录的权限。' }
  }
}

function write(dir, id, control, value) {
  try {
    const file = join(folder(dir, id, true), fileName(control.key))
    if (value === control.default) return rmSync(file, { force: true })
    const temp = file + '.' + randomUUID()
    writeFileSync(temp, value + '\n', { flag: 'wx', mode: 0o600 })
    try {
      renameSync(temp, file)
    } finally {
      rmSync(temp, { force: true })
    }
  } catch {
    check(false, unavailable)
  }
}

export function setFeature(dir, item, input) {
  const control = features(dir, item).features?.find((c) => c.key === input.key)
  check(control && accepts(control, input.value), '没有该设置或选项无效，请刷新列表。')
  check(control.value === input.previous, '设置已改变，请刷新列表后重试。')
  write(dir, item.id, control, input.value)
}

export function carryFeatures(dir, previous, next) {
  const current = features(dir, next).features
  if (!current) return
  const prior = features(dir, previous).features
  for (const control of current) {
    const old = prior?.find((c) => c.key === control.key && c.type === control.type)
    if (old && old.value !== old.default && accepts(control, old.value) && old.value !== control.default)
      write(dir, next.id, control, old.value)
  }
}

export function clearFeatures(dir, id) {
  try {
    directory(join(dir, 'preferences'))
    rmSync(join(dir, 'preferences', id), { recursive: true, force: true })
  } catch {
    /* Cleanup cannot invalidate a committed snapshot. */
  }
}
