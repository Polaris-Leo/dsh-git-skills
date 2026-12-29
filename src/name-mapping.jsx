import * as React from 'react'
import { Button, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { command, validCommand, commandHint } from './call-name.js'
import { ConflictInfo } from './conflict-info.jsx'

export function NameMapping({ item }) {
  if (!item.originalName) return null
  return (
    <div className="gs-name-map">
      <span>
        原名 <bdi>{item.originalName}</bdi>
      </span>
      <span aria-hidden="true">→</span>
      <code>/{item.name}</code>
      {item.defaultName ? (
        <Tag className="gs-badge" tone="neutral">自定义</Tag>
      ) : (
        item.name !== item.aliasBase && <Tag className="gs-badge" tone="neutral">已避开重名</Tag>
      )}
    </div>
  )
}

export function UpdateAlias({ item, small, begin, apply, disabled, editor }) {
  const staged = item.name !== item.updateFrom
  const conflict = item.status === 'conflict'
  const actions = editor || (
    <div className="gs-line gs-update-alias">
      {conflict &&
        item.suggestion &&
        small('使用 /' + item.suggestion, () => apply(item.suggestion), disabled, 'outline')}
      {small('修改标识', begin, disabled)}
      {staged && small('撤销改名', () => apply(null), disabled)}
      <span>仅勾选并成功更新后生效</span>
    </div>
  )
  return (
    <>
      {staged ? (
        <div className="gs-name-map">
          {item.originalName && item.originalName !== item.updateFrom && (
            <span>
              原名 <bdi>{item.originalName}</bdi>
            </span>
          )}
          <span>
            当前 <code>/{item.updateFrom}</code>
          </span>
          <span aria-hidden="true">→</span>
          <span>
            拟改为 <code>/{item.name}</code>
          </span>
        </div>
      ) : (
        <NameMapping item={item} />
      )}
      {conflict ? (
        <ConflictInfo name={item.name} occupants={item.occupants} catalogReady>
          {actions}
        </ConflictInfo>
      ) : (
        actions
      )}
    </>
  )
}

export function NameEditor({ item, draft, edit, locked, apply, preview }) {
  const change = (value) => edit({ key: draft.key, value })
  const name = command(draft.value)
  const restoring = name === (item.updateFrom ?? item.defaultName)
  const invalid = !restoring && !validCommand(name)
  const disabled = invalid || locked || name === item.name
  const cancel = () => edit(null)
  return (
    <form
      className="gs-name-editor"
      onSubmit={(e) => {
        e.preventDefault()
        if (!disabled) apply(restoring ? null : name)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !locked && !e.nativeEvent.isComposing) cancel()
      }}
    >
      <label className="gs-field">
        调用标识
        <Input
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-label={'调用标识 ' + item.name}
          placeholder="例如 gong-ju"
          value={draft.value}
          disabled={locked}
          onChange={(e) => change(e.target.value)}
        />
      </label>
      <div className={'gs-meta' + (invalid ? ' gs-alert' : '')}>{commandHint}</div>
      {draft.error && (
        <div role="alert">
          <div className="gs-line gs-alert">
            {draft.error}
            {draft.suggestion && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={locked}
                onClick={() => (item.updateFrom ? apply(draft.suggestion) : change(draft.suggestion))}
              >
                改用 /{draft.suggestion}
              </Button>
            )}
          </div>
          {(draft.suggestion || draft.occupants) && <ConflictInfo occupants={draft.occupants} editing />}
        </div>
      )}
      <div className="gs-line">
        <span className="gs-fill gs-meta">
          {!invalid && <code>/{name}</code>}{' '}
          {item.updateFrom
            ? '仅勾选并成功更新后生效'
            : preview
              ? '安装后生效，升级保留'
              : '保存后替换原标识，升级保留'}
        </span>
        {!item.updateFrom && item.defaultName && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={locked || restoring}
            onClick={() => change(item.defaultName)}
          >
            恢复默认
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={cancel}>
          取消
        </Button>
        <Button type="submit" size="sm" variant="primary" disabled={disabled}>
          {preview ? '应用标识' : '保存标识'}
        </Button>
      </div>
    </form>
  )
}
