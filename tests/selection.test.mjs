import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changesSince, snapshot } from '../src/workspace.mjs'
import { configKey, prefix, repositories, select, testInputs } from '../projects/al1s/index.mjs'
import { capture, makePlan, schedule, reusable, sameInputs } from '../src/plan.mjs'
import { record, recordDirectory } from '../src/records.mjs'
import { runPlan } from '../src/execution.mjs'

const maintenance = 'al1s-frontend/src/modules/maintenance/'
const dialog = maintenance + 'ComponentUpgradeDialog.vue'
const client = 'al1s-frontend/src/shared/api/components.ts'
const dialogFile = 'component-upgrade-dialog.test.ts'
const clientFile = 'component-upgrade.test.ts'
const ownedPrefix = prefix + 'frontend/'
const externalFiles = {
  [configKey]: 'config',
  [ownedPrefix + dialogFile]: 'dialog',
  [ownedPrefix + clientFile]: 'client',
}
const before = { dialog: 'props', client: 'api', otherApi: 'other' }
const request = { scenarios: [], suites: [], simple: false }
function choose(paths, now = before, flags = {}) {
  return select(paths, before, now, { ...request, ...flags })
}

test('three repositories retain pre-existing work, staged content, untracked changes, renames and deletions', async t => {
  const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'test platform-'))
  const root = temp.path
  t.after(() => {
    assert.equal(realpathSync(root), root)
    temp.remove()
  })
  const git = (folder, ...args) => execFileSync('git', args,
    { cwd: join(root, folder), windowsHide: true, stdio: 'pipe' })
  for (const folder of repositories) {
    mkdirSync(join(root, folder), { recursive: true })
    git(folder, 'init', '-q', '-b', 'main')
  }
  writeFileSync(join(root, '.gitignore'), '/al1s-frontend/\n/terminals/\n')
  writeFileSync(join(root, 'prior.ts'), 'already dirty')
  writeFileSync(join(root, 'terminals/unit.rs'), 'old')
  writeFileSync(join(root, 'al1s-frontend/旧 名.vue'), 'value')
  const base = await snapshot(root, repositories)
  git('al1s-frontend', 'add', '--', '旧 名.vue')
  assert.deepEqual(changesSince(base, await snapshot(root, repositories)), [])
  renameSync(join(root, 'al1s-frontend/旧 名.vue'), join(root, 'al1s-frontend/new.vue'))
  unlinkSync(join(root, 'terminals/unit.rs'))
  writeFileSync(join(root, 'terminals/agent.rs'), 'new file')
  writeFileSync(join(root, '.env'), 'ignored')
  writeFileSync(join(root, 'prior.ts'), 'new value')
  git('', 'add', '--', 'prior.ts')
  const current = await snapshot(root, repositories)
  assert.deepEqual(changesSince(base, current), [
    'al1s-frontend/new.vue', 'al1s-frontend/旧 名.vue', 'prior.ts', 'terminals/agent.rs', 'terminals/unit.rs',
  ])
  writeFileSync(join(root, 'prior.ts'), 'already dirty')
  assert.ok(!changesSince(base, await snapshot(root, repositories)).includes('prior.ts'))
})

test('documentation and simple changes only require review unless explicitly targeted', () => {
  assert.equal(choose(['docs/spec.md']).review, true)
  assert.equal(choose([dialog], before, { simple: true }).review, true)
  const explicit = choose([dialog], before, { simple: true, suites: ['frontend'] })
  assert.deepEqual(explicit.suites, ['frontend'])
  assert.equal(explicit.files.length, 0)
  assert.ok(choose([]).gaps.length)
})

test('internal changes and public declarations select the appropriate callers', () => {
  assert.deepEqual(choose([dialog]).files, ['frontend/' + dialogFile])
  const props = choose([dialog], { ...before, dialog: 'new props' })
  assert.ok(props.files.includes('frontend/bot-service-updates.test.ts'))
  assert.ok(props.gaps.length)
  assert.deepEqual(choose([dialog]).gaps, [])
  assert.ok(select([dialog], null, before, request).gaps.length)
})

