import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, delimiter, join, resolve } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'
import { capture, makePlan, reusable, sameInputs } from './plan.mjs'
import { savedRun, record, redact, save } from './records.mjs'
import * as project from '../projects/al1s/index.mjs'
import { pythonCommand, runNative } from './native-results.mjs'

const execute = promisify(execFile)

async function invoke(cwd, program, args, timeout, environment = {}) {
  const options = {
    cwd, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...environment, NO_COLOR: '1', FORCE_COLOR: '0' },
  }
  try {
    const { stdout, stderr } = await execute(program, args, options)
    return { code: 0, stdout, stderr }
  } catch (error) {
    return {
      code: error.code ?? error.signal, stdout: error.stdout ?? '', stderr: error.stderr ?? '',
    }
  }
}

function summary() {
  return { executed: 0, passed: 0, failed: 0, skipped: 0, failures: [], gaps: [] }
}

function diagnostic(output) {
  const lines = stripVTControlCharacters(output.stdout + '\n' + output.stderr).split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !/^Errors while running CTest/i.test(line))
  const reason = lines.find(line => /error:|failed to|cannot find|not found|not recognized|ERR!|拒绝访问|不是内部|找不到/i.test(line))
  const detail = lines.find(line => /^\d+:\s/.test(line) && !/Test command|Working Directory|timeout computed/.test(line))
  return redact(reason || detail || '退出状态 ' + output.code)
}

export function parseVitest(output, directory, files, required = {}) {
  const result = { ...summary(), cases: [] }
  let report
  try {
    report = JSON.parse(output.stdout)
    if (!Array.isArray(report.testResults)) throw new Error()
  } catch {
    result.gaps.push('Vitest 未生成可读的 JSON 报告：' + diagnostic(output))
    return result
  }
  const remaining = new Set(files.map(file => resolve(directory, file)))
  for (const item of report.testResults) {
    const path = resolve(item.name)
    if (!remaining.delete(path)) result.gaps.push('出现计划外或重复文件：' + basename(path))
    const assertions = item.assertionResults ?? []
    if (!assertions.length) result.gaps.push(basename(path) + ' 没有测试结果：' + redact(item.message ?? ''))
    const identities = new Set(assertions.map(test => test.fullName || test.title))
    if (identities.size !== assertions.length) result.gaps.push('同文件用例重名，需标明参数：' + basename(path))
    const names = new Set(assertions.map(test => test.title))
    for (const title of required[basename(path)] ?? []) {
      if (!names.has(title)) result.gaps.push('Vitest 缺少必要用例：' + redact(title))
    }
    for (const assertion of assertions) {
      const name = redact(assertion.fullName || assertion.title)
      const status = assertion.status
      const test = { file: basename(path), name, status, durationMs: assertion.duration }
      result.cases.push(test)
      if (status === 'passed') result.passed++
      else if (status === 'failed') {
        result.failed++
        const message = assertion.failureMessages?.[0]?.split(/\r?\n/).slice(0, 3).join(' ')
        result.failures.push({ file: test.file, name, reason: redact(message || '断言失败') })
      } else result.skipped++
    }
    if (assertions.length && item.status === 'failed' && !assertions.some(test => test.status === 'failed')) {
      result.gaps.push(basename(path) + ' 加载或执行失败：' + redact(item.message ?? ''))
    }
  }
  for (const path of remaining) result.gaps.push('缺少必要文件的结果：' + basename(path))
  result.executed = result.passed + result.failed
  if (report.numTotalTests !== result.cases.length || report.numPassedTests !== result.passed ||
      report.numFailedTests !== result.failed) result.gaps.push('Vitest 汇总与用例明细不符')
  if (!result.executed) result.gaps.push('Vitest 实际执行 0 项')
  if (result.skipped) result.gaps.push('必需用例被跳过：' + result.skipped)
  if (!result.failed && (output.code !== 0 || report.success !== true)) {
    result.gaps.push('Vitest 未正常完成：' + diagnostic(output))
  }
  return result
}

