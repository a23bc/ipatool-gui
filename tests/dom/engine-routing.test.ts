// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings, EngineStatus } from '@shared/types'
import { EngineRouting } from '@renderer/components/EngineRouting'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import { createTranslator } from '@renderer/i18n'

let root: Root
let container: HTMLDivElement
let settings: Settings
let prepare: ReturnType<typeof vi.fn>
let saved: Partial<Settings>[]

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView = vi.fn()
  settings = {
    ...useAppStore.getState().settings,
    defaultEngine: '',
    moduleEngines: { search: '', purchases: '', versions: '', download: '' },
  }
  saved = []
  prepare = vi.fn(async () => ({
    state: 'ready',
    version: '2.8.1-nightly.test',
    upstreamCommit: 'a'.repeat(40),
  }))
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      on: () => () => {},
      getEngineSelections: async () => ({}),
      prepareEngine: prepare,
      updateSettings: async (patch: Partial<Settings>) => {
        saved.push(patch)
        settings = { ...settings, ...patch }
        return settings
      },
    },
  })
  useAppStore.setState({ settings, locale: 'en-US', t: createTranslator('en-US') })
  useUiStore.setState({ toasts: [] })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function render(): Promise<void> {
  await act(async () => root.render(createElement(EngineRouting, { releases: [] })))
  await act(async () => container.querySelector('summary')!.click())
}
async function select(row: number, text: string): Promise<void> {
  await act(async () => container.querySelectorAll<HTMLElement>('[role="combobox"]')[row]!.click())
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((node) =>
    node.textContent?.includes(text),
  )
  expect(option).toBeDefined()
  await act(async () => option!.click())
}

function restoreButton(): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find(
    (node) => node.textContent === 'Restore module defaults',
  )
  expect(button).toBeDefined()
  return button!
}

describe('engine routing settings', () => {
  it('disables restoring when every module already follows the default engine', async () => {
    settings = { ...settings, defaultEngine: 'nightly' }
    useAppStore.setState({ settings })
    await render()
    expect(restoreButton().disabled).toBe(true)
    await act(async () => restoreButton().click())
    expect(saved).toEqual([])
    expect(settings.defaultEngine).toBe('nightly')
  })

  it('restores all module overrides in one save while preserving the default and other settings', async () => {
    settings = {
      ...settings,
      defaultEngine: '2.8.1',
      ipatoolPath: '/custom/ipatool',
      moduleEngines: {
        search: 'nightly',
        purchases: '2.8.0',
        versions: '2.8.1',
        download: 'nightly',
      },
    }
    const previous = settings
    useAppStore.setState({ settings })
    await render()
    expect(restoreButton().disabled).toBe(false)
    await act(async () => restoreButton().click())
    const defaults = { search: '', purchases: '', versions: '', download: '' }
    expect(saved).toEqual([{ moduleEngines: defaults }])
    expect(settings).toEqual({ ...previous, moduleEngines: defaults })
    expect(
      [...container.querySelectorAll('[role="combobox"]')].slice(1).map((node) => node.textContent),
    ).toEqual(Array(4).fill('Follow default engine'))
    expect(prepare).not.toHaveBeenCalled()
    expect(restoreButton().disabled).toBe(true)
    expect(useUiStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'success',
      message: 'All modules now follow the default engine',
    })
  })

  it('locks controls while restoring and keeps selections on a failed save', async () => {
    settings = { ...settings, moduleEngines: { ...settings.moduleEngines, download: 'nightly' } }
    useAppStore.setState({ settings })
    let fail!: (reason: Error) => void
    const save = vi.spyOn(window.api, 'updateSettings').mockImplementationOnce(
      () =>
        new Promise<Settings>((_resolve, reject) => {
          fail = reject
        }),
    )
    await render()
    await act(async () => restoreButton().click())
    expect(restoreButton().disabled).toBe(true)
    expect(
      [...container.querySelectorAll<HTMLButtonElement>('[role="combobox"]')].every(
        (node) => node.disabled,
      ),
    ).toBe(true)
    await act(async () => restoreButton().click())
    expect(save).toHaveBeenCalledTimes(1)
    await act(async () => fail(new Error('Could not save settings')))
    expect(settings.moduleEngines.download).toBe('nightly')
    expect(restoreButton().disabled).toBe(false)
    expect(useUiStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      message: 'Error: Could not save settings',
    })
    save.mockRestore()
  })

  it('starts collapsed and only offers preparation for explicitly selected engines', async () => {
    settings = { ...settings, defaultEngine: 'nightly' }
    useAppStore.setState({ settings })
    await act(async () => root.render(createElement(EngineRouting, { releases: [] })))
    const disclosure = container.querySelector('details')!
    expect(disclosure.open).toBe(false)
    await act(async () => container.querySelector('summary')!.click())
    expect(disclosure.open).toBe(true)
    expect(container.querySelectorAll('[role="combobox"]')).toHaveLength(5)
    expect(
      [...container.querySelectorAll('button')].filter((button) =>
        button.textContent?.includes('Get latest channel build'),
      ),
    ).toHaveLength(1)
    expect(saved).toEqual([])
  })

  it('offers nightly per module and persists only the chosen override', async () => {
    await render()
    expect(container.querySelectorAll('[role="combobox"]')).toHaveLength(5)
    await select(4, 'Nightly')
    expect(settings.defaultEngine).toBe('')
    expect(settings.moduleEngines).toEqual({
      search: '',
      purchases: '',
      versions: '',
      download: 'nightly',
    })
    expect(saved[0]).not.toHaveProperty('ipatoolPath')
    expect(container.textContent).toContain('Downloads automatically on first use')
    const refresh = [...container.querySelectorAll('button')].find((node) =>
      node.textContent?.includes('Get latest channel build'),
    )!
    await act(async () => refresh.click())
    expect(prepare).toHaveBeenCalledWith('nightly', true)
    expect(container.textContent).toContain('aaaaaaaaaaaa')
  })

  it('changes default independently and can restore module inheritance', async () => {
    await render()
    await select(1, 'v2.8.0')
    await select(0, 'Nightly')
    expect(settings.defaultEngine).toBe('nightly')
    expect(settings.moduleEngines.search).toBe('2.8.0')
    await select(1, 'Follow default')
    expect(settings.moduleEngines.search).toBe('')
    expect(settings.defaultEngine).toBe('nightly')
  })

  it('surfaces a preparation failure without changing the saved selection', async () => {
    prepare.mockResolvedValue({
      state: 'error',
      message: 'Checksum mismatch',
      code: 'checksum-mismatch',
    } as Partial<EngineStatus>)
    await render()
    await select(4, 'Nightly')
    const refresh = [...container.querySelectorAll('button')].find((node) =>
      node.textContent?.includes('Get latest channel build'),
    )!
    await act(async () => refresh.click())
    expect(container.textContent).toContain('Checksum mismatch')
    expect(settings.moduleEngines.download).toBe('nightly')
    expect(settings.defaultEngine).toBe('')
  })
})
