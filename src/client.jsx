import { NameMapping, NameEditor, UpdateAlias } from './name-mapping.jsx'
import * as React from 'react'
import { InstalledList, Branch, repoName } from './installed-list.jsx'
import { FeatureControls } from './feature-controls.jsx'
import { ProjectLinkNotice, UpdateReview } from './update-review.jsx'
import { Diagnosis } from './diagnosis.jsx'
import { ConflictInfo } from './conflict-info.jsx'
import {
  afterSaveConflict,
  afterScanSuggestions,
  afterUpdateAlias,
  afterUpdateAliases,
  filterSkills,
  installSuggestions,
  keepRetryScope,
  recordSuggestionStep,
  indexSelection,
  restoreSelection,
  restoreSuggestionStep,
  selectionForRecheck,
  splitSelection,
  updateNames,
  updateSuggestions,
  visibleRemoval,
} from './selection.js'
import { useState, useEffect } from 'react'
import { Button, Input, Switch, Checkbox, Tag } from '@deepseek-ai/dsh-client-ui-primitives'

export const inject = ['slots', 'connection']
export function apply(ctx) {
  // First let the native skill source clear its per-session cache. Menus that
  // were already open need a new query, including those in other windows.
  ctx.inject(['sessions', 'inputTriggers', 'remote'], (scope) => {
    let disposed = false
    scope.effect(() => () => {
      disposed = true
    })
    scope.remote.$on('plugin-manager/changed', (change) => {
      if (!change?.gitSkillsChanged) return
      queueMicrotask(() => {
        if (disposed) return
        const sessions = scope.get('sessions')
        const triggers = scope.get('inputTriggers')
        if (!sessions || !triggers) return
        for (const id of sessions.list.getSnapshot().ids) {
          const live = sessions.scope(id)
          if (live) triggers.sessionOf(live).refreshOpenMenu?.()
        }
      })
    })
  })
  const register = (name, options) =>
    ctx.effect(() =>
      ctx.slots.inject(name, () =>
        ctx.slots.register(
          {
            name,
            ...options,
            inject: () => ({ connection: ctx.connection }),
          },
          Panel,
        ),
      ),
    )
  register('plugins.tab', { id: 'git-skills', label: () => 'Git 技能', order: 60 })
  register('plugins.bundle.config', { key: '@nakiripolaris/dsh-git-skills' })
}

