// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountsSnapshot, AccountView } from '@shared/types'
import { AccountManager } from '@renderer/components/AccountManager'
import { ConfirmDialog } from '@renderer/components/ConfirmDialog'
import { createTranslator } from '@renderer/i18n'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'

const profile = (id: string, active: boolean): AccountView => ({
  id, active, name: active ? 'Keep' : 'Remove me', remark: '', email: '', signedIn: false,
  credentialStore: 'file', stateDir: '/synthetic/' + id, createdAt: 1, lastUsedAt: 1, conflict: null
})
const snapshot: AccountsSnapshot = {
  accounts: [profile('akeep123', true), profile('aremove123', false)], activeId: 'akeep123',
  credentialSlot: 'file', slotBridge: 'not-needed', slotDetail: '', legacy: null
}
const removed: AccountsSnapshot = { ...snapshot, accounts: snapshot.accounts.slice(0, 1) }
let root: Root
let container: HTMLDivElement
let remove: ReturnType<typeof vi.fn>

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  remove = vi.fn(async () => ({ ok: true, data: { snapshot: removed, removedDir: true } }))
  Object.defineProperty(window, 'api', { configurable: true, value: {
    removeAccount: remove, getAccounts: async () => snapshot, setChromeDimmed: () => {}
  } })
  useAppStore.setState({ accounts: snapshot, account: null, accountChecked: false,
    locale: 'zh-CN', t: createTranslator('zh-CN') })
  useUiStore.setState({ accountsOpen: true, confirm: null, toasts: [] })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  for (const toast of useUiStore.getState().toasts) useUiStore.getState().dismissToast(toast.id)
  container.remove()
})

async function openConfirmation(): Promise<void> {
  await act(async () => {
    root.render(createElement(Fragment, null, createElement(AccountManager), createElement(ConfirmDialog)))
  })
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].findLast(
    (node) => node.textContent === '移除' && !node.disabled
  )
  if (!button) throw new Error('Missing remove button')
  await act(async () => button.click())
}

describe('account removal feedback', () => {
  it('explains cancellation and file preservation, and respects cancelling confirmation', async () => {
    await openConfirmation()
    expect(useUiStore.getState().confirm?.body).toContain('取消「Remove me」的未完成下载')
    expect(useUiStore.getState().confirm?.body).toContain('已下载的文件和下载中的临时文件会保留')
    await act(async () => useUiStore.getState().resolveConfirm(false))
    expect(remove).not.toHaveBeenCalled()
    expect(useAppStore.getState().accounts).toEqual(snapshot)
  })

  it('removes the confirmed account and updates the account list', async () => {
    await openConfirmation()
    await act(async () => useUiStore.getState().resolveConfirm(true))
    expect(remove).toHaveBeenCalledExactlyOnceWith('aremove123')
    expect(useAppStore.getState().accounts).toEqual(removed)
    expect(useAppStore.getState().accountChecked).toBe(true)
    expect(useUiStore.getState().toasts.at(-1)).toMatchObject({ kind: 'success', message: '账户已移除' })
  })

  it('allows removing the active, final encrypted session and returns to an empty account list', async () => {
    const only = {
      ...profile('aonly123', true), name: 'Only account', email: 'only@example.invalid',
      signedIn: true, credentialStorage: 'encrypted-file' as const,
    }
    const single = { ...snapshot, accounts: [only], activeId: only.id }
    const empty = { ...snapshot, accounts: [], activeId: 'afresh123' }
    window.api.getAccounts = async () => single
    remove.mockResolvedValueOnce({ ok: true, data: { snapshot: empty, removedDir: true } })
    useAppStore.setState({ accounts: single, account: { name: only.name, email: only.email },
      pendingAddRestoreId: only.id })
    await openConfirmation()
    expect(useUiStore.getState().confirm?.body).toContain('可以登录任意 Apple ID')
    await act(async () => useUiStore.getState().resolveConfirm(true))
    expect(remove).toHaveBeenCalledExactlyOnceWith(only.id)
    expect(useAppStore.getState().account).toBeNull()
    expect(useAppStore.getState().pendingAddRestoreId).toBeNull()
    expect(document.querySelector('[role=dialog]')?.textContent).toContain('还没有账户')
    expect([...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === '添加账户',
    )?.disabled).toBe(false)
  })

  it.each([
    ['profile-busy', '账户已保留，请稍候再试。'],
    ['disk', '无法删除此账户的会话目录，账户已保留。']
  ])('translates a %s failure and keeps the account list', async (code, detail) => {
    remove.mockResolvedValueOnce({ ok: false, code, error: 'internal diagnostic' })
    expect(await useAppStore.getState().removeAccount('aremove123')).toBe(false)
    expect(useAppStore.getState().accounts).toEqual(snapshot)
    expect(useUiStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error', message: '未能移除账户' })
    expect(useUiStore.getState().toasts.at(-1)?.detail).toContain(detail)
  })

  it('handles a failed IPC connection with a readable failure title', async () => {
    remove.mockRejectedValueOnce(new Error('IPC disconnected'))
    expect(await useAppStore.getState().removeAccount('aremove123')).toBe(false)
    expect(useUiStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error', message: '未能移除账户', detail: 'IPC disconnected'
    })
    expect(useAppStore.getState().accounts).toEqual(snapshot)
  })
})