test('mixed changes in the shared client fall back to its other consumers', () => {
  const mixed = choose([client], { ...before, client: 'new', otherApi: 'inventory' })
  assert.ok(mixed.suites.includes('frontend'))
  assert.ok(mixed.suites.includes('frontend-regression'))
  assert.match(mixed.gaps[0], /库存/)
  assert.deepEqual(choose([client]).files, ['frontend/' + dialogFile, 'frontend/' + clientFile])
})

test('shared changes select both sides with no duplicate jobs; databases remain gated', () => {
  const choice = choose([dialog, client], { ...before, client: 'contract' }, { scenarios: ['upgrade.persistence'] })
  assert.deepEqual(choice.files, ['frontend/bot-service-updates.test.ts', 'frontend/' + dialogFile, 'frontend/' + clientFile])
  assert.deepEqual(choice.suites, ['integration-rust-component-operation', 'rust-component-operation-contract'])
  const catalog = new Map(choice.suites.map(name => [
    name, { name, available: true, locks: name.startsWith('integration') ? ['db'] : [] },
  ]))
  const result = schedule(choice, catalog, { ...externalFiles, [ownedPrefix + 'bot-service-updates.test.ts']: 'bot' })
  assert.equal(result.jobs.length, 2)
  assert.deepEqual(result.jobs.flatMap(job => job.files ?? []).map(name => 'frontend/' + name).sort(), choice.files)
  assert.match(result.gaps[0], /\(db\)/)
})

test('independent upgrade cases require no CTest or legacy copy, with no silent fallback', () => {
  const requested = choose([dialog], before, { scenarios: ['upgrade.dialog', 'upgrade.client'] })
  const result = schedule(requested, new Map(), externalFiles)
  assert.deepEqual(result.gaps, [])
  assert.equal(result.jobs.length, 1)
  assert.equal(result.jobs[0].owner, 'platform')
  assert.deepEqual(result.jobs[0].files, [dialogFile, clientFile])
  const missing = schedule(choose([dialog]), new Map(), { [configKey]: 'cfg', ['automation-tests/frontend/regression/' + dialogFile]: 'old' })
  assert.equal(missing.jobs.length, 0)
  assert.match(missing.gaps[0], /独立仓库缺少测试文件/)
  assert.match(schedule(choose([dialog]), new Map(), { [ownedPrefix + dialogFile]: 'file' }).gaps[0], /配置/)
})

test('suite unions deduplicate historical aliases, smoke and source-triggered selections', () => {
  const inputs = testInputs()
  const changes = [dialog, 'al1s-frontend/src/shared/ui/HistoryCleanupSelection.vue', 'backend/al1s-bot/src/health/state.ts']
  const choice = choose(changes, before, {
    suites: ['frontend', 'frontend-regression', 'discord', 'discord-regression',
      'frontend-deployment', 'frontend-session-expiry-deployment'],
    scenarios: ['upgrade.client', 'drawing.cleanup', 'discord.health', 'discord.startup'],
  })
  const selected = schedule(choice, new Map(), { ...inputs, ['automation-tests/frontend/regression/' + dialogFile]: 'old' })
  assert.deepEqual(selected.gaps, [])
  assert.equal(selected.jobs.length, 5)
  const selectedFiles = selected.jobs.flatMap(job => job.files.map(file => job.suite + '/' + file))
  assert.equal(new Set(selectedFiles).size, selectedFiles.length)
  assert.equal(selectedFiles.length, Object.keys(inputs).filter(key => key.endsWith('.test.ts')).length)
  assert.equal(selectedFiles.filter(key => key.endsWith('/' + dialogFile)).length, 1)
  assert.equal(selectedFiles.filter(key => key.endsWith('/session-expiry-deployment.test.ts')).length, 1)
  assert.ok(selected.jobs.every(job => job.runner === 'vitest' && job.owner === 'platform'))
})

