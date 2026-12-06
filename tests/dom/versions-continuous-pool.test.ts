import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EventChannel, EventPayloadMap } from '@shared/ipc'
import type { Operation, VersionMetadataBatchItem, VersionMetadataBatchResult } from '@shared/types'

type Request = {
  token: string; ids: string[]; concurrency: number; closed: boolean
  items: VersionMetadataBatchItem[]
  resolve: (value: Operation<VersionMetadataBatchResult | null>) => void
}
const requests: Request[] = []
const listeners = new Map<EventChannel, Set<(event: never) => void>>()
const api = {
  getVersionMetadataPool: vi.fn((_selector, ids: string[], _platform, concurrency: number, token: string) =>
    new Promise<Operation<VersionMetadataBatchResult | null>>((resolve) => {
      requests.push({ token, ids, concurrency, closed: false, items: [], resolve })
    })),
  updateVersionMetadataPool: vi.fn(async (token: string, ids: string[] | null) => {
    const request = requests.find((r) => r.token === token)!
    if (ids === null) request.closed = true
    else request.ids = ids
    return true
  }),
  cancelVersionMetadata: vi.fn(async () => {}),
  getVersionMetadataBatch: vi.fn(async () => ({ ok: true, data: null, taskId: 'old' })),
  getVersionMetadata: vi.fn(async (_selector, id: string) => ({ ok: true, data: { externalVersionID: id, displayVersion: 'legacy' }, taskId: 'single' })),
  on: (channel: EventChannel, listener: (event: never) => void) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set())
    listeners.get(channel)!.add(listener)
    return () => { listeners.get(channel)!.delete(listener) }
  },
}
;(globalThis as unknown as { window: unknown }).window = { api }
import { useVersionsStore } from '@renderer/store/versions'

const app = { id: 42, bundleID: 'com.example.pool', name: 'Pool', version: '1', price: 0 }
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
function event<C extends EventChannel>(channel: C, payload: EventPayloadMap[C]): void {
  for (const listener of listeners.get(channel) ?? []) listener(payload as never)
}
function item(request: Request, id: string, error?: string): void {
  const value = { externalVersionID: id, displayVersion: error ? '' : '1.' + id, ...(error ? { error } : {}) }
  request.items.push(value)
  event('store:version-metadata-item', { requestId: request.token, item: value })
}
function status(request: Request, active: string[], queued: string[]): void {
  event('store:version-metadata-pool-state', { requestId: request.token, active, queued })
}
async function settle(request = requests[0]!, data: VersionMetadataBatchResult | null = { items: request.items }): Promise<void> {
  requests.splice(requests.indexOf(request), 1)
  request.resolve({ ok: true, data, taskId: 'pool' })
  await tick()
}

beforeEach(() => {
  vi.clearAllMocks()
  useVersionsStore.getState().stop()
  useVersionsStore.setState({ app, meta: {}, paused: false, loading: false, concurrency: 8 })
})
afterEach(async () => {
  useVersionsStore.getState().close()
  while (requests.length) await settle()
  for (const entries of listeners.values()) expect(entries.size).toBe(0)
})

