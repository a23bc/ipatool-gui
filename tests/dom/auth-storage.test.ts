// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AccountProfile,
  AccountsSnapshot,
  AppInfoPayload,
  CredentialStorageMode,
  Settings,
} from '@shared/types'
import { AuthModal } from '@renderer/pages/AuthModal'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import { createTranslator } from '@renderer/i18n'

const id = 'asynthetic123'
let root: Root
let container: HTMLDivElement
let settings: Settings
let snapshot: AccountsSnapshot
let switchStorage: ReturnType<typeof vi.fn>
let login: ReturnType<typeof vi.fn>

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const profile: AccountProfile = {
    id,
    name: 'Synthetic',
    remark: '',
    email: '',
    dsid: '',
    credentialStore: 'os',
    credentialStorage: 'system',
    passphrase: '',
    createdAt: 1,
    lastUsedAt: 1,
  }
  settings = {
    ...useAppStore.getState().settings,
    accounts: [profile],
    activeAccountId: id,
    emailHistory: [],
  }
  snapshot = {
    accounts: [],
    activeId: id,
    credentialSlot: 'os',
    slotBridge: 'available',
    slotDetail: '',
    legacy: null,
  }
  switchStorage = vi.fn(async (_id: string, mode: CredentialStorageMode) => {
    settings = { ...settings, accounts: [{ ...profile, credentialStorage: mode }] }
    return snapshot
  })
  login = vi.fn(async () => ({ status: 'needs-2fa', message: '', account: null }))
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      setAccountCredentialStorage: switchStorage,
      getSettings: async () => settings,
      updateSettings: async (patch: Partial<Settings>) => { settings = { ...settings, ...patch }; return settings },
      login,
      setChromeDimmed: () => {},
    },
  })
  const appInfo: AppInfoPayload = {
    appVersion: '0.3.3',
    electronVersion: '',
    chromeVersion: '',
    nodeVersion: '',
    platform: 'darwin',
    arch: 'x64',
    locale: 'zh-CN',
    isDev: false,
    paths: {
      userData: '/synthetic',
      downloads: '/synthetic/downloads',
      documents: '/synthetic/documents',
    },
  }
  useAppStore.setState({
    settings,
    accounts: snapshot,
    account: null,
    accountChecked: true,
    appInfo,
    locale: 'zh-CN',
    t: createTranslator('zh-CN'),
  })
  useUiStore.setState({ authOpen: true, confirm: null, toasts: [] })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  for (const toast of useUiStore.getState().toasts) useUiStore.getState().dismissToast(toast.id)
  container.remove()
})

async function render(): Promise<HTMLSelectElement> {
  await act(async () => root.render(createElement(AuthModal)))
  return document.querySelector<HTMLSelectElement>('select[aria-label="此账户的凭据存储"]')!
}

