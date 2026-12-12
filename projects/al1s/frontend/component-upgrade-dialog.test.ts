import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { ElSelect } from 'element-plus'
import ComponentUpgradeDialog from '@product/modules/maintenance/ComponentUpgradeDialog.vue'
import {
  componentApi, type ComponentOperation, type ComponentPreflight,
  type ComponentRelease, type InventoryEntry,
} from '@product/shared/api/components'
import { botUpdateApi } from '@product/shared/api/bot-updates'

enableAutoUnmount(afterEach)
afterEach(() => vi.restoreAllMocks())

const row: InventoryEntry = {
  component: 'maa', upgrade_unit: 'linux-terminal', target: { kind: 'terminal', terminal_id: 'terminal-id' },
  display_name: 'Linux', version: 'v5.12.1', architecture: 'arm64', status: 'healthy',
  observed_at: null, image: null, image_id: null, source_identity: 'a'.repeat(64), reason: null,
}
const release: ComponentRelease = {
  release_id: 'release-1', component: 'linux-terminal', version: 'bundle-r37',
  native_version: '0.1.0', maa_version: 'v5.13.0', architecture: 'arm64', state: 'published',
  compatible_from: '*', data_policy: 'same-format', row_version: 1,
  size_bytes: null, sha256: null, candidate_image: null, expected_image_id: null,
  blob_id: null, created_at: '2026-12-01T00:00:00Z', published_at: '2026-12-01T00:00:00Z', error_code: null,
}
const approved: ComponentPreflight = {
  component: 'linux-terminal', target: row.target, release_id: release.release_id,
  expected_source: 'b'.repeat(64), current_version: 'agent-r36', target_version: '0.1.0',
  allowed: true, reasons: [], affected_services: ['terminal-agent'], backup_required: false,
}

function button(label: string) {
  const found = Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label)
  if (!found) throw new Error('Missing button: ' + label)
  return found
}

async function openTerminal() {
  const other = { ...release, release_id: 'release-2', version: 'bundle-r38' }
  vi.spyOn(componentApi, 'releases').mockResolvedValue({ items: [release, other], next_cursor: null })
  const preflight = vi.spyOn(componentApi, 'preflight').mockResolvedValue(approved)
  const start = vi.spyOn(componentApi, 'start').mockRejectedValue(new Error('Unexpected upgrade'))
  const wrapper = mount(ComponentUpgradeDialog, { props: { row }, attachTo: document.body })
  await flushPromises()
  const select = wrapper.getComponent(ElSelect)
  select.vm.$emit('update:modelValue', release.release_id)
  await wrapper.vm.$nextTick()
  return { wrapper, select, preflight, start, other }
}

it('shows target Maa SDK separately and requires explicit preflight and confirmation', async () => {
  const { preflight, start } = await openTerminal()
  expect(button('确认升级').disabled).toBe(true)
  expect(start).not.toHaveBeenCalled()
  button('检查兼容性与影响').click()
  await flushPromises()
  expect(preflight).toHaveBeenCalledWith(row.target, release.release_id)
  expect(document.body.textContent).toContain('目标版本：v5.13.0')
  expect(start).not.toHaveBeenCalled()
})

it('submits the approved upgrade exactly once on rapid confirmation clicks', async () => {
  const { start, wrapper } = await openTerminal()
  const accepted: ComponentOperation = {
    operation_id: 'operation-1', state: 'accepted', stage: 'queued',
    component: approved.component, target: approved.target, release_id: approved.release_id,
    expected_source: approved.expected_source, created_at: release.created_at, updated_at: release.created_at,
    row_version: 1, error_code: null, recovery_point: null, status_token: null,
  }
  let accept!: (result: ComponentOperation) => void
  start.mockReturnValue(new Promise(resolve => { accept = resolve }))
  const poll = vi.spyOn(componentApi, 'operation').mockResolvedValue({ ...accepted, state: 'succeeded' })

  button('检查兼容性与影响').click()
  await flushPromises()
  const confirm = button('确认升级')
  expect(confirm.disabled).toBe(false)
  expect(start).not.toHaveBeenCalled()
  confirm.click()
  confirm.click()
  await wrapper.vm.$nextTick()
  expect(confirm.disabled).toBe(true)
  expect(start).toHaveBeenCalledOnce()
  expect(start).toHaveBeenCalledWith({
    component: approved.component, target: approved.target, release_id: approved.release_id,
    expected_source: approved.expected_source, idempotency_key: expect.stringMatching(/\S/),
  })
  accept(accepted)
  await flushPromises()
  expect(poll).toHaveBeenCalledWith(accepted.operation_id)
  expect(start).toHaveBeenCalledOnce()
})

it('preselects a published historical Bot version and keeps rejected downgrade confirmation disabled', async () => {
  const bot: InventoryEntry = {
    ...row, component: 'qq-bot', upgrade_unit: 'qq-bot', target: { kind: 'bot', bot_alias: 'qq' },
    version: '8.3.2', architecture: 'amd64',
  }
  const old: ComponentRelease = {
    ...release, release_id: 'old-release', component: 'qq-bot', native_version: '8.1.9',
    version: 'old-runtime', architecture: 'amd64', maa_version: null,
  }
  vi.spyOn(botUpdateApi, 'versions').mockResolvedValue({ items: [], next_cursor: null })
  vi.spyOn(componentApi, 'releases').mockResolvedValue({ items: [], next_cursor: null })
  const preflight = vi.spyOn(componentApi, 'preflight').mockResolvedValue({
    ...approved, component: 'qq-bot', target: bot.target, release_id: old.release_id,
    current_version: '8.3.2', target_version: '8.1.9', allowed: false,
    reasons: ['source_version_incompatible'], affected_services: ['llbot'], backup_required: true,
  })
  const start = vi.spyOn(componentApi, 'start').mockRejectedValue(new Error('Unexpected downgrade'))
  const wrapper = mount(ComponentUpgradeDialog, { props: { row: bot, initialRelease: old }, attachTo: document.body })
  await flushPromises()
  expect(wrapper.getComponent(ElSelect).props('modelValue')).toBe(old.release_id)
  button('检查兼容性与影响').click()
  await flushPromises()
  expect(preflight).toHaveBeenCalledWith(bot.target, old.release_id)
  expect(button('确认降级').disabled).toBe(true)
  expect(start).not.toHaveBeenCalled()
})

async function checkLateResponse(change: 'device' | 'version') {
  const { wrapper, select, preflight, start, other } = await openTerminal()
  let finish!: (value: ComponentPreflight) => void
  preflight.mockReturnValue(new Promise(resolve => { finish = resolve }))
  button('检查兼容性与影响').click()
  await wrapper.vm.$nextTick()
  expect(select.props('disabled')).toBe(true)
  if (change === 'device') {
    await wrapper.setProps({ row: {
      ...row, display_name: 'Another terminal', target: { kind: 'terminal', terminal_id: 'another' },
    } })
  } else {
    select.vm.$emit('update:modelValue', other.release_id)
  }
  finish({ ...approved, target_version: 'stale-version' })
  await flushPromises()
  expect(document.body.textContent).not.toContain('stale-version')
  expect(button('确认升级').disabled).toBe(true)
  expect(start).not.toHaveBeenCalled()
}

it('discards a preflight response after the selected component changes', () => checkLateResponse('device'))
it('does not confirm a late preflight for a previously selected version', () => checkLateResponse('version'))
