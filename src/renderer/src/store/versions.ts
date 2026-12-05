/** A bounded metadata pool whose queue follows the current viewport. */
import { create } from 'zustand'
import type { Platform, StoreApp, VersionMetadata } from '@shared/types'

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
// Slots stay occupied until IPC settles, even across close/reopen and cancellation.
const workers = new Map<string, { id: string; generation: number; cancelled: boolean }>()
type SetState = (partial: Partial<VersionsState>) => void
type GetState = () => VersionsState

function cancelWorkers(keep = new Set<string>()): void {
  const tokens: string[] = []
  for (const [token, worker] of workers) {
    if (!worker.cancelled && (worker.generation !== generation || !keep.has(worker.id))) {
      worker.cancelled = true
      tokens.push(token)
    }
  }
  if (tokens.length) void window.api.cancelVersionMetadata?.(tokens).catch(() => {})
}
function sync(set: SetState): void {
  const activeCount = [...workers.values()].filter(
    (w) => w.generation === generation && !w.cancelled,
  ).length
  set({ activeCount, pendingCount: queue.length, working: activeCount > 0, failedIds: [...failed] })
}
function rebuild(get: GetState): void {
  const active = new Set(
    [...workers.values()]
      .filter((w) => w.generation === generation && !w.cancelled)
      .map((w) => w.id),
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
  while (queue.length && workers.size < get().concurrency) {
    const id = queue.shift()!
    const myGeneration = generation
    const state = get()
    const app = state.app!
    const token = 'version-' + myGeneration + '-' + ++serial
    const worker = { id, generation: myGeneration, cancelled: false }
    workers.set(token, worker)
    void (async () => {
      try {
        const result = await window.api.getVersionMetadata(
          { appId: app.id || undefined, bundleID: app.bundleID || undefined },
          id,
          state.platform || undefined,
          token,
        )
        if (generation !== myGeneration || worker.cancelled) return
        if (result.ok) set({ meta: { ...get().meta, [id]: result.data } })
        else failed.add(id)
      } catch {
        if (generation === myGeneration && !worker.cancelled) failed.add(id)
      } finally {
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
        .map((worker) => worker.id),
    )
    const waitingVisible = ids.some((id) => !get().meta[id] && !failed.has(id) && !active.has(id))
    // Even a still-relevant prefetch must yield its slot to a newly visible row.
    cancelWorkers(new Set(waitingVisible ? ids : [...ids, ...prefetch]))
    rebuild(get)
    pump(set, get)
  },
  setConcurrency(count) {
    if (!Number.isFinite(count)) return
    set({ concurrency: Math.min(8, Math.max(1, Math.round(count))) })
    pump(set, get)
  },
  setPaused(paused) {
    set({ paused })
    if (paused) cancelWorkers()
    rebuild(get)
    pump(set, get)
  },
  retryFailed() {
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
    cancelWorkers()
    sync(set)
  },
  close() {
    get().stop()
    set({ app: null, ids: [], meta: {}, error: null, loading: false, paused: false })
  },
}))