const empty = { url: '', ref: '', subdir: '' }
const labels = { new: '可安装', same: '已安装', conflict: '名称冲突', update: '可更新', pending: '待核对' }
const available = (i) => ['new', 'update'].includes(i.status)
const suggestionActions = [
  'applyScanSuggestions',
  'applyUpdateSuggestions',
  'undoSuggestions',
  'redoSuggestions',
]
function Panel({ connection, page, openPage, closePage }) {
  const [state, setState] = useState()
  const [form, setForm] = useState(null)
  const [compatibleNames, setCompatibleNames] = useState(true)
  const [scan, setScan] = useState()
  const [chosen, choose] = useState([])
  const [progress, setProgress] = useState('')
  const checking = React.useRef(null)
  useEffect(() => () => checking.current?.abort(), [])
  const [busy, setBusy] = useState('')
  const [failedAction, setFailedAction] = useState()
  const [error, fail] = useState('')
  const [note, notify] = useState('')
  const [query, filter] = useState('')
  const [disabledOnly, setDisabledOnly] = useState(false)
  const listFilters = React.useRef(null)
  const reviewing = page === 'repository'
  const [detail, show] = useState()
  const [draft, edit] = useState(null)
  const [removing, confirm] = useState('')
  const [proxy, setProxy] = useState()
  const [proxyError, setProxyError] = useState('')
  const [detecting, setDetecting] = useState(false)
  const proxyRequest = React.useRef(0)
  const checkProxy = React.useCallback(async () => {
    const id = ++proxyRequest.current
    setDetecting(true)
    try {
      const result = await connection.rpc.call('/git-skills', 'proxyStatus', {})
      if (id !== proxyRequest.current) return
      if (result.ok) {
        setProxy(result.value)
        setProxyError('')
      } else setProxyError(result.error?.message || '检测失败，请重试。')
    } catch {
      if (id === proxyRequest.current) setProxyError('代理检测失败，请重试。')
    } finally {
      if (id === proxyRequest.current) setDetecting(false)
    }
  }, [connection])
  useEffect(() => {
    checkProxy()
    window.addEventListener('focus', checkProxy)
    return () => {
      ++proxyRequest.current
      window.removeEventListener('focus', checkProxy)
    }
  }, [checkProxy])
  const locked = !!busy
  const scanToken = scan?.token
  useEffect(() => {
    if (!scanToken) return
    return () => {
      connection.rpc.call('/git-skills', 'discard', { token: scanToken }).catch(() => {})
    }
  }, [scanToken, connection])

  // Route only an explicit operation. The first-run form and package view stay inline.
  const wasReviewing = React.useRef(false)
  const mounted = React.useRef(false)
  React.useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  React.useLayoutEffect(() => {
    if (wasReviewing.current && !reviewing && !locked) reset(state?.items.length ? null : form)
    wasReviewing.current = reviewing
  }, [reviewing])
  function enterReview() {
    if (mounted.current && !reviewing && openPage && closePage) openPage('repository')
  }
  function reset(source) {
    // The scan preview reads form.url. Drop it first on unbatched RPC completions.
    setScan(null)
    setForm(source)
    edit(null)
    choose([])
    show(null)
    if (source && !form && !scan) listFilters.current = { query, disabledOnly }
    filter(source ? '' : (listFilters.current?.query ?? ''))
    setDisabledOnly(!source && !!listFilters.current?.disabledOnly)
    if (!source) listFilters.current = null
    confirm('')
    fail('')
    notify('')
  }
  async function checkSources(payload) {
    const control = new AbortController()
    checking.current = control
    let token
    setProgress('正在检查更新…')
    try {
      while (!control.signal.aborted) {
        const response = await connection.rpc.call('/git-skills', 'updates', {
          revision: state.revision,
          ...payload,
          token,
        })
        if (!response.ok) return response
        token = response.value.token
        if (control.signal.aborted) break
        if (!response.value.more) {
          token = null
          return response
        }
        setProgress('正在检查更新 · ' + (response.value.done + 1) + ' / ' + response.value.total + ' 个来源')
      }
    } finally {
      checking.current = null
      if (token) connection.rpc.call('/git-skills', 'discard', { token }).catch(() => {})
    }
  }
  async function run(action, payload, done, rejected) {
    setBusy(action)
    setFailedAction(action)
    fail('')
    notify('')
    try {
      const response =
        action === 'updates'
          ? await checkSources(payload)
          : await connection.rpc.call('/git-skills', action, {
              revision: state?.revision,
              ...payload,
            })
      if (!response) return
      if (response.ok) await done(response.value)
      else if (['update', 'install'].includes(action) && response.error?.details?.conflict) {
        const result = afterSaveConflict(scan, chosen, response.error.details, query)
        choose(result.chosen)
        filter(result.query)
        setScan(result.scan)
        notify(response.error.message)
      } else if (
        ['update', 'install', 'setScanAlias', 'setUpdateAlias', ...suggestionActions].includes(action) &&
        Array.isArray(response.error?.details?.issues)
      ) {
        edit(null)
        choose([])
        setScan((prev) => ({
          ...prev,
          retrySelection: chosen,
          catalogReady: false,
          issues: response.error.details.issues,
          items: prev.items.map((i) => (available(i) ? { ...i, status: 'pending', projectLink: false } : i)),
        }))
        notify(response.error.message)
      } else if (rejected && response.error?.code === 'git-skills/rejected') rejected(response.error)
      else fail(response.error?.message || '请求未完成，请检查插件是否已启用。')
    } catch (e) {
      const status = String(e?.message).match(/HTTP (\d{3})/)
      fail(
        status
          ? 'DSH 服务请求失败（HTTP ' + status[1] + '），请检查插件是否已启用。'
          : e instanceof TypeError && e.message.startsWith('connection:')
            ? 'DSH 返回的数据格式无效，请检查插件和宿主版本。'
            : '无法连接 DSH，请检查宿主状态后刷新列表。',
      )
    } finally {
      setBusy('')
    }
  }
  const refresh = () =>
    run('list', {}, (next) => {
      setState(next)
      reset(next.items.length ? null : empty)
      leaveReview()
    })
  useEffect(() => {
    refresh()
  }, [])
  const inspect = (source) => {
    reset(source)
    checkProxy()
    return run('scan', { ...source, compatibleNames }, (result) => {
      setScan(result)
      setForm(result.source)
      enterReview()
    })
  }
  const checkUpdates = (name) => {
    reset(null)
    filter(query)
    setDisabledOnly(disabledOnly)
    checkProxy()
    return run('updates', { name }, (result) => {
      if (result.items.every((i) => i.status === 'same')) {
        connection.rpc.call('/git-skills', 'discard', { token: result.token }).catch(() => {})
        notify('已检查 ' + result.total + ' 个来源，' + result.items.length + ' 个技能均已是最新。')
        return
      }
      listFilters.current = { query, disabledOnly }
      filter('')
      setDisabledOnly(false)
      setScan(result)
      choose(updateNames(result))
      enterReview()
    })
  }
  const updatePreview = (next) => setScan(keepRetryScope(scan, next))
  const recheck = () =>
    run('recheck', { token: scanToken }, (result) => {
      const retrySelection = selectionForRecheck(scan, chosen)
      updatePreview({
        ...result,
        steps: scan.steps,
        retrySelection: result.catalogReady ? undefined : retrySelection,
      })
      choose(retrySelection ? restoreSelection(result, retrySelection) : updateNames(result))
      notify(result.catalogReady ? '已完成同名检查。' : '目录仍未就绪，请稍后重试。')
    })
  function save(action, payload, message) {
    run(action, payload, (next) => {
      setState(next)
      edit(null)
      confirm('')
      show(null)
      if (action === 'install' || action === 'update' || !next.items.length)
        reset(next.items.length ? null : empty)
      if (action === 'install' || action === 'update') leaveReview()
      notify(message)
    })
  }
  function leaveReview() {
    wasReviewing.current = false
    if (mounted.current && reviewing) closePage()
  }
  function backToList() {
    reset(null)
    leaveReview()
  }
  const small = (text, onClick, disabled = false, variant = 'ghost') => (
    <Button size="sm" variant={variant} disabled={locked || disabled} onClick={onClick}>
      {text}
    </Button>
  )
  const input = (key, label, placeholder) => (
    <label className="gs-field">
      {label}
      <Input
        value={form[key]}
        aria-label={label}
        disabled={locked}
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      />
    </label>
  )
  const items = state?.items || []
  const installedView = !form && !scan && !!state && !!items.length
  const rows = scan?.batch ? [] : filterSkills(scan?.items || items, query, installedView && disabledOnly)
  const showSearch =
    !scan?.batch &&
    (scan
      ? scan.items.length > 3 || !!query
      : !form && (items.length > 3 || !!query || (installedView && disabledOnly)))
  const hidden = scan && !scan.batch ? splitSelection(chosen, rows).hidden : []
  const selection = indexSelection(scan?.items ?? [], chosen, hidden)
  const choices = new Map(
    scan?.items.filter((i) => selection.checked.has(i.path)).map((i) => [i.name, i.path]),
  )
  const pickable = []
  for (const item of rows.filter(available)) {
    if (!choices.has(item.name)) choices.set(item.name, item.path)
    if (choices.get(item.name) === item.path) pickable.push(item.path)
  }
  const selected = pickable.filter((p) => selection.checked.has(p))
  const updates = scan?.items.filter((i) => i.status === 'update').length
  const installs = installSuggestions(scan, rows)
  const suggestions = updateSuggestions(scan, rows)
  function showSuggestions(next, selection, kind) {
    updatePreview(recordSuggestionStep(scan, next, kind, { chosen, query }, selection))
    choose(selection)
    filter('')
    show(null)
  }
  const undo = scan?.canUndo && scan.steps?.[scan.undoCount - 1]
  const redo = scan?.canRedo && scan.steps?.[scan.undoCount]
  const moveSuggestions = (forward) =>
    run(forward ? 'redoSuggestions' : 'undoSuggestions', { token: scanToken }, (next) => {
      const restored = restoreSuggestionStep(scan, next, forward)
      updatePreview(restored.scan)
      choose(restored.chosen)
      filter(restored.query)
      show(null)
      const action = forward ? '重做' + redo.kind : '撤销' + undo.kind
      notify(
        restored.skipped
          ? `已${action}推荐。${restored.skipped} 项已不可用，未恢复勾选，请核对冲突提示。`
          : `已${action}推荐，恢复了调用标识和勾选状态。`,
      )
    })
  const historyBar = (undo || redo) && scan.catalogReady && (
    <div className="gs-line gs-suggestions gs-history">
      <div className="gs-fill">
        {draft
          ? '请先取消编辑。应用单项修改将清空撤销和重做记录。'
          : [
              undo && `可撤销 ${scan.undoCount} 步（上一步为${undo.kind}推荐）`,
              redo && `可重做 ${scan.redoCount} 步（下一步为${redo.kind}推荐）`,
            ]
              .filter(Boolean)
              .join(' · ')}
      </div>
      <div className="gs-line" role="group" aria-label="批量推荐历史">
        {small('一键撤销', () => moveSuggestions(false), !undo || !!draft, 'outline')}
        {small('一键重做', () => moveSuggestions(true), !redo || !!draft, 'outline')}
      </div>
    </div>
  )
  const applyInstallSuggestions = (conflicts, rememberUndo = false) => {
    const paths = conflicts.map((i) => i.path)
    const selected = paths.filter((path) => chosen.includes(path))
    run('applyScanSuggestions', { token: scanToken, paths, chosen: selected, rememberUndo }, (next) => {
      const result = afterScanSuggestions(next, chosen, conflicts)
      showSuggestions(next, result.chosen, '安装')
      const kept = conflicts.length - result.renamed
      notify(
        `已处理 ${conflicts.length} 个重名技能。` +
          (result.renamed ? `${result.renamed} 个使用推荐标识。` : '') +
          (kept ? `${kept} 个保留原标识。` : '') +
          `当前共选中 ${result.chosen.length} 个，请核对后继续。`,
      )
    })
  }
  const installBar = installs && (
    <div className="gs-line gs-suggestions">
      <div className="gs-fill">
        <span className="gs-conflict">
          {installs.conflicts.length} 个待安装技能重名
          {!!installs.hidden && `（其中 ${installs.hidden} 个被筛选隐藏）`}
        </span>
        {' · '}
        {draft ? '请先应用或取消标识修改' : '处理后自动勾选，保留已有技能'}
      </div>
      {small('一键使用推荐标识', () => applyInstallSuggestions(installs.conflicts, true), !!draft, 'outline')}
    </div>
  )
  const applySuggestions = () => {
    const { conflicts } = suggestions
    const targets = conflicts.map((i) => i.updateFrom)
    run('applyUpdateSuggestions', { token: scanToken, targets, rememberUndo: true }, (next) => {
      const result = afterUpdateAliases(next, chosen, conflicts)
      showSuggestions(next, result.chosen, '升级')
      const kept = result.resolved - result.renamed
      notify(
        `已解决 ${result.resolved} 项升级冲突。` +
          (kept ? `${kept} 项占用已解除，保留当前标识。` : '') +
          '请核对勾选项，成功更新后生效。',
      )
    })
  }
  const updateBar = suggestions && (
    <div className="gs-line gs-suggestions">
      <div className="gs-fill">
        <span className="gs-conflict">
          可解决 {suggestions.conflicts.length} 项升级冲突
          {!!suggestions.hidden && `（其中 ${suggestions.hidden} 项被筛选隐藏）`}
        </span>
        {' · '}
        {draft ? '请先应用或取消标识修改' : '解决后自动勾选，成功更新后才会改名'}
      </div>
      {small(
        scan.items.some((i) => i.canRename) ? '使用升级推荐标识' : '一键使用推荐标识',
        applySuggestions,
        !!draft,
        'outline',
      )}
    </div>
  )
  const suggestionBar = (
    <>
      {installBar}
      {updateBar}
      {historyBar}
    </>
  )
  const submit = () => {
    const n = scan.items.filter((i) => chosen.includes(i.path) && i.status === 'update').length
    const title = [
      chosen.length > n ? '安装 ' + (chosen.length - n) + ' 个' : '',
      n ? '更新 ' + n + ' 个' : '',
    ]
      .filter(Boolean)
      .join('，')
    return small(
      title || '安装所选',
      () => save('install', { token: scan.token, paths: chosen }, '已' + title + '技能。'),
      !chosen.length || !!draft,
      'primary',
    )
  }
  function applyName(item, alias) {
    const target = scan ? { token: scan.token, path: item.path } : { id: item.id }
    run(
      item.updateFrom ? 'setUpdateAlias' : scan ? 'setScanAlias' : 'rename',
      { ...target, name: item.name, alias },
      (next) => {
        if (item.updateFrom) {
          updatePreview(next)
          choose((selected) => afterUpdateAlias(next, selected, item))
          if (!next.batch) {
            const updated = next.items.find((row) => row.path === item.path)
            if (!filterSkills([updated], query).length) filter('/' + updated.name)
          }
          edit(null)
          show(null)
          notify(alias === null ? '已撤销本次改名。' : '/' + alias + ' 将在勾选并成功更新后生效。')
          return
        }
        const updated = next.items.find((row) => (scan ? row.path === item.path : row.id === item.id))
        if (scan) {
          updatePreview(next)
          choose((paths) => restoreSelection(next, paths))
        } else setState(next)
        if (!filterSkills([updated], query).length) filter('/' + updated.name)
        edit(null)
        notify('/' + updated.name + (scan ? ' 将在安装后生效。' : ' 已保存，启停状态已保留。'))
      },
      (error) => {
        const quickEdit = !draft && item.updateFrom && error.details?.suggestion
        edit((current) => {
          if (!current && !quickEdit) return null
          return {
            key: scan && !scan.batch ? item.path : item.name,
            value: item.updateFrom ? (alias ?? item.updateFrom) : current.value,
            error: error.message,
            suggestion: error.details?.suggestion,
            occupants: error.details?.occupants,
          }
        })
        if (!error.details?.suggestion) fail(error.message)
      },
    )
  }

  function renderNames(i) {
    const key = scan && !scan.batch ? i.path : i.name
    const apply = (alias) => applyName(i, alias)
    const editor = draft?.key === key && (
      <NameEditor item={i} draft={draft} edit={edit} locked={locked} preview={!!scan} apply={apply} />
    )
    if (scan?.catalogReady && i.updateFrom && (i.status === 'conflict' || i.name !== i.updateFrom)) {
      return (
        <UpdateAlias
          item={i}
          small={small}
          begin={() => {
            fail('')
            notify('')
            edit({ key, value: i.name })
          }}
          disabled={!!draft}
          apply={apply}
          editor={editor}
        />
      )
    }
    return (
      <>
        <NameMapping item={i} />
        {editor}
        {i.status === 'conflict' && !editor && (
          <ConflictInfo
            name={i.name}
            occupants={i.occupants}
            canRename={i.canRename}
            catalogReady={scan.catalogReady}
          >
            {scan.catalogReady && i.canRename && i.suggestion && (
              <div className="gs-line gs-update-alias">
                {small('使用 /' + i.suggestion, () => applyInstallSuggestions([i]), !!draft, 'outline')}
                <span>仅为新技能改名，安装后生效</span>
              </div>
            )}
          </ConflictInfo>
        )}
      </>
    )
  }

  function row(i, depth = 0) {
    const key = scan ? i.path : i.name
    const opened = detail?.key === key
    const replaceNotice = scan && available(i) ? selection.replacementNotice(i) : ''
    const itemPath = i.path === '.' ? '仓库根目录' : i.path
    const sameName = selection.duplicates.has(i.name)
    const view = () => {
      edit(null)
      confirm('')
      if (opened) show(null)
      else run('preview', { name: i.name, path: i.path, token: scan?.token }, (text) => show({ key, text }))
    }
    return (
      <div className="gs-row" key={key} style={depth ? { '--gs-depth': Math.min(depth, 5) } : undefined}>
        <div className="gs-line">
          {scan ? (
            <Checkbox
              label={scan && sameName ? i.name + ' · ' + itemPath : i.name}
              title={replaceNotice || undefined}
              checked={selection.checked.has(i.path)}
              disabled={locked || !available(i)}
              onChange={(on) =>
                choose(
                  on
                    ? [...chosen.filter((p) => p !== choices.get(i.name)), i.path]
                    : chosen.filter((p) => p !== i.path),
                )
              }
            />
          ) : (
            <strong>{i.name}</strong>
          )}
          {scan && (
            <Tag tone={['conflict', 'pending'].includes(i.status) ? 'warning' : 'info'}>
              {i.occupants?.some((source) => source.kind === 'location') ? '位置冲突' : labels[i.status]}
            </Tag>
          )}
          <span className="gs-fill" />
          {(!scan || (i.canRename && !i.updateFrom)) &&
            draft?.key !== key &&
            small('修改标识', () => {
              show(null)
              confirm('')
              fail('')
              notify('')
              edit({ key, value: i.name })
            })}
          {small(opened ? '收起' : '查看', view)}
          {!scan && (
            <Switch
              label={i.name}
              checked={i.enabled}
              disabled={locked}
              onChange={(enabled) =>
                save('toggle', { name: i.name, enabled }, i.name + (enabled ? ' 已启用' : ' 已停用'))
              }
            />
          )}
        </div>
        {replaceNotice && (
          <div className="gs-meta gs-replace" role="status">
            {replaceNotice}
          </div>
        )}
        {renderNames(i)}
        {i.projectLink && <ProjectLinkNotice />}
        <div className="gs-desc">{i.description}</div>
        <div className="gs-meta">
          {i.path === '.' ? '仓库根目录' : i.path}
          {!scan && (
            <>
              {' '}
              · <code title={i.commit}>{i.commit.slice(0, 8)}</code>
            </>
          )}
          {!i.invocation.modelInvocable && ' · 禁止模型调用'}
          {!i.invocation.userInvocable && ' · 禁止用户调用'}
        </div>
        {!scan && <FeatureControls item={i} repoId={state.repoIds?.[i.name]} locked={locked} save={save} />}
        {opened && (
          <>
            <pre tabIndex="0">{detail.text}</pre>
            {!scan && (
              <div className="gs-line">
                {removing === key ? (
                  <>
                    移除本地快照？源仓库将保留。{small('取消', () => confirm(''))}
                    {small(
                      '确认移除',
                      () => save('remove', { name: i.name }, i.name + ' 已移除'),
                      false,
                      'outline',
                    )}
                  </>
                ) : (
                  small('移除技能', () => confirm(key), false, 'outline')
                )}
              </div>
            )}
          </>
        )}
      </div>
    )
  }

  return (
    <section className="gs-panel" aria-label="Git 技能管理器">
      <div className="gs-line">
        <div className="gs-fill">
          <h2>
            {reviewing
              ? scan?.batch
                ? '核对技能更新'
                : scan
                  ? '核对仓库技能'
                  : '添加仓库'
              : 'Git 技能管理器'}
          </h2>
          <div className="gs-meta">
            当前配置已安装 {items.length} 个技能，{items.filter((i) => i.enabled).length} 个已启用，
            {items.filter((i) => !i.enabled).length} 个已停用
          </div>
        </div>
        {!form && !scan && small('刷新', refresh)}
        {!form && !scan && !!items.length && small('检查更新', () => checkUpdates(), false, 'outline')}
        {state &&
          !form &&
          !scan &&
          small(
            '添加仓库',
            () => {
              reset(empty)
              enterReview()
            },
            false,
            'primary',
          )}
      </div>
      {(!reviewing || !scan) && (
        <div className="gs-line gs-card gs-proxy">
          <div className="gs-fill">
            <strong>使用系统代理</strong>
            <div className="gs-meta">
              {proxyError ||
                (!proxy
                  ? '正在检测…'
                  : proxy.warning && proxy.enabled
                    ? proxy.warning
                    : (proxy.server
                        ? '已检测到 ' + proxy.server + '（' + proxy.source + '）'
                        : '未检测到系统代理') + (proxy.enabled ? ' · 仅用于 HTTPS 仓库' : ' · 已关闭'))}
            </div>
          </div>
          {small(detecting ? '检测中…' : '重新检测', checkProxy, detecting)}
          <Switch
            label="使用系统代理"
            checked={proxy?.enabled ?? false}
            disabled={locked || !proxy || detecting}
            onChange={(enabled) =>
              run('setProxy', { enabled }, (value) => {
                ++proxyRequest.current
                setDetecting(false)
                setProxyError('')
                setProxy(value)
              })
            }
          />
        </div>
      )}
      {error && (
        <div className="gs-alert" role="alert">
          {error}{' '}
          {scan?.batch
            ? small('刷新列表', refresh)
            : scan &&
                [
                  'install',
                  'preview',
                  'recheck',
                  'setScanAlias',
                  'setUpdateAlias',
                  ...suggestionActions,
                ].includes(failedAction)
              ? small('重新扫描', () =>
                  run('list', {}, (next) => {
                    setState(next)
                    return inspect(scan.source)
                  }),
                )
              : failedAction !== 'scan' && small('刷新列表', refresh)}
        </div>
      )}
      <div role="status" hidden={!busy && !note}>
        {locked
          ? busy === 'updates'
            ? progress
            : busy === 'update'
              ? '正在更新 ' + chosen.length + ' 个技能…'
              : busy === 'scan'
                ? '正在读取 Git 仓库…'
                : busy === 'recheck' || suggestionActions.includes(busy)
                  ? '正在核对技能目录…'
                  : '正在处理…'
          : note}
      </div>
      {form && !scan && (
        <form
          className="gs-card gs-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (!locked && form.url.trim()) inspect(form)
          }}
        >
          <div className="gs-line">
            <Branch />
            <strong>从 Git 仓库安装</strong>
          </div>
          {input('url', '仓库地址', 'https://github.com/owner/repo.git 或 owner/repo')}
          <div className="gs-options">
            {input('ref', '分支、标签或提交', '默认分支')}
            {input('subdir', '子目录', '整个仓库')}
          </div>
          <div className="gs-line">
            <div className="gs-fill">
              <strong>兼容非标准名称</strong>
              <div className="gs-meta">
                {compatibleNames
                  ? '自动将 MyTools、my_tools 等转为 my-tools，重名时加数字后缀。可自行修改调用标识，保留原名和原文件。'
                  : '仅扫描名称符合小写字母、数字和短横线规则的技能。已安装的技能不受影响。'}
              </div>
            </div>
            <Switch
              label="兼容非标准名称"
              checked={compatibleNames}
              disabled={locked}
              onChange={setCompatibleNames}
            />
          </div>
          <div className="gs-line">
            <div className="gs-meta gs-fill">支持 HTTPS、SSH 和本机 Git 仓库。请勿在地址中填写令牌。</div>
            {!!items.length && small('取消', backToList)}
            <Button type="submit" variant="primary" size="sm" disabled={locked || !form.url.trim()}>
              扫描仓库
            </Button>
          </div>
        </form>
      )}
      {scan?.batch && (
        <UpdateReview
          scan={scan}
          chosen={chosen}
          choose={choose}
          small={small}
          locked={locked}
          editing={!!draft}
          renderNames={renderNames}
          suggestionBar={suggestionBar}
          back={backToList}
          recheck={recheck}
          detail={detail}
          preview={(i, open) =>
            open
              ? show(null)
              : run('preview', { token: scan.token, name: i.name }, (text) => show({ key: i.name, text }))
          }
          apply={() =>
            save(
              'update',
              { token: scan.token, names: chosen },
              '已更新 ' + chosen.length + ' 个技能，启停状态已保留。',
            )
          }
        />
      )}
      {scan && !scan.batch && (
        <div className="gs-card gs-form">
          <div className="gs-line">
            <Branch />
            <strong>{repoName(form.url)}</strong>
            <code title={scan.commit}>{scan.commit.slice(0, 8)}</code>
            <span className="gs-fill" />
            {scan.catalogReady &&
              scan.items.some((i) => i.status === 'conflict') &&
              small('重新核对同名项', recheck, !!draft)}
            {small('修改来源', () => reset(form))}
            {!!items.length && small('返回列表', backToList)}
          </div>
          <div className="gs-meta">
            {form.url} · {form.ref}
            {form.subdir && ' · ' + form.subdir}
          </div>
          <div>
            找到 {scan.items.length} 个技能{scan.catalogReady ? '，' + updates + ' 个可更新' : ''}。这里只预览
            SKILL.md。请在源仓库核对该提交的脚本和依赖，只安装信任的内容。
          </div>
          {scan.items.some((i) => i.originalName) && (
            <div className="gs-meta">
              {scan.items.filter((i) => i.originalName).length} 个名称已映射。
              {scan.catalogReady
                ? '安装后按显示的标识调用，后续更新会保留这个标识。'
                : '目录尚未完整加载，调用标识将在核对后确定。'}
            </div>
          )}
          {scan.catalogReady === false && (
            <Diagnosis issues={scan.issues} retry={small('重新核对', recheck, false, 'outline')} />
          )}
          {suggestionBar}
          {installs?.conflicts.some((i) => i.status === 'new') && (
            <div className="gs-meta">同批同名时，优先让已选项保留可用的原标识。未选择时由第一项保留。</div>
          )}
          {!!scan.warnings.length && (
            <details>
              <summary>已跳过 {scan.warnings.length} 个目录</summary>
              {scan.warnings.map((w, n) => (
                <p key={n}>{w}</p>
              ))}
            </details>
          )}
        </div>
      )}
      {(showSearch || installedView) && (
        <div className="gs-line gs-filters">
          {showSearch && (
            <div className="gs-fill">
              <Input
                type="search"
                value={query}
                onChange={(e) => {
                  const value = e.target.value
                  filter(value)
                  edit(null)
                  confirm((pending) => visibleRemoval(pending, items, value, disabledOnly))
                }}
                aria-label="筛选技能"
                placeholder="搜索原名、调用标识、说明或路径"
              />
            </div>
          )}
          {installedView && (
            <div className="gs-disabled-filter">
              <span>只看已停用</span>
              <Switch
                label="只看已停用"
                checked={disabledOnly}
                onChange={(on) => {
                  setDisabledOnly(on)
                  edit(null)
                  confirm((pending) => visibleRemoval(pending, items, query, on))
                }}
              />
            </div>
          )}
        </div>
      )}
      {scan && !scan.batch && (
        <div className="gs-line gs-actions">
          <Checkbox
            label="全选可用项"
            disabled={locked || !pickable.length}
            checked={!!selected.length && selected.length === pickable.length}
            indeterminate={!!selected.length && selected.length < pickable.length}
            onChange={(on) =>
              choose(
                on ? [...new Set([...chosen, ...pickable])] : chosen.filter((p) => !pickable.includes(p)),
              )
            }
          />
          <div className="gs-fill gs-meta">
            已选 {chosen.length} 个{draft && ' · 请先应用或取消标识修改'}
            {!!hidden.length && <span className="gs-hidden-count"> · {hidden.length} 个被筛选隐藏</span>}
          </div>
          {!!hidden.length &&
            small('取消隐藏项选择', () => choose((paths) => splitSelection(paths, rows).visible))}
          {submit()}
        </div>
      )}
      {scan?.batch ? null : scan ? (
        <div className="gs-card">{rows.map((item) => row(item))}</div>
      ) : (
        !form &&
        state &&
        !!items.length && (
          <InstalledList
            state={state}
            rows={rows}
            query={query}
            disabledOnly={disabledOnly}
            row={row}
            small={small}
            locked={locked}
            inspect={inspect}
            checkUpdates={checkUpdates}
            pending={removing || draft?.key}
            dismiss={() => {
              confirm('')
              edit(null)
            }}
          />
        )
      )}
      {!rows.length && (query || (installedView && disabledOnly)) && (
        <div className="gs-meta">
          {installedView && disabledOnly
            ? query.trim()
              ? '没有匹配的停用技能。'
              : '没有已停用的技能。'
            : '没有匹配的技能。'}
        </div>
      )}
    </section>
  )
}
