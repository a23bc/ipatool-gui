/**
 * Version-metadata worker pool (audit P2-13).
 *
 * load() used to reset a single module-level inFlight counter while workers from
 * the previous drawer session were still outstanding. Their finally then
 * decremented the *new* counter, which could leave `working` stuck true (a
 * spinner that never stops) or let the pool exceed CONCURRENCY (double the
 * request rate against Apple).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Operation, VersionMetadata, VersionMetadataBatchResult } from '@shared/types'
import type { EventPayloadMap, RendererApi } from '@shared/ipc'

type Resolver = (value: Operation<VersionMetadata>) => void

const state = vi.hoisted(() => ({
  pending: [] as Array<{ id: string; resolve: Resolver }>,
  maxConcurrent: 0,
  active: 0,
}))

const okResult = (id: string): Operation<VersionMetadata> => ({
  ok: true,
  data: { externalVersionID: id, displayVersion: '1.0' },
  taskId: 't',
})

const api = {
  getVersionMetadata: (_selector: unknown, id: string): Promise<Operation<VersionMetadata>> => {
    state.active += 1
    state.maxConcurrent = Math.max(state.maxConcurrent, state.active)
    return new Promise<Operation<VersionMetadata>>((resolve) => {
      state.pending.push({ id, resolve })
    }).finally(() => {
      state.active -= 1
    })
  },
}

;(globalThis as unknown as { window: unknown }).window = { api }

import { useVersionsStore } from '@renderer/store/versions'

/** Resolves every pending request with a success. */
async function drain(): Promise<void> {
  // Resolve in waves: each resolution may schedule another worker.
  for (let round = 0; round < 10; round += 1) {
    const batch = state.pending.splice(0)
    if (batch.length === 0) break
    for (const entry of batch) entry.resolve(okResult(entry.id))
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

beforeEach(() => {
  useVersionsStore.getState().stop()
  useVersionsStore.setState({ app: null, meta: {}, paused: false, loading: false, concurrency: 2 })
  state.pending.length = 0
  state.maxConcurrent = 0
  state.active = 0
})

describe('patched-engine batch scheduling', () => {
  const batchApi = api as typeof api &
    Partial<Pick<RendererApi, 'getVersionMetadataBatch' | 'cancelVersionMetadata' | 'on'>>
  type ItemEvent = EventPayloadMap['store:version-metadata-item']
  const listeners = new Set<(payload: ItemEvent) => void>()
  const requests: Array<{
    ids: string[]
    concurrency: number | undefined
    requestId: string | undefined
    resolve: (result: Operation<VersionMetadataBatchResult | null>) => void
  }> = []
  const cancel = vi.fn(async () => {})
  const settle = async (errors: string[] = []): Promise<void> => {
    const request = requests.shift()!
    request.resolve({
      ok: true,
      data: {
        items: request.ids.map((id) => ({
          externalVersionID: id,
          displayVersion: errors.includes(id) ? '' : '1.0',
          ...(errors.includes(id) ? { error: 'version unavailable' } : {}),
        })),
      },
      taskId: 'batch',
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  beforeEach(() => {
    requests.length = 0
    cancel.mockClear()
    batchApi.cancelVersionMetadata = cancel
    batchApi.getVersionMetadataBatch = (_selector, ids, _platform, concurrency, requestId) =>
      new Promise((resolve) => { requests.push({ ids, concurrency, requestId, resolve }) })
    batchApi.on = ((_channel, listener: (payload: ItemEvent) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }) as RendererApi['on']
    useVersionsStore.setState({
      app: { id: 1, bundleID: 'com.example.app', name: 'App', version: '1', price: 0 },
    })
  })

  afterEach(async () => {
    useVersionsStore.getState().stop()
    while (requests.length) await settle()
    delete batchApi.getVersionMetadataBatch
    delete batchApi.cancelVersionMetadata
    delete batchApi.on
    expect(listeners.size).toBe(0)
  })

  const emit = (id: string, error?: string, requestId = requests[0]!.requestId): void => {
    for (const listener of listeners) listener({
      requestId: requestId!,
      item: { externalVersionID: id, displayVersion: error ? '' : '1.0', ...(error ? { error } : {}) },
    })
  }

  it('displays each item while the batch is still running and counts only unresolved IDs', async () => {
    useVersionsStore.getState().enqueueVisible(['slow', 'fast'], ['next'])
    emit('fast')
    expect(useVersionsStore.getState().meta.fast?.displayVersion).toBe('1.0')
    expect(useVersionsStore.getState().meta.slow).toBeUndefined()
    expect(useVersionsStore.getState().activeCount).toBe(1)
    expect(requests).toHaveLength(1)
    expect(listeners.size).toBe(1)
    emit('fast', 'late duplicate')
    emit('unrequested')
    emit('slow', undefined, 'version-0-0')
    expect(useVersionsStore.getState().failedIds).toEqual([])
    expect(useVersionsStore.getState().activeCount).toBe(1)
    await settle()
    expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual(['fast', 'slow'])
    expect(requests[0]!.ids).toEqual(['next'])
    await settle()
  })

  it('keeps already streamed results when pausing and resumes only unresolved versions', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    emit('a')
    useVersionsStore.getState().setPaused(true)
    emit('b')
    await settle()
    expect(useVersionsStore.getState().meta.a).toBeDefined()
    expect(useVersionsStore.getState().meta.b).toBeUndefined()
    expect(useVersionsStore.getState().failedIds).toEqual([])
    useVersionsStore.getState().setPaused(false)
    expect(requests[0]!.ids).toEqual(['b'])
    await settle()
  })

  it('does not let a completed visible row retain a batch whose pending rows are offscreen', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    emit('a')
    useVersionsStore.getState().enqueueVisible(['a', 'c'])
    expect(cancel).toHaveBeenCalledOnce()
    await settle()
    expect(useVersionsStore.getState().meta.a).toBeDefined()
    expect(useVersionsStore.getState().meta.b).toBeUndefined()
    expect(requests[0]!.ids).toEqual(['c'])
    await settle()
  })

  it('retains streamed successes when the rest of the command fails', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    emit('a')
    requests.shift()!.resolve({ ok: false, error: 'timed out', code: 'timeout', hint: null, taskId: 'batch', exitCode: null })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(useVersionsStore.getState().meta.a).toBeDefined()
    expect(useVersionsStore.getState().failedIds).toEqual(['b'])
    expect(useVersionsStore.getState().activeCount).toBe(0)
    expect(listeners.size).toBe(0)
  })

  it('ignores stale streamed events after closing and reopening the drawer', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    const oldToken = requests[0]!.requestId
    useVersionsStore.getState().close()
    emit('a', undefined, oldToken)
    await settle()
    expect(useVersionsStore.getState().meta).toEqual({})
    expect(listeners.size).toBe(0)
    useVersionsStore.setState({ app: { id: 2, bundleID: 'com.example.other', name: 'Other', version: '1', price: 0 } })
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    emit('a', undefined, oldToken)
    expect(useVersionsStore.getState().meta).toEqual({})
    emit('b')
    expect(Object.keys(useVersionsStore.getState().meta)).toEqual(['b'])
    await settle()
  })

  it('keeps a trailing single lookup behind the active eight-request batch', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']
    useVersionsStore.getState().setConcurrency(8)
    useVersionsStore.getState().enqueueVisible(ids)
    useVersionsStore.getState().enqueueVisible(ids)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.ids).toEqual(ids.slice(0, 8))
    expect(state.pending).toHaveLength(0)
    expect(useVersionsStore.getState().activeCount).toBe(8)
    await settle()
    expect(requests[0]!.ids).toEqual(['i'])
    await settle()
    expect(Object.keys(useVersionsStore.getState().meta)).toHaveLength(9)
  })

  it('retains a partly visible batch during a small scroll', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    useVersionsStore.getState().enqueueVisible(['b', 'c'])
    expect(cancel).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
    await settle()
    expect(requests[0]!.ids).toEqual(['c'])
    await settle()
    expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual(['a', 'b', 'c'])
  })

  it('cancels an offscreen batch and waits for its process to exit before starting the new viewport', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    useVersionsStore.getState().enqueueVisible(['x', 'y'])
    expect(cancel).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(1)
    await settle()
    expect(useVersionsStore.getState().meta).toEqual({})
    expect(requests[0]!.ids).toEqual(['x', 'y'])
    await settle()
    expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual(['x', 'y'])
    expect(useVersionsStore.getState().failedIds).toEqual([])
  })

  it('restarts a batch with the newly selected concurrency after the cancelled process settles', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
    expect(requests[0]!.ids).toHaveLength(2)
    useVersionsStore.getState().setConcurrency(8)
    expect(cancel).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(1)
    await settle()
    expect(requests[0]!.concurrency).toBe(8)
    expect(requests[0]!.ids).toHaveLength(8)
    await settle()
    expect(useVersionsStore.getState().activeCount).toBe(0)
  })

  it('preserves successful batch items and retries only failed versions', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'])
    await settle(['b'])
    expect(useVersionsStore.getState().meta.a).toBeDefined()
    expect(useVersionsStore.getState().meta.b).toBeUndefined()
    expect(useVersionsStore.getState().failedIds).toEqual(['b'])
    useVersionsStore.getState().retryFailed()
    expect(requests[0]!.ids).toEqual(['b'])
    await settle()
    expect(useVersionsStore.getState().failedIds).toEqual([])
    expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual(['a', 'b'])
  })
})

