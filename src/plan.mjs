import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { changesSince, digest, fileDigest, snapshot } from './workspace.mjs'
import * as project from '../projects/al1s/index.mjs'
import { nativeSuite, scheduleNative } from '../projects/al1s/native.mjs'

const execute = promisify(execFile)
const sources = ['../package.json', '../cli.mjs', './workspace.mjs', './plan.mjs',
  './execution.mjs', './records.mjs', '../projects/al1s/index.mjs', '../projects/al1s/native.mjs', './native-results.mjs']

export function platformVersion() {
  return digest(sources.map(path => fileDigest(new URL(path, import.meta.url))).join('\n'))
}

export async function capture(root) {
  const tree = await snapshot(root, project.repositories)
  const boundaries = project.boundaries(root)
  const testInputs = project.testInputs()
  const dependencies = []
  const envFiles = []
  for (const [product, tools] of [[project.frontend, 'frontend'], [project.discord, 'discord']]) {
    for (const name of product === project.frontend ? ['vue', 'vite', '@vitejs/plugin-vue'] : ['discord.js', 'typescript']) {
      const path = join(root, product, 'node_modules', name, 'package.json')
      dependencies.push([product, name, existsSync(path) ? fileDigest(path) : null])
    }
    for (const name of tools === 'frontend' ? ['vitest', 'vite', 'happy-dom', '@vue/test-utils'] : ['vitest', 'vite']) {
      const path = join(project.base, tools, 'node_modules', name, 'package.json')
      dependencies.push([tools, name, existsSync(path) ? fileDigest(path) : null])
    }
    for (const name of ['.env', '.env.local', '.env.test', '.env.test.local']) {
      const stat = statSync(join(root, product, name), { throwIfNoEntry: false })
      if (stat) envFiles.push([product, name, stat.size, stat.mtimeMs])
    }
  }
  const runtime = [process.version, process.platform, process.arch, Intl.DateTimeFormat().resolvedOptions(),
    process.env.CI, process.env.NODE_ENV, process.env.NODE_OPTIONS, process.env.VITE_API_BASE_URL,
    process.env.AL1S_SESSION_BUNDLE, process.env.AL1S_IMAGE_SEARCH_BUNDLE,
    process.env.AL1S_TEST_P0_STACK, process.env.AL1S_TEST_P0_DISCORD_IMAGE, dependencies, envFiles,
    process.env.JAVA_HOME, process.env.GRADLE_USER_HOME, process.env.AL1S_COMFY_TEST_PYTHON, process.env.PATH]
  return {
    ...tree, files: { ...tree.files, ...testInputs }, testInputs,
    boundaries, cases: project.caseNames(testInputs), platform: platformVersion(),
    environment: digest(JSON.stringify(runtime)), localEnv: envFiles.length > 0,
  }
}

async function discover(root) {
  const manifest = join(root, project.manifest)
  if (!existsSync(manifest) || fileDigest(manifest) !== project.manifestHash) {
    throw new Error('CTest 清单缺失或与已复核版本不同，请检查清单后更新平台中的摘要')
  }
  const { stdout } = await execute('ctest', ['--test-dir', 'automation-tests', '--show-only=json-v1'], {
    cwd: root, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
  })
  const tests = JSON.parse(stdout).tests
  const catalog = new Map()
  for (const test of tests) {
    if (catalog.has(test.name)) throw new Error('CTest 入口重名：' + test.name)
    const properties = Object.fromEntries(test.properties.map(p => [p.name, p.value]))
    catalog.set(test.name, {
      name: test.name,
      labels: properties.LABELS ?? [],
      directory: relative(root, properties.WORKING_DIRECTORY).replaceAll('\\', '/'),
      locks: properties.RESOURCE_LOCK ?? [],
      timeout: properties.TIMEOUT,
      available: Boolean(test.command?.length) && !properties.DISABLED,
      definition: digest(JSON.stringify(test)),
    })
  }
  return catalog
}

