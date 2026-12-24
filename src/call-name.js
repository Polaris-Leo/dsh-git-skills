export const standard = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const limit = 64
export const command = (value) => (typeof value === 'string' ? value.trim().replace(/^\//, '') : '')
export const validCommand = (name) => name.length <= limit && standard.test(name)
export const commandHint = '使用 1–64 个小写字母或数字，可用单个短横线分隔。'
