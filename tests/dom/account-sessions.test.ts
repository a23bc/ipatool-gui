// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { AccountsSnapshot, AccountView } from '@shared/types'
import { AccountManager } from '@renderer/components/AccountManager'
import { AccountSwitcher } from '@renderer/components/AccountSwitcher'
import { createTranslator } from '@renderer/i18n'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'

let root: Root
let container: HTMLDivElement
const profile = (id: string, encrypted: boolean): AccountView => ({
  id, active: encrypted, name: 'Current Name', remark: encrypted ? 'new session' : 'old session',
  email: 'same@example.invalid', signedIn: true, credentialStorage: encrypted ? 'encrypted-file' : 'system',
  credentialStore: encrypted ? 'file' : 'os', stateDir: '/synthetic/' + id,
  createdAt: 1, lastUsedAt: 1, conflict: null
})
const snapshot: AccountsSnapshot = {
  accounts: [profile('aencrypted123', true), profile('asystem123', false)], activeId: 'aencrypted123',
  credentialSlot: 'os', slotBridge: 'available', slotDetail: '', legacy: null
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(window, 'api', { configurable: true, value: {
    getAccounts: async () => snapshot, setChromeDimmed: () => {}
  } })
  useAppStore.setState({ accounts: snapshot, account: { name: 'Current Name', email: 'same@example.invalid' },
    locale: 'zh-CN', t: createTranslator('zh-CN') })
  useUiStore.setState({ accountsOpen: false, toasts: [] })
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

it('distinguishes retained sessions for the same Apple ID by storage mode and user note', async () => {
  await act(async () => root.render(createElement(Fragment, null, createElement(AccountSwitcher), createElement(AccountManager))))
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-haspopup=menu]')!.click())
  const menu = document.querySelector('[role=menu]')!
  expect(menu.textContent).toContain('独立加密 · new session')
  expect(menu.textContent).toContain('共享钥匙串 · old session')
  const manage = [...menu.querySelectorAll('button')].find((b) => b.textContent === '管理账户')!
  await act(async () => manage.click())
  const dialog = document.querySelector('[role=dialog]')!
  expect(dialog.textContent).toContain('同一 Apple ID 的多份本地会话')
  expect(dialog.textContent).toContain('独立加密会话使用各自的加密文件')
  expect(dialog.textContent).toContain('独立加密')
  expect(dialog.textContent).toContain('共享钥匙串')
  expect(useAppStore.getState().accounts.accounts).toHaveLength(2)
})
