import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest } from '../../src/workspace.mjs'
import { affectedNative, nativeInputs, nativeSuite } from './native.mjs'

export const repositories = ['', 'al1s-frontend', 'terminals']
export const manifest = 'automation-tests/CTestTestfile.cmake'
export const manifestHash = '4dd8216b11110a962d97aa35e3f251c9de2eeccf1387db0ac0bcfa74a9df1c89'
export const localSuites = new Set(['rust-component-operation-contract'])
export const frontend = 'al1s-frontend'
export const discord = 'backend/al1s-bot'
export const base = fileURLToPath(new URL('./', import.meta.url))
export const prefix = 'test-platform/projects/al1s/'
export const configKey = prefix + 'vitest.config.mjs'
export const suites = {
  frontend: { product: frontend, folder: 'frontend/smoke' },
  'frontend-regression': { product: frontend, folder: 'frontend' },
  'frontend-deployment': { product: frontend, folder: 'frontend/deployment', workers: 3 },
  discord: { product: discord, folder: 'discord/smoke' },
  'discord-regression': { product: discord, folder: 'discord' },
}
export const workerProbe = 'discord/deployment/test_p0_discord_worker.py'
export const workerScript = 'discord/deployment/p0_discord_worker.mjs'

export function testInputs() {
  const names = ['vitest.config.mjs', workerProbe, workerScript, 'frontend/Dockerfile', ...nativeInputs()]
  for (const folder of ['frontend', 'discord']) {
    names.push(folder + '/package.json', folder + '/package-lock.json')
  }
  for (const { folder } of Object.values(suites)) {
    const dir = join(base, folder)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir).sort()) {
      if (name.endsWith('.test.ts')) names.push(folder + '/' + name)
    }
  }
  const inputs = {}
  for (const name of names) {
    const path = join(base, name)
    if (existsSync(path)) inputs[prefix + name] = digest(readFileSync(path))
  }
  return inputs
}

export function groupFor(file) {
  return Object.keys(suites).find(key => suites[key].folder === posix.dirname(file))
}

export function testFiles(inputs, suite) {
  return Object.keys(inputs).filter(key => key.startsWith(prefix) && key.endsWith('.test.ts'))
    .map(key => key.slice(prefix.length)).filter(file => groupFor(file) === suite).sort()
}

export function isLocal(name) {
  return nativeSuite(name) || Object.hasOwn(suites, name) || name.startsWith('frontend-') || name === 'p0-discord-worker'
}

