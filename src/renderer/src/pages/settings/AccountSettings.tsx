import { useState, type ReactNode } from 'react'
import type { CredentialStorageMode, PassphraseMode } from '@shared/types'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import { useCredentialStorage } from '@renderer/hooks/useCredentialStorage'
import { Icon } from '@renderer/components/Icon'
import {
  Field,
  RadioChoice,
  Section,
  TextInput,
  Toggle,
} from '@renderer/components/SettingsControls'
import { useSettingsSave } from './useSettingsSave'

export function AccountSettings(): ReactNode {
  const t = useAppStore((state) => state.t)
  const settings = useAppStore((state) => state.settings)
  const update = useSettingsSave()
  const appInfo = useAppStore((state) => state.appInfo)
  const account = useAppStore((state) => state.account)
  const accounts = useAppStore((state) => state.accounts)
  const revokeAccount = useAppStore((state) => state.revokeAccount)
  const toast = useUiStore((state) => state.toast)
  const setAuthOpen = useUiStore((state) => state.setAuthOpen)
  const setAccountsOpen = useUiStore((state) => state.setAccountsOpen)
  // Save replies mask the secret; preserve the characters being typed locally.
  const [passphraseDraft, setPassphraseDraft] = useState('')
  const {
    mode: storageMode,
    busy: storageBusy,
    change: changeStorage,
    dialog,
  } = useCredentialStorage()

  return (
    <>
      <Section title={t('settings.section.account')}>
        <Field label={t('accounts.title')} hint={t('settings.accounts.help')} stacked>
          <div className="flex flex-wrap items-center gap-2">
            <span className="mono text-[11.5px] dim">
              {account ? account.email : t('auth.signedOut')}
              {accounts.accounts.length > 1
                ? ` · ${t('accounts.count', { n: accounts.accounts.length })}`
                : ''}
            </span>
            <button type="button" className="btn h-[28px]" onClick={() => setAccountsOpen(true)}>
              <Icon name="user" size={13} />
              {t('accounts.manage')}
            </button>
            {account ? (
              <button
                type="button"
                className="btn btn-danger h-[28px]"
                onClick={() =>
                  void revokeAccount(accounts.activeId).catch((error: unknown) =>
                    toast({ kind: 'error', message: String(error) }),
                  )
                }
              >
                {t('auth.signOut')}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary h-[28px]"
                onClick={() => setAuthOpen(true)}
              >
                <Icon name="user" size={13} />
                {t('auth.signIn')}
              </button>
            )}
          </div>
        </Field>
      </Section>
      <Section title={t('settings.group.credentials')}>
        <Field
          label={t('settings.account.storage')}
          hint={t('settings.account.storageHelp')}
          stacked
        >
          <select
            className="input w-full"
            aria-label={t('settings.account.storage')}
            value={storageMode}
            disabled={storageBusy || !accounts.activeId}
            onChange={(event) => void changeStorage(event.target.value as CredentialStorageMode)}
          >
            <option value="system">{t('settings.account.storage.system')}</option>
            <option value="encrypted-file">{t('settings.account.storage.encrypted-file')}</option>
          </select>
        </Field>
        {storageMode === 'encrypted-file' ? (
          <p className="settings-note">{t('settings.account.storageEncryptedNote')}</p>
        ) : (
          <>
            <Field
              label={t('settings.account.passphrase')}
              hint={t('settings.account.passphraseHelp')}
              stacked
            >
              <RadioChoice<PassphraseMode>
                value={settings.passphraseMode}
                onChange={(value) => void update({ passphraseMode: value })}
                options={[
                  { value: 'auto', label: t('settings.account.passphraseMode.auto') },
                  { value: 'manual', label: t('settings.account.passphraseMode.manual') },
                  { value: 'none', label: t('settings.account.passphraseMode.none') },
                ]}
              />
            </Field>

            {settings.passphraseMode === 'manual' ? (
              <Field
                label={t('settings.account.passphraseValue')}
                hint={t('settings.account.passphraseWarning')}
                stacked
              >
                <TextInput
                  value={passphraseDraft}
                  placeholder={settings.keychainPassphrase === '********' ? '********' : ''}
                  onChange={(value) => {
                    setPassphraseDraft(value)
                    void update({ keychainPassphrase: value })
                  }}
                  type="password"
                  mono
                  className="w-full"
                />
              </Field>
            ) : null}

            {appInfo?.platform === 'darwin' ? (
              <p className="settings-note">{t('settings.account.macHomeNote')}</p>
            ) : (
              <Toggle
                checked={settings.isolateSessionHome}
                onChange={(value) => void update({ isolateSessionHome: value })}
                label={t('settings.account.isolateHome')}
                hint={t('settings.account.isolateHomeHelp')}
              />
            )}
          </>
        )}
      </Section>
      {dialog}
    </>
  )
}
