import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import AiDrawingPresetEditor from '@product/modules/bots/drawing/AiDrawingPresetEditor.vue'

const api = vi.hoisted(() => ({ fetchDrawingLoras: vi.fn(), fetchDrawingPreset: vi.fn(), saveDrawingPreset: vi.fn() }))
vi.mock('@product/shared/api/bot-drawing', () => api)
enableAutoUnmount(afterEach)

it.each([false, true])('saves a separate Venice upload choice for a Qwen workflow (chained: %s)', async chained => {
  const graph: Record<string, any> = {
    load: { class_type: 'LoadImage', inputs: { image: 'reference.png' } },
    edit: { class_type: 'TextEncodeQwenImage21', inputs: { prompt: '', negative_prompt: '', resolution: 0, 'images.image_1': ['load', 0] } },
    first: { class_type: 'KSampler', inputs: {} }, save: { class_type: 'SaveImage', inputs: {} },
  }
  if (chained) {
    graph.refine = { class_type: 'KSampler', inputs: {} }
    graph.pos = { class_type: 'CLIPTextEncode', inputs: { text: '' } }
    graph.neg = { class_type: 'CLIPTextEncode', inputs: { text: '' } }
  }
  const binding = (node_id: string, input_name: string) => ({ node_id, input_name })
  api.fetchDrawingPreset.mockResolvedValue({ name: 'Qwen', number: chained ? 13 : 10, kind: 'image_edit', enabled: true,
    row_version: 1, aliases: {}, graph, bindings: { positive: binding('edit', 'prompt'),
      negative: binding('edit', 'negative_prompt'), image: binding('load', 'image'), output: { node_id: 'save' },
      positive_prefix: '', negative_prefix: '', ...(chained ? { secondary_positive: binding('pos', 'text'),
        secondary_negative: binding('neg', 'text') } : {}) } })
  api.fetchDrawingLoras.mockResolvedValue({ items: [], trigger_words: {} })
  api.saveDrawingPreset.mockResolvedValue({})
  const wrapper = mount(AiDrawingPresetEditor, { props: { serviceId: 'service', presetId: 'edit', open: true } })
  await flushPromises()
  const toggle = wrapper.get<HTMLInputElement>('[data-field="venice-reference"]')
  expect(toggle.element.checked).toBe(true)
  await toggle.setValue(false)
  await wrapper.get('[data-action="save-preset"]').trigger('click')
  await flushPromises()
  expect(api.saveDrawingPreset).toHaveBeenLastCalledWith('service', 'edit', expect.objectContaining({
    bindings: expect.objectContaining({ venice_reference: false }),
  }), 1, expect.any(String))
})
