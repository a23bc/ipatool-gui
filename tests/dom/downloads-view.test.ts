// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueueItem } from '@shared/types'
import { DownloadsView } from '@renderer/pages/DownloadsView'
import { createTranslator } from '@renderer/i18n'
import { downloadError } from '@renderer/lib/downloads'
import { progressBus } from '@renderer/lib/progressBus'
import { computeStats } from '@renderer/lib/queueMerge'
import { useAppStore } from '@renderer/store/app'
import { disposeQueueStore, useQueueStore } from '@renderer/store/queue'
import { useUiStore } from '@renderer/store/ui'

// Exercise the actual rows/actions; scrolling and clipping are checked visually.
vi.mock('@renderer/components/VirtualList', () => ({
  VirtualList: ({
    items,
    renderItem,
    empty,
  }: {
    items: QueueItem[]
    renderItem: (item: QueueItem) => ReactNode
    empty: ReactNode
  }) =>
    createElement(
      'div',
      {},
      items.length
        ? items.map((item) => createElement('div', { key: item.id }, renderItem(item)))
        : empty,
    ),
}))

function item(
  id: string,
  state: QueueItem['state'],
  overrides: Partial<QueueItem> = {},
): QueueItem {
  return {
    id,
    state,
    name: 'App ' + id,
    appId: 1,
    bundleID: 'test.' + id,
    version: '1.2',
    platform: 'macos',
    externalVersionID: '',
    purchase: false,
    outputDir: '/downloads',
    accountId: 'a1',
    progress: { received: 0, total: null, percent: null, speed: 0, etaSec: null },
    outputPath: null,
    fileSize: null,
    error: null,
    taskId: null,
    attempts: 1,
    addedAt: 1,
    startedAt: null,
    finishedAt: null,
    artworkKey: null,
    ...overrides,
  }
}

let container: HTMLDivElement
let root: Root
const listeners = new Map<string, (payload: unknown) => void>()
const api = {
  controlQueue: vi.fn(async () => {}),
  getQueue: vi.fn(async () => ({ items: [] as QueueItem[], concurrency: 2, active: 0 })),
  on: (channel: string, listener: (payload: unknown) => void) => {
    listeners.set(channel, listener)
    return () => listeners.delete(channel)
  },
  copyText: vi.fn(async () => {}),
  exists: vi.fn(async () => true),
  reveal: vi.fn(async () => {}),
  openPath: vi.fn(async () => {}),
  clearFinished: vi.fn(async () => {}),
  deletePartial: vi.fn(async () => ({ deleted: false })),
  setChromeDimmed: vi.fn(),
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(window, 'api', { configurable: true, value: api })
  vi.clearAllMocks()
  api.exists.mockResolvedValue(true)
  api.controlQueue.mockResolvedValue(undefined)
  disposeQueueStore()
  progressBus.clear()
  listeners.clear()
  useAppStore.setState({
    t: createTranslator('en-US'),
    locale: 'en-US',
    settings: {
      ...useAppStore.getState().settings,
      artworkEnabled: false,
      downloadDir: '/downloads',
    },
  })
  useQueueStore.setState({ items: [], stats: computeStats([]), concurrency: 2, initialised: false })
  useUiStore.setState({ toasts: [], confirm: null })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  disposeQueueStore()
  progressBus.clear()
})

async function render(items: QueueItem[]): Promise<void> {
  await act(async () => {
    useQueueStore.setState({ items, stats: computeStats(items) })
    root.render(createElement(DownloadsView))
  })
}

function button(label: string, scope: ParentNode = container): HTMLButtonElement {
  const result = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
    (entry) => entry.getAttribute('aria-label') === label || entry.textContent === label,
  )
  if (!result) throw new Error('Button not found: ' + label)
  return result
}

