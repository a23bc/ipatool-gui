// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AppInfoPayload,
  EngineRelease,
  EngineStatus,
  Operation,
  Settings,
} from '@shared/types'
import { createTranslator } from '@renderer/i18n'
import { SettingsView } from '@renderer/pages/SettingsView'
import { useAppStore } from '@renderer/store/app'
import { useUiStore, type SettingsCategory } from '@renderer/store/ui'

const defaults = structuredClone(useAppStore.getState().settings)
const ready: EngineStatus = {
  state: 'ready',
  version: '2.8.1',
  path: '/engines/stable/2.8.1/ipatool',
  source: 'managed',
  message: null,
  code: null,
  download: null,
}
const appInfo: AppInfoPayload = {
  appVersion: '0.3.3',
  electronVersion: '45',
  chromeVersion: '156',
  nodeVersion: '24',
  platform: 'darwin',
  arch: 'x64',
  locale: 'en-US',
  isDev: false,
  paths: {
    userData: '/test/Application Support/IPATool GUI',
    downloads: '/test/Downloads',
    documents: '/test/Documents',
  },
}

let settings: Settings
let root: Root
let container: HTMLDivElement
let api: ReturnType<typeof makeApi>

function makeApi() {
  return {
    updateSettings: vi.fn(async (patch: Partial<Settings>) => {
      settings = { ...settings, ...patch }
      return settings
    }),
    resetSettings: vi.fn(async () => settings),
    listEngineReleases: vi.fn(async (): Promise<Operation<EngineRelease[]>> => ({
      ok: true,
      taskId: 'releases',
      data: [
        { version: '2.8.1', publishedAt: null, prerelease: false, hasAssetForThisPlatform: true },
        { version: '2.8.0', publishedAt: null, prerelease: false, hasAssetForThisPlatform: true },
        { version: '1.0.0', publishedAt: null, prerelease: false, hasAssetForThisPlatform: false },
      ],
    })),
    getEngineSelections: vi.fn(async () => ({})),
    prepareEngine: vi.fn(async () => ready),
    installEngine: vi.fn(async (): Promise<EngineStatus> => ready),
    uninstallEngine: vi.fn(async () => ({ ...ready, state: 'missing' as const, path: null })),
    detectEngine: vi.fn(async () => ready),
    checkEngineUpdate: vi.fn(async () => ({
      current: '2.8.1',
      latest: null,
      hasUpdate: false,
      error: null,
    })),
    clearArtworkCache: vi.fn(async () => 3),
    pickDirectory: vi.fn(async (): Promise<string | null> => '/test/Picked'),
    pickFile: vi.fn(async (): Promise<string | null> => '/test/custom-ipatool'),
    openPath: vi.fn(async () => ''),
    openExternal: vi.fn(async () => undefined),
    checkAppUpdate: vi.fn(async () => ({
      current: '0.3.3',
      latest: '0.3.3',
      hasUpdate: false,
      url: null,
      publishedAt: null,
      error: null,
    })),
    on: vi.fn(() => () => {}),
    setChromeDimmed: vi.fn(),
  }
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView = vi.fn()
  settings = {
    ...structuredClone(defaults),
    locale: 'en-US',
    defaultEngine: '2.8.1',
    engineVersion: '2.8.1',
    moduleEngines: { search: '', purchases: '', versions: '', download: 'nightly' },
    downloadDir: '/test/Downloads/ipatool',
    ipatoolPath: '/test/ipatool',
    githubMirror: 'https://mirror.example',
  }
  api = makeApi()
  Object.defineProperty(window, 'api', { configurable: true, value: api })
  useAppStore.setState({
    settings,
    appInfo,
    engine: ready,
    engineUpdate: null,
    appUpdate: null,
    account: null,
    locale: 'en-US',
    t: createTranslator('en-US'),
    systemTheme: 'dark',
  })
  useUiStore.setState({
    view: 'settings',
    settingsCategory: 'general',
    toasts: [],
    confirm: null,
    authOpen: false,
    accountsOpen: false,
    paletteOpen: false,
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  useUiStore.getState().resolveConfirm(false)
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

async function render(): Promise<void> {
  await act(async () => root.render(createElement(SettingsView)))
}

function button(text: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (node) => node.textContent === text,
  )
  if (!match) throw new Error('Button not found: ' + text)
  return match
}

async function navigate(category: SettingsCategory): Promise<void> {
  await act(async () => button(useAppStore.getState().t('settings.section.' + category)).click())
}

function input(label: string): HTMLInputElement {
  const match = [...container.querySelectorAll<HTMLInputElement>('input')].find((node) => {
    const labelId = node.getAttribute('aria-labelledby')
    return labelId && document.getElementById(labelId)?.textContent === label
  })
  if (!match) throw new Error('Input not found: ' + label)
  return match
}

async function typeValue(target: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(target, value)
    target.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function choose(label: string, option: string): Promise<void> {
  const select = [...container.querySelectorAll<HTMLButtonElement>('[role="combobox"]')].find(
    (node) => node.getAttribute('aria-label') === label,
  )
  expect(select).toBeDefined()
  await act(async () => select!.click())
  const target = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (node) => node.textContent === option,
  )
  expect(target).toBeDefined()
  await act(async () => target!.click())
}

describe('settings categories', () => {
  it('opens general preferences without fetching engine releases or rewriting settings', async () => {
    const before = structuredClone(settings)
    await render()
    expect(container.querySelectorAll('nav button')).toHaveLength(6)
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('General')
    expect(container.querySelector('[role="region"] h2')?.textContent).toBe('General')
    expect(input('Default search result count').value).toBe(String(settings.searchLimit))
    expect(container.textContent).not.toContain('Reset all settings')
    expect(container.textContent).not.toContain('Engine versions by module')
    expect(api.listEngineReleases).not.toHaveBeenCalled()
    expect(api.updateSettings).not.toHaveBeenCalled()
    expect(settings).toEqual(before)
  })

  it('separates all categories and keeps module overrides collapsed inside the engine category', async () => {
    await render()
    for (const category of [
      'general',
      'downloads',
      'engine',
      'account',
      'advanced',
      'about',
    ] as const) {
      await navigate(category)
      expect(container.querySelector('[role="region"] h2')?.textContent).toBe(
        useAppStore.getState().t('settings.section.' + category),
      )
      const sections = [...container.querySelectorAll('section')]
      expect(sections.length).toBeGreaterThan(0)
      for (const section of sections) {
        const heading = section.querySelector('h3')!
        const card = section.querySelector('.card')!
        expect(heading).not.toBeNull()
        expect(card).not.toBeNull()
        expect(section.getAttribute('aria-labelledby')).toBe(heading.id)
        expect(heading.parentElement).toBe(section)
        expect(heading.nextElementSibling).toBe(card)
        expect(card.contains(heading)).toBe(false)
      }
      if (category === 'engine') {
        const summaries = [...container.querySelectorAll('details')]
        expect(summaries).toHaveLength(2)
        expect(summaries.every((node) => !node.open)).toBe(true)
        expect(summaries[0]?.querySelector('summary')?.textContent).toContain(
          'Engine versions by module',
        )
        expect(summaries[0]?.textContent).toContain('Restore module defaults')
      }
      if (category === 'downloads')
        expect(container.textContent).not.toContain('Default search result count')
      if (category === 'advanced') expect(container.textContent).toContain('Reset all settings')
    }
    expect(api.listEngineReleases).toHaveBeenCalledTimes(1)
    expect(api.updateSettings).not.toHaveBeenCalled()
  })

  it('retains the category on returning and supports direct navigation from engine and account actions', async () => {
    await render()
    await navigate('downloads')
    await act(async () => root.render(createElement('div')))
    await render()
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Downloads')
    await act(async () => useUiStore.getState().openSettings('engine'))
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('ipatool engine')
    await act(async () => useUiStore.getState().openSettings('account'))
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Account')
    expect(api.updateSettings).not.toHaveBeenCalled()
  })

  it('saves appearance choices through the original store and keeps the category when the language changes', async () => {
    await render()
    await act(async () => button('Light').click())
    expect(api.updateSettings).toHaveBeenLastCalledWith({ theme: 'light' })
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(button('Light').getAttribute('aria-pressed')).toBe('true')
    await act(async () => button('中文').click())
    expect(api.updateSettings).toHaveBeenLastCalledWith({ locale: 'zh-CN' })
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('通用')
    expect(container.textContent).not.toMatch(/settings\.(group|description)\./)
    expect(settings.moduleEngines.download).toBe('nightly')
  })

  it('reports a rejected save and retains the previous selected value', async () => {
    api.updateSettings.mockRejectedValueOnce(new Error('Disk full'))
    await render()
    await act(async () => button('Light').click())
    expect(settings.theme).toBe('system')
    expect(button('Light').getAttribute('aria-pressed')).toBe('false')
    expect(useUiStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      message: 'Could not save this setting',
      detail: 'Error: Disk full',
    })
  })

  it('keeps queue safety controls with downloads and respects concurrency bounds', async () => {
    await render()
    await navigate('downloads')
    const limit = input('Parallel downloads')
    await typeValue(limit, '999')
    expect(settings.concurrency).toBe(8)
    await typeValue(limit, '-100')
    expect(settings.concurrency).toBe(1)
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Ask before quitting while downloads are running"]',
    )!
    const before = settings.confirmCloseWhileDownloading
    await act(async () => toggle.click())
    expect(api.updateSettings).toHaveBeenLastCalledWith({ confirmCloseWhileDownloading: !before })
    expect(settings.moduleEngines.download).toBe('nightly')
  })

  it('handles directory picker cancellation, errors and a successful selection', async () => {
    api.pickDirectory.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('Picker failed'))
    await render()
    await navigate('downloads')
    await act(async () => button('Browse…').click())
    expect(api.updateSettings).not.toHaveBeenCalled()
    await act(async () => button('Browse…').click())
    expect(useUiStore.getState().toasts.at(-1)?.message).toBe('Error: Picker failed')
    await act(async () => button('Browse…').click())
    expect(api.pickDirectory).toHaveBeenLastCalledWith('Download folder', '/test/Downloads/ipatool')
    expect(api.updateSettings).toHaveBeenLastCalledWith({ downloadDir: '/test/Picked' })
    expect(input('Download folder').value).toBe('/test/Picked')
  })

  it('clears artwork using the existing cache API and displays the result', async () => {
    await render()
    await act(async () => button('Clear artwork cache').click())
    expect(api.clearArtworkCache).toHaveBeenCalledTimes(1)
    expect(useUiStore.getState().toasts.at(-1)?.message).toBe('Removed 3 cached icons')
    expect(api.updateSettings).not.toHaveBeenCalled()
  })

  it('keeps installation guidance visible while releases load and reports loading beside the controls', async () => {
    let finish!: (value: Operation<EngineRelease[]>) => void
    api.listEngineReleases.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    await render()
    await navigate('engine')
    const t = useAppStore.getState().t
    const selector = container.querySelector('[aria-label="Version to install"]')!
    const field = selector.closest('.settings-field')!
    const hint = field.querySelector('.settings-field-label p:last-child')!
    const status = field.querySelector('[role="status"]')!
    expect(hint.textContent).toBe(t('settings.engine.installHelp'))
    expect(status.textContent).toBe(t('settings.engine.releasesLoading'))
    expect(status.closest('.settings-field-control')).not.toBeNull()
    expect(selector.textContent).toBe('2.8.1')

    await act(async () =>
      finish({
        ok: true,
        taskId: 'releases',
        data: [
          { version: '2.8.0', publishedAt: null, prerelease: false, hasAssetForThisPlatform: true },
        ],
      }),
    )
    expect(field.querySelector('.settings-field-label p:last-child')).toBe(hint)
    expect(hint.textContent).toBe(t('settings.engine.installHelp'))
    expect(status.textContent).toBe('')
    expect(selector.textContent).toBe('2.8.1')
    await choose('Version to install', '2.8.0')
    expect(api.updateSettings).toHaveBeenLastCalledWith({ engineVersion: '2.8.0' })
  })

  it.each(['rejection', 'failure'] as const)(
    'allows retrying release-list %s without dropping the selected version',
    async (kind) => {
      if (kind === 'rejection') api.listEngineReleases.mockRejectedValueOnce(new Error('Offline'))
      else
        api.listEngineReleases.mockResolvedValueOnce({
          ok: false,
          error: 'Offline',
          taskId: '',
          hint: null,
          code: null,
          exitCode: null,
        })
      await render()
      await navigate('engine')
      expect(container.textContent).toContain('Could not load releases')
      expect(container.textContent).toContain(
        useAppStore.getState().t('settings.engine.installHelp'),
      )
      expect(container.textContent).not.toContain(
        useAppStore.getState().t('settings.engine.releasesLoading'),
      )
      expect(container.querySelector('[aria-label="Version to install"]')?.textContent).toBe(
        '2.8.1',
      )
      await act(async () => button('Retry').click())
      expect(api.listEngineReleases).toHaveBeenCalledTimes(2)
      expect(container.textContent).not.toContain('Could not load releases')
      await choose('Version to install', '2.8.0')
      expect(api.updateSettings).toHaveBeenLastCalledWith({ engineVersion: '2.8.0' })
    },
  )

  it('offers only supported release assets and retains Nightly in the installer', async () => {
    await render()
    await navigate('engine')
    await act(async () =>
      (container.querySelector('[aria-label="Version to install"]') as HTMLButtonElement).click(),
    )
    const options = [...document.querySelectorAll('[role="option"]')].map(
      (node) => node.textContent,
    )
    expect(options).toContain('Nightly (upstream main, no patches)')
    expect(options).toContain('Nightly Patch (main + patch)')
    expect(options).toContain('Stable Patch (release + patch, recommended)')
    expect(options).toContain('2.8.0')
    expect(options).not.toContain('1.0.0')
  })

  it('prevents duplicate engine installation while the request is pending', async () => {
    let finish!: (value: EngineStatus) => void
    api.installEngine.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    await render()
    await navigate('engine')
    const install = button(useAppStore.getState().t('engine.setup.install'))
    await act(async () => install.click())
    expect(install.disabled).toBe(true)
    await act(async () => install.click())
    expect(api.installEngine).toHaveBeenCalledTimes(1)
    expect(api.installEngine).toHaveBeenCalledWith('2.8.1', false)
    await act(async () => finish(ready))
    expect(install.disabled).toBe(false)
  })

  it('refreshes Nightly instead of accidentally installing stable when a Nightly update is available', async () => {
    settings.defaultEngine = 'nightly'
    useAppStore.setState({
      settings,
      engineUpdate: { hasUpdate: true, latest: '2.8.1-nightly.test' },
    })
    await render()
    await navigate('engine')
    await act(async () => button('Update to 2.8.1-nightly.test').click())
    expect(api.installEngine).toHaveBeenCalledWith('nightly', true)
    expect(api.updateSettings).not.toHaveBeenCalled()
  })

  it('re-enables engine detection after an IPC rejection', async () => {
    api.detectEngine.mockRejectedValueOnce(new Error('Detection failed'))
    await render()
    await navigate('engine')
    await act(async () => button('Re-detect').click())
    expect(button('Re-detect').disabled).toBe(false)
    expect(useUiStore.getState().toasts.at(-1)?.detail).toBe('Error: Detection failed')
    await act(async () => button('Re-detect').click())
    expect(api.detectEngine).toHaveBeenCalledTimes(2)
  })

  it('preserves the module reset action and the default engine', async () => {
    await render()
    await navigate('engine')
    await act(async () => container.querySelector('summary')!.click())
    await act(async () => button('Restore module defaults').click())
    expect(api.updateSettings).toHaveBeenLastCalledWith({
      moduleEngines: { search: '', purchases: '', versions: '', download: '' },
    })
    expect(settings.defaultEngine).toBe('2.8.1')
  })

  it('uses wrapping native credential choices and shows the macOS session note', async () => {
    await render()
    await navigate('account')
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(3)
    const manual = container.querySelector<HTMLInputElement>('input[type="radio"][value="manual"]')!
    await act(async () => manual.click())
    expect(api.updateSettings).toHaveBeenLastCalledWith({ passphraseMode: 'manual' })
    expect(container.querySelector('input[type="password"]')).not.toBeNull()
    expect(container.textContent).toContain('On macOS, ipatool uses your real home directory')
    expect(
      container.querySelector('[aria-label="Isolate each account’s home directory (recommended)"]'),
    ).toBeNull()
    await act(async () => button('Manage accounts').click())
    expect(useUiStore.getState().accountsOpen).toBe(true)
  })

  it('keeps HOME isolation configurable on non-macOS hosts', async () => {
    useAppStore.setState({ appInfo: { ...appInfo, platform: 'linux' } })
    await render()
    await navigate('account')
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!
    await act(async () => toggle.click())
    expect(api.updateSettings).toHaveBeenLastCalledWith({ isolateSessionHome: false })
  })

  it('requires confirmation before resetting and can cancel without touching settings', async () => {
    await render()
    await navigate('advanced')
    const reset = button('Reset all settings')
    await act(async () => reset.click())
    expect(reset.disabled).toBe(true)
    expect(useUiStore.getState().confirm?.danger).toBe(true)
    expect(api.resetSettings).not.toHaveBeenCalled()
    await act(async () => useUiStore.getState().resolveConfirm(false))
    expect(api.resetSettings).not.toHaveBeenCalled()
    expect(reset.disabled).toBe(false)
    await act(async () => reset.click())
    await act(async () => useUiStore.getState().resolveConfirm(true))
    expect(api.resetSettings).toHaveBeenCalledTimes(1)
    expect(reset.disabled).toBe(false)
  })

  it('keeps legacy deletion separate and disabled for a versioned default', async () => {
    await render()
    await navigate('advanced')
    expect(button('Remove managed copy').disabled).toBe(true)
    expect(api.uninstallEngine).not.toHaveBeenCalled()
    await act(async () => button('Open data folder').click())
    expect(api.openPath).toHaveBeenCalledWith(appInfo.paths.userData)
  })

  it('preserves app update checks and collapses runtime diagnostics', async () => {
    await render()
    await navigate('about')
    expect(container.querySelector('details')?.open).toBe(false)
    expect(container.textContent).toContain('0.3.3')
    await act(async () => button('Check for updates').click())
    expect(api.checkAppUpdate).toHaveBeenCalledTimes(1)
    expect(button('Check for updates').disabled).toBe(false)
    expect(useUiStore.getState().toasts.at(-1)?.message).toBe(
      useAppStore.getState().t('settings.about.updateLatest'),
    )
  })
})
