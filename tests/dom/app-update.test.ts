// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppUpdateState } from '@shared/types'
import { AppUpdatePanel } from '@renderer/components/AppUpdatePanel'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'

const initial: AppUpdateState = {
  state: 'idle',
  version: null,
  received: 0,
  total: null,
  error: null,
}
const downloaded: AppUpdateState = {
  ...initial,
  state: 'downloaded',
  version: '0.5.0',
  received: 100,
  total: 100,
}
let root: Root
let container: HTMLDivElement
let push: (state: AppUpdateState) => void
let off: ReturnType<typeof vi.fn>
const download = vi.fn()
const install = vi.fn()
const cancel = vi.fn()
const getState = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  useAppStore.setState({
    appUpdate: {
      current: '0.4.0',
      latest: '0.5.0',
      hasUpdate: true,
      url: null,
      publishedAt: null,
      error: null,
    },
  })
  useUiStore.setState({ confirm: null, toasts: [] })
  getState.mockResolvedValue(initial)
  download.mockResolvedValue(downloaded)
  install.mockResolvedValue({ ...downloaded, state: 'installing' })
  cancel.mockResolvedValue(undefined)
  off = vi.fn()
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      on: (_event: string, listener: typeof push) => {
        push = listener
        return off
      },
      getAppUpdateState: getState,
      downloadAppUpdate: download,
      installAppUpdate: install,
      cancelAppUpdate: cancel,
      setChromeDimmed: () => {},
    },
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})
const button = (key: string): HTMLButtonElement => {
  const text = useAppStore.getState().t(key)
  const found = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent === text,
  )
  if (!found) throw new Error('Missing action: ' + key)
  return found
}

describe('in-app update controls', () => {
  it('downloads on request and installs only after the separate confirmation', async () => {
    await act(async () => root.render(createElement(AppUpdatePanel)))
    expect(download).not.toHaveBeenCalled()
    await act(async () => button('appUpdate.download').click())
    expect(download).toHaveBeenCalledTimes(1)
    expect(install).not.toHaveBeenCalled()
    await act(async () => button('appUpdate.install').click())
    expect(useUiStore.getState().confirm?.title).toBe(useAppStore.getState().t('appUpdate.install'))
    await act(async () => useUiStore.getState().resolveConfirm(false))
    expect(install).not.toHaveBeenCalled()
    await act(async () => button('appUpdate.install').click())
    await act(async () => useUiStore.getState().resolveConfirm(true))
    expect(install).toHaveBeenCalledTimes(1)
  })
  it('shows pushed progress, supports cancellation and restores downloaded state after remount', async () => {
    getState.mockResolvedValue(downloaded)
    await act(async () => root.render(createElement(AppUpdatePanel)))
    expect(button('appUpdate.install')).toBeDefined()
    await act(async () =>
      push({ ...initial, state: 'downloading', received: 25, total: 100, version: '0.5.0' }),
    )
    expect(container.querySelector('progress')?.value).toBe(25)
    await act(async () => button('common.cancel').click())
    expect(cancel).toHaveBeenCalledTimes(1)
    await act(async () => push(initial))
    expect(button('appUpdate.download')).toBeDefined()
  })
  it('does not overwrite a newer progress event with the delayed initial snapshot', async () => {
    let resolve!: (state: AppUpdateState) => void
    getState.mockReturnValue(
      new Promise<AppUpdateState>((done) => {
        resolve = done
      }),
    )
    await act(async () => root.render(createElement(AppUpdatePanel)))
    await act(async () => push(downloaded))
    await act(async () => resolve(initial))
    expect(button('appUpdate.install')).toBeDefined()
  })
})
