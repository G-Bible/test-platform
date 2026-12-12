import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync,
  readFileSync, realpathSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileDigest } from '../src/workspace.mjs'
import { base, testFiles, testInputs } from '../projects/al1s/index.mjs'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const original = realpathSync(process.argv[2] ?? process.cwd())
const component = 'al1s-frontend/src/modules/maintenance/ComponentUpgradeDialog.vue'
const dialogFile = 'component-upgrade-dialog.test.ts'
const regressionFiles = testFiles(testInputs(), 'frontend-regression')
const filenames = regressionFiles.map(file => file.slice('frontend/'.length))
const confirmationCase = 'submits the approved upgrade exactly once on rapid confirmation clicks'
const source = readFileSync(join(original, component), 'utf8')
const modules = realpathSync(join(original, 'al1s-frontend/node_modules'))
const evidence = join(original, 'artifacts/test-platform')
mkdirSync(evidence, { recursive: true })
assert.equal(realpathSync(evidence), evidence)
const destination = mkdtempSync(join(evidence, 'pilot-'))
const scratch = join(original, '.test-tmp')
mkdirSync(scratch, { recursive: true })
assert.equal(realpathSync(scratch), scratch)
const temp = mkdtempDisposableSync(join(scratch, 'upgrade-selection-'))
const root = temp.path
const receipts = join(root, 'artifacts/test-platform')
const summary = {
  component,
  revisions: Object.fromEntries(['.', 'al1s-frontend', 'terminals'].map(folder => [
    folder, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(original, folder), encoding: 'utf8', windowsHide: true }).trim(),
  ])),
  originalHash: fileDigest(join(original, component)),
  tests: Object.fromEntries(regressionFiles.map(file => [file, fileDigest(join(base, file))])),
  samples: [],
}

function invoke(...args) {
  const child = spawnSync(process.execPath, [cli, ...args, '--workspace', root, '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 400_000,
  })
  if (child.error) throw child.error
  const value = JSON.parse(child.stdout)
  assert.notEqual(value.status, 'error', value.message)
  assert.equal(child.status, { failed: 1, incomplete: 2 }[value.status] ?? 0)
  return value
}

function prepare() {
  for (const name of ['al1s-frontend/src', 'al1s-frontend/public', 'al1s-frontend/package.json',
    'al1s-frontend/package-lock.json', 'al1s-frontend/vite.config.ts', 'al1s-frontend/tsconfig.json',
    'al1s-frontend/tsconfig.app.json', 'al1s-frontend/tsconfig.node.json', 'al1s-frontend/.gitignore']) {
    cpSync(join(original, name), join(root, name), { recursive: true })
  }
  writeFileSync(join(root, '.gitignore'), '/artifacts/\n/Testing/\n/automation-tests/Testing/\n/al1s-frontend/\n/terminals/\n')
  for (const folder of ['', 'al1s-frontend', 'terminals']) {
    const cwd = join(root, folder)
    mkdirSync(cwd, { recursive: true })
    execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd, windowsHide: true })
  }
  cpSync(modules, join(root, 'al1s-frontend/node_modules'), {
    recursive: true, filter: path => !/[\\/]\.vite(?:-temp)?$/.test(path),
  })
}

