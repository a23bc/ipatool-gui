/**
 * Tab remounts used to fire overlapping page-1 requests. The store must drop a
 * second `load` while the first one is still in flight.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '@shared/types'

const cache = new Map<string, string>()

let resolveLoad: ((value: unknown) => void) | null = null
const listPurchases = vi.fn(
  () =>
    new Promise((resolve) => {
      resolveLoad = resolve
    })
)

;(globalThis as unknown as { window: unknown }).window = {
  api: { listPurchases }
}
;(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (key: string) => cache.get(key) ?? null,
  setItem: (key: string, value: string) => cache.set(key, value),
  removeItem: (key: string) => cache.delete(key)
}

import { useAppStore } from '@renderer/store/app'
import { usePurchasesStore } from '@renderer/store/purchases'

const ACCOUNTS = {
  accounts: [],
  activeId: 'a1234567890',
  credentialSlot: 'file',
  slotBridge: 'not-needed',
  slotDetail: '',
  legacy: null
}

const SETTINGS = {
  purchasesPageSize: 50,
  defaultPlatform: ''
} as unknown as Settings

beforeEach(() => {
  listPurchases.mockClear()
  cache.clear()
  resolveLoad = null
  useAppStore.setState({ accounts: ACCOUNTS as never, settings: SETTINGS })
  usePurchasesStore.setState({
    apps: [],
    loaded: false,
    loading: false,
    page: 1,
    totalCount: 0,
    loadedPages: [],
    platform: '',
    selection: [],
    epoch: 0,
    error: null,
    accountId: ACCOUNTS.activeId
  })
})

function app(id: number) {
  return { id, bundleID: `com.example.app${id}`, name: `App ${id}`, version: '1', price: 0 }
}

async function completePage(page: number, ids: number[], totalCount: number): Promise<void> {
  const pending = usePurchasesStore.getState().load(page, page > 1)
  resolveLoad?.({ ok: true, data: { apps: ids.map(app), totalCount, page, count: ids.length } })
  await pending
}

describe('purchases platform and pagination ownership', () => {
  it('replaces the old platform list and clears its selection', async () => {
    await completePage(1, [1], 1)
    usePurchasesStore.getState().toggle('1|com.example.app1')
    usePurchasesStore.getState().setPlatform('macos')
    resolveLoad?.({ ok: true, data: { apps: [app(2)], totalCount: 1 } })
    await vi.waitFor(() => expect(usePurchasesStore.getState().loading).toBe(false))
    expect(usePurchasesStore.getState().apps.map((item) => item.id)).toEqual([2])
    expect(usePurchasesStore.getState().selection).toEqual([])
  })

  it('starts a new platform request while the old one is in flight', async () => {
    const old = usePurchasesStore.getState().load()
    const resolveOld = resolveLoad!
    usePurchasesStore.getState().setPlatform('macos')
    expect(listPurchases).toHaveBeenCalledTimes(2)
    resolveLoad?.({ ok: true, data: { apps: [app(2)], totalCount: 1 } })
    await vi.waitFor(() => expect(usePurchasesStore.getState().loading).toBe(false))
    resolveOld({ ok: true, data: { apps: [app(1)], totalCount: 1 } })
    await old
    expect(usePurchasesStore.getState().apps.map((item) => item.id)).toEqual([2])
  })

  it('restores the page cursor and total so loading can continue after a restart', async () => {
    await completePage(1, [1, 2], 6)
    await completePage(2, [3, 4], 6)
    usePurchasesStore.getState().reset()
    usePurchasesStore.getState().hydrateFromCache()
    expect(usePurchasesStore.getState().apps).toHaveLength(4)
    expect(usePurchasesStore.getState().totalCount).toBe(6)
    expect(usePurchasesStore.getState().page).toBe(2)
    expect(usePurchasesStore.getState().loadedPages).toEqual([1, 2])
    const pending = usePurchasesStore.getState().loadMore()
    expect(listPurchases).toHaveBeenLastCalledWith(expect.objectContaining({ page: 3 }))
    resolveLoad?.({ ok: true, data: { apps: [app(5), app(6)], totalCount: 6 } })
    await pending
    expect(usePurchasesStore.getState().apps).toHaveLength(6)
  })

  it('never hydrates cached apps from a different platform or page size', async () => {
    await completePage(1, [1], 2)
    usePurchasesStore.getState().reset()
    usePurchasesStore.getState().setPlatform('macos')
    usePurchasesStore.getState().hydrateFromCache()
    expect(usePurchasesStore.getState().loaded).toBe(false)
    usePurchasesStore.getState().setPlatform('')
    useAppStore.setState({ settings: { ...SETTINGS, purchasesPageSize: 100 } })
    usePurchasesStore.getState().hydrateFromCache()
    expect(usePurchasesStore.getState().loaded).toBe(false)
  })

  it('keeps the furthest page cursor when page 1 is refreshed', async () => {
    await completePage(1, [1, 2], 6)
    await completePage(2, [3, 4], 6)
    await completePage(1, [1, 2], 6)
    expect(usePurchasesStore.getState().page).toBe(2)
    expect(usePurchasesStore.getState().loadedPages).toEqual([1, 2])
  })

  it('does not save a truncated library with a cursor beyond the cached apps', async () => {
    await completePage(1, Array.from({ length: 1000 }, (_, id) => id + 1), 1200)
    await completePage(2, Array.from({ length: 100 }, (_, id) => id + 1001), 1200)
    usePurchasesStore.getState().reset()
    usePurchasesStore.getState().hydrateFromCache()
    expect(usePurchasesStore.getState().apps).toHaveLength(1000)
    expect(usePurchasesStore.getState().page).toBe(1)
    expect(usePurchasesStore.getState().totalCount).toBe(1200)
  })
})

describe('purchases load dedupe', () => {
  it('sends only one request while the first page is in flight', async () => {
    const first = usePurchasesStore.getState().load(1, false)
    const second = usePurchasesStore.getState().load(1, false)
    expect(listPurchases).toHaveBeenCalledTimes(1)

    resolveLoad?.({ ok: true, data: { apps: [], totalCount: 0 } })
    await Promise.all([first, second])

    expect(usePurchasesStore.getState().loading).toBe(false)
    expect(usePurchasesStore.getState().loaded).toBe(true)
  })
})
