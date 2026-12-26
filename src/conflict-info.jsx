import * as React from 'react'

const advice = {
  project: '检查此入口。若是链接，核对目标仓库和技能目录。',
  user: '检查用户技能目录，移出不再使用的同名入口。',
  local: '在「插件 → 本地技能」中扫描目录，修改调用名并保存，或在「已启用」中停用该项。',
  builtin: '建议保留内置技能的调用标识。',
  filesystem: '请核对 DSH 配置的技能目录，或为 Git 技能另选标识。',
  provider: '在「插件 → 已安装」中检查提供此技能的插件是否支持改名。',
  git: '停用 Git 技能仍会保留标识。要释放标识，请为原技能改名或移除不再需要的快照。',
  scan: '本次扫描的另一项已使用此标识。为两项设置不同的标识即可同时安装。',
  update: '另一项更新已暂用此标识。请换一个标识，或先撤销另一项的改名。',
  location: '同一位置的技能原名已变化。请核对原条目，确认要替换后再移除旧快照并重新安装。',
  unknown: '请检查活跃工作区的 .dsh/skills、.agents/skills 和其他技能源。',
}

export function ConflictInfo({ occupants, name, canRename, catalogReady, editing, children }) {
  const sources = occupants?.length ? occupants : [{ kind: 'unknown', label: '未获取到详细来源' }]
  const kinds = new Set(sources.map((s) => s.kind))
  const location = kinds.has('location')
  const hasName = sources.some((s) => s.kind !== 'location')
  const recheck = !kinds.has('git') && !kinds.has('builtin')
  return (
    <section className="gs-occupation" aria-label={location ? '安装位置冲突' : '调用标识占用来源'}>
      <div className="gs-occupation-sources">
        <span>
          {name && hasName && <code>/{name} </code>}
          {location ? (hasName ? '位置和标识冲突' : '原技能') : '占用来源'}
        </span>
        <div>
          {sources.map((source, index) => (
            <div key={index}>
              <bdi>{source.label}</bdi>
              {source.location && <code dir="ltr">{source.location}</code>}
            </div>
          ))}
        </div>
      </div>
      <div>
        {[...kinds].map((kind) => advice[kind])}
        {location && hasName && '新标识也已被占用。请先核对所有来源，或在重新安装时选择其他标识。'}
        {!editing && !location && catalogReady && (
          <>
            {!children && (canRename ? '可点「修改标识」后安装。' : '如需两者共存，返回列表点「修改标识」。')}
            {recheck && '若已处理占用，点「重新核对同名项」。'}
          </>
        )}
      </div>
      {children}
    </section>
  )
}
