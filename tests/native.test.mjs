import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prefix, select, testInputs } from '../projects/al1s/index.mjs'
import { scheduleNative } from '../projects/al1s/native.mjs'
import { parseAndroid, parsePython } from '../src/native-results.mjs'

const inputs = testInputs()
function plan(suites, changes = []) {
  const selection = select(changes, {}, {}, { suites, scenarios: [] }, inputs)
  return scheduleNative(selection, inputs, prefix)
}

test('smoke and regression use a single Android task with disjoint methods', () => {
  const smoke = plan(['android-unit']).jobs[0]
  const regression = plan(['android-regression']).jobs[0]
  const together = plan(['android-unit', 'android-regression', 'android-unit'])
  assert.equal(together.jobs.length, 1)
  assert.deepEqual(together.jobs[0].expected, [...smoke.expected, ...regression.expected])
  assert.equal(new Set(together.jobs[0].expected).size, together.jobs[0].expected.length)
  assert.ok(smoke.expected.some(id => id.endsWith('#verifiesAnIncomingTaskPackage')))
  const source = plan([], ['terminals/al1s-terminal-android/app/src/main/java/Example.kt'])
  assert.deepEqual(source.jobs[0].groups, ['smoke', 'regression'])
})

test('Python partitioning preserves focused performance cases, historical checks and Torch checks', () => {
  const changed = prefix + 'python/backend/tests/test_component_inventory.py'
  const selected = plan(['backend', 'backend-regression', 'performance-batching', 'backend-regression',
    'deployment-contracts', 'legacy-unified-platform'], [changed])
  assert.deepEqual(selected.gaps, [])
  const ordinary = selected.jobs.find(job => job.suite === 'backend-regression')
  const special = selected.jobs.find(job => job.suite === 'performance-batching')
  assert.ok(ordinary.omitted.includes(special.files[0]))
  assert.ok(ordinary.files.includes(special.files[0].split('::')[0]))
  const all = selected.jobs.flatMap(job => job.files)
  assert.equal(all.length, new Set(all).size)
  assert.equal(all.filter(name => name.endsWith('/test_unified_platform.py')).length, 1)
  assert.equal(selected.jobs.find(job => job.runner === 'unittest').files.length, 2)
  const focused = plan([], [changed])
  assert.deepEqual(focused.gaps, [])
  assert.deepEqual(focused.jobs.map(job => job.files), [['backend/tests/test_component_inventory.py'], special.files])
  assert.deepEqual(focused.jobs[0].omitted, special.files)
  const gateway = plan([], [prefix + 'python/deployment/test_image_search_gateway.py'])
  assert.deepEqual(gateway.jobs.map(job => job.suite), ['deployment-contracts'])
  assert.match(gateway.gaps.join(' '), /gateway-runtime/)
  assert.ok(plan([], ['backend/al1s-backend/al1s/app/frontend.py']).jobs.some(job => job.suite === 'backend'))
})

test('edits to deployment probes and database cases do not silently run the infrastructure', () => {
  const gated = plan([], [
    prefix + 'python/deployment/test_p0_qq_runtime.py',
    prefix + 'python/backend/tests/integration/test_maa_image_roundtrip.py',
  ])
  assert.equal(gated.jobs.length, 0)
  assert.equal(gated.gaps.length, 2)
  assert.match(gated.gaps.join(' '), /integration-maa-images-python-postgres/)
  const saved = process.env.AL1S_TEST_P0_ROLLBACK
  try {
    delete process.env.AL1S_TEST_P0_ROLLBACK
    const rollback = plan(['p0-first-cut-rollback'])
    assert.deepEqual(rollback.jobs, [])
    assert.match(rollback.gaps.join(' '), /AL1S_TEST_P0_ROLLBACK/)
  } finally {
    if (saved !== undefined) process.env.AL1S_TEST_P0_ROLLBACK = saved
  }
})

test('Android results must match the expected methods exactly', () => {
  const row = { file: 'test.Sample', name: 'works', status: 'SUCCESS' }
  const job = { expected: ['test.Sample#works'] }
  assert.deepEqual(parseAndroid([row], job, 0).gaps, [])
  for (const incomplete of [[], [row, row], [{ ...row, status: 'SKIPPED' }], [{ ...row, name: 'wrong' }]]) {
    assert.ok(parseAndroid(incomplete, job, 0).gaps.length)
  }
  assert.equal(parseAndroid([{ ...row, status: 'FAILURE' }], job, 1).failed, 1)
})

test('pytest reconciles collection with executed IDs, missing selectors and skipped prerequisites', () => {
  const file = 'backend/tests/test_demo.py'
  const name = file + '::test_case[value]'
  const receipt = { selected: [name], cases: { [name]: { status: 'passed' } }, exit: 0, errors: [] }
  const job = { files: [file + '::test_case'] }
  assert.deepEqual(parsePython(receipt, job, 0).gaps, [])
  assert.ok(parsePython(receipt, { ...job, omitted: [name] }, 0).gaps.length)
  assert.ok(parsePython(receipt, { files: [file + '::other'] }, 0).gaps.length)
  assert.ok(parsePython({ ...receipt, cases: {} }, job, 0).gaps.length)
  assert.ok(parsePython({ ...receipt, selected: [name, name] }, job, 0).gaps.length)
  const skipped = parsePython({ ...receipt, cases: { [name]: { status: 'skipped', reason: 'fixture' } } }, job, 0)
  assert.equal(skipped.executed, 0)
  assert.equal(skipped.skipped, 1)
  assert.ok(skipped.gaps.length)
})