describe('continuous patched-engine metadata queue', () => {
  it('gives the engine queued work beyond eight and keeps using the same process as slots refill', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => String(i))
    useVersionsStore.getState().enqueueVisible(ids)
    const request = requests[0]!
    expect(request.ids).toEqual(ids)
    expect(request.concurrency).toBe(8)
    status(request, ids.slice(0, 8), ids.slice(8))
    expect(useVersionsStore.getState().activeCount).toBe(8)
    expect(useVersionsStore.getState().pendingCount).toBe(4)
    item(request, '1')
    status(request, ids.filter((id) => id !== '1').slice(0, 8), ids.slice(9))
    expect(useVersionsStore.getState().meta['0']).toBeUndefined()
    expect(useVersionsStore.getState().meta['1']).toBeDefined()
    expect(useVersionsStore.getState().activeCount).toBe(8)
    expect(useVersionsStore.getState().pendingCount).toBe(3)
    expect(api.getVersionMetadataPool).toHaveBeenCalledOnce()
    expect(api.getVersionMetadataBatch).not.toHaveBeenCalled()
    for (const id of ids.filter((id) => id !== '1')) item(request, id)
    expect(request.closed).toBe(true)
    expect(useVersionsStore.getState().activeCount).toBe(0)
    expect(useVersionsStore.getState().pendingCount).toBe(0)
    await settle()
    expect(Object.keys(useVersionsStore.getState().meta)).toHaveLength(12)
  })

  it('replaces waiting IDs during scroll without restarting the process or overlapping requests', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'], ['old-prefetch'])
    const request = requests[0]!
    status(request, ['a', 'b'], ['old-prefetch'])
    useVersionsStore.getState().enqueueVisible(['b', 'c'], ['new-prefetch'])
    expect(api.updateVersionMetadataPool).toHaveBeenLastCalledWith(request.token, ['b', 'c', 'new-prefetch'])
    expect(api.cancelVersionMetadata).not.toHaveBeenCalled()
    expect(api.getVersionMetadataPool).toHaveBeenCalledOnce()
    // A completion already in transit remains useful when scrolling back.
    item(request, 'a')
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    expect(useVersionsStore.getState().meta.a).toBeDefined()
    expect(request.ids).toEqual(['b'])
    item(request, 'b')
    expect(request.closed).toBe(true)
    await settle()
  })

  it('fills a bounded engine queue continuously even when the viewport needs more than 64 IDs', async () => {
    const ids = Array.from({ length: 80 }, (_, i) => String(i))
    useVersionsStore.getState().enqueueVisible(ids)
    const request = requests[0]!
    expect(request.ids).toEqual(ids.slice(0, 64))
    item(request, '0')
    expect(request.ids).toEqual(ids.slice(1, 65))
    expect(api.getVersionMetadataPool).toHaveBeenCalledOnce()
    for (const id of ids.slice(1)) item(request, id)
    expect(request.closed).toBe(true)
    expect(api.updateVersionMetadataPool.mock.calls.every(([, ids]) => ids === null || ids.length <= 64)).toBe(true)
    await settle()
    expect(Object.keys(useVersionsStore.getState().meta)).toHaveLength(80)
  })

  it('keeps completed rows through pause and ignores canceled and stale events', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b', 'c'])
    const old = requests[0]!
    item(old, 'a')
    useVersionsStore.getState().setPaused(true)
    item(old, 'b')
    expect(api.cancelVersionMetadata).toHaveBeenCalledExactlyOnceWith([old.token])
    await settle()
    useVersionsStore.getState().setPaused(false)
    expect(requests[0]!.ids).toEqual(['b', 'c'])
    item(old, 'c')
    expect(useVersionsStore.getState().meta.c).toBeUndefined()
    item(requests[0]!, 'b')
    item(requests[0]!, 'c')
    await settle()
  })

  it('waits for a canceled process to settle before applying a new concurrency', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b', 'c'])
    useVersionsStore.getState().setConcurrency(2)
    expect(api.getVersionMetadataPool).toHaveBeenCalledOnce()
    await settle()
    expect(requests[0]!.concurrency).toBe(2)
    expect(requests[0]!.ids).toEqual(['a', 'b', 'c'])
    await settle()
  })

  it('waits for normal process exit if a new viewport arrives after the input closes', async () => {
    useVersionsStore.getState().enqueueVisible(['a'])
    const old = requests[0]!
    item(old, 'a')
    useVersionsStore.getState().enqueueVisible(['b'])
    expect(api.getVersionMetadataPool).toHaveBeenCalledOnce()
    expect(api.updateVersionMetadataPool).toHaveBeenCalledExactlyOnceWith(old.token, null)
    await settle()
    expect(requests[0]!.ids).toEqual(['b'])
    item(requests[0]!, 'b')
    await settle()
  })

  it('falls back to existing batch and single commands on older engines', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    await settle(requests[0]!, null)
    await tick()
    expect(api.getVersionMetadataBatch).toHaveBeenCalledOnce()
    expect(api.getVersionMetadata).toHaveBeenCalledTimes(2)
    expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual(['a', 'b'])
  })

  it('explicitly retries final item errors in a fresh pool while preserving successful rows', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b', 'c'])
    const old = requests[0]!
    item(old, 'a')
    item(old, 'b', 'unavailable')
    useVersionsStore.getState().retryFailed()
    expect(api.cancelVersionMetadata).toHaveBeenCalledExactlyOnceWith([old.token])
    await settle()
    expect(requests[0]!.ids).toEqual(['b', 'c'])
    expect(useVersionsStore.getState().meta.a).toBeDefined()
    item(requests[0]!, 'b')
    item(requests[0]!, 'c')
    await settle()
    expect(useVersionsStore.getState().failedIds).toEqual([])
    expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual(['a', 'b', 'c'])
  })
})