export function parseCTest(output, job) {
  const result = summary()
  const text = stripVTControlCharacters(output.stdout + '\n' + output.stderr)
  const rows = text.split(/\r?\n/).map(line => line.replace(/^\s*\d+:\s*/, '').trim())
  const completed = rows.filter(line => /\d+\/\d+ Test\s+#\d+:/.test(line))
  if (completed.length !== 1 || !completed[0].includes(': ' + job.suite + ' ')) {
    result.gaps.push('CTest 实际执行入口与计划不符')
  }
  const line = rows.find(row => /Summary.*tests? run:/.test(row))
  result.passed = Number(line?.match(/(\d+) passed/)?.[1] ?? 0)
  result.failed = Number(line?.match(/(\d+) failed/)?.[1] ?? 0)
  if (!line) result.gaps.push('未读到 nextest 实跑结果：' + diagnostic(output))
  if (result.failed) result.failures.push({ name: job.suite, reason: redact(line) })
  result.executed = result.passed + result.failed
  if (!result.executed) result.gaps.push('CTest 入口没有实跑用例')
  if (!result.failed && (output.code !== 0 || !/\bPassed\b/.test(completed[0] ?? ''))) {
    result.gaps.push('CTest 未报告成功：' + diagnostic(output))
  }
  return result
}

async function runWorkerProbe(root) {
  const result = summary()
  const tools = join(project.base, 'python/deployment')
  const args = ['-B', '-m', 'pytest', '-p', 'no:cacheprovider', '-q', '-ra', join(project.base, project.workerProbe)]
  const output = await invoke(join(root, 'al1s-deployment'), pythonCommand(root), args, 600_000,
    { PYTHONPATH: [tools, process.env.PYTHONPATH].filter(Boolean).join(delimiter) })
  if (output.code === 0 && /\b1 passed in [\d.]+s/.test(output.stdout)) {
    result.passed = result.executed = 1
  } else if (output.code === 1 && /\b1 failed in [\d.]+s/.test(output.stdout)) {
    result.failed = result.executed = 1
    result.failures.push({ name: 'p0-discord-worker', reason: '隔离环境的 Discord Worker 探针失败' })
  } else {
    result.skipped = /\b1 skipped/.test(output.stdout) ? 1 : 0
    result.gaps.push('Discord 隔离探针缺少有效执行结果')
  }
  return result
}

async function runJob(root, job) {
  const started = performance.now()
  let result
  if (job.runner === 'vitest') {
    const { product, folder, workers } = project.suites[job.suite]
    const cwd = join(root, product)
    const tools = join(project.base, folder.split('/')[0])
    const runner = join(tools, 'node_modules/vitest/vitest.mjs')
    if (!existsSync(runner)) return { ...job, ...summary(), gaps: ['需在测试目录安装依赖：' + tools] }
    const directory = join(project.base, folder)
    const args = [runner, 'run', '--config', join(project.base, 'vitest.config.mjs'), '--configLoader', 'native',
      '--dir', directory, '--reporter=json', '--silent=true']
    if (workers) args.push('--minWorkers=1', '--maxWorkers=' + workers)
    args.push(...job.files.map(name => join(directory, name)))
    const output = await invoke(cwd, process.execPath, args, 180_000)
    result = parseVitest(output, directory, job.files, job.required)
  } else if (job.suite === 'p0-discord-worker') {
    result = await runWorkerProbe(root)
  } else if (job.runner !== 'ctest') {
    result = await runNative(root, job, invoke)
  } else {
    const args = ['--test-dir', 'automation-tests', '-R', '^' + job.suite + '$',
      '--no-tests=error', '--timeout', '300', '-V']
    const output = await invoke(root, 'ctest', args, 330_000)
    result = parseCTest(output, job)
  }
  return { ...job, ...result, elapsedMs: Math.round(performance.now() - started) }
}

export function compareFailures(run, baseline) {
  const before = new Set(baseline.failures.map(f => JSON.stringify([f.file, f.name])))
  const compared = baseline.results.filter(item => item.files)
  const files = new Set(compared.flatMap(item => item.files))
  for (const failure of run.failures) {
    if (!files.has(failure.file)) continue
    failure.baseline = before.has(JSON.stringify([failure.file, failure.name])) ? 'existing' : 'new'
  }
  run.baseline = baseline.id
}

export async function runPlan(root, dir, task, plan, fresh) {
  const started = performance.now()
  const run = record('run', {
    taskId: task.id, planId: plan.id, key: plan.key, status: 'running', results: [],
    ...summary(), warnings: plan.warnings, reused: 0,
  })
  save(dir, run)
  try {
    const verified = await makePlan(root, task, plan.request)
    if (verified.key !== plan.key) {
      run.invalidated = true
      run.gaps.push('工作区、规则、工具或选择范围已变化，需重新生成计划')
    } else if (verified.review) {
      run.status = 'review-only'
    } else {
      run.gaps.push(...verified.gaps)
      const previous = savedRun(dir, task.id)
      if (!fresh && reusable(verified, previous)) {
        run.reused = previous.executed
        run.reusedFrom = previous.id
      } else {
        for (const job of verified.jobs) {
          const result = await runJob(root, job)
          run.results.push(result)
          for (const key of ['executed', 'passed', 'failed', 'skipped']) run[key] += result[key]
          run.failures.push(...result.failures)
          run.gaps.push(...result.gaps)
        }
      }
      if (!sameInputs(verified, await capture(root))) {
        run.gaps.push('运行期间输入发生变化，结果已失效')
        run.invalidated = true
      }
    }
  } catch (error) {
    run.gaps.push('执行中断：' + redact(error.message))
  }
  if (run.status === 'running') {
    if (run.invalidated) run.status = 'incomplete'
    else if (run.failed) run.status = 'failed'
    else if (run.gaps.length || !run.executed && !run.reused) run.status = 'incomplete'
    else run.status = 'passed'
  }
  const baseline = savedRun(dir, task.id, 'baseline')
  if (baseline && !run.invalidated && plan.changes.length && run.executed &&
      plan.inputs.environment === baseline.environment && plan.inputs.platform === baseline.platform) {
    compareFailures(run, baseline)
  }
  run.environment = plan.inputs.environment
  run.platform = plan.inputs.platform
  run.elapsedMs = Math.round(performance.now() - started)
  save(dir, run)
  const completeBaseline = task.start && !baseline && !plan.changes.length && !run.gaps.length &&
    run.results.some(item => item.wholeSuite && item.suite.endsWith('-regression')) &&
    run.executed > 0 && run.failures.length === run.failed
  if (completeBaseline) save(dir, { id: task.id.replace(/^task-/, 'baseline-'), schema: 1, runId: run.id })
  if (!run.reusedFrom) save(dir, { id: task.id.replace(/^task-/, 'latest-'), schema: 1, runId: run.id })
  return run
}
