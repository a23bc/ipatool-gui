// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Settings } from '@shared/types'
import { SettingsView } from '@renderer/pages/SettingsView'
import { useAppStore } from '@renderer/store/app'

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
  }
  saved = []
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      listEngineReleases: async () => ({ ok: true, data: [] }),
      updateSettings: async (patch: Partial<Settings>) => {
        if (patch.keychainPassphrase !== undefined) saved.push(patch.keychainPassphrase)
        settings = { ...settings, ...patch }
        return { ...settings, keychainPassphrase: settings.keychainPassphrase ? '********' : '' }
      },
    },
  })
  useAppStore.setState({ settings })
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

async function renderInput(): Promise<HTMLInputElement> {
  await act(async () => {
    root.render(createElement(SettingsView))
  })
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
