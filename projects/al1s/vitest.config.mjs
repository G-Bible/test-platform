import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const product = process.cwd()
const local = createRequire(join(product, 'package.json'))
const { name, dependencies } = local('./package.json')
const frontend = name === 'al1s-platform-frontend'
if (!frontend && name !== 'al1s-plachta') throw new Error('Expected the AL1S frontend or Discord worker')
const tests = fileURLToPath(new URL(frontend ? './frontend/' : './discord/', import.meta.url))
const alias = { '@product': join(product, 'src') }
const plugins = []
if (frontend) {
  // The CommonJS entry loads a second Vue runtime from the test repository.
  const tools = createRequire(join(tests, 'package.json'))
  const manifest = tools.resolve('@vue/test-utils/package.json')
  alias['@vue/test-utils'] = join(dirname(manifest), tools(manifest).module)
  const { default: vue } = await import(pathToFileURL(local.resolve('@vitejs/plugin-vue')).href)
  plugins.push(vue())
}

export default {
  root: product,
  plugins,
  resolve: {
    alias,
    dedupe: [...Object.keys(dependencies), 'typescript', '@vue/compiler-dom', '@vue/server-renderer'],
  },
  server: { fs: { allow: [product, tests] } },
  test: {
    dir: tests,
    environment: frontend ? 'happy-dom' : 'node',
    server: { deps: { inline: ['@vue/test-utils'] } },
  },
}
