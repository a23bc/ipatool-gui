import { useState, type ReactNode } from 'react'
import { useUiStore } from '@renderer/store/ui'
import { useAppStore } from '@renderer/store/app'
import { Icon, Spinner } from '@renderer/components/Icon'
import { Field, Section, SettingsDisclosure, Toggle } from '@renderer/components/SettingsControls'
import { AppUpdatePanel } from '@renderer/components/AppUpdatePanel'
import { useSettingsSave } from './useSettingsSave'

export function AboutSettings(): ReactNode {
  const t = useAppStore((state) => state.t)
  const settings = useAppStore((state) => state.settings)
  const update = useSettingsSave()
  const appInfo = useAppStore((state) => state.appInfo)
  const appUpdate = useAppStore((state) => state.appUpdate)
  const checkForUpdate = useAppStore((state) => state.checkForUpdate)
  const toast = useUiStore((state) => state.toast)
  const [checkingUpdate, setCheckingUpdate] = useState(false)

  return (
    <Section title="IPATool GUI">
      <Field label={t('settings.about.version')}>
        <div className="flex items-center gap-2">
          <span className="mono text-[11.5px] dim">{appInfo ? `v${appInfo.appVersion}` : '—'}</span>
          <button
            type="button"
            className="btn h-[26px]"
            onClick={() => {
              setCheckingUpdate(true)
              void checkForUpdate().finally(() => setCheckingUpdate(false))
            }}
            disabled={checkingUpdate}
          >
            {checkingUpdate ? <Spinner size={12} /> : <Icon name="refresh" size={12} />}
            {t('settings.about.checkUpdate')}
          </button>
          {appUpdate?.hasUpdate ? (
            <span className="badge badge-success">{appUpdate.latest}</span>
          ) : null}
        </div>
      </Field>

      <AppUpdatePanel />

      <Toggle
        checked={settings.autoCheckUpdates}
        onChange={(value) => void update({ autoCheckUpdates: value })}
        label={t('settings.about.autoCheck')}
        hint={t('settings.about.autoCheckHelp')}
      />

      {appInfo ? (
        <SettingsDisclosure title={t('settings.about.platform')}>
          <dl className="mono grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px] dim">
            <dt className="faint">Electron</dt>
            <dd>{appInfo.electronVersion}</dd>
            <dt className="faint">Chromium</dt>
            <dd>{appInfo.chromeVersion}</dd>
            <dt className="faint">Node</dt>
            <dd>{appInfo.nodeVersion}</dd>
            <dt className="faint">{t('settings.about.platform')}</dt>
            <dd>
              {appInfo.platform}/{appInfo.arch}
            </dd>
          </dl>
        </SettingsDisclosure>
      ) : null}

      <Field label={t('settings.about.upstream')}>
        <button
          type="button"
          className="btn btn-ghost h-[26px]"
          onClick={() =>
            void window.api
              .openExternal('https://github.com/majd/ipatool')
              .catch((error: unknown) => toast({ kind: 'error', message: String(error) }))
          }
        >
          <Icon name="external" size={13} />
          majd/ipatool
        </button>
      </Field>

      <div className="flex flex-col gap-2 px-4 py-3 text-[11.5px] leading-relaxed faint">
        <p>{t('settings.about.license')}</p>
        <p>{t('settings.about.disclaimer')}</p>
      </div>
    </Section>
  )
}