export function caseNames(inputs) {
  const result = {}
  for (const suite of Object.keys(suites)) {
    for (const file of testFiles(inputs, suite)) {
      const text = content(base, file)
      const titles = text.matchAll(/^\s*(?:it|test)(?:\.(?:skip|only|todo))?\(\s*(['"])([^\n]+?)\1\s*,/gm)
      result[file] = Array.from(titles, match => match[2])
    }
  }
  return result
}

const maintenance = frontend + '/src/modules/maintenance/'
const dialog = maintenance + 'ComponentUpgradeDialog.vue'
const client = frontend + '/src/shared/api/components.ts'
const botView = frontend + '/src/modules/bots/BotServiceUpdates.vue'
const dialogTests = 'frontend/component-upgrade-dialog.test.ts'
const clientTests = 'frontend/component-upgrade.test.ts'
const botTests = 'frontend/bot-service-updates.test.ts'
const rust = 'backend/al1s-backend/crates/al1s/src/'

export const scenarios = {
  'drawing.cleanup': {
    behavior: '历史选择、分批清理及未确认批次保留',
    files: ['frontend/bot-drawing-preset-delete.test.ts', 'frontend/task-history-cleanup-selection.test.ts'],
  },
  'discord.health': {
    behavior: '网关就绪、健康报告及连接中断',
    files: ['discord/online-health.test.ts', 'discord/online-lifecycle.test.ts'], suites: ['discord'],
  },
  'discord.startup': {
    behavior: '启动时的规则同步、重试、取消及关闭',
    files: ['discord/startup-forward-rules.test.ts', 'discord/online-lifecycle.test.ts'],
  },
  'upgrade.dialog': { behavior: '仅当前目标和版本的预检有效，明确确认后只提交一次', files: [dialogTests] },
  'upgrade.callers': {
    behavior: '组件管理和 Bot 更新页面向弹窗传参并处理完成事件',
    files: [dialogTests, botTests],
    gap: 'Bot 调用方使用弹窗替身，组件管理页的完成后刷新缺少直接验证',
  },
  'upgrade.client': { behavior: '预检及确认请求传递已选版本与来源', files: [clientTests, dialogTests] },
  'upgrade.contract': {
    behavior: '客户端与 Rust 接口的升级请求契约',
    files: [clientTests, dialogTests],
    suites: ['rust-component-operation-contract'],
  },
  'upgrade.persistence': {
    behavior: '预检、幂等预留和持久化结果一致',
    suites: ['rust-component-operation-contract', 'integration-rust-component-operation'],
  },
  'upgrade.bot': { behavior: 'Bot 历史版本选择及降级限制', files: [botTests, dialogTests] },
}

function content(root, name) {
  const path = join(root, name)
  return existsSync(path) ? readFileSync(path, 'utf8').replaceAll('\r\n', '\n') : ''
}

// Narrow only when the pilot component's public declarations are recognizable.
export function boundaries(root) {
  const component = content(root, dialog)
  const declarations = component.match(/^.*define(?:Props|Emits).*$/gm) ?? []
  const emits = component.match(/\bemit\s*\([^)]*\)/g) ?? []
  const api = content(root, client)
  const requests = /  async preflight\([\s\S]*?\n  },\n  async start\([\s\S]*?\n  },/.exec(api)?.[0]
  const otherApi = requests && api.replace(requests, '')
    .replace(/export type (?:ComponentPreflight|UpgradeRequest) = \{[\s\S]*?\n\}/g, '')
  return {
    dialog: declarations.length === 2 && declarations.every(line => line.endsWith('>()'))
      ? digest([...declarations, ...emits].join('\n')) : null,
    client: requests ? digest(api.replace(requests, requests.replace(/timeout:\s*[\d_]+/g, 'timeout'))) : null,
    otherApi: otherApi ? digest(otherApi) : null,
  }
}

function affected(path, before, now) {
  if (path === frontend + '/src/shared/ui/HistoryCleanupSelection.vue' ||
      path === frontend + '/src/shared/api/task-history-batch.ts') return ['drawing.cleanup']
  if (path === discord + '/src/health/state.ts') return ['discord.health']
  if (path === discord + '/src/platform-config-provider.ts') return ['discord.startup']
  if (path === dialog) {
    return before?.dialog && before.dialog === now.dialog ? ['upgrade.dialog'] : ['upgrade.callers']
  }
  if (path === client) {
    return before?.client && before.client === now.client ? ['upgrade.client'] : ['upgrade.contract', 'upgrade.bot']
  }
  if (path === maintenance + 'ComponentManagement.vue') return ['upgrade.callers']
  if ([botView, frontend + '/src/shared/api/bot-updates.ts', frontend + '/src/modules/bots/bot-version-order.ts'].includes(path)) {
    return ['upgrade.bot']
  }
  if (path === rust + 'http/component_operations.rs') return ['upgrade.contract']
  if (path === rust + 'component_operations.rs' || path.startsWith(rust + 'component_operations/') ||
      path === 'automation-tests/rust/component_operations.rs') {
    return ['upgrade.contract', 'upgrade.persistence']
  }
  return []
}

function directTests(path, inputs) {
  const product = path.startsWith(frontend + '/') ? frontend : discord
  if (!path.startsWith(product + '/src/')) return []
  const changed = path.slice((product + '/src/').length).replace(/\.(?:js|ts)$/, '')
  const targets = []
  for (const [suite, group] of Object.entries(suites)) {
    if (group.product !== product || suite === 'frontend-deployment') continue
    for (const file of testFiles(inputs, suite)) {
      const imports = content(base, file).matchAll(/['"]@product\/([^'"]+)['"]/g)
      if (Array.from(imports).some(match => match[1].replace(/\.(?:js|ts)$/, '') === changed)) targets.push(file)
    }
  }
  return targets
}

export function select(changes, before, now, request, inputs = testInputs()) {
  const reasons = []
  const gaps = new Set()
  const warnings = new Set()
  const files = new Set()
  const suites = new Set()
  const explicit = request.scenarios.length || request.suites.length
  const code = changes.filter(path => !/\.(md|rst)$/i.test(path))
  if (!explicit && (request.simple || (changes.length && !code.length))) {
    return { review: true, reasons: [], gaps: [], warnings: [], files: [], suites: [] }
  }

  function add(name, source) {
    if (!Object.hasOwn(scenarios, name)) throw new Error('未知场景：' + name)
    const item = scenarios[name]
    for (const file of item.files ?? []) files.add(file)
    for (const suite of item.suites ?? []) suites.add(suite)
    if (item.gap) gaps.add(item.gap)
    reasons.push({ source, scenario: name, ...item })
  }
  function suite(name, source) {
    suites.add(name)
    reasons.push({ source, suites: [name] })
  }

  for (const name of request.scenarios) add(name, '指定场景')
  for (const name of request.suites) suite(name, '指定套件')
  const affectedCode = request.simple ? [] : code
  for (const path of affectedCode) {
    if (path === client && (!before?.otherApi || before.otherApi !== now.otherApi)) {
      suite('frontend', path)
      suite('frontend-regression', path)
      gaps.add('共享组件 API 包含升级试点以外的变更，需核实库存、发布和操作历史等调用方')
    }
    const native = affectedNative(path, prefix, inputs)
    const matches = affected(path, before, now)
    if (native) {
      for (const file of native.files ?? []) files.add(file)
      for (const group of native.suites ?? []) suites.add(group)
      if (native.gap) gaps.add(native.gap)
      reasons.push({ source: path, behavior: 'Python 或 Android 直接验证', ...native })
    } else if (matches.length) {
      for (const name of matches) add(name, path)
    } else if (path.startsWith(prefix)) {
      const file = path.slice(prefix.length)
      if (file.endsWith('.test.ts') && groupFor(file)) {
        files.add(file)
        reasons.push({ source: path, files: [file], behavior: '外置测试变更' })
      } else if (file === workerProbe || file === workerScript) {
        gaps.add('Discord 部署探针变更，需单独验证隔离环境')
      } else if (file === 'frontend/Dockerfile') {
        suite('frontend', path)
        gaps.add('需核对前端测试镜像的构建和启动')
      } else {
        for (const product of ['frontend', 'discord']) {
          if (path === configKey || file.startsWith(product + '/')) {
            suite(product, path)
            suite(product + '-regression', path)
          }
        }
      }
    } else if (path === frontend + '/nginx.conf') {
      suite('frontend-reverse-proxy', path)
    } else if (path.startsWith(frontend + '/') || path.startsWith(discord + '/')) {
      const product = path.startsWith(frontend + '/') ? 'frontend' : 'discord'
      const targets = directTests(path, inputs)
      if (targets.length) {
        for (const file of targets) files.add(file)
        reasons.push({ source: path, files: targets, behavior: '直接引用该模块的用例' })
      } else {
        suite(product + '-regression', path)
        suite(product, path)
        gaps.add('未定位具体行为，已回退到所属组件：' + path)
      }
    } else {
      gaps.add('尚未覆盖：' + path)
    }
    if (path.startsWith(prefix) || path.startsWith('automation-tests/')) {
      warnings.add('测试或夹具已修改，需核对原有断言及预期依据')
    }
  }
  if (!files.size && !suites.size && !gaps.size) gaps.add('任务起点后无变更，未指定额外测试')
  return { review: false, reasons, gaps: [...gaps], warnings: [...warnings], files: [...files].sort(), suites: [...suites].sort() }
}
