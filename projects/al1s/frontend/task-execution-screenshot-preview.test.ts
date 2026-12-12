import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import TaskDetailsDrawer from '@product/modules/tasks/TaskDetailsDrawer.vue'
import { apiClient } from '@product/shared/api/client'
import type { AttemptDetail } from '@product/shared/api/task-details'

it('loads inline execution screenshots as they enter view without a preview button', async () => {
  const attempt: AttemptDetail = {
    attempt_id: 'attempt', execution_id: 'execution', attempt_no: 1, status: 'ended', result: 'success',
    error_code: null, failure_phase: null, confirmed: false, expired: false, no_screenshot: false,
    details: [], screenshots: [
      { artifact_id: 'first', file_name: '探险.png' },
      { artifact_id: 'second', file_name: '邮箱.png' },
    ],
  }
  const get = vi.spyOn(apiClient, 'get')
    .mockResolvedValueOnce({ data: { items: [attempt], next_cursor: null } })
    .mockResolvedValue({ data: new Blob(['screenshot']) })
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  const enterView: Array<() => void> = []
  vi.stubGlobal('IntersectionObserver', class {
    constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
      enterView.push(() => notify([{ isIntersecting: true }]))
    }
    observe() {}
    disconnect() {}
  })
  const wrapper = mount(TaskDetailsDrawer, {
    props: { modelValue: true, task: { task_id: 'task', name: '无体力日常' } },
    global: { stubs: {
      ElDrawer: { template: '<aside><slot /></aside>' },
      TaskLineupWorkspace: true,
    } },
  })
  try {
    await flushPromises()
    expect(wrapper.findAll('[data-screenshot-row]')).toHaveLength(2)
    const buttons = wrapper.get('[aria-label="执行截图"]').findAll('button')
    expect(buttons.map(button => button.attributes('aria-label'))).toEqual([
      '下载执行截图：探险.png', '下载执行截图：邮箱.png',
    ])
    expect(get).toHaveBeenCalledTimes(1)
    expect(enterView).toHaveLength(2)
    enterView[0]!()
    await flushPromises()
    expect(get).toHaveBeenLastCalledWith('/tasks/task/attempts/attempt/screenshots/first', {
      responseType: 'blob', params: { preview: true },
    })
    const first = wrapper.get('img[alt="探险.png"]').attributes('src')
    expect(first).toMatch(/^blob:/)
    expect(get).toHaveBeenCalledTimes(2)

    enterView[1]!()
    await flushPromises()
    expect(get).toHaveBeenLastCalledWith('/tasks/task/attempts/attempt/screenshots/second', {
      responseType: 'blob', params: { preview: true },
    })
    expect(wrapper.findAll('img').map(img => img.attributes('alt'))).toEqual(['探险.png', '邮箱.png'])

    const second = wrapper.get('img[alt="邮箱.png"]').attributes('src')
    await wrapper.setProps({ modelValue: false })
    expect(wrapper.find('img').exists()).toBe(false)
    expect(revoke).toHaveBeenCalledWith(first)
    expect(revoke).toHaveBeenCalledWith(second)
  } finally {
    wrapper.unmount()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
