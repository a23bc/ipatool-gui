// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
const fixture = vi.hoisted(() => ({ start: 10, end: 12 }))
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: () => ({
    range: { startIndex: fixture.start, endIndex: fixture.end },
    getVirtualItems: () =>
      Array.from({ length: 20 }, (_, index) => ({ index, key: index, start: index * 40 })),
    getTotalSize: () => 4000,
  }),
}))
import { VirtualList } from '@renderer/components/VirtualList'
it('reports the visible viewport rather than overscan and reports new items at the same scroll range', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const onRange = vi.fn()
  const render = (prefix: string) =>
    createElement(VirtualList<string>, {
      items: Array.from({ length: 100 }, (_, n) => prefix + n),
      rowHeight: 40,
      keyOf: (id) => id,
      renderItem: (id) => id,
      onVisibleRange: onRange,
    })
  try {
    await act(async () => root.render(render('a')))
    expect(onRange).toHaveBeenLastCalledWith({ start: 10, end: 12 })
    await act(async () => root.render(render('b')))
    expect(onRange).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
