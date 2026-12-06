// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Operation, VersionMetadataBatchResult } from '@shared/types'
import { VersionsDrawer } from '@renderer/components/VersionsDrawer'
import { createTranslator } from '@renderer/i18n'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import { useVersionsStore } from '@renderer/store/versions'

const viewport = vi.hoisted(() => ({ start: 0, end: 15 }))
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, overscan }: { count: number; overscan: number }) => ({
    range: { startIndex: viewport.start, endIndex: viewport.end },
    getVirtualItems: () => {
      const start = Math.max(0, viewport.start - overscan)
      const end = Math.min(count - 1, viewport.end + overscan)
      return Array.from({ length: Math.max(0, end - start + 1) }, (_, offset) => {
        const index = start + offset
        return { index, key: index, start: index * 40 }
      })
    },
    getTotalSize: () => count * 40,
  }),
}))

const ids = Array.from({ length: 100 }, (_, index) => String(1000 - index))
const app = { id: 42, name: 'Viewport', bundleID: 'com.example.viewport', version: '1', price: 0 }
const requests: Array<{
  token: string
  resolve: (result: Operation<VersionMetadataBatchResult | null>) => void
}> = []
const listeners = new Map<string, (payload: unknown) => void>()
const api = {
  listVersions: vi.fn(async () => ({
    ok: true,
    data: { externalVersionIdentifiers: [...ids].reverse() },
    taskId: 'list',
  })),
  getVersionMetadataPool: vi.fn(
    (_selector, _ids: string[], _platform, _concurrency: number, token: string) =>
      new Promise<Operation<VersionMetadataBatchResult | null>>((resolve) => {
        requests.push({ token, resolve })
      }),
  ),
  updateVersionMetadataPool: vi.fn(async () => true),
  cancelVersionMetadata: vi.fn(async () => {}),
  on: (channel: string, listener: (payload: unknown) => void) => {
    listeners.set(channel, listener)
    return () => { listeners.delete(channel) }
  },
}
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(window, 'api', { configurable: true, value: api })
  vi.clearAllMocks()
  viewport.start = 0
  viewport.end = 15
  useVersionsStore.getState().close()
  useVersionsStore.setState({ concurrency: 8 })
  useAppStore.setState({
    t: createTranslator('zh-CN'),
    settings: { ...useAppStore.getState().settings, artworkEnabled: false },
  })
  useUiStore.setState({ versionsFor: app })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
    useVersionsStore.getState().close()
    for (const request of requests.splice(0)) {
      request.resolve({ ok: true, data: { items: [] }, taskId: 'pool' })
    }
  })
  expect(listeners.size).toBe(0)
  container.remove()
})

async function render(): Promise<void> {
  await act(async () => root.render(createElement(VersionsDrawer)))
}

function stream(request: (typeof requests)[number], range: string[]): void {
  for (const id of range) {
    listeners.get('store:version-metadata-item')!({
      requestId: request.token,
      item: { externalVersionID: id, displayVersion: '1.' + id },
    })
  }
}

it('queries only the viewport despite mounted overscan, including after scrolling and resizing', async () => {
  await render()
  expect(container.querySelectorAll('[data-index]')).toHaveLength(24)
  expect(api.getVersionMetadataPool.mock.calls[0]?.[1]).toEqual(ids.slice(0, 16))
  expect(useVersionsStore.getState().pendingCount).toBe(16)

  viewport.start = 32
  viewport.end = 47
  await render()
  expect(container.querySelectorAll('[data-index]')).toHaveLength(32)
  expect(api.updateVersionMetadataPool).toHaveBeenLastCalledWith(
    requests[0]!.token, ids.slice(32, 48),
  )

  viewport.end = 39
  await render()
  expect(api.updateVersionMetadataPool).toHaveBeenLastCalledWith(
    requests[0]!.token, ids.slice(32, 40),
  )
  expect(useVersionsStore.getState().pendingCount).toBe(8)
  expect(api.getVersionMetadataPool).toHaveBeenCalledOnce()
})

it('retains resolved rows when scrolling and labels their count as cumulative', async () => {
  await render()
  const first = requests[0]!
  await act(async () => {
    stream(first, ids.slice(0, 16))
    first.resolve({ ok: true, data: { items: [] }, taskId: 'pool' })
  })
  expect(container.querySelector('footer')?.textContent).toContain('累计已解析 16/100')
  expect(api.updateVersionMetadataPool).toHaveBeenLastCalledWith(first.token, null)

  viewport.start = 16
  viewport.end = 31
  await render()
  expect(api.getVersionMetadataPool.mock.calls[1]?.[1]).toEqual(ids.slice(16, 32))
  await act(async () => stream(requests[1]!, ids.slice(16, 20)))
  expect(container.querySelector('footer')?.textContent).toContain('累计已解析 20/100')
  expect(useVersionsStore.getState().meta[ids[0]!]?.displayVersion).toBe('1.' + ids[0])
})
