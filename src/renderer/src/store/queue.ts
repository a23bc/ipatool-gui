/**
 * Download queue state.
 *
 * Snapshots are merged (see `lib/queueMerge`) so unchanged rows keep their object
 * identity, and byte-level progress never enters React at all - it is forwarded
 * straight to `progressBus`, which writes to the DOM.
 */

import { create } from 'zustand'
import type { DownloadRequest, QueueItem } from '@shared/types'
import type { QueueAction } from '@shared/ipc'
import { isStoreReloginRequired } from '@shared/ipatool/errors'
import { computeStats, mergeSnapshot, type QueueStats } from '@renderer/lib/queueMerge'
import { progressBus } from '@renderer/lib/progressBus'
import { useUiStore } from './ui'
import { useAppStore } from './app'

const EMPTY_STATS: QueueStats = {
  total: 0,
  queued: 0,
  running: 0,
  paused: 0,
  done: 0,
  error: 0,
  canceled: 0,
  bytesReceived: 0,
  bytesTotal: 0,
}

export interface QueueState {
  items: QueueItem[]
  stats: QueueStats
  concurrency: number
  active: number
  initialised: boolean

  init: () => Promise<void>
  /** Installs the IPC listeners; idempotent, called from init(). */
  registerSubscriptions: () => void
  enqueue: (requests: DownloadRequest[]) => Promise<string[]>
  control: (id: string, action: QueueAction) => Promise<void>
  clearFinished: () => Promise<void>
  setConcurrency: (value: number) => Promise<void>
  deletePartial: (id: string) => Promise<boolean>
  importList: () => Promise<number>
  pauseAll: () => Promise<void>
  resumeAll: () => Promise<void>
  retryFailed: () => Promise<void>
  openFolder: (item?: QueueItem) => void
}

let subscriptionsActive = false
let disposers: Array<() => void> = []

async function controlItems(items: QueueItem[], action: QueueAction): Promise<void> {
  const results = await Promise.allSettled(
    items.map((item) => window.api.controlQueue(item.id, action)),
  )
  const failures = results.filter((result) => result.status === 'rejected')
  if (failures.length) {
    useUiStore.getState().toast({
      kind: 'error',
      message: useAppStore.getState().t('downloads.bulkFailed', { n: failures.length }),
      detail: String(failures[0]?.reason),
    })
  }
}

function publishProgress(items: QueueItem[]): void {
  for (const item of items) progressBus.publish(item.id, item.progress)
}

/** Detaches the queue's IPC listeners (HMR teardown / unit tests). */
export function disposeQueueStore(): void {
  for (const dispose of disposers) dispose()
  disposers = []
  subscriptionsActive = false
}

