// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '@shared/types'
import { SettingsView } from '@renderer/pages/SettingsView'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'

let root: Root
let container: HTMLDivElement
let settings: Settings
let saved: string[]

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  settings = {
    ...useAppStore.getState().settings,
    passphraseMode: 'manual',
    keychainPassphrase: '',
    accounts: [],
    activeAccountId: '',
  }
  saved = []
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      listEngineReleases: async () => ({ ok: true, data: [] }),
      getEngineSelections: async () => ({}),
      on: () => () => {},
      updateSettings: async (patch: Partial<Settings>) => {
        if (patch.keychainPassphrase !== undefined) saved.push(patch.keychainPassphrase)
        settings = { ...settings, ...patch }
        return { ...settings, keychainPassphrase: settings.keychainPassphrase ? '********' : '' }
      },
    },
  })
  useAppStore.setState({ settings })
  useUiStore.setState({ settingsCategory: 'general' })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
})

async function renderCategory(category: 'account' | 'engine'): Promise<void> {
  await act(async () => {
    root.render(createElement(SettingsView))
  })
  const button = [...container.querySelectorAll<HTMLButtonElement>('nav button')].find(
    (node) => node.textContent === useAppStore.getState().t('settings.section.' + category),
  )
  if (!button) throw new Error('Settings category is missing: ' + category)
  await act(async () => button.click())
}

async function renderInput(): Promise<HTMLInputElement> {
  await renderCategory('account')
  const input = container.querySelector<HTMLInputElement>('input[type="password"]')
  if (!input) throw new Error('Manual passphrase input is missing')
  return input
}