async function type(selector: string, value: string): Promise<void> {
  const input = document.querySelector<HTMLInputElement>(selector)!
  if (!input) throw new Error('Missing login input: ' + selector)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function change(select: HTMLSelectElement): Promise<void> {
  await act(async () => {
    select.value = 'encrypted-file'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function confirmEncryption(choice = 'current'): Promise<void> {
  const select = document.querySelector<HTMLSelectElement>(
    'select[aria-label="用于独立加密的引擎"]',
  )!
  await act(async () => {
    select.value = choice
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const title = useAppStore
    .getState()
    .t(choice === 'current' ? 'encryption.enable' : 'encryption.download')
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === title,
  )!
  await act(async () => button.click())
}

describe('credential storage before login', () => {
  it('explains same-mode reuse and adopts the returned active profile after signing in', async () => {
    const existing = {
      id: 'aexisting123', name: 'Existing', email: 'me@example.invalid', remark: '', signedIn: true, active: false,
      credentialStorage: 'encrypted-file' as const, credentialStore: 'file' as const, stateDir: '/synthetic/existing',
      createdAt: 1, lastUsedAt: 1, conflict: null,
    }
    snapshot = { ...snapshot, accounts: [existing] }
    settings = { ...settings, accounts: [{ ...settings.accounts[0]!, credentialStorage: 'encrypted-file' }] }
    useAppStore.setState({ accounts: snapshot, settings, pendingAddRestoreId: existing.id })
    await render()
    await type('input[role=combobox]', 'ME@EXAMPLE.INVALID')
    await type('input[type=password]', 'SYNTHETIC-PASSWORD')
    expect(document.querySelector('[role=status]')?.textContent).toContain('不会重复添加')
    const reused = { ...snapshot, accounts: [{ ...existing, active: true }], activeId: existing.id }
    login.mockResolvedValueOnce({ status: 'ok', account: { name: existing.name, email: existing.email },
      message: '', taskId: 't', snapshot: reused })
    await act(async () => document.querySelector('form')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    ))
    expect(useAppStore.getState().accounts).toEqual(reused)
    expect(useAppStore.getState().account).toEqual({ name: existing.name, email: existing.email })
    expect(useAppStore.getState().pendingAddRestoreId).toBeNull()
    expect(useUiStore.getState().authOpen).toBe(false)
  })

  it('does not offer to reuse an Apple ID stored under a different credential mode', async () => {
    snapshot = { ...snapshot, accounts: [{
      id: 'aexisting123', name: 'Existing', email: 'me@example.invalid', remark: '', signedIn: true, active: false,
      credentialStorage: 'encrypted-file', credentialStore: 'file', stateDir: '/synthetic/existing',
      createdAt: 1, lastUsedAt: 1, conflict: null,
    }] }
    useAppStore.setState({ accounts: snapshot })
    await render()
    await type('input[role=combobox]', 'me@example.invalid')
    expect(document.querySelector('[role=status]')).toBeNull()
  })

  it('shows the actual system mode and the macOS password warning before the first login', async () => {
    const select = await render()
    expect(select.value).toBe('system')
    expect(document.body.textContent).toContain('当前使用 macOS 钥匙串')
    expect(login).not.toHaveBeenCalled()
    expect(switchStorage).not.toHaveBeenCalled()
  })

  it('switches the current account before login and keeps typed credentials through 2FA', async () => {
    const select = await render()
    await type('input[role=combobox]', 'synthetic@example.invalid')
    await type('input[type=password]', 'SYNTHETIC-PASSWORD')
    await change(select)
    await confirmEncryption()
    expect(switchStorage).toHaveBeenCalledExactlyOnceWith(id, 'encrypted-file')
    expect(select.value).toBe('encrypted-file')
    expect(document.body.textContent).toContain('新增账户沿用此选择')
    expect(document.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe(
      'SYNTHETIC-PASSWORD',
    )
    await act(async () =>
      document
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    )
    expect(login).toHaveBeenCalledExactlyOnceWith(
      'synthetic@example.invalid',
      'SYNTHETIC-PASSWORD',
      undefined,
      id,
    )
    expect(document.querySelector('input[autocomplete=one-time-code]')).not.toBeNull()
    expect(document.querySelector('select')).toBeNull()
  })

  it('blocks login while the mode change is pending', async () => {
    let finish!: (snapshot: AccountsSnapshot) => void
    switchStorage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const select = await render()
    await type('input[role=combobox]', 'synthetic@example.invalid')
    await type('input[type=password]', 'SYNTHETIC-PASSWORD')
    await change(select)
    await confirmEncryption()
    expect(select.disabled).toBe(true)
    expect(document.body.textContent).toContain('正在切换存储方式')
    await act(async () =>
      document
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    )
    expect(login).not.toHaveBeenCalled()
    await act(async () => finish(snapshot))
    expect(select.disabled).toBe(false)
  })

  it('keeps system mode when an incompatible engine rejects the switch', async () => {
    switchStorage.mockRejectedValueOnce(new Error('compatible engine required'))
    const select = await render()
    await change(select)
    await confirmEncryption()
    expect(select.value).toBe('system')
    expect(document.querySelector('[role=alert]')?.textContent).toContain(
      'compatible engine required',
    )
    const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role=dialog]')]
      .at(-1)!
      .querySelector('footer button') as HTMLButtonElement
    await act(async () => cancel.click())
    expect(select.disabled).toBe(false)
    expect(useUiStore.getState().toasts.at(-1)?.detail).toContain('compatible engine required')
    expect(login).not.toHaveBeenCalled()
  })
  it('discloses tradeoffs before downloading and cancel leaves original storage intact', async () => {
    const select = await render()
    await change(select)
    expect(switchStorage).not.toHaveBeenCalled()
    expect(select.value).toBe('system')
    expect(document.body.textContent).toContain('Apple 密码')
    expect(document.body.textContent).toContain('丢失密钥')
    expect(document.body.textContent).toContain('影响所有账户')
    const dialog = document.querySelector('[aria-label="启用独立加密存储"]')!
    await act(async () => (dialog.querySelector('footer button') as HTMLButtonElement).click())
    expect(switchStorage).not.toHaveBeenCalled()
    expect(select.value).toBe('system')
  })

  it.each(['stable-patch', 'nightly-patch'])(
    'explicitly passes the chosen %s channel on confirmation',
    async (choice) => {
      const select = await render()
      await change(select)
      expect(
        document.querySelector<HTMLSelectElement>('select[aria-label="用于独立加密的引擎"]')?.value,
      ).toBe('stable-patch')
      await confirmEncryption(choice)
      expect(switchStorage).toHaveBeenCalledExactlyOnceWith(id, 'encrypted-file', choice)
      expect(select.value).toBe('encrypted-file')
    },
  )
})