export const useQueueStore = create<QueueState>()((set, get) => ({
  items: [],
  stats: EMPTY_STATS,
  concurrency: 2,
  active: 0,
  initialised: false,

  async init() {
    // Subscribe BEFORE the first round-trip. The previous order awaited
    // getQueue() first, so a single failure there skipped subscription
    // registration entirely - and because init() was never retried, the view
    // stayed permanently out of sync with a main process that kept downloading.
    if (!subscriptionsActive) {
      subscriptionsActive = true
      // `get()`, not `this`: React components select `init` and call it as a
      // bare function, where `this` is undefined.
      get().registerSubscriptions()
    }

    const snapshot = await window.api.getQueue()
    publishProgress(snapshot.items)
    set({
      items: snapshot.items,
      stats: computeStats(snapshot.items),
      concurrency: snapshot.concurrency,
      active: snapshot.active,
      initialised: true,
    })
  },

  /** Installs the queue's IPC listeners exactly once. */
  registerSubscriptions() {
    disposers.push(
      window.api.on('queue:snapshot', (next) => {
        const previous = get().items
        const merged = mergeSnapshot(previous, next.items)
        publishProgress(next.items)
        set({
          items: merged.items,
          stats: computeStats(next.items),
          concurrency: next.concurrency,
          active: next.active,
        })

        // Drop samples for items that are gone so the bus cannot grow forever.
        if (merged.structureChanged) {
          const alive = new Set(next.items.map((item) => item.id))
          for (const item of previous) {
            if (!alive.has(item.id)) progressBus.forget(item.id)
          }
        }
      }),
    )

    disposers.push(
      window.api.on('queue:progress', (event) => {
        progressBus.publish(event.id, {
          received: event.received,
          total: event.total,
          percent: event.percent,
          speed: event.speed,
          etaSec: event.etaSec,
        })
      }),
    )

    disposers.push(
      window.api.on('queue:item-finished', (item) => {
        const { t } = useAppStore.getState()
        if (item.state === 'done') {
          useUiStore.getState().toast({
            kind: 'success',
            message: t('toast.downloadDone', { name: item.name }),
            ...(item.outputPath
              ? {
                  actionLabel: t('downloads.action.reveal'),
                  onAction: () => {
                    void window.api.exists(item.outputPath as string).then((ok) => {
                      if (!ok) {
                        useUiStore
                          .getState()
                          .toast({ kind: 'error', message: t('toast.fileMissing') })
                        return
                      }
                      void window.api.reveal(item.outputPath as string)
                    })
                  },
                }
              : {}),
          })
        } else if (item.state === 'error') {
          const detail = item.error?.message
          if (isStoreReloginRequired(detail)) {
            useUiStore.getState().toast({
              kind: 'error',
              message: t('toast.reloginRequired'),
              detail: t('toast.reloginRequiredDetail'),
              actionLabel: t('auth.signIn'),
              onAction: () => useUiStore.getState().setAuthOpen(true),
            })
          } else {
            useUiStore.getState().toast({
              kind: 'error',
              message: t('toast.downloadFailed', { name: item.name }),
              detail,
            })
          }
        }
      }),
    )
  },

  async enqueue(requests) {
    if (requests.length === 0) return []
    const ids = await window.api.enqueue({ items: requests })
    const { t } = useAppStore.getState()
    useUiStore.getState().toast({
      kind: 'success',
      message:
        ids.length === 1
          ? t('search.enqueue.success')
          : t('search.enqueue.many', { n: ids.length }),
      actionLabel: t('nav.downloads'),
      onAction: () => useUiStore.getState().setView('downloads'),
    })
    return ids
  },

  async control(id, action) {
    await window.api.controlQueue(id, action)
    if (action === 'remove') progressBus.forget(id)
  },

  async clearFinished() {
    await window.api.clearFinished()
    // No local progressBus cleanup here: `get().items` is still the pre-clear
    // snapshot at this point, so the old "forget dead ids" loop could never
    // see a difference. The queue:snapshot handler's structureChanged branch
    // already forgets every removed item once the real snapshot arrives.
  },

  async setConcurrency(value) {
    await window.api.setConcurrency(value)
    set({ concurrency: value })
  },

  async deletePartial(id) {
    const result = await window.api.deletePartial(id)
    return result.deleted
  },

  async importList() {
    const count = await window.api.importQueueFile()
    const { t } = useAppStore.getState()
    useUiStore
      .getState()
      .toast(
        count > 0
          ? { kind: 'success', message: t('toast.imported', { n: count }) }
          : { kind: 'warn', message: t('toast.importEmpty') },
      )
    return count
  },

  async pauseAll() {
    // Pause pending entries before releasing occupied slots.
    const items = get().items.filter((item) =>
      ['queued', 'running', 'waiting'].includes(item.state),
    )
    items.sort((a, b) => Number(a.state !== 'queued') - Number(b.state !== 'queued'))
    await controlItems(items, 'pause')
  },

  async resumeAll() {
    await controlItems(
      get().items.filter((item) => item.state === 'paused'),
      'resume',
    )
  },

  async retryFailed() {
    await controlItems(
      get().items.filter((item) => item.state === 'error'),
      'retry',
    )
  },

  openFolder(item) {
    const target = item?.outputDir ?? useAppStore.getState().settings.downloadDir
    if (item?.outputPath) {
      void window.api.exists(item.outputPath).then((ok) => {
        if (!ok) {
          const { t } = useAppStore.getState()
          useUiStore.getState().toast({ kind: 'error', message: t('toast.fileMissing') })
          return
        }
        void window.api.reveal(item.outputPath as string)
      })
      return
    }
    if (target) {
      // The main process now refuses paths outside its allow-list; surface a
      // rejection instead of dropping an unhandled promise on the floor.
      window.api.openPath(target).catch((error: unknown) => {
        useUiStore.getState().toast({ kind: 'error', message: String(error) })
      })
    }
  },
}))