export function schedule(selection, catalog, files) {
  const { jobs, gaps } = scheduleNative(selection, files, project.prefix)
  gaps.push(...selection.gaps)
  const entries = []
  const targets = new Set(selection.files.filter(file => !file.startsWith('python/')))
  for (const name of selection.suites) {
    if (nativeSuite(name)) continue
    if (Object.hasOwn(project.suites, name)) {
      const available = project.testFiles(files, name)
      if (!available.length) gaps.push('独立仓库缺少套件：' + name)
      for (const file of available) targets.add(file)
      continue
    }
    if (name.startsWith('frontend-')) {
      targets.add('frontend/deployment/' + name.slice('frontend-'.length) + '.test.ts')
      continue
    }
    if (name === 'p0-discord-worker') {
      if (![project.workerProbe, project.workerScript].every(file => Object.hasOwn(files, project.prefix + file))) {
        gaps.push('Discord 隔离部署探针缺失')
      } else if (process.env.AL1S_TEST_P0_STACK !== '1' || !process.env.AL1S_TEST_P0_DISCORD_IMAGE) {
        gaps.push('p0-discord-worker 需要显式启用隔离 P0 环境并提供已缓存的 Discord 测试镜像')
      } else {
        jobs.push({ runner: 'pytest', suite: name, owner: 'platform' })
      }
      continue
    }
    const entry = catalog.get(name)
    if (!entry) {
      gaps.push('未发现 CTest 入口：' + name)
      continue
    }
    entries.push(entry)
    if (!project.localSuites.has(name) || entry.locks.length) {
      gaps.push('需单独准备环境和授权：' + name + (entry.locks.length ? ' (' + entry.locks.join(', ') + ')' : ''))
    } else if (!entry.available) {
      gaps.push('执行器不可用：' + name)
    } else {
      jobs.push({ runner: 'ctest', suite: name })
    }
  }

  const selected = new Map()
  for (const file of [...targets].sort()) {
    const suite = project.groupFor(file)
    if (!suite || !Object.hasOwn(files, project.prefix + file)) {
      gaps.push('独立仓库缺少测试文件：' + file)
      continue
    }
    if (!selected.has(suite)) selected.set(suite, [])
    selected.get(suite).push(file.slice(project.suites[suite].folder.length + 1))
  }
  if (selected.size && !Object.hasOwn(files, project.configKey)) {
    gaps.push('独立仓库缺少 Vitest 配置')
    return { jobs, gaps, entries }
  }
  for (const [suite, names] of selected) {
    jobs.push({ runner: 'vitest', suite, owner: 'platform', files: names, wholeSuite: selection.suites.includes(suite) })
  }
  return { jobs, gaps, entries }
}

export async function makePlan(root, task, request) {
  const started = performance.now()
  const current = await capture(root)
  const changes = changesSince(task.start, current)
  const selection = project.select(changes, task.start?.boundaries, current.boundaries, request, current.testInputs)
  if (!task.start) selection.warnings.push('无任务起点，范围包括各仓相对当前 HEAD 的全部未提交变化')
  if (task.start && task.start.platform !== current.platform) {
    selection.gaps.push('平台规则在任务期间变化，请先核对新旧映射')
  }
  let catalog = new Map()
  const needsProductSuite = selection.suites.some(name => !project.isLocal(name))
  if (!selection.review && needsProductSuite) {
    try {
      catalog = await discover(root)
    } catch (error) {
      selection.gaps.push(error.message.startsWith('CTest ') ? error.message : 'CTest 发现失败，请检查本地工具和清单')
    }
  }
  const result = schedule(selection, catalog, current.files)
  for (const job of result.jobs) {
    if (job.runner !== 'vitest') continue
    job.required = {}
    for (const file of job.files) {
      const key = project.suites[job.suite].folder + '/' + file
      const previous = task.start?.cases?.[key] ?? []
      const titles = current.cases[key] ?? []
      if (previous.some(title => !titles.includes(title))) {
        result.gaps.push('既有用例已移除或更名，需核对替代覆盖：' + file)
      }
      job.required[file] = titles
    }
  }
  const inputs = {
    workspace: current.fingerprint,
    testInputs: current.testInputs,
    platform: current.platform,
    environment: current.environment,
    catalog: digest(JSON.stringify(result.entries)),
  }
  const plan = {
    taskId: task.id, request, changes, inputs, revisions: current.revisions,
    catalogSize: catalog.size, review: selection.review, reasons: selection.reasons, localEnv: current.localEnv,
    warnings: selection.warnings, ...result,
  }
  const key = digest(JSON.stringify([task.id, inputs, changes, plan.jobs, plan.gaps, plan.review]))
  return { ...plan, key, elapsedMs: Math.round(performance.now() - started) }
}

export function sameInputs(plan, current) {
  return plan.inputs.workspace === current.fingerprint && plan.inputs.platform === current.platform &&
    plan.inputs.environment === current.environment &&
    JSON.stringify(plan.inputs.testInputs) === JSON.stringify(current.testInputs)
}

export function reusable(plan, previous) {
  return !plan.localEnv && previous?.status === 'passed' && previous.taskId === plan.taskId && previous.key === plan.key &&
    plan.jobs.length > 0 && plan.jobs.every(job => job.runner === 'vitest' && !job.wholeSuite &&
      job.suite !== 'frontend-deployment' &&
      job.files.every(file => job.required[file]?.length)) &&
    previous.executed > 0 && !previous.skipped && !previous.gaps.length
}
