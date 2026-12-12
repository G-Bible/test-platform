import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareFailures, parseCTest, parseVitest, runPlan } from '../src/execution.mjs'
import { exclusive, load, record, redact, save } from '../src/records.mjs'

const directory = process.cwd()
const file = 'component-upgrade-dialog.test.ts'
const job = { suite: 'frontend-regression', files: [file] }

function vitest(statuses) {
  const assertions = statuses.map((status, i) => ({
    title: 'case ' + i, status, failureMessages: ['Expected false, received true'],
  }))
  const failed = statuses.filter(status => status === 'failed').length
  return {
    code: failed ? 1 : 0, stderr: '',
    stdout: JSON.stringify({
      success: !failed, numFailedTests: failed, numTotalTests: statuses.length,
      numPassedTests: statuses.filter(status => status === 'passed').length,
      testResults: [{ name: join(directory, file), assertionResults: assertions }],
    }),
  }
}

test('Vitest requires actual named cases and reports assertion failures', () => {
  const success = parseVitest(vitest(['passed']), directory, [file])
  assert.equal(success.executed, 1)
  assert.deepEqual(success.gaps, [])
  const failure = parseVitest(vitest(['failed']), directory, [file])
  assert.equal(failure.failed, 1)
  assert.equal(failure.failures[0].name, 'case 0')
  assert.match(failure.failures[0].reason, /false/)
  const missing = parseVitest(vitest(['passed']), directory, [file], { [file]: ['case 0', 'case 1'] })
  assert.match(missing.gaps[0], /case 1/)
})

test('empty, partial, skipped, malformed and interrupted reports cannot pass', () => {
  const good = vitest(['passed'])
  for (const output of [vitest([]), vitest(['passed', 'pending']), { ...good, code: 1 },
    { ...good, stdout: '' }, { ...good, stdout: good.stdout.replace('"numTotalTests":1', '"numTotalTests":3') }]) {
    assert.ok(parseVitest(output, directory, [file]).gaps.length)
  }
  assert.ok(parseVitest(good, directory, [file, 'absent.test.ts']).gaps.length)
  assert.ok(parseVitest(good, directory, ['other.test.ts']).gaps.length)
})

test('reported parameter rows need distinguishable names in the same file', () => {
  const output = vitest(['passed', 'passed'])
  assert.deepEqual(parseVitest(output, directory, [file]).gaps, [])
  output.stdout = output.stdout.replace('case 1', 'case 0')
  assert.match(parseVitest(output, directory, [file]).gaps[0], /重名/)
})

test('CTest must identify the exact remaining Rust suite and its execution count', () => {
  const suite = 'rust-component-operation-contract'
  const stdout = '1: Summary [ 2s] 1 test run: 1 passed, 3 skipped\n1/1 Test #1: ' + suite + ' ... Passed'
  const read = text => parseCTest({ code: 0, stdout: text, stderr: '' }, { suite })
  assert.deepEqual(read(stdout).gaps, [])
  assert.ok(read(stdout.replace(suite, 'wrong-suite')).gaps.length)
  assert.ok(read('0 tests').gaps.length)
  assert.ok(read(stdout.replace('1 passed', '0 passed')).gaps.length)
  assert.ok(read(stdout.replace('Passed', 'Skipped')).gaps.length)
})

test('new and pre-existing failures are compared only inside the baseline', () => {
  const run = { failures: [{ file, name: 'a' }, { file, name: 'b' }, { file: 'unrelated', name: 'c' }] }
  compareFailures(run, { results: [job], failures: [{ file, name: 'a' }], id: 'original' })
  assert.deepEqual(run.failures.map(f => f.baseline), ['existing', 'new', undefined])
})

test('receipts reject tampering, exclude concurrent writes and retain incomplete runs', async t => {
  const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'reports-'))
  const dir = temp.path
  t.after(() => {
    assert.equal(realpathSync(dir), dir)
    temp.remove()
  })
  const task = record('task', { start: null })
  const path = save(dir, task)
  assert.deepEqual(load(dir, 'task', task.id), task)
  writeFileSync(path, readFileSync(path, 'utf8').replace('"schema": 1', '"schema": 9'))
  assert.throws(() => load(dir, 'task', task.id), /校验/)
  assert.throws(() => load(dir, 'task', '../not-a-task'), /无效/)
  await exclusive(dir, async () => {
    await assert.rejects(exclusive(dir, async () => {}), /占用/)
  })
  const plan = record('plan', { key: 'old', inputs: { platform: 'v1', environment: 'test' } })
  const run = await runPlan(dir, dir, task, plan, true)
  assert.equal(run.status, 'incomplete')
  assert.equal(run.executed, 0)
  assert.equal(load(dir, 'run', run.id).status, 'incomplete')
})

test('sensitive diagnostics are redacted', () => {
  const clean = redact('Bearer hidden-value\npassword=private-example\nhttps://user:passwd@example.com/')
  assert.doesNotMatch(clean, /hidden-value|private-example|user:passwd/)
})