describe('versions worker pool (audit P2-13)', () => {
  it('never exceeds the concurrency cap while resolving a batch', async () => {
    useVersionsStore.setState({
      app: { id: 1, bundleID: 'com.example.app', name: 'App', version: '1.0', price: 0 },
      platform: '',
      ids: ['a', 'b', 'c', 'd', 'e', 'f'],
      meta: {},
      loading: false,
      working: false,
      error: null,
    })
    useVersionsStore.getState().enqueueVisible(['a', 'b', 'c', 'd', 'e', 'f'])

    await new Promise((resolve) => setTimeout(resolve, 10))
    // CONCURRENCY is 2; the audit reproduced 4 concurrent requests after a
    // reopen because the shared counter had been reset.
    expect(state.maxConcurrent).toBeLessThanOrEqual(2)

    await drain()
    expect(useVersionsStore.getState().working).toBe(false)
    expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
    ])
  })

  it('does not leave working stuck after a reopen while requests are in flight', async () => {
    const app = { id: 1, bundleID: 'com.example.app', name: 'App', version: '1.0', price: 0 }
    useVersionsStore.setState({
      app,
      platform: '',
      ids: ['x', 'y'],
      meta: {},
      loading: false,
      working: false,
    })
    useVersionsStore.getState().enqueueVisible(['x', 'y'])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state.pending.length).toBeGreaterThan(0)

    // Reopen the drawer for the same app: this is what used to reset the
    // counter while the old requests were still outstanding.
    useVersionsStore.setState({ app, ids: ['x', 'y'], meta: {} })
    useVersionsStore.getState().enqueueVisible(['x', 'y'])
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Resolve the stale workers too, then the new ones.
    await drain()
    await drain()

    expect(useVersionsStore.getState().working).toBe(false)
  })

  it('uses one patched-engine batch to resolve up to the selected concurrency', async () => {
    const batch = api as typeof api & {
      getVersionMetadataBatch?: (
        selector: unknown,
        ids: string[],
        platform?: string,
        concurrency?: number,
        requestId?: string,
      ) => Promise<{
        ok: true
        data: { items: VersionMetadata[] }
        taskId: string
      }>
    }
    let request:
      | {
          ids: string[]
          concurrency: number
          requestId: string
          resolve: (value: {
            ok: true
            data: { items: VersionMetadata[] }
            taskId: string
          }) => void
        }
      | undefined
    batch.getVersionMetadataBatch = (_selector, ids, _platform, concurrency = 0, requestId = '') =>
      new Promise((resolve) => {
        request = { ids, concurrency, requestId, resolve }
      })

    try {
      useVersionsStore.setState({
        app: { id: 1, bundleID: 'com.example.app', name: 'App', version: '1.0', price: 0 },
        meta: {},
        loading: false,
        paused: false,
      })
      useVersionsStore.getState().setConcurrency(8)
      useVersionsStore.getState().enqueueVisible(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(request?.ids).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
      expect(request?.concurrency).toBe(8)
      expect(request?.requestId).toMatch(/^version-\d+-\d+$/)
      expect(useVersionsStore.getState().activeCount).toBe(8)

      request?.resolve({
        ok: true,
        data: {
          items: request.ids.map((id) => ({ externalVersionID: id, displayVersion: '1.0' })),
        },
        taskId: 'batch',
      })
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual([
        'a',
        'b',
        'c',
        'd',
        'e',
        'f',
        'g',
        'h',
      ])
      expect(useVersionsStore.getState().activeCount).toBe(0)
    } finally {
      delete batch.getVersionMetadataBatch
      useVersionsStore.getState().stop()
    }
  })

  it('falls back to individual requests when the selected engine has no batch command', async () => {
    const batch = api as typeof api & {
      getVersionMetadataBatch?: () => Promise<{ ok: true; data: null; taskId: string }>
    }
    const batchCall = vi.fn(async () => ({ ok: true as const, data: null, taskId: 'batch-probe' }))
    batch.getVersionMetadataBatch = batchCall

    try {
      useVersionsStore.setState({
        app: { id: 1, bundleID: 'com.example.app', name: 'App', version: '1.0', price: 0 },
        meta: {},
        loading: false,
        paused: false,
      })
      useVersionsStore.getState().enqueueVisible(['legacy-a', 'legacy-b'])
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(batchCall).toHaveBeenCalledOnce()
      expect(state.pending.map(({ id }) => id).sort()).toEqual(['legacy-a', 'legacy-b'])

      await drain()
      expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual(['legacy-a', 'legacy-b'])
      expect(batchCall).toHaveBeenCalledOnce()
    } finally {
      delete batch.getVersionMetadataBatch
      useVersionsStore.getState().stop()
    }
  })
})

