import { useState, type ReactNode } from 'react'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import { Icon, Spinner } from '@renderer/components/Icon'
import {
  Field,
  NumberInput,
  Section,
  TextInput,
  Toggle,
} from '@renderer/components/SettingsControls'
import { useSettingsSave } from './useSettingsSave'

export function DownloadSettings(): ReactNode {
  const t = useAppStore((state) => state.t)
  const settings = useAppStore((state) => state.settings)
  const toast = useUiStore((state) => state.toast)
  const save = useSettingsSave()
  const [picking, setPicking] = useState(false)

  const browse = async (): Promise<void> => {
    if (picking) return
    setPicking(true)
    try {
      const picked = await window.api.pickDirectory(
        t('settings.downloads.dir'),
        settings.downloadDir,
      )
      if (picked) await save({ downloadDir: picked })
    } catch (error) {
      toast({ kind: 'error', message: String(error) })
    } finally {
      setPicking(false)
    }
  }

  return (
    <>
      <Section title={t('settings.group.storage')}>
        <Field label={t('settings.downloads.dir')} hint={t('settings.downloads.dirHelp')} stacked>
          <div className="settings-path-input">
            <TextInput
              value={settings.downloadDir}
              onChange={(value) => void save({ downloadDir: value })}
              mono
              className="min-w-0 flex-1"
            />
            <button
              type="button"
              className="btn shrink-0"
              disabled={picking}
              onClick={() => void browse()}
            >
              {picking ? <Spinner size={13} /> : <Icon name="folder" size={13} />}
              {t('common.browse')}
            </button>
          </div>
        </Field>
        <Field
          label={t('settings.downloads.concurrency')}
          hint={t('settings.downloads.concurrencyHelp')}
        >
          <NumberInput
            value={settings.concurrency}
            min={1}
            max={8}
            onChange={(value) => void save({ concurrency: value })}
          />
        </Field>
      </Section>
      <Section title={t('settings.group.queue')}>
        <Toggle
          checked={settings.resumeQueueOnLaunch}
          onChange={(value) => void save({ resumeQueueOnLaunch: value })}
          label={t('settings.downloads.resume')}
        />
        <Toggle
          checked={settings.notifyOnComplete}
          onChange={(value) => void save({ notifyOnComplete: value })}
          label={t('settings.downloads.notify')}
        />
        <Toggle
          checked={settings.confirmCloseWhileDownloading}
          onChange={(value) => void save({ confirmCloseWhileDownloading: value })}
          label={t('settings.advanced.confirmClose')}
        />
      </Section>
      <Section title={t('settings.group.licences')}>
        <Toggle
          checked={settings.autoPurchase}
          onChange={(value) => void save({ autoPurchase: value })}
          label={t('settings.downloads.autoPurchase')}
          hint={t('settings.downloads.autoPurchaseHelp')}
        />
      </Section>
    </>
  )
}
