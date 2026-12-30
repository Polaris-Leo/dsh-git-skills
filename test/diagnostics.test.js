import '../scripts/isolated-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diagnoseCatalog } from '../src/diagnostics.js'

const partial = () => ({ complete: false, candidates: [] })
function host(providers, buffer = []) {
  return {
    skills: { layers: { global: { providers: providers.map((provider) => ({ provider })) } } },
    logger: { buffer },
  }
}
test('isolates unavailable sources without exposing warnings, credentials or paths', async () => {
  const ctx = host(
    [
      { name: 'ok', list: () => [] },
      { name: 'normal', list: () => ({ candidates: [], complete: true }) },
      { name: 'dsh-office', list: partial },
      {
        name: '@example/locked',
        list() {
          throw Object.assign(Error('PRIVATE'), { code: 'EBUSY' })
        },
      },
      {
        name: 'https://PRIVATE@example.org',
        list() {
          throw Object.assign(Error('PRIVATE'), { code: 'PRIVATE' })
        },
      },
      { name: 'custom', list: () => ({ complete: true }) },
    ],
    [
      {
        name: 'skill-office',
        type: 'warn',
        ts: Date.now(),
        args: ['skill-office: skill "office" is unavailable: Error: EACCES: access denied C:\\PRIVATE'],
      },
      {
        name: 'unrelated',
        type: 'warn',
        ts: Date.now(),
        args: ['skill-office: skill "office" is unavailable: Error: ENOTDIR: PRIVATE'],
      },
    ],
  )
  const result = await diagnoseCatalog(ctx)
  assert.deepEqual(result, [
    { source: 'dsh-office', kind: 'partial', hint: 'EACCES' },
    { source: '@example/locked', kind: 'error', code: 'EBUSY' },
    { source: '', kind: 'error' },
    { source: 'custom', kind: 'invalid' },
  ])
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  ctx.logger.buffer[0].ts -= 301000
  assert.equal((await diagnoseCatalog(ctx))[0].hint, undefined)
})
test('a missing registry or a recovered source never attributes failures to historical warnings', async () => {
  const unknown = [{ source: '', kind: 'unknown' }]
  const ctx = host(
    [{ name: 'filesystem', list: () => [] }],
    [
      {
        name: 'skill-filesystem',
        type: 'warn',
        ts: Date.now(),
        args: ['skill-filesystem: failed to watch PRIVATE: EPERM: denied'],
      },
    ],
  )
  assert.deepEqual(await diagnoseCatalog(ctx), unknown)
  ctx.skills.layers.global.providers[0].provider.list = partial
  assert.deepEqual(await diagnoseCatalog(ctx), [{ source: 'filesystem', kind: 'partial', hint: 'EPERM' }])
  assert.deepEqual(await diagnoseCatalog({ skills: {} }), unknown)
  assert.deepEqual(
    await diagnoseCatalog({
      skills: {
        get layers() {
          throw Error('hidden')
        },
      },
    }),
    unknown,
  )
})
test('hung providers cannot block diagnosis or hide other failing sources', { timeout: 4000 }, async (t) => {
  const timer = setTimeout(() => {}, 3000)
  t.after(() => clearTimeout(timer))
  const ctx = host([
    { name: 'slow', list: () => new Promise(() => {}) },
    { name: 'other', list: partial },
  ])
  assert.deepEqual(await diagnoseCatalog(ctx), [
    { source: 'slow', kind: 'timeout' },
    { source: 'other', kind: 'partial' },
  ])
  const controller = new AbortController()
  const result = diagnoseCatalog(ctx, controller.signal)
  controller.abort()
  await assert.rejects(result, { name: 'AbortError' })
})
