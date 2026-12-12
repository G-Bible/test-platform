import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import AiDrawingPresetEditor from '@product/modules/bots/drawing/AiDrawingPresetEditor.vue'

const api = vi.hoisted(() => ({ fetchDrawingLoras: vi.fn(), fetchDrawingPreset: vi.fn(), saveDrawingPreset: vi.fn() }))
vi.mock('@product/shared/api/bot-drawing', () => api)
enableAutoUnmount(afterEach)

it.each([false, true])('configures a Qwen pixel cap without changing the image link (regional: %s)', async regional => {
  const imageLink = regional ? ['crop', 0] : ['load', 0]
  const graph: Record<string, any> = {
    load: { class_type: 'LoadImage', inputs: { image: 'reference.png' } },
    edit: { class_type: 'TextEncodeQwenImage21', inputs: { prompt: '', negative_prompt: '', resolution: 0, 'images.image_1': imageLink } },
    save: { class_type: 'SaveImage', inputs: {} },
  }
  if (regional) graph.crop = { class_type: 'AL1SRegionCrop', inputs: { image: ['load', 0] } }
  api.fetchDrawingPreset.mockResolvedValue({ name: 'Qwen', number: 10, kind: 'image_edit', enabled: true,
    row_version: 1, aliases: {}, graph, bindings: { positive: { node_id: 'edit', input_name: 'prompt' },
      negative: { node_id: 'edit', input_name: 'negative_prompt' }, image: { node_id: 'load', input_name: 'image' },
      output: { node_id: 'save' }, positive_prefix: '', negative_prefix: '' } })
  api.fetchDrawingLoras.mockResolvedValue({ items: [], trigger_words: {} })
  api.saveDrawingPreset.mockResolvedValue({})
  const wrapper = mount(AiDrawingPresetEditor, { props: { serviceId: 'service', presetId: 'edit', open: true } })
  await flushPromises()
  const toggle = wrapper.get<HTMLInputElement>('[data-field="pixel-limit-enabled"]')
  const amount = wrapper.get<HTMLInputElement>('[data-field="pixel-limit-value"]')
  expect(toggle.element.checked).toBe(false)
  expect(amount.element.disabled).toBe(true)
  await toggle.setValue(true)
  await amount.setValue('2.25')
  let updated = JSON.parse(wrapper.get<HTMLTextAreaElement>('[data-field="workflow-json"]').element.value)
  expect(updated.edit.inputs['images.image_1']).toEqual(imageLink)
  expect(updated.edit.inputs.resolution).toEqual(['al1s_qwen_resolution', 0])
  expect(updated.al1s_qwen_resolution.inputs).toEqual({ image: imageLink, enabled: true, megapixels: 2.25 })
  await toggle.setValue(false)
  updated = JSON.parse(wrapper.get<HTMLTextAreaElement>('[data-field="workflow-json"]').element.value)
  expect(updated.al1s_qwen_resolution.inputs).toEqual({ image: imageLink, enabled: false, megapixels: 2.25 })
  await toggle.setValue(true)
  await wrapper.get('[data-action="save-preset"]').trigger('click')
  await flushPromises()
  expect(api.saveDrawingPreset).toHaveBeenCalledWith('service', 'edit', expect.objectContaining({
    graph: expect.objectContaining({ al1s_qwen_resolution: expect.objectContaining({
      inputs: { image: imageLink, enabled: true, megapixels: 2.25 },
    }) }),
  }), 1, expect.any(String))
})
