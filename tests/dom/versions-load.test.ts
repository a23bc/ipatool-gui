import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Operation, StoreApp, VersionsResult } from '@shared/types'

const listVersions = vi.fn<() => Promise<Operation<VersionsResult>>>()
;(globalThis as unknown as { window: unknown }).window = { api: { listVersions } }

import { useVersionsStore } from '@renderer/store/versions'

const app = (id: number): StoreApp => ({
  id,
  bundleID: `com.example.app${id}`,
  name: `App ${id}`,
  version: '1',
  price: 0,
})
const result = (ids: string[]): Operation<VersionsResult> => ({
  ok: true,
  data: { bundleID: 'com.example.app', externalVersionIdentifiers: ids },
  taskId: 't',
})

beforeEach(() => {
  useVersionsStore.getState().close()
  listVersions.mockReset()
})

describe('version list request ownership', () => {
  it('discards the previous app list when it arrives after switching apps', async () => {
    let resolve!: (value: Operation<VersionsResult>) => void
    listVersions.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    const old = useVersionsStore.getState().load(app(1))
    listVersions.mockResolvedValueOnce(result(['b1', 'b2']))
    await useVersionsStore.getState().load(app(2))
    resolve(result(['a1']))
    await old
    expect(useVersionsStore.getState().app?.id).toBe(2)
    expect(useVersionsStore.getState().ids).toEqual(['b2', 'b1'])
  })

  it('does not restore a list after the drawer closes', async () => {
    let resolve!: (value: Operation<VersionsResult>) => void
    listVersions.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    const pending = useVersionsStore.getState().load(app(1))
    useVersionsStore.getState().close()
    resolve(result(['a1']))
    await pending
    expect(useVersionsStore.getState().ids).toEqual([])
    expect(useVersionsStore.getState().app).toBeNull()
  })

  it('clears loading and reports an IPC rejection', async () => {
    listVersions.mockRejectedValueOnce(new Error('IPC unavailable'))
    await useVersionsStore.getState().load(app(1))
    expect(useVersionsStore.getState().loading).toBe(false)
    expect(useVersionsStore.getState().error?.message).toContain('IPC unavailable')
  })
})
