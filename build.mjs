import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
const { name } = JSON.parse(readFileSync('package.json'))
const css = readFileSync('src/client.css', 'utf8')
await build({
  entryPoints: ['src/client.jsx'],
  outfile: 'lib/client.js',
  bundle: true,
  format: 'cjs',
  minify: true,
  target: 'es2022',
  charset: 'utf8',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(name)}, factory: (require) => { const module = { exports: {} };`,
  },
  footer: {
    js: `return module.exports; }, meta: () => ({ stylesheets: { 'src/client.css': { text: () => ${JSON.stringify(css)} } } }) });`,
  },
})