describe('viewport scheduling controls', () => {
  beforeEach(() => {
    useVersionsStore.getState().setConcurrency(2)
    useVersionsStore.setState({
      app: { id: 1, bundleID: 'com.example.app', name: 'App', version: '1', price: 0 },
      ids: ['a', 'b', 'c', 'd', 'x', 'y'],
      meta: {},
      loading: false,
      paused: false,
    })
  })
  it('drops old queued rows and immediately serves the new viewport when a slot frees', async () => {
    useVersionsStore.getState().enqueueVisible(['a', 'b'], ['c', 'd'])
    useVersionsStore.getState().enqueueVisible(['x', 'y'])
    expect(state.pending.map((p) => p.id)).toEqual(['a', 'b'])
    state.pending.shift()!.resolve(okResult('a'))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(state.pending.map((p) => p.id)).toEqual(['b', 'x'])
    expect(useVersionsStore.getState().meta.a).toBeUndefined()
    await drain()
    expect(Object.keys(useVersionsStore.getState().meta).sort()).toEqual(['x', 'y'])
    expect(state.maxConcurrent).toBeLessThanOrEqual(2)
  })
  it('pauses scheduling, resumes the current viewport, and raises concurrency within bounds', async () => {
    useVersionsStore.getState().setPaused(true)
    useVersionsStore.getState().enqueueVisible(['a', 'b', 'c', 'd'])
    expect(state.pending).toHaveLength(0)
    useVersionsStore.getState().setConcurrency(4)
    useVersionsStore.getState().setPaused(false)
    expect(state.pending).toHaveLength(4)
    await drain()
    expect(useVersionsStore.getState().working).toBe(false)
    useVersionsStore.getState().setConcurrency(99)
    expect(useVersionsStore.getState().concurrency).toBe(8)
    useVersionsStore.getState().setConcurrency(2)
  })
  it('preempts a prefetch that is still in lookahead when a visible row is waiting', async () => {
    useVersionsStore.getState().setConcurrency(1)
    useVersionsStore.getState().enqueueVisible(['a'], ['d'])
    state.pending.shift()!.resolve(okResult('a'))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(state.pending.map((p) => p.id)).toEqual(['d'])
    useVersionsStore.getState().enqueueVisible(['c'], ['d'])
    state.pending.shift()!.resolve(okResult('d'))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(state.pending.map((p) => p.id)).toEqual(['c'])
    expect(useVersionsStore.getState().meta.d).toBeUndefined()
    await drain()
    useVersionsStore.getState().setConcurrency(2)
  })
  it('keeps failed rows retryable without repeatedly retrying them on scroll', async () => {
    useVersionsStore.getState().enqueueVisible(['a'])
    state.pending
      .shift()!
      .resolve({
        ok: false,
        error: 'rate limited',
        hint: null,
        code: null,
        taskId: 't',
        exitCode: 1,
      })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(useVersionsStore.getState().failedIds).toEqual(['a'])
    useVersionsStore.getState().enqueueVisible(['a'])
    expect(state.pending).toHaveLength(0)
    useVersionsStore.getState().retryFailed()
    expect(state.pending.map((p) => p.id)).toEqual(['a'])
    await drain()
    expect(useVersionsStore.getState().meta.a).toBeDefined()
  })
})
