import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = fileURLToPath(new URL('./', import.meta.url))
const backend = 'backend/al1s-backend'
const deployment = 'al1s-deployment'
const android = 'terminals/al1s-terminal-android'
export const androidGroups = { 'android-unit': 'smoke', 'android-regression': 'regression' }
const ordinary = {
  backend: backend,
  'backend-regression': backend,
  'deployment-logging': deployment + '/logging',
  'deployment-contracts': deployment,
  'legacy-unified-platform': deployment,
}
const dedicated = {
  'integration-platform-key-rotation': ['test_platform_key_rotation_postgres.py'],
  'lineup-migration': ['integration/test_lineup_workspace.py'],
  'integration-scheduling-python-postgres': ['integration/test_execution_scheduling.py'],
  'integration-review-python-postgres': ['integration/test_failure_review.py'],
  'maa-migration': ['integration/test_maa_script_deletion.py'],
  'integration-maa-quick-python-postgres': ['integration/test_quick_test_control.py'],
  'integration-maa-catalog-python-postgres': [
    'integration/test_maa_direct_save.py', 'integration/test_maa_editor_applicability.py',
    'integration/test_maa_application_deletion.py', 'integration/test_maa_application_icons.py',
  ],
  'integration-maa-images-python-postgres': ['integration/test_maa_image_roundtrip.py'],
  's3-contract': ['contract/test_s3_contract.py'],
  'mqtt-contract': ['contract/test_mqtt_contract.py'],
  'integration-editor-python-postgres': ['integration/test_editor_sessions.py'],
  'integration-terminal-python-postgres': ['integration/test_execution_resources.py', 'test_terminal_health_postgres.py'],
  'integration-android-terminal-python-postgres': ['test_setup_check_database.py', 'test_device_path_database.py'],
}
const deploymentFiles = {
  'p0-runtime-compose': 'test_p0_runtime_integration.py',
  'p0-first-cut-rollback': 'test_p0_first_cut_rollback.py',
  'p0-syslog-routes': 'test_p0_syslog_routes.py',
  'p0-terminal-roundtrip': 'test_p0_terminal_roundtrip.py',
  'p0-notification-provider': 'test_p0_notification_provider.py',
  'p0-qq-runtime': 'test_p0_qq_runtime.py',
  'p0-ops-upgrade': 'test_p0_ops_upgrade.py',
  'image-search-postgres': 'test_image_search_commands_postgres.py',
  'legacy-unified-platform': 'test_unified_platform.py',
}
const separateCases = {
  'performance-batching': 'backend/tests/test_component_inventory.py::test_inventory_is_batched_and_distinguishes_maa_agent_and_offline_observation',
  'performance-postgres': 'backend/tests/test_component_postgres.py::test_large_terminal_inventory_uses_one_query_per_page',
  'gateway-runtime': 'deployment/test_image_search_gateway.py::test_nginx_forwards_all_eight_slow_tests_and_keeps_generic_timeout',
}
const gates = {
  'p0-first-cut-rollback': 'AL1S_TEST_P0_ROLLBACK',
  'integration-editor-python-postgres': 'AL1S_EDITOR_TEST_DATABASE_URL',
  'integration-android-terminal-python-postgres': 'AL1S_ANDROID_TEST_DATABASE_CONFIG',
  'image-search-postgres': 'AL1S_IMAGE_SEARCH_TEST_DATABASE_URL',
  'gateway-runtime': 'AL1S_GATEWAY_RUNTIME_TEST',
  's3-contract': 'AL1S_TEST_S3',
  'mqtt-contract': 'AL1S_TEST_MQTT',
}
const imageChecks = new Set(['deployment/test_comfy_region.py', 'deployment/test_comfy_refine_region.py'])

export function nativeInputs() {
  const names = []
  function visit(folder) {
    const path = join(base, folder)
    if (!existsSync(path)) return
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.name === '__pycache__') continue
      const name = folder + '/' + item.name
      if (item.isDirectory()) visit(name)
      else if (item.isFile() && (/\.(py|kt|ini|lock|gradle|ps1|sh)$/.test(item.name) || item.name.startsWith('Dockerfile'))) {
        names.push(name)
      }
    }
  }
  visit('python')
  visit('android')
  return names.sort()
}

export function nativeSuite(name) {
  return [ordinary, androidGroups, dedicated, deploymentFiles, separateCases].some(table => Object.hasOwn(table, name))
}

function suiteForFile(file) {
  if (file.startsWith('backend/smoke/')) return 'backend'
  if (file.startsWith('logging/')) return 'deployment-logging'
  if (file.startsWith('deployment/')) {
    return Object.keys(deploymentFiles).find(name => 'deployment/' + deploymentFiles[name] === file) ?? 'deployment-contracts'
  }
  const relative = file.slice('backend/tests/'.length)
  return Object.keys(dedicated).find(name => dedicated[name].includes(relative)) ?? 'backend-regression'
}

