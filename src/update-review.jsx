import { NameMapping } from './name-mapping.jsx'
import * as React from 'react'
import { Checkbox } from '@deepseek-ai/dsh-client-ui-primitives'
import { Diagnosis } from './diagnosis.jsx'
import { ConflictInfo } from './conflict-info.jsx'
import { updateNames, enabledUpdateChoice } from './selection.js'

export function ProjectLinkNotice() {
  return <div className="gs-desc">项目链接与已安装技能同源。仅更新 Git 快照，工作区仍优先使用项目副本。</div>
}

export function UpdateReview({ scan, chosen, choose, small, locked, back, recheck, apply, detail, preview }) {
  const options = updateNames(scan)
  const enabledChoice = enabledUpdateChoice(scan)
  const [updateNotice, setUpdateNotice] = React.useState('')
  const current = scan.items.filter((i) => i.status === 'same').length
  const blocked = scan.items.length - current - options.length
  const all = options.length > 0 && chosen.length === options.length
  const selectEnabled = () => {
    choose(enabledChoice.names)
    setUpdateNotice(enabledChoice.notice)
  }
  return (
    <div className="gs-card gs-updates">
      <div className="gs-repo">
        <div className="gs-line">
          <div className="gs-fill">
            <strong>技能更新</strong>
            <div className="gs-desc">
              已检查 {scan.total} 个来源 · {options.length} 个可更新 · {current} 个已是最新
              {!!blocked && ' · ' + blocked + ' 个需处理'}
            </div>
          </div>
          {scan.catalogReady &&
            scan.items.some((i) => i.status === 'conflict') &&
            small('重新核对同名项', recheck)}
          {small('返回列表', back)}
        </div>
      </div>
      {!scan.catalogReady && (
        <Diagnosis issues={scan.issues} retry={small('重新核对', recheck, false, 'outline')} />
      )}
      {!!options.length && (
        <div className="gs-row">
          <div className="gs-line">
            <Checkbox
              label="全选更新"
              checked={all}
              disabled={locked}
              indeterminate={!!chosen.length && !all}
              onChange={(on) => {
                setUpdateNotice('')
                choose(on ? options : [])
              }}
            />
            {small('只选已启用', selectEnabled)}
            <span className="gs-fill">
              已选 {chosen.length} / {options.length}
            </span>
            {small(
              all ? '全部更新（' + chosen.length + '）' : '更新所选（' + chosen.length + '）',
              apply,
              !chosen.length,
              'primary',
            )}
          </div>
          {updateNotice && !chosen.length && !enabledChoice.names.length && (
            <div className="gs-meta gs-update-notice" role="status">
              {updateNotice}
            </div>
          )}
          <div className="gs-meta">更新保留启停状态。请先核对来源和提交，新版可能包含脚本与资源。</div>
        </div>
      )}
      {scan.items
        .filter((i) => i.status !== 'same')
        .map((i) => {
          const ready = i.status === 'update'
          const open = detail?.key === i.name
          return (
            <div className="gs-row" key={i.name}>
              <div className="gs-line">
                {ready ? (
                  <Checkbox
                    label={i.name}
                    disabled={locked}
                    checked={chosen.includes(i.name)}
                    onChange={(on) => {
                      setUpdateNotice('')
                      choose(on ? [...chosen, i.name] : chosen.filter((n) => n !== i.name))
                    }}
                  />
                ) : (
                  <strong>{i.name}</strong>
                )}
                {!i.enabled && <span className="gs-badge">已停用</span>}
                {!ready && (
                  <span className="gs-badge gs-conflict">
                    {{ skipped: '已跳过', conflict: '名称冲突', pending: '待核对' }[i.status]}
                  </span>
                )}
                <span className="gs-fill" />
                {i.commit && (
                  <span className="gs-revisions">
                    <code title={i.previous}>{i.previous.slice(0, 8)}</code> →{' '}
                    <code title={i.commit}>{i.commit.slice(0, 8)}</code>
                  </span>
                )}
                {i.commit && small(open ? '收起' : '查看新版', () => preview(i, open))}
              </div>
              <NameMapping item={i} />
              <div className="gs-meta">
                {i.status === 'conflict' && '待更新仓库 · '}
                {i.source.url} · {i.source.ref}
                {i.path !== '.' && ' · ' + i.path}
              </div>
              {i.projectLink && <ProjectLinkNotice />}
              {i.reason && <div className="gs-desc">{i.reason}</div>}
              {i.status === 'conflict' && (
                <ConflictInfo name={i.name} occupants={i.occupants} catalogReady={scan.catalogReady} />
              )}
              {open && <pre tabIndex="0">{detail.text}</pre>}
            </div>
          )
        })}
    </div>
  )
}