test('a shared control, direct imports and independent test edits select their consumers', () => {
  const choice = choose(['al1s-frontend/src/shared/ui/HistoryCleanupSelection.vue'])
  assert.deepEqual(choice.files, ['frontend/bot-drawing-preset-delete.test.ts', 'frontend/task-history-cleanup-selection.test.ts'])
  assert.deepEqual(choose(['al1s-frontend/src/modules/ocr/OcrView.vue']).files, ['frontend/ocr-upload.test.ts'])
  assert.deepEqual(choose(['backend/al1s-bot/src/index.ts']).files, ['discord/online-lifecycle.test.ts'])
  assert.deepEqual(choose([ownedPrefix + clientFile]).files, ['frontend/' + clientFile])
  const proxy = schedule(choose(['al1s-frontend/nginx.conf']), new Map(), testInputs())
  assert.deepEqual(proxy.jobs.map(job => job.files), [['reverse-proxy.test.ts']])
  assert.deepEqual(choose([configKey]).suites, ['discord', 'discord-regression', 'frontend', 'frontend-regression'])
  const unknown = choose(['backend/al1s-bot/src/unknown.ts'])
  assert.deepEqual(unknown.suites, ['discord', 'discord-regression'])
  assert.match(unknown.gaps[0], /未定位/)
  assert.ok(choose(['terminals/other/src.rs']).gaps.length)
})

test('unavailable deployment and unknown suites cannot silently select a wider set', () => {
  const missing = choose([], before, { suites: ['frontend-unknown', 'p0-discord-worker'] })
  const result = schedule(missing, new Map(), externalFiles)
  assert.deepEqual(result.jobs, [])
  assert.equal(result.gaps.length, 2)
})

test('changes in environment, code and rules invalidate receipts, reuse is task-scoped', () => {
  const plan = { taskId: 't', key: 'hash', jobs: [{ runner: 'vitest', files: [dialogFile],
    required: { [dialogFile]: ['a'] } }], inputs: { workspace: 'a', platform: 'b', environment: 'c' } }
  const current = { fingerprint: 'a', platform: 'b', environment: 'c' }
  assert.ok(sameInputs(plan, current))
  assert.equal(sameInputs(plan, { ...current, testInputs: externalFiles }), false)
  for (const key of Object.keys(current)) assert.equal(sameInputs(plan, { ...current, [key]: 'new' }), false)
  const run = { status: 'passed', taskId: 't', key: 'hash', executed: 1, skipped: 0, gaps: [] }
  assert.ok(reusable(plan, run))
  assert.equal(reusable({ ...plan, localEnv: true }, run), false)
  for (const change of [{ status: 'failed' }, { taskId: 'other' }, { key: 'old' }, { executed: 0 }, { skipped: 1 }]) {
    assert.equal(reusable(plan, { ...run, ...change }), false)
  }
})

test('a real plan becomes stale when an input changes after planning', async t => {
  const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'stale-'))
  const root = temp.path
  t.after(() => {
    assert.equal(realpathSync(root), root)
    temp.remove()
  })
  for (const folder of repositories) {
    const cwd = join(root, folder)
    mkdirSync(cwd, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd, windowsHide: true })
  }
  writeFileSync(join(root, '.gitignore'), '/al1s-frontend/\n/terminals/\n')
  const task = record('task', { start: await capture(root) })
  writeFileSync(join(root, 'README.md'), 'review')
  const plan = record('plan', await makePlan(root, task, request))
  assert.equal(plan.review, true)
  writeFileSync(join(root, 'al1s-frontend', 'new.vue'), 'updated')
  const run = await runPlan(root, recordDirectory(root), task, plan, false)
  assert.equal(run.status, 'incomplete')
  assert.equal(run.executed, 0)
  assert.equal(run.invalidated, true)
  assert.match(run.gaps[0], /重新生成计划/)
})
