import * as React from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'

export function FeatureControls({ item, locked, save }) {
  if (item.featureError) return <div className="gs-meta">{item.featureError}</div>
  if (!item.features?.length) return null
  return (
    <div className="gs-features" role="group" aria-label={item.name + ' 功能设置'}>
      {item.features.map((control) => {
        const { key, value, label, description, options } = control
        const select = (next, text) => {
          if (next !== value)
            save(
              'setFeature',
              { name: item.name, id: item.id, key, previous: value, value: next },
              label + '已设为「' + text + '」。',
            )
        }
        const selected = options?.find((o) => o.value === value)
        return (
          <div key={key} className="gs-feature">
            <div className="gs-line">
              <span className="gs-feature-label">{label}</span>
              {control.type === 'toggle' ? (
                <Switch
                  label={label}
                  checked={value === 'on'}
                  disabled={locked}
                  onChange={(on) => select(on ? 'on' : 'off', on ? '开启' : '关闭')}
                />
              ) : (
                <div className="gs-choices" role="group" aria-label={label}>
                  {options.map((o) => (
                    <button
                      type="button"
                      key={o.value}
                      aria-pressed={o.value === value}
                      disabled={locked}
                      onClick={() => select(o.value, o.label)}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {description && <div className="gs-desc">{description}</div>}
            {selected?.description && <div className="gs-desc">{selected.description}</div>}
          </div>
        )
      })}
    </div>
  )
}
