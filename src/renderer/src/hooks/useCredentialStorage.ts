import { createElement, useEffect, useState } from 'react'
import type { PatchedChannel } from '@shared/engine'
import type { CredentialStorageMode, EngineStatus } from '@shared/types'
import { EncryptionSetup } from '@renderer/components/EncryptionSetup'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'

/** Keep the login form and account settings on the same storage-switch path. */
export function useCredentialStorage() {
  const accounts = useAppStore((state) => state.accounts)
  const settings = useAppStore((state) => state.settings)
  const t = useAppStore((state) => state.t)
  const [busy, setBusy] = useState(false)
  const [setupAccountId, setSetupAccountId] = useState('')
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<EngineStatus | null>(null)
  useEffect(() => {
    if (!setupAccountId || !window.api.on) return
    return window.api.on('engine:selection-status', ({ status }) => setProgress(status))
  }, [setupAccountId])
  const mode =
    settings.accounts.find((profile) => profile.id === accounts.activeId)?.credentialStorage ??
    accounts.accounts.find((profile) => profile.id === accounts.activeId)?.credentialStorage ??
    'system'

  const apply = async (
    id: string,
    next: CredentialStorageMode,
    channel?: PatchedChannel,
  ): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const snapshot = channel
        ? await window.api.setAccountCredentialStorage(id, next, channel)
        : await window.api.setAccountCredentialStorage(id, next)
      const nextSettings = await window.api.getSettings()
      const active = snapshot.accounts.find(
        (entry) => entry.id === snapshot.activeId && entry.signedIn,
      )
      useAppStore.setState({
        accounts: snapshot,
        settings: nextSettings,
        account: active ? { name: active.name, email: active.email } : null,
        accountChecked: true,
      })
      setSetupAccountId('')
      useUiStore
        .getState()
        .toast({ kind: 'success', message: t('settings.account.storageChanged') })
    } catch (error) {
      setError(String(error))
      useUiStore.getState().toast({
        kind: 'error',
        message: t('settings.saveFailed'),
        detail: String(error),
      })
    } finally {
      setBusy(false)
    }
  }

  const change = async (next: CredentialStorageMode): Promise<void> => {
    if (busy || setupAccountId || !accounts.activeId || next === mode) return
    if (next === 'encrypted-file') {
      setError('')
      setProgress(null)
      setSetupAccountId(accounts.activeId)
    } else await apply(accounts.activeId, next)
  }

  const dialog = createElement(EncryptionSetup, {
    key: setupAccountId,
    open: !!setupAccountId,
    busy,
    error,
    progress,
    onClose: () => setSetupAccountId(''),
    onConfirm: (channel?: PatchedChannel) => {
      void apply(setupAccountId, 'encrypted-file', channel)
    },
  })
  return { mode, busy: busy || !!setupAccountId, change, dialog, accountId: accounts.activeId }
}
