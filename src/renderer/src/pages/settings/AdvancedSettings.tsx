import { useState, type ReactNode } from 'react'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import { Icon, Spinner } from '@renderer/components/Icon'
import { Field, NumberInput, Section, Toggle } from '@renderer/components/SettingsControls'
import { useSettingsSave } from './useSettingsSave'

export function AdvancedSettings(): ReactNode {
  const t = useAppStore((state) => state.t)
  const settings = useAppStore((state) => state.settings)
  const update = useSettingsSave()
  const appInfo = useAppStore((state) => state.appInfo)
  const engine = useAppStore((state) => state.engine)
  const uninstall = useAppStore((state) => state.uninstallEngine)
  const reset = useAppStore((state) => state.resetSettings)
  const toast = useUiStore((state) => state.toast)
  const askConfirm = useUiStore((state) => state.askConfirm)
  const [resetting, setResetting] = useState(false)
  const [removing, setRemoving] = useState(false)

  const doReset = async (): Promise<void> => {
    if (resetting) return
    setResetting(true)
    try {
      const confirmed = await askConfirm({
        title: t('settings.advanced.reset'),
        body: t('settings.advanced.resetConfirm'),
        confirmLabel: t('settings.advanced.reset'),
        danger: true,
      })
      if (!confirmed) return
      await reset()
      toast({ kind: 'success', message: t('toast.settingsReset') })
    } catch (error) {
      toast({ kind: 'error', message: String(error) })
    } finally {
      setResetting(false)
    }
  }

  const removeLegacyEngine = async (): Promise<void> => {
    if (removing) return
    setRemoving(true)
    try {
      const confirmed = await askConfirm({
        title: t('settings.engine.uninstall'),
        body: t('settings.engine.uninstallHelp'),
        confirmLabel: t('settings.engine.uninstall'),
        danger: true,
      })
      if (confirmed) {
        const status = await uninstall()
        if (status.state === 'error') {
          toast({ kind: 'error', message: status.message ?? t('toast.engineFailed') })
        }
      }
    } catch (error) {
      toast({ kind: 'error', message: String(error) })
    } finally {
      setRemoving(false)
    }
  }

  return (
    <>
      <Section title={t('settings.group.logs')}>
        <Field label={t('settings.appearance.maxLogLines')}>
          <NumberInput
            value={settings.maxLogLines}
            min={100}
            max={50000}
            step={500}
            onChange={(value) => void update({ maxLogLines: value })}
          />
        </Field>
        <Toggle
          checked={settings.verbose}
          onChange={(value) => void update({ verbose: value })}
          label={t('settings.account.verbose')}
        />
      </Section>
      <Section title={t('settings.group.data')}>
        {appInfo ? (
          <Field label={t('settings.engine.info')} stacked>
            <dl className="mono grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px] dim">
              <dt className="faint">userData</dt>
              <dd className="break-all" title={appInfo.paths.userData}>
                {appInfo.paths.userData}
              </dd>
              <dt className="faint">downloads</dt>
              <dd className="break-all" title={appInfo.paths.downloads}>
                {appInfo.paths.downloads}
              </dd>
              <dt className="faint">platform</dt>
              <dd>
                {appInfo.platform}/{appInfo.arch}
              </dd>
            </dl>
          </Field>
        ) : null}
        <Field label={t('settings.advanced.openUserData')} hint={t('settings.advanced.dataHelp')}>
          <button
            type="button"
            className="btn"
            disabled={!appInfo?.paths.userData}
            onClick={() => {
              if (appInfo?.paths.userData) {
                void window.api.openPath(appInfo.paths.userData).catch((error: unknown) => {
                  toast({ kind: 'error', message: String(error) })
                })
              }
            }}
          >
            <Icon name="folder" size={13} />
            {t('settings.advanced.openUserData')}
          </button>
        </Field>
      </Section>
      <Section title={t('settings.group.maintenance')}>
        <Field label={t('settings.engine.uninstall')} hint={t('settings.engine.uninstallHelp')}>
          <button
            type="button"
            className="btn btn-danger h-[28px]"
            disabled={removing || engine.source !== 'managed' || settings.defaultEngine !== ''}
            onClick={() => void removeLegacyEngine()}
          >
            {removing ? <Spinner size={13} /> : <Icon name="trash" size={13} />}
            {t('settings.engine.uninstall')}
          </button>
        </Field>
        <Field label={t('settings.advanced.reset')} hint={t('settings.advanced.resetHelp')}>
          <button
            type="button"
            className="btn btn-danger"
            disabled={resetting}
            onClick={() => void doReset()}
          >
            {resetting ? <Spinner size={13} /> : <Icon name="refresh" size={13} />}
            {t('settings.advanced.reset')}
          </button>
        </Field>
      </Section>
    </>
  )
}
