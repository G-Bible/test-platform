import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import OcrView from '@product/modules/ocr/OcrView.vue'
import { apiClient, ApiError } from '@product/shared/api/client'

it('posts pasted images to independent OCR and displays terminal status and text', async () => {
  const image = new File(['image fixture'], 'image.png', { type: 'image/png' })
  vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({
    width: 128, height: 128, close: vi.fn(),
  }))
  const post = vi.spyOn(apiClient, 'post')
    .mockRejectedValueOnce(new ApiError('暂无可用的 Linux OCR 终端。', { code: 'http_503' }))
    .mockResolvedValueOnce({ data: { texts: ['第一行', '第二行'] } })
  const wrapper = mount(OcrView, { global: { stubs: { RouterLink: true } } })
  try {
    const paste = new Event('paste', { cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { files: [image] } })
    window.dispatchEvent(paste)
    await flushPromises()
    expect(wrapper.getComponent({ name: 'RouterLink' }).attributes('to')).toBe('/lineup')
    const recognize = wrapper.findAll('button').find(button => button.text() === '开始识别')!
    await recognize.trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('暂无可用的 Linux OCR 终端')

    await recognize.trigger('click')
    await flushPromises()
    expect(post).toHaveBeenLastCalledWith('/ocr', image, expect.objectContaining({
      headers: { 'Content-Type': 'image/png' },
    }))
    expect(wrapper.get('textarea').element.value).toBe('第一行\n第二行')
  } finally {
    wrapper.unmount()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
