import * as React from 'react'
import { Switch, Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { Chevron } from './installed-list.jsx'
import { featureSummary, featuresOpen, rememberFeatures } from './feature-layout.js'

export function FeatureControls({ item, repoId, locked, save }) {
  if (item.featureError) return <div className="gs-meta">{item.featureError}</div>
  if (!item.features?.length) return null
  return <FeaturePanel key={item.path} item={item} repoId={repoId} locked={locked} save={save} />
}

function FeaturePanel({ item, repoId, locked, save }) {
  const [open, setOpen] = React.useState(() => featuresOpen(repoId, item.path))
  const summary = featureSummary(item.features)
  const title = item.name + ' 的增强功能'
  const toggle = () => {
    rememberFeatures(repoId, item.path, !open)
    setOpen(!open)
  }
  return (
    <div className="gs-features">
      <Button size="sm" variant="ghost"
        type="button"
        className="gs-disclosure gs-feature-toggle"
        aria-expanded={open}
        aria-label={(open ? '收起' : '展开') + title + '，' + item.features.length + ' 项'}
        title={summary}
        onClick={toggle}
      >
        <Chevron />
        <strong>增强功能</strong>
        <span className="gs-count">{item.features.length} 项</span>
        {!open && <span className="gs-feature-summary">{summary}</span>}
      </Button>
      {open && (
        <div className="gs-feature-body" role="group" aria-label={title}>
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
                        <Button size="sm" variant={o.value === value ? 'primary' : 'outline'}
                          type="button"
                          key={o.value}
                          aria-pressed={o.value === value}
                          disabled={locked}
                          onClick={() => select(o.value, o.label)}
                        >
                          {o.label}
                        </Button>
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
      )}
    </div>
  )
}