describe('download presentation and actions', () => {
  it('shows the persisted file size and name instead of a zero-byte completion bar', async () => {
    await render([item('done', 'done', { fileSize: 104857600, outputPath: '/downloads/app.pkg' })])
    expect(container.textContent).toContain('100 MB')
    expect(container.textContent).toContain('app.pkg')
    expect(container.querySelector('[role="progressbar"]')).toBeNull()
    expect(container.querySelector('article')?.textContent).not.toContain('0 B')
  })

  it('does not invent zero bytes when an old completion has no size', async () => {
    await render([item('old', 'done')])
    expect(container.textContent).toContain('Size unknown')
  })

  it('seeds restored paused progress and suppresses stale speed and ETA', async () => {
    await render([
      item('paused', 'paused', {
        progress: { received: 52428800, total: 104857600, percent: 50, speed: 200000, etaSec: 300 },
      }),
    ])
    const progress = container.querySelector('[role="progressbar"]')!
    expect(progress.getAttribute('aria-valuenow')).toBe('50')
    expect(progress.getAttribute('aria-valuetext')).toBe('50% · 50.0 MB / 100 MB')
    expect(container.querySelector<HTMLElement>('.progress-fill')!.style.transform).toBe(
      'scaleX(0.5)',
    )
    expect(container.textContent).not.toContain('/s')
    expect(container.textContent).not.toContain('left')
  })

  it('animates an active transfer before its first progress event', async () => {
    await render([item('running', 'running')])
    expect(container.querySelector('.progress-indeterminate')).not.toBeNull()
    expect(container.querySelector('[role="progressbar"]')?.hasAttribute('aria-valuenow')).toBe(
      false,
    )
  })

  it('lets queued tasks pause or cancel instead of offering a no-op resume', async () => {
    await render([item('queued', 'queued')])
    expect(button('Pause all').disabled).toBe(false)
    const row = container.querySelector('article')!
    await act(async () => button('Pause', row).click())
    expect(api.controlQueue).toHaveBeenCalledWith('queued', 'pause')
    await act(async () => button('Cancel', row).click())
    expect(api.controlQueue).toHaveBeenCalledWith('queued', 'cancel')
  })

  it('resumes paused tasks without retrying errors or cancelled tasks', async () => {
    await render([item('paused', 'paused'), item('error', 'error'), item('cancelled', 'canceled')])
    await act(async () => button('Resume all').click())
    expect(api.controlQueue.mock.calls).toEqual([['paused', 'resume']])
  })

  it('retries failures separately without touching paused or completed tasks', async () => {
    await render([item('paused', 'paused'), item('error', 'error'), item('done', 'done')])
    await act(async () => button('Retry failed').click())
    expect(api.controlQueue.mock.calls).toEqual([['error', 'retry']])
  })

  it('filters by status, shows failure counts, and distinguishes a filtered empty view', async () => {
    await render([item('error', 'error'), item('done', 'done')])
    const failed = container.querySelector<HTMLButtonElement>('.download-filter:nth-child(4)')!
    expect(failed.textContent).toBe('Failed1')
    await act(async () => failed.click())
    expect(container.querySelectorAll('article')).toHaveLength(1)
    expect(container.querySelector('article')?.getAttribute('aria-label')).toBe('App error')
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.download-filter:nth-child(3)')!.click(),
    )
    expect(container.textContent).toContain('No tasks with this status')
    await act(async () => button('Show all tasks').click())
    expect(container.querySelectorAll('article')).toHaveLength(2)
  })

  it('makes original errors readable and copyable in details, including after restart', async () => {
    const message =
      'downloading 0% | | (0/1 B) {"level":"error","error":"macOS version unavailable","success":false}'
    await render([item('error', 'error', { error: { message, hint: 'unknown' } })])
    const row = container.querySelector('article')!
    expect(row.textContent).toContain('macOS version unavailable')
    expect(row.textContent).not.toContain('"level"')
    await act(async () => button('Task details', row).click())
    const dialog = container.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('pre')?.textContent).toBe(message)
    await act(async () => button('Copy error', dialog).click())
    expect(api.copyText).toHaveBeenCalledWith(message)
    expect(dialog.textContent).toContain('Restart from zero…')
    expect(row.querySelector('[aria-label="Discard partial file"]')).toBeNull()
  })

  it('surfaces missing files and never claims a file was opened', async () => {
    api.exists.mockResolvedValue(false)
    await render([item('done', 'done', { outputPath: '/downloads/missing.ipa' })])
    await act(async () => button('Show in folder').click())
    expect(api.reveal).not.toHaveBeenCalled()
    expect(useUiStore.getState().toasts.at(-1)?.kind).toBe('error')
  })

  it('does not discard files on confirmation cancellation or stack two active dialogs', async () => {
    await render([item('error', 'error')])
    await act(async () => button('Task details').click())
    await act(async () => button('Restart from zero…').click())
    expect(useUiStore.getState().confirm).not.toBeNull()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    await act(async () => useUiStore.getState().resolveConfirm(false))
    expect(api.deletePartial).not.toHaveBeenCalled()
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
  })

  it('reports a failed discard instead of silently doing nothing or starting a retry', async () => {
    await render([item('error', 'error')])
    await act(async () => button('Task details').click())
    await act(async () => button('Restart from zero…').click())
    await act(async () => useUiStore.getState().resolveConfirm(true))
    expect(api.deletePartial).toHaveBeenCalledWith('error')
    expect(api.controlQueue).not.toHaveBeenCalled()
    expect(useUiStore.getState().toasts.at(-1)?.message).toContain('No partial file')
  })

  it('prevents duplicate file operations even when clicks arrive in the same event', async () => {
    let finish!: (exists: boolean) => void
    api.exists.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    )
    await render([item('done', 'done', { outputPath: '/downloads/app.ipa' })])
    await act(async () => {
      button('Show in folder').click()
      button('Show in folder').click()
    })
    expect(api.exists).toHaveBeenCalledTimes(1)
    expect(button('Show in folder').disabled).toBe(true)
    await act(async () => finish(true))
    expect(api.reveal).toHaveBeenCalledTimes(1)
    expect(button('Show in folder').disabled).toBe(false)
  })

  it('surfaces batch operation failures without unhandled rejections', async () => {
    api.controlQueue.mockRejectedValue(new Error('IPC offline'))
    await render([item('paused', 'paused')])
    await act(async () => button('Resume all').click())
    expect(useUiStore.getState().toasts.at(-1)?.message).toContain('1 tasks')
    expect(button('Resume all').disabled).toBe(false)
  })
})

