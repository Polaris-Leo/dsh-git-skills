import * as React from 'react'
import { Button, IconChevronRightOutlineRegular, IconGitBranchOutlineRegular, IconFolderCloseRegular, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { installedTree, filterTree, expanded, readLayout, writeLayout } from './installed-tree.js'

export const repoName = (url) =>
  url
    .replace(/\/$/, '')
    .split(/[/:\\]/)
    .pop()
    .replace(/\.git$/, '')

export function Branch() {
  return <IconGitBranchOutlineRegular size={16} />
}

export function Chevron() {
  return <IconChevronRightOutlineRegular className="gs-chevron" size={14} />
}

function Disclosure({ node, open, locked, toggle, filtering }) {
  const repo = !!node.source
  const label = repo ? repoName(node.source.url) : node.label
  const title = repo
    ? label + ' · ' + node.source.ref + (node.source.subdir ? ' · ' + node.source.subdir : '')
    : node.path
  return (
    <Button size="sm" variant="ghost"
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
        <IconFolderCloseRegular size={16} />
      )}
      <strong>{label}</strong>
      {repo && <Tag className="gs-badge" tone="neutral">{node.source.ref}</Tag>}
      <span className="gs-count">
        {filtering ? '匹配 ' : ''}
        {node.total} 个 · {node.enabled} 已启用
      </span>
    </Button>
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
