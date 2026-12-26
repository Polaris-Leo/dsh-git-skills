import { readLayout, writeLayout } from './installed-tree.js'

// Use the stable source and skill directory, not the editable alias or snapshot ID.
// Keep these paths separate from the tree: a directory can itself contain a skill.
export function featuresOpen(repoId, path, storage) {
  return !!repoId && readLayout('features:' + repoId, storage).get(path) === true
}

export function rememberFeatures(repoId, path, open, storage) {
  if (!repoId) return
  const key = 'features:' + repoId
  const paths = readLayout(key, storage)
  if (open) paths.set(path, true)
  else paths.delete(path)
  writeLayout(key, paths, storage)
}

export function featureSummary(controls) {
  return controls
    .map(({ type, label, value, options }) => {
      const text =
        type === 'toggle' ? (value === 'on' ? '开启' : '关闭') : options.find((o) => o.value === value).label
      return label + ' · ' + text
    })
    .join('　/　')
}