describe('queue snapshot progress lifecycle', () => {
  it('seeds saved progress on init and forgets removed samples after clearing', async () => {
    const saved = item('saved', 'paused', {
      progress: { received: 50, total: 100, percent: 50, speed: 0, etaSec: null },
    })
    api.getQueue.mockResolvedValueOnce({ items: [saved], concurrency: 2, active: 0 })
    await useQueueStore.getState().init()
    expect(progressBus.get('saved').received).toBe(50)
    listeners.get('queue:snapshot')!({ items: [], concurrency: 2, active: 0 })
    expect(progressBus.get('saved').received).toBe(0)
  })

  it('updates progress and byte totals even when a row retains its memoized object', async () => {
    const saved = item('running', 'running', {
      progress: { received: 20, total: 100, percent: 20, speed: 1, etaSec: 80 },
    })
    api.getQueue.mockResolvedValueOnce({ items: [saved], concurrency: 2, active: 1 })
    await useQueueStore.getState().init()
    listeners.get('queue:snapshot')!({
      items: [{ ...saved, progress: { ...saved.progress, received: 60, percent: 60 } }],
      concurrency: 2,
      active: 1,
    })
    expect(useQueueStore.getState().items[0]).toBe(saved)
    expect(progressBus.get('running').received).toBe(60)
    expect(useQueueStore.getState().stats.bytesReceived).toBe(60)
  })
})

it('localizes known errors and safely handles unknown and truncated output', () => {
  const t = createTranslator('zh-CN')
  expect(
    downloadError(
      item('error', 'error', {
        error: { message: 'available storefronts request failed', hint: 'network' },
      }),
      t,
    ).summary,
  ).toBe('网络请求失败')
  expect(
    downloadError(
      item('error', 'error', { error: { message: 'bad JSON {"error":', hint: 'future-code' } }),
      t,
    ).summary,
  ).toBe('bad JSON {"error":')
})
