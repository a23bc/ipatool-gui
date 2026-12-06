/** A bounded metadata pool whose queue follows the current viewport. */
import { create } from 'zustand'
import type { Platform, StoreApp, VersionMetadata, VersionMetadataBatchItem } from '@shared/types'

export interface VersionsError {
  message: string
  hint: string | null
  code: string | null
}
export interface VersionsState {
  app: StoreApp | null
  platform: Platform
  ids: string[]
  meta: Record<string, VersionMetadata>
  loading: boolean
  working: boolean
  paused: boolean
  concurrency: number
  activeCount: number
  pendingCount: number
  failedIds: string[]
  error: VersionsError | null
  load: (app: StoreApp, platform?: Platform) => Promise<void>
  enqueueVisible: (ids: string[], prefetch?: string[]) => void
  setConcurrency: (count: number) => void
  setPaused: (paused: boolean) => void
  retryFailed: () => void
  stop: () => void
  close: () => void
}
let generation = 0
let serial = 0
let queue: string[] = []
let visible: string[] = []
let lookahead: string[] = []
const failed = new Set<string>()
let batchCapability: boolean | null = null
let poolCapability: boolean | null = null
// Slots stay occupied until IPC settles, even across close/reopen and cancellation.
const workers = new Map<string, {
  pending: Set<string>; requested: Set<string>; received: Set<string>; active: Set<string>; order: string[]
  generation: number; cancelled: boolean; closing: boolean
  mode: 'pool' | 'batch' | 'single'
}>()
type SetState = (partial: Partial<VersionsState>) => void
type GetState = () => VersionsState

