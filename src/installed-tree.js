// A skill path names the directory containing SKILL.md. Only directories with
// descendants need their own disclosure, including directories that are also skills.
function directory(label = '', path = '') {
  return { label, path, items: [], branches: new Map() }
}

function counted(node, items, children) {
  return {
    ...node,
    items,
    children,
    total: children.reduce((n, c) => n + c.total, items.length),
    enabled: children.reduce((n, c) => n + c.enabled, items.filter((i) => i.enabled).length),
  }
}

function finish({ branches, ...node }) {
  const folders = []
  for (const child of branches.values()) {
    if (child.branches.size) folders.push(finish(child))
    else node.items.push(...child.items)
  }
  folders.sort((a, b) => a.label.localeCompare(b.label))
  return counted(node, node.items, folders)
}

export function installedTree(items, repoIds = {}) {
  const repos = new Map()
  for (const item of items) {
    const { url, ref, subdir = '' } = item.source
    const key = JSON.stringify([url, ref, subdir])
    if (!repos.has(key)) repos.set(key, { key, source: item.source, storageId: repoIds[item.name], list: [] })
    repos.get(key).list.push(item)
  }
  return Array.from(repos.values(), ({ list, ...repo }) => {
    const root = directory()
    const prefix = repo.source.subdir || ''
    for (const item of list) {
      let node = root
      let path = item.path
      if (prefix && path.startsWith(prefix + '/')) path = path.slice(prefix.length + 1)
      else if (path === prefix) path = '.'
      if (list.length > 1 && path !== '.') {
        for (const part of path.split('/')) {
          if (!node.branches.has(part))
            node.branches.set(part, directory(part, node.path ? node.path + '/' + part : part))
          node = node.branches.get(part)
        }
      }
      node.items.push(item)
    }
    return { ...finish(root), ...repo, representative: list[0].name }
  })
}

// Filter the existing hierarchy, so even a single match retains its ancestors.
export function filterTree(nodes, names) {
  return nodes
    .map((node) =>
      counted(
        node,
        node.items.filter((item) => names.has(item.name)),
        filterTree(node.children, names),
      ),
    )
    .filter((node) => node.total)
}

export function expanded(node, layout, searching = false) {
  return layout.get(node.path) ?? (searching || node.total <= 5)
}

const prefix = 'dsh-git-skills:layout:v1:'
export function readLayout(id, storage) {
  try {
    if (id) {
      const rows = JSON.parse((storage ?? window.localStorage).getItem(prefix + id))
      if (Array.isArray(rows))
        return new Map(
          rows.filter((r) => Array.isArray(r) && typeof r[0] === 'string' && typeof r[1] === 'boolean'),
        )
    }
  } catch {
    // Private windows and disabled storage still support in-panel folding.
  }
  return new Map()
}

export function writeLayout(id, layout, storage) {
  try {
    if (id) (storage ?? window.localStorage).setItem(prefix + id, JSON.stringify([...layout]))
  } catch {
    // The in-memory layout remains usable if a write is refused.
  }
}
