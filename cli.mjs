import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { capture, makePlan, reusable } from './src/plan.mjs'
import { runPlan } from './src/execution.mjs'
import { exclusive, savedRun, load, record, recordDirectory, redact, save } from './src/records.mjs'
import { scenarios } from './projects/al1s/index.mjs'

const help = `独立测试平台 · AL1S

  begin [--project al1s] [--purpose 任务说明]
  plan <任务编号> [--simple] [--scenario 场景] [--suite 套件]
  plan --from-head [--scenario 场景] [--suite 套件]
  run <计划编号> [--fresh]
  report <运行编号>

所有命令支持 --workspace <产品根目录> 和 --json。默认工作区为当前目录。
场景及套件可重复指定。--simple 表示已判定为简单改动，--fresh 强制复跑。
冒烟与回归支持 frontend、discord、frontend-regression、discord-regression。
历史发布检查使用 frontend-deployment 或原有的 frontend-<名称>。
Python 使用 backend、backend-regression、deployment-contracts 或 deployment-logging。
Android 使用 android-unit、android-regression，两项同时选择时只启动一次 Gradle。
可用场景：${Object.keys(scenarios).join('、')}`

const options = {
  workspace: { type: 'string', short: 'w' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  project: { type: 'string' }, purpose: { type: 'string' }, simple: { type: 'boolean' },
  'from-head': { type: 'boolean' }, fresh: { type: 'boolean' },
  scenario: { type: 'string', multiple: true }, suite: { type: 'string', multiple: true },
}
const accepted = { begin: ['project', 'purpose'], plan: ['simple', 'from-head', 'scenario', 'suite'], run: ['fresh'], report: [] }

function validate(action, args, flags) {
  if (!Object.hasOwn(accepted, action)) throw new Error('未知命令，请使用 --help')
  const allowed = ['workspace', 'json', ...accepted[action]]
  for (const key of Object.keys(flags)) {
    if (!allowed.includes(key)) throw new Error(action + ' 不支持 --' + key)
  }
  const noId = action === 'begin' || flags['from-head']
  if (args.length !== (noId ? 0 : 1)) throw new Error('请核对命令参数：' + action + '，用法见 --help')
  if (flags.project && flags.project !== 'al1s') throw new Error('目前只接入了 al1s')
  if (flags.suite?.some(name => !/^[a-z0-9][a-z0-9-]*$/.test(name))) throw new Error('套件名称无效')
}

function overview(revisions) {
  return revisions.map(({ dirty, ...metadata }) => ({ ...metadata, existingChanges: dirty.length }))
}

function command(root, ...args) {
  const quote = text => "'" + text.replaceAll("'", "''") + "'"
  return ['node', quote(fileURLToPath(import.meta.url)), ...args, '--workspace', quote(root)].join(' ')
}

function planView(root, plan) {
  return {
    ...plan, revisions: overview(plan.revisions),
    next: plan.review ? null : command(root, 'run', plan.id),
  }
}

function reportView(root, dir, run) {
  const plan = load(dir, 'plan', run.planId)
  const scope = [...plan.request.scenarios.flatMap(name => ['--scenario', name]),
    ...plan.request.suites.flatMap(name => ['--suite', name])]
  if (plan.request.simple) scope.push('--simple')
  return {
    ...run, changes: plan.changes, reasons: plan.reasons, inputs: plan.inputs,
    report: join(dir, run.id + '.json'),
    next: run.invalidated ? command(root, 'plan', plan.taskId, ...scope) : null,
    rerun: run.invalidated ? null : command(root, 'run', run.planId, '--fresh'),
  }
}

function print(value, json) {
  if (json) return console.log(JSON.stringify(value))
  console.log(value.id + '  ' + value.status)
  if (value.purpose) console.log(value.purpose)
  if (value.changes) console.log('任务内变更 ' + value.changes.length + ' 项')
  if (value.catalogSize) console.log('CTest 发现 ' + value.catalogSize + ' 个入口')
  for (const item of value.reasons ?? []) {
    console.log('  ' + [item.source, item.behavior, ...(item.files ?? []), ...(item.suites ?? [])].filter(Boolean).join(' → '))
  }
  for (const job of value.jobs ?? []) {
    const target = job.runner === 'vitest' ? job.files.join(', ') : job.suite
    const detail = job.groups ? job.groups.join(' + ') : job.files?.length ? job.files.length + ' 个文件' : ''
    const owner = job.owner === 'platform' ? '独立仓库' : 'AL1S'
    console.log('  ' + owner + ' / ' + job.runner + '  ' + target + (detail ? '  ' + detail : ''))
  }
  if (value.executed !== undefined) {
    console.log(`实跑 ${value.executed}，通过 ${value.passed}，失败 ${value.failed}，跳过 ${value.skipped}，沿用 ${value.reused}`)
  }
  if (value.reusedFrom) console.log('沿用回执 ' + value.reusedFrom)
  if (value.baseline) console.log('失败对照 ' + value.baseline)
  for (const item of value.failures ?? []) {
    const label = { existing: '既有失败', new: '新增失败' }[item.baseline] ?? '失败'
    console.log(label + '  ' + [item.file, item.name, item.reason].filter(Boolean).join('  '))
  }
  for (const gap of value.gaps ?? []) console.log('缺口  ' + gap)
  for (const note of value.warnings ?? []) console.log('提示  ' + note)
  if (value.elapsedMs !== undefined) console.log('用时 ' + value.elapsedMs + ' ms')
  if (value.report) console.log(value.report)
  if (value.next) console.log(value.next)
  if (value.rerun) console.log('复跑  ' + value.rerun)
}

async function main() {
  const { values: flags, positionals: [action, ...args] } = parseArgs({ options, allowPositionals: true })
  if (flags.help || !action) return console.log(help)
  validate(action, args, flags)
  const root = realpathSync(flags.workspace ?? process.cwd())
  const [id] = args
  if (action === 'begin') {
    const task = record('task', { project: 'al1s', purpose: redact(flags.purpose ?? ''), start: await capture(root) })
    save(recordDirectory(root), task)
    print({ id: task.id, purpose: task.purpose, status: 'ready', revisions: overview(task.start.revisions),
      next: command(root, 'plan', task.id) }, flags.json)
    return
  }

  const dir = recordDirectory(root, Boolean(flags['from-head']))
  if (action === 'plan') {
    const task = flags['from-head'] ? record('task', { project: 'al1s', start: null }) : load(dir, 'task', id)
    if (!task.start) save(dir, task)
    const request = { simple: flags.simple ?? false, scenarios: flags.scenario ?? [], suites: flags.suite ?? [] }
    const plan = await exclusive(dir, async () => {
      const result = await makePlan(root, task, request)
      const previous = savedRun(dir, task.id)
      if (reusable(result, previous)) result.reusedFrom = previous.id
      const status = result.review ? 'review-only' : result.gaps.length ? 'incomplete' : 'planned'
      return record('plan', { ...result, status })
    })
    save(dir, plan)
    print(planView(root, plan), flags.json)
    if (plan.gaps.length) process.exitCode = 2
    return
  }

  let run
  if (action === 'run') {
    const plan = load(dir, 'plan', id)
    const task = load(dir, 'task', plan.taskId)
    run = await exclusive(dir, () => runPlan(root, dir, task, plan, flags.fresh))
  } else {
    run = load(dir, 'run', id)
  }
  print(reportView(root, dir, run), flags.json)
  if (run.status === 'failed') process.exitCode = 1
  else if (!['passed', 'review-only'].includes(run.status)) process.exitCode = 2
}

main().catch(error => {
  const message = redact(error.message)
  if (process.argv.includes('--json')) console.log(JSON.stringify({ status: 'error', message }))
  else console.error(message)
  process.exitCode = 2
})