function cancelWorkers(keep = new Set<string>()): void {
  const tokens: string[] = []
  for (const [token, worker] of workers) {
    // A pool replaces its waiting queue and cancels individual offscreen IDs.
    if (keep.size && worker.mode === 'pool' && worker.generation === generation) continue
    // Retain a partly visible batch so a one-row scroll cannot restart it forever.
    const relevant =
      keep.size > 0 &&
      (worker.pending.size === 0 || [...worker.pending].some((id) => keep.has(id)))
    if (!worker.cancelled && (worker.generation !== generation || !relevant)) {
      worker.cancelled = true
      tokens.push(token)
    }
  }
  if (tokens.length) void window.api.cancelVersionMetadata?.(tokens).catch(() => {})
}
function sync(set: SetState): void {
  const activeCount = [...workers.values()]
    .filter((w) => w.generation === generation && !w.cancelled)
    .reduce((count, worker) => count + (worker.mode === 'pool'
      ? [...worker.active].filter((id) => worker.pending.has(id)).length
      : worker.pending.size), 0)
  const unresolved = [...workers.values()]
    .filter((w) => w.generation === generation && !w.cancelled)
    .reduce((count, worker) => count + worker.pending.size, 0)
  set({ activeCount, pendingCount: queue.length + unresolved - activeCount, working: unresolved > 0, failedIds: [...failed] })
}
function rebuild(get: GetState): void {
  const active = new Set(
    [...workers.values()]
      .filter((w) => w.generation === generation && !w.cancelled)
      .flatMap((w) => [...w.pending]),
  )
  queue = [...new Set([...visible, ...lookahead])].filter(
    (id) => !get().meta[id] && !failed.has(id) && !active.has(id),
  )
}
function pump(set: SetState, get: GetState): void {
  if (get().paused || !get().app || get().loading) {
    sync(set)
    return
  }
  const current = [...workers.entries()].find(([, w]) =>
    w.mode === 'pool' && w.generation === generation && !w.cancelled)
  if (current) {
    const [token, worker] = current
    if (!worker.closing) {
      const ids = [...new Set([...visible, ...lookahead])]
        .filter((id) => !get().meta[id] && !failed.has(id)).slice(0, 64)
      if (!ids.length) {
        worker.closing = true
        void window.api.updateVersionMetadataPool(token, null).catch(() => {})
      } else if (ids.length !== worker.order.length || ids.some((id, i) => id !== worker.order[i])) {
        worker.order = ids
        worker.pending = new Set(ids)
        for (const id of ids) worker.requested.add(id)
        void window.api.updateVersionMetadataPool(token, ids).catch(() => {})
      }
      rebuild(get)
    }
    sync(set)
    return
  }
  const pool = typeof window.api.getVersionMetadataPool === 'function' &&
    typeof window.api.updateVersionMetadataPool === 'function' && poolCapability !== false
  const batch =
    !pool &&
    typeof window.api.getVersionMetadataBatch === 'function' &&
    batchCapability !== false
  const limit = pool || batch ? 1 : get().concurrency
  while (queue.length && workers.size < limit) {
    const ids = pool ? queue.splice(0, 64) : batch ? queue.splice(0, get().concurrency) : [queue.shift()!]
    const myGeneration = generation
    const state = get()
    const app = state.app!
    const token = 'version-' + myGeneration + '-' + ++serial
    const worker = {
      pending: new Set(ids), requested: new Set(ids), received: new Set<string>(), active: new Set<string>(), order: ids,
      generation: myGeneration, cancelled: false, closing: false,
      mode: pool ? 'pool' as const : batch ? 'batch' as const : 'single' as const,
    }
    workers.set(token, worker)
    void (async () => {
      let unsubscribe: (() => void) | undefined
      let unsubscribeState: (() => void) | undefined
      const receive = (item: VersionMetadataBatchItem): void => {
        if (
          generation !== myGeneration ||
          worker.cancelled ||
          !worker.requested.has(item.externalVersionID) ||
          worker.received.has(item.externalVersionID)
        ) return
        worker.received.add(item.externalVersionID)
        worker.pending.delete(item.externalVersionID)
        worker.active.delete(item.externalVersionID)
        worker.order = worker.order.filter((id) => id !== item.externalVersionID)
        if (item.error) failed.add(item.externalVersionID)
        else set({ meta: { ...get().meta, [item.externalVersionID]: item } })
        rebuild(get)
        pump(set, get)
      }
      try {
        if (pool || batch) {
          unsubscribe = window.api.on?.('store:version-metadata-item', ({ requestId, item }) => {
            if (requestId === token) receive(item)
          })
          if (pool) unsubscribeState = window.api.on('store:version-metadata-pool-state', (event) => {
            if (event.requestId !== token || generation !== myGeneration || worker.cancelled) return
            worker.active = new Set(event.active)
            sync(set)
          })
          const lookup = pool ? window.api.getVersionMetadataPool : window.api.getVersionMetadataBatch
          const result = await lookup(
            { appId: app.id || undefined, bundleID: app.bundleID || undefined },
            ids,
            state.platform || undefined,
            state.concurrency,
            token,
          )
          if (generation !== myGeneration || worker.cancelled) return
          if (result.ok && result.data === null) {
            if (pool) poolCapability = false
            else batchCapability = false
            queue.unshift(...ids)
          } else if (result.ok && result.data) {
            if (pool) poolCapability = true
            else batchCapability = true
            for (const item of result.data.items) receive(item)
            if (pool) for (const id of worker.pending) failed.add(id)
          } else if (!result.ok) {
            for (const id of worker.pending) failed.add(id)
          }
        } else {
          const id = ids[0]!
          const result = await window.api.getVersionMetadata(
            { appId: app.id || undefined, bundleID: app.bundleID || undefined },
            id,
            state.platform || undefined,
            token,
          )
          if (generation !== myGeneration || worker.cancelled) return
          if (result.ok) set({ meta: { ...get().meta, [id]: result.data } })
          else failed.add(id)
        }
      } catch {
        if (generation === myGeneration && !worker.cancelled) {
          for (const id of worker.pending) failed.add(id)
        }
      } finally {
        unsubscribe?.()
        unsubscribeState?.()
        workers.delete(token)
        // A released old slot can now serve the newest viewport.
        rebuild(get)
        pump(set, get)
      }
    })()
  }
  sync(set)
}
export const useVersionsStore = create<VersionsState>()((set, get) => ({
  app: null,
  platform: '',
  ids: [],
  meta: {},
  loading: false,
  working: false,
  paused: false,
  concurrency: 2,
  activeCount: 0,
  pendingCount: 0,
  failedIds: [],
  error: null,
  async load(app, platform) {
    get().stop()
    batchCapability = null
    poolCapability = null
    const myGeneration = generation
    failed.clear()
    set({
      app,
      platform: platform ?? '',
      ids: [],
      meta: {},
      loading: true,
      paused: false,
      error: null,
      failedIds: [],
    })
    try {
      const result = await window.api.listVersions(
        { appId: app.id || undefined, bundleID: app.bundleID || undefined },
        platform || undefined,
      )
      if (generation !== myGeneration) return
      if (!result.ok) {
        set({
          loading: false,
          error: { message: result.error, hint: result.hint, code: result.code },
        })
        return
      }
      set({ loading: false, ids: [...new Set(result.data.externalVersionIdentifiers)].reverse() })
    } catch (error) {
      if (generation === myGeneration)
        set({ loading: false, error: { message: String(error), hint: null, code: null } })
    }
  },
  enqueueVisible(ids, prefetch = []) {
    visible = ids
    lookahead = prefetch
    const active = new Set(
      [...workers.values()]
        .filter((worker) => worker.generation === generation && !worker.cancelled)
        .flatMap((worker) => [...worker.pending]),
    )
    const waitingVisible = ids.some((id) => !get().meta[id] && !failed.has(id) && !active.has(id))
    // Even a still-relevant prefetch must yield its slot to a newly visible row.
    cancelWorkers(new Set(waitingVisible ? ids : [...ids, ...prefetch]))
    rebuild(get)
    pump(set, get)
  },
  setConcurrency(count) {
    if (!Number.isFinite(count)) return
    const concurrency = Math.min(8, Math.max(1, Math.round(count)))
    if (concurrency === get().concurrency) return
    set({ concurrency })
    cancelWorkers()
    rebuild(get)
    pump(set, get)
  },
  setPaused(paused) {
    set({ paused })
    if (paused) cancelWorkers()
    rebuild(get)
    pump(set, get)
  },
  retryFailed() {
    // A pool remembers final errors to avoid automatically retrying them.
    // An explicit retry starts a fresh pool while preserving successful rows.
    if (failed.size) cancelWorkers()
    failed.clear()
    rebuild(get)
    pump(set, get)
  },
  stop() {
    generation += 1
    queue = []
    visible = []
    lookahead = []
    failed.clear()
    batchCapability = null
    poolCapability = null
    cancelWorkers()
    sync(set)
  },
  close() {
    get().stop()
    set({ app: null, ids: [], meta: {}, error: null, loading: false, paused: false })
  },
}))
