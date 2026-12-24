import * as React from 'react'

export function NameMapping({ item }) {
  if (!item.originalName) return null
  return (
    <div className="gs-name-map">
      <span>
        原名 <bdi>{item.originalName}</bdi>
      </span>
      <span aria-hidden="true">→</span>
      <code>/{item.name}</code>
      {item.name !== item.aliasBase && <span className="gs-badge">已避开重名</span>}
    </div>
  )
}
