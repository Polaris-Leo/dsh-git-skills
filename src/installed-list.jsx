import * as React from 'react'
import { installedTree, filterTree, expanded, readLayout, writeLayout } from './installed-tree.js'

export const repoName = (url) =>
  url
    .replace(/\/$/, '')
    .split(/[/:\\]/)
    .pop()
    .replace(/\.git$/, '')

export function Branch() {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    >
      <circle cx="6" cy="5" r="2.5" />
      <circle cx="18" cy="6" r="2.5" />
      <circle cx="6" cy="19" r="2.5" />
      <path d="M6 8v8m12-7.5c0 7-12 2-12 8" />
    </svg>
  )
}

export function Chevron() {
  return (
    <svg
      className="gs-chevron"
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      stroke="currentColor"
      strokeWidth="1.65"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 3.5 4.5 4.5L6 12.5" />
    </svg>
  )
}

function Disclosure({ node, open, locked, toggle, filtering }) {
  const repo = !!node.source
  const label = repo ? repoName(node.source.url) : node.label
  const title = repo
    ? label + ' · ' + node.source.ref + (node.source.subdir ? ' · ' + node.source.subdir : '')
    : node.path
  return (
    <button
      type="button"
      className="gs-disclosure"
      aria-expanded={open}
      disabled={locked}
      onClick={toggle}
      title={title}
      aria-label={(open ? '收起' : '展开') + (repo ? '仓库 ' : '目录 ') + title}
    >
      <Chevron />
      {repo ? (
        <Branch />
      ) : (
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 20 20"
          stroke="currentColor"
          strokeWidth="1.45"
          fill="none"
          strokeLinejoin="round"
        >
          <path d="M2 5a1 1 0 0 1 1-1h5l2 2h7a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />
        </svg>
      )}
      <strong>{label}</strong>
      {repo && <span className="gs-badge">{node.source.ref}</span>}
      <span className="gs-count">
        {filtering ? '匹配 ' : ''}
        {node.total} 个 · {node.enabled} 已启用
      </span>
    </button>
  )
}

function visit(nodes, fn) {
  for (const node of nodes) {
    fn(node)
    visit(node.children, fn)
  }
}

const noLayouts = new Map()

export function InstalledList({
  state,
  rows,
  query,
  disabledOnly,
  row,
  small,
  locked,
  inspect,
  checkUpdates,
  pending,
  dismiss,
}) {
  const tree = React.useMemo(() => installedTree(state.items, state.repoIds), [state])
  const saved = React.useMemo(
    () => new Map(tree.map((repo) => [repo.key, readLayout(repo.storageId)])),
    [tree],
  )
  const [edits, setEdits] = React.useState(new Map())
  const [temporary, setTemporary] = React.useState({ query, disabledOnly, edits: new Map() })
  const filtering = !!query.trim() || disabledOnly
  const activeTemporary =
    temporary.query === query && temporary.disabledOnly === disabledOnly ? temporary.edits : null
  // Discard temporary folds when leaving a filter, even if we later return to the same query.
  if (!activeTemporary) setTemporary({ query, disabledOnly, edits: noLayouts })
  const roots = filtering ? filterTree(tree, new Set(rows.map((i) => i.name))) : tree
  const changes = filtering ? (activeTemporary ?? noLayouts) : edits
  const layout = (repo) => changes.get(repo.key) ?? (filtering ? noLayouts : saved.get(repo.key))

  function change(repos, fn) {
    const next = new Map(changes)
    for (const repo of repos) {
      const paths = new Map(layout(repo))
      fn(repo, paths)
      next.set(repo.key, paths)
      if (!filtering) writeLayout(repo.storageId, paths)
    }
    if (filtering) setTemporary({ query, disabledOnly, edits: next })
    else setEdits(next)
  }

  const all = (open) => change(roots, (repo, paths) => visit([repo], (node) => paths.set(node.path, open)))
  let stillVisible = false
  const cards = roots.map((repo) => {
    const { source } = repo
    const paths = layout(repo)
    const isOpen = (node) => expanded(node, paths, filtering)
    const toggle = (node) => change([repo], (_, next) => next.set(node.path, !isOpen(node)))
    const header = (node) => (
      <Disclosure
        node={node}
        locked={locked}
        open={isOpen(node)}
        filtering={filtering}
        toggle={() => toggle(node)}
      />
    )
    function contents(node, depth) {
      if (!isOpen(node)) return null
      return (
        <>
          {node.items.map((i) => {
            if (i.name === pending) stillVisible = true
            return row(i, depth)
          })}
          {node.children.map((child) => (
            <div key={'dir:' + child.path} className="gs-directory">
              <div className="gs-directory-title" style={{ '--gs-depth': Math.min(depth, 5) }}>
                {header(child)}
              </div>
              {contents(child, depth + 1)}
            </div>
          ))}
        </>
      )
    }
    return (
      <div className="gs-card gs-source" key={repo.key}>
        <div className="gs-repo">
          <div className="gs-line">
            {header(repo)}
            <div className="gs-line gs-repo-actions">
              {small('补装技能', () => inspect(source))}
              {small('检查此仓库', () => checkUpdates(repo.representative), false, 'outline')}
            </div>
          </div>
          <div className="gs-meta">
            {source.url}
            {source.subdir && ' · ' + source.subdir}
          </div>
        </div>
        {contents(repo, 0)}
      </div>
    )
  })
  // An expanded detail can remain selected while a collapsed ancestor hides it.
  React.useEffect(() => {
    if (pending && !stillVisible) dismiss()
  }, [pending, stillVisible, dismiss])
  return (
    <>
      {!!roots.length && (
        <div className="gs-line gs-fold-tools">
          <span className="gs-meta gs-fill">
            {roots.length} 个仓库
            {filtering && ' · 匹配 ' + rows.length + (disabledOnly ? ' 个停用技能' : ' 个技能')}
          </span>
          {small('全部展开', () => all(true))}
          {small('全部收起', () => all(false))}
        </div>
      )}
      {cards}
    </>
  )
}