export function affectedNative(path, prefix, inputs) {
  const external = path.startsWith(prefix) ? path.slice(prefix.length) : ''
  if (external.startsWith('android/') || path.startsWith(android + '/')) {
    if (external.startsWith('android/smoke/')) return { suites: ['android-unit'] }
    if (external.startsWith('android/regression/')) return { suites: ['android-regression'] }
    return { suites: ['android-unit', 'android-regression'] }
  }
  if (external.startsWith('python/')) {
    const file = external.slice('python/'.length)
    if (posix.basename(file).startsWith('test_') && file.endsWith('.py')) return { files: [external] }
    if (file.startsWith('linux/') || file.startsWith('backend/fixtures/')) {
      return { gap: 'Linux 专项夹具需要对应的转换或终端隔离环境' }
    }
    if (file.startsWith('deployment/')) return { suites: ['deployment-contracts'] }
    if (file.startsWith('backend/')) return { suites: ['backend-regression'] }
    return { suites: ['backend', 'backend-regression', 'deployment-logging', 'deployment-contracts'] }
  }
  if (path.startsWith(backend + '/al1s/') && path.endsWith('.py')) {
    const module = path.slice(backend.length + 1, -3).replaceAll('/', '.')
    const found = []
    for (const key of Object.keys(inputs)) {
      if (!key.startsWith(prefix + 'python/backend/') || !/\/test_[^/]+\.py$/.test(key)) continue
      const name = key.slice(prefix.length)
      const test = readFileSync(join(base, name), 'utf8')
      if (test.includes('from ' + module + ' import') || test.includes('import ' + module)) found.push(name)
    }
    if (found.length) return { files: found }
    return { suites: ['backend', 'backend-regression'], gap: '未定位 Python 直接调用方：' + path }
  }
  if (path.startsWith(backend + '/migrations/')) {
    return { suites: ['backend-regression'], gap: '迁移还需在隔离库验证完整升级链、空库和已支持的起始版本' }
  }
  if (path.startsWith(deployment + '/logging/')) return { suites: ['deployment-logging'] }
  if (path.startsWith(deployment + '/comfy-resources/') || path.startsWith(deployment + '/compose/')) {
    return { suites: ['deployment-contracts'] }
  }
  return null
}

function prerequisite(name) {
  if (Object.hasOwn(ordinary, name) || name === 'performance-batching') return null
  const key = gates[name] ?? (name.startsWith('p0-') ? 'AL1S_TEST_P0_STACK' : 'AL1S_TEST_DATABASE_URL')
  const flag = name.startsWith('p0-') || ['AL1S_GATEWAY_RUNTIME_TEST', 'AL1S_TEST_S3', 'AL1S_TEST_MQTT'].includes(key)
  if (flag ? process.env[key] !== '1' : !process.env[key]) return key
  return null
}

export function scheduleNative(selection, files, prefix) {
  const jobs = []
  const gaps = []
  const suites = new Set(selection.suites.filter(nativeSuite))
  const inventory = Object.keys(files).filter(path => path.startsWith(prefix + 'python/') && /\/test_[^/]+\.py$/.test(path))
    .map(path => path.slice(prefix.length + 'python/'.length))
  const focused = new Set(selection.files.filter(path => path.startsWith('python/')).map(path => path.slice(7)))
  for (const file of focused) {
    if (!inventory.includes(file)) gaps.push('独立仓库缺少测试文件：' + file)
  }
  const groups = Object.keys(androidGroups).filter(name => suites.has(name)).map(name => androidGroups[name])
  if (groups.length) {
    const expected = []
    if (!files[prefix + 'android/android-tests.gradle']) gaps.push('缺少 Android 初始化脚本')
    for (const group of groups) {
      const dir = prefix + 'android/' + group + '/'
      const targets = Object.keys(files).filter(key => key.startsWith(dir) && key.endsWith('Test.kt'))
      if (!targets.length) gaps.push('缺少 Android 测试组：' + group)
      for (const key of targets) {
        const className = key.slice(dir.length, -3).replaceAll('/', '.')
        const source = readFileSync(join(base, key.slice(prefix.length)), 'utf8')
        const tests = [...source.matchAll(/@Test\s+fun\s+(?:`([^`]+)`|(\w+))\s*\(/g)]
        if (!tests.length) gaps.push('无法识别 Android 用例：' + className)
        for (const match of tests) expected.push(className + '#' + (match[1] ?? match[2]))
      }
    }
    if (expected.length && files[prefix + 'android/android-tests.gradle']) {
      jobs.push({ runner: 'gradle', suite: 'android', owner: 'platform', groups, expected })
    }
  }

  const grouped = new Map()
  for (const file of inventory) {
    const suite = suiteForFile(file)
    if (!suites.has(suite) && !focused.has(file)) continue
    if (!grouped.has(suite)) grouped.set(suite, [])
    grouped.get(suite).push(file)
  }
  for (const [name, target] of Object.entries(separateCases)) {
    if (!suites.has(name) && focused.has(target.split('::')[0])) {
      if (name === 'performance-batching') suites.add(name)
      else gaps.push(name + ' 需要明确选择并准备隔离环境')
    }
    if (suites.has(name)) grouped.set(name, [target])
  }
  for (const name of suites) {
    if (Object.hasOwn(androidGroups, name)) continue
    if (!grouped.has(name)) gaps.push('缺少 Python 套件：' + name)
  }
  for (const [name, paths] of grouped) {
    const missing = prerequisite(name)
    if (missing || (!suites.has(name) && !Object.hasOwn(ordinary, name))) {
      gaps.push(name + ' 需要明确选择并准备隔离环境' + (missing ? '：' + missing : ''))
      continue
    }
    const cwd = paths[0].startsWith('deployment/') ? deployment : ordinary[name] ?? backend
    const omitted = Object.values(separateCases).filter(item => paths.includes(item.split('::')[0]))
    const regular = paths.filter(file => !imageChecks.has(file))
    const images = paths.filter(file => imageChecks.has(file))
    if (regular.length) jobs.push({ runner: 'pytest', suite: name, owner: 'platform', cwd, files: regular, omitted })
    if (images.length) jobs.push({ runner: 'unittest', suite: name, owner: 'platform', cwd, files: images })
  }
  return { jobs, gaps }
}
