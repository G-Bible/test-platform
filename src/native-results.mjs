import { existsSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { base } from '../projects/al1s/index.mjs'
import { digest } from './workspace.mjs'
import { redact } from './records.mjs'

export function pythonCommand(root) {
  const binary = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
  const candidates = [join(base, 'python/.venv', binary), join(root, 'backend/al1s-backend/.venv', binary)]
  return candidates.find(path => existsSync(path)) ?? 'python'
}

function resultFor(cases, gaps, exit) {
  const failures = cases.filter(item => item.status === 'failed')
  const passed = cases.filter(item => item.status === 'passed').length
  const skipped = cases.filter(item => item.status === 'skipped').length
  const executed = passed + failures.length
  if (!executed) gaps.push('没有实际执行的用例')
  if (skipped) gaps.push('未运行的必要用例：' + skipped)
  if (cases.length !== executed + skipped) gaps.push('存在未完成的用例')
  if (new Set(cases.map(item => item.id)).size !== cases.length) gaps.push('同一用例重复执行')
  if (exit !== 0 && !failures.length) gaps.push('执行器异常退出：' + exit)
  return { cases, executed, passed, skipped, failed: failures.length, failures, gaps }
}

export function parsePython(receipt, job, exit) {
  const gaps = receipt.errors.map(error => redact(error))
  const ids = new Set(receipt.selected)
  if (ids.size !== receipt.selected.length) gaps.push('pytest 收集到重复用例')
  const cases = []
  const seen = new Set()
  for (const [node, record] of Object.entries(receipt.cases)) {
    const [file, ...parts] = node.split('::')
    const label = parts.join('::')
    const split = label.indexOf('[')
    const name = split < 0 ? label : label.slice(0, split) + redact(label.slice(split))
    if (!ids.delete(node)) gaps.push('未预期的测试结果：' + file)
    if (job.omitted?.includes(node)) gaps.push('专项用例出现在普通套件中：' + file)
    seen.add(file)
    cases.push({ id: digest(node), file, name, status: record.status,
      durationMs: record.durationMs, reason: record.reason && redact(record.reason) })
  }
  if (ids.size) gaps.push('缺少 ' + ids.size + ' 条已收集用例的结果')
  for (const target of job.files) {
    const [file, test] = target.split('::')
    if (!seen.has(file) || (test && !cases.some(item => item.file === file && item.name.split('[')[0] === test))) {
      gaps.push('缺少指定测试：' + target)
    }
  }
  if (exit !== receipt.exit) gaps.push('测试回执与进程退出状态不一致')
  return resultFor(cases, gaps, exit)
}

export function parseAndroid(rows, job, exit) {
  const remaining = new Set(job.expected)
  const gaps = []
  const cases = rows.map(row => {
    const id = row.file + '#' + row.name
    if (!remaining.delete(id)) gaps.push('出现计划外或重复用例：' + id)
    const status = { SUCCESS: 'passed', FAILURE: 'failed', SKIPPED: 'skipped' }[row.status] ?? 'incomplete'
    return { ...row, id, status }
  })
  for (const id of remaining) gaps.push('缺少 Android 用例：' + id)
  return resultFor(cases, gaps, exit)
}

async function python(root, job, dir, invoke) {
  const interpreter = job.runner === 'unittest' && process.env.AL1S_COMFY_TEST_PYTHON
    ? process.env.AL1S_COMFY_TEST_PYTHON : pythonCommand(root)
  const pythonRoot = join(base, 'python')
  const args = ['-B', join(pythonRoot, 'run.py'), dir, job.runner]
  for (const file of job.files) args.push(join(pythonRoot, file))
  for (const node of job.omitted ?? []) args.push('--deselect=' + node)
  if (job.suite === 'backend-regression') args.push('-m', 'not integration and not contract')
  const output = await invoke(join(root, job.cwd), interpreter, args, 600_000,
    { PYTHONUTF8: '1', PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1' })
  const file = join(dir, 'result.json')
  if (!existsSync(file)) {
    const detail = output.stderr.split(/\r?\n/).find(line => /Error:/.test(line))
    return resultFor([], ['无法读取 Python 回执：' + redact(detail ?? output.code)], output.code)
  }
  return parsePython(JSON.parse(readFileSync(file, 'utf8')), job, output.code)
}

function androidJavaHome() {
  const studio = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Android/Android Studio/jbr')
  for (const home of [process.env.JAVA_HOME, studio]) {
    if (!home || !existsSync(join(home, 'release'))) continue
    const release = readFileSync(join(home, 'release'), 'utf8')
    const major = Number(release.match(/^JAVA_VERSION="(\d+)/m)?.[1])
    if (major >= 17) return home
  }
  return process.env.JAVA_HOME
}

async function android(root, job, dir, invoke) {
  const windows = process.platform === 'win32'
  const cwd = join(root, 'terminals/al1s-terminal-android')
  const report = join(dir, 'tests.jsonl')
  const args = ['--no-daemon', '--offline', '--no-build-cache', '--console=plain',
    '-Pkotlin.compiler.execution.strategy=in-process', '--init-script', join(base, 'android/android-tests.gradle'),
    '-Pal1sTestGroups=' + job.groups.join(','), '-Pal1sTestReport=' + report, ':app:testDebugUnitTest']
  const executable = windows ? 'gradle.bat' : 'gradle'
  const cached = join(root, '.tool-cache/gradle-8.13/bin', executable)
  const gradle = existsSync(cached) ? cached : executable
  let output
  if (windows) {
    const command = '$params = $env:AL1S_GRADLE_ARGS | ConvertFrom-Json; & $env:AL1S_GRADLE_BIN @params; exit $LASTEXITCODE'
    output = await invoke(cwd, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], 900_000,
      { JAVA_HOME: androidJavaHome(), AL1S_GRADLE_BIN: gradle, AL1S_GRADLE_ARGS: JSON.stringify(args) })
  } else output = await invoke(cwd, gradle, args, 900_000)

  if (!existsSync(report)) {
    const detail = output.stderr.split(/\r?\n/).filter(Boolean).find(line =>
      /error|exception|failed|could not|requires|not found/i.test(line))
    return resultFor([], ['Gradle 没有产生本次回执：' + redact(detail ?? output.code)], output.code)
  }
  const rows = readFileSync(report, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
  return parseAndroid(rows, job, output.code)
}

export async function runNative(root, job, invoke) {
  const scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'al1s-checks-'))
  try {
    return await (job.runner === 'gradle' ? android : python)(root, job, scratch.path, invoke)
  } finally {
    if (realpathSync(scratch.path) === scratch.path) scratch.remove()
  }
}