function run(task, broad) {
  const scope = broad ? ['--suite', 'frontend-regression', '--scenario', 'upgrade.client', '--scenario', 'upgrade.dialog'] : []
  const plan = invoke('plan', task, ...scope)
  assert.equal(plan.status, 'planned', JSON.stringify(plan.gaps))
  const files = plan.jobs.flatMap(job => job.files)
  assert.equal(new Set(files).size, files.length, 'Duplicate frontend test selection')
  const external = plan.jobs.filter(job => job.owner === 'platform')
  assert.equal(external.length, 1)
  assert.equal(plan.jobs.length, 1)
  assert.deepEqual(external[0].files, broad ? filenames : [dialogFile])
  if (!broad) assert.deepEqual(plan.changes, [component])
  const result = invoke('run', plan.id)
  const moved = result.results.find(job => job.owner === 'platform')
  assert.ok(moved, JSON.stringify(result.gaps))
  const identities = moved.cases.map(test => test.file + ' > ' + test.name)
  assert.equal(new Set(identities).size, identities.length)
  assert.equal(moved.cases.filter(test => test.file === dialogFile).length, summary.dialogCases)
  if (broad) {
    assert.equal(moved.cases.filter(test => test.file === 'component-upgrade.test.ts').length, summary.clientCases)
  }
  const sample = {
    plan: plan.id, run: result.id, status: result.status, files: files.length,
    groups: result.results.map(({ owner, runner, files, executed }) => ({ owner, runner, files: files.length, executed })),
    duplicateFiles: files.length - new Set(files).size,
    executed: result.executed, passed: result.passed, failed: result.failed, skipped: result.skipped,
    planMs: plan.elapsedMs, runMs: result.elapsedMs, gaps: result.gaps, failures: result.failures,
  }
  console.log(`${broad ? 'Regression' : 'Selection'}  ${sample.status}  ${sample.executed} tests, ${sample.failed} failed, ${sample.runMs} ms`)
  assert.deepEqual(sample.gaps, [])
  assert.ok(sample.executed > 0)
  if (!broad) assert.equal(sample.executed, summary.dialogCases)
  assert.equal(sample.skipped, 0)
  assert.equal(sample.failed, sample.failures.length)
  return sample
}

function checkSample(task, name, candidate, expected) {
  assert.notEqual(candidate, source, '试点源码结构已变化，请核对样本：' + name)
  console.log(name)
  writeFileSync(join(root, component), candidate)
  const narrow = run(task, false)
  const wide = run(task, true)
  summary.samples.push({ name, narrow, wide })
  for (const side of [narrow, wide]) {
    assert.ok(side.failures.every(f => f.baseline), '缺少基线分类')
    const found = side.failures.filter(f => f.baseline === 'new')
    assert.deepEqual(found.map(f => f.name).sort(), expected.slice().sort())
    assert.ok(found.every(f => f.file === dialogFile))
  }
  assert.equal(wide.executed, summary.baseline.executed)
  assert.equal(wide.failed, summary.baseline.failed + expected.length)
  assert.equal(narrow.status, expected.length ? 'failed' : 'passed')
}

try {
  console.log(destination)
  prepare()
  const task = invoke('begin', '--purpose', 'AL1S 组件升级弹窗隔离对照').id
  summary.task = task
  const initial = JSON.parse(readFileSync(join(receipts, task + '.json'), 'utf8'))
  summary.dialogCases = initial.start.cases['frontend/' + dialogFile].length
  summary.clientCases = initial.start.cases['frontend/component-upgrade.test.ts'].length
  assert.ok(initial.start.cases['frontend/' + dialogFile].includes(confirmationCase))
  summary.baseline = run(task, true)
  assert.deepEqual(summary.baseline.gaps, [])
  assert.deepEqual(summary.baseline.failures, [])
  const guard = '!disposed && request === generation && selected.value === release'
  const refactor = source.replace(/async function preflight\(\)[\s\S]+?\n}/, block => block.replace(/\brelease\b/g, 'chosenVersion'))
  checkSample(task, 'refactor', refactor, [])
  checkSample(task, 'stale-device', source.replace(guard, '!disposed && (!selected.value || selected.value === release)'),
    ['discards a preflight response after the selected component changes'])
  checkSample(task, 'stale-version', source.replace(guard, '!disposed && request === generation'),
    ['does not confirm a late preflight for a previously selected version'])
  checkSample(task, 'disabled', source.replace(':disabled="!check?.allowed || busy"', ':disabled="true"'), [confirmationCase])
  assert.equal(fileDigest(join(original, component)), summary.originalHash)
  const median = side => {
    const timings = summary.samples.map(sample => sample[side].planMs + sample[side].runMs).sort((a, b) => a - b)
    return (timings[1] + timings[2]) / 2
  }
  summary.medianPlanAndRunMs = { narrow: median('narrow'), wide: median('wide') }
  summary.completed = true
} finally {
  if (existsSync(receipts)) cpSync(receipts, destination, { recursive: true })
  writeFileSync(join(destination, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  assert.equal(realpathSync(root), root)
  temp.remove()
}
