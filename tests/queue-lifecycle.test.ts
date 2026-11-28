import { mkdtempSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProgressSample } from '@shared/ipatool/parse'

const state = vi.hoisted(() => ({
  root: '',
  prepare: null as Promise<void> | null,
  calls: [] as Array<{
    options: { signal?: AbortSignal }
    onProgress: (sample: ProgressSample) => void
    onTask?: (id: string) => void
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>,
}))

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    mkdir: vi.fn(async (...args: Parameters<typeof actual.mkdir>) => {
      if (String(args[0]) === path.join(state.root, 'downloads')) await state.prepare
      return actual.mkdir(...args)
    }),
  }
})
vi.mock('electron', () => ({ app: { getPath: () => state.root } }))
vi.mock('@main/settings', () => ({
  settingsStore: {
    getInternal: () => ({
      downloadDir: path.join(state.root, 'downloads'),
      concurrency: 1,
      resumeQueueOnLaunch: true,
      autoPurchase: false,
      defaultPlatform: '',
    }),
  },
}))
vi.mock('@main/accounts', () => ({ accounts: { activeId: 'a1234567' } }))
vi.mock('@main/tasks', () => ({ taskRegistry: { cancel: vi.fn() } }))
vi.mock('@main/api', () => ({
  ApiError: class extends Error {},
  ipatoolApi: {
    download: (
      options: { signal?: AbortSignal },
      onProgress: (sample: ProgressSample) => void,
      onTask?: (id: string) => void,
    ) =>
      new Promise((resolve, reject) => {
        state.calls.push({ options, onProgress, onTask, resolve, reject })
      }),
  },
}))

import { DownloadQueue } from '@main/queue'

let queue: DownloadQueue
beforeEach(async () => {
  state.root = mkdtempSync(path.join(os.tmpdir(), 'ipatool-queue-lifecycle-'))
  state.prepare = null
  state.calls = []
  await mkdir(path.join(state.root, 'userData'), { recursive: true })
  queue = new DownloadQueue(() => path.join(state.root, 'userData', 'queue.json'))
  await queue.load()
})
afterEach(() => {
  queue.shutdown()
})

const enqueue = () => queue.enqueue([{ appId: 42, bundleID: 'com.example.app', name: 'App' }])[0]!
const started = (count = 1) => vi.waitFor(() => expect(state.calls).toHaveLength(count))

describe('download cancellation lifecycle', () => {
  it('never starts a process when paused during folder preparation', async () => {
    let ready!: () => void
    state.prepare = new Promise((resolve) => {
      ready = resolve
    })
    const id = enqueue()
    await queue.control(id, 'pause')
    ready()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(state.calls).toHaveLength(0)
    expect(queue.activeCount).toBe(0)
    expect(queue.snapshot().items[0]?.state).toBe('paused')
  })

  it('waits for the old process to exit before resuming the same file', async () => {
    const id = enqueue()
    await started()
    await queue.control(id, 'pause')
    await queue.control(id, 'resume')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(state.calls).toHaveLength(1)
    state.calls[0]!.reject(new Error('canceled'))
    await started(2)
    expect(queue.snapshot().items[0]?.state).toBe('running')
    expect(queue.activeCount).toBe(1)
  })

  it('aborts pending API startup as soon as the user pauses', async () => {
    const id = enqueue()
    await started()
    expect(state.calls[0]!.options.signal?.aborted).toBe(false)
    await queue.control(id, 'pause')
    expect(state.calls[0]!.options.signal?.aborted).toBe(true)
    state.calls[0]!.reject(new Error('canceled'))
  })

  it('does not mark a canceled download done when the old process succeeds', async () => {
    const id = enqueue()
    await started()
    await queue.control(id, 'cancel')
    state.calls[0]!.resolve({ output: '/tmp/finished.ipa', purchased: false })
    await vi.waitFor(() => expect(queue.activeCount).toBe(0))
    expect(queue.snapshot().items[0]?.state).toBe('canceled')
    expect(queue.snapshot().items[0]?.outputPath).toBeNull()
  })

  it('ignores late progress and task IDs from a stopped attempt', async () => {
    const id = enqueue()
    await started()
    const old = state.calls[0]!
    await queue.control(id, 'pause')
    await queue.control(id, 'resume')
    old.reject(new Error('canceled'))
    await started(2)
    state.calls[1]!.onTask?.('new-task')
    old.onTask?.('old-task')
    old.onProgress({ received: 9999, total: 10000, percent: 99.99, speed: 1000 })
    expect(queue.snapshot().items[0]?.taskId).toBe('new-task')
    expect(queue.snapshot().items[0]?.progress.received).toBe(0)
  })
})