async function typeValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    // Use the browser setter rather than React's value tracker, just as typing does.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('manual keyring passphrase editing', () => {
  it('switches only the current account and replaces unrelated passphrase controls with encryption guidance', async () => {
    const profile = {
      id: 'a1234567',
      name: 'Example',
      remark: '',
      email: 'me@example.com',
      dsid: '',
      credentialStore: 'os' as const,
      passphrase: '',
      createdAt: 1,
      lastUsedAt: 1,
    }
    settings = { ...settings, accounts: [profile], activeAccountId: profile.id }
    const snapshot = {
      accounts: [],
      activeId: profile.id,
      credentialSlot: 'file' as const,
      slotBridge: 'not-needed' as const,
      slotDetail: '',
      legacy: null,
    }
    useAppStore.setState({ settings, accounts: snapshot })
    const switchStorage = vi.fn(async () => {
      settings = {
        ...settings,
        accounts: [{ ...profile, email: '', credentialStorage: 'encrypted-file' }],
      }
      return snapshot
    })
    Object.assign(window.api, {
      setAccountCredentialStorage: switchStorage,
      getSettings: async () => settings,
    })
    await renderCategory('account')
    const select = container.querySelector<HTMLSelectElement>('select')!
    expect(select.value).toBe('system')
    await act(async () => {
      select.value = 'encrypted-file'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const engineSelect = container.querySelectorAll<HTMLSelectElement>('select')[1]!
    await act(async () => {
      engineSelect.value = 'current'
      engineSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === useAppStore.getState().t('encryption.enable'))!
        .click(),
    )
    expect(switchStorage).toHaveBeenCalledExactlyOnceWith(profile.id, 'encrypted-file')
    expect(container.querySelector('input[type=password]')).toBeNull()
    expect(container.textContent).toContain(
      useAppStore.getState().t('settings.account.storageEncryptedNote'),
    )
    expect(select.value).toBe('encrypted-file')
    expect(select.disabled).toBe(false)
  })

  it('keeps the original selection when an incompatible engine rejects the switch', async () => {
    const id = 'a1234567'
    settings = {
      ...settings,
      accounts: [
        {
          id,
          name: 'Example',
          remark: '',
          email: '',
          dsid: '',
          credentialStore: 'unknown',
          passphrase: '',
          createdAt: 1,
          lastUsedAt: 1,
        },
      ],
      activeAccountId: id,
    }
    useAppStore.setState({
      settings,
      accounts: { ...useAppStore.getState().accounts, activeId: id },
    })
    Object.assign(window.api, {
      setAccountCredentialStorage: vi.fn(async () => {
        throw new Error('compatible Nightly required')
      }),
    })
    await renderCategory('account')
    const select = container.querySelector<HTMLSelectElement>('select')!
    await act(async () => {
      select.value = 'encrypted-file'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const engineSelect = container.querySelectorAll<HTMLSelectElement>('select')[1]!
    await act(async () => {
      engineSelect.value = 'current'
      engineSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === useAppStore.getState().t('encryption.enable'))!
        .click(),
    )
    expect(select.value).toBe('system')
    expect(container.querySelector('[role=alert]')).not.toBeNull()
    await act(async () =>
      (
        container.querySelector(
          '[aria-label="Enable independent encryption"] footer button',
        ) as HTMLButtonElement
      ).click(),
    )
    expect(select.disabled).toBe(false)
    expect(container.querySelector('input[type=password]')).not.toBeNull()
  })
  it('keeps module selection inside the engine section and preserves long engine details', async () => {
    const version = '2.8.1-nightly.20261128.2.1+3b02b4c55576'
    const enginePath = '/Application Support/IPATool GUI/engines/nightly/' + version + '/ipatool'
    useAppStore.setState({
      engine: {
        state: 'ready',
        version,
        path: enginePath,
        source: 'managed',
        message: null,
        code: null,
        download: null,
      },
    })
    await renderCategory('engine')
    const section = container.querySelector('section')!
    expect(section.querySelector('h3')?.textContent).toBe(
      useAppStore.getState().t('settings.group.engineManagement'),
    )
    const disclosure = section.querySelector('details')!
    expect(disclosure.open).toBe(false)
    expect(disclosure.querySelector('summary')?.textContent).toContain(
      useAppStore.getState().t('settings.routing.title'),
    )
    expect(
      [...section.querySelectorAll('[title]')].find(
        (node) => node.getAttribute('title') === enginePath,
      )?.textContent,
    ).toContain(enginePath)
    expect(section.textContent).toContain(version)
    expect(
      [...section.querySelectorAll('button')].some((node) =>
        node.textContent?.includes(useAppStore.getState().t('settings.engine.redetect')),
      ),
    ).toBe(true)
  })

  it('honours an explicit stable installer choice while the default engine is nightly', async () => {
    const installed: string[] = []
    settings = { ...settings, defaultEngine: 'nightly', engineVersion: '2.8.0' }
    useAppStore.setState({ settings, engineUpdate: null })
    Object.assign(window.api, {
      installEngine: async (version: string) => {
        installed.push(version)
        return {
          state: 'ready',
          path: '/engines/stable/2.8.0/ipatool',
          version,
          source: 'managed',
          message: null,
          code: null,
          download: null,
        }
      },
      checkEngineUpdate: async () => ({
        current: '2.8.0',
        latest: null,
        hasUpdate: false,
        error: null,
      }),
    })
    await renderCategory('engine')
    const label = useAppStore.getState().t('engine.setup.install')
    const button = [...container.querySelectorAll('button')].find((node) =>
      node.textContent?.includes(label),
    )
    expect(button).toBeDefined()
    await act(async () => button!.click())
    expect(installed).toEqual(['2.8.0'])
  })

  it('keeps all typed characters after each save returns a masked snapshot', async () => {
    const input = await renderInput()
    for (const character of 'abc') {
      await typeValue(input, input.value + character)
    }
    expect(input.value).toBe('abc')
    expect(saved).toEqual(['a', 'ab', 'abc'])
    expect(settings.keychainPassphrase).toBe('abc')
    expect(useAppStore.getState().settings.keychainPassphrase).toBe('********')
  })

  it('shows a saved secret as a placeholder and allows explicitly clearing it', async () => {
    settings.keychainPassphrase = 'existing-secret'
    useAppStore.setState({ settings: { ...settings, keychainPassphrase: '********' } })
    const input = await renderInput()
    expect(input.value).toBe('')
    expect(input.placeholder).toBe('********')
    expect(saved).toEqual([])
    await typeValue(input, 'replacement')
    await typeValue(input, '')
    expect(settings.keychainPassphrase).toBe('')
    expect(input.value).toBe('')
  })
})
