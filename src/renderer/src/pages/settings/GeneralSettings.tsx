import { useState, type ReactNode } from 'react'
import type { LocaleMode, Platform, ThemeMode } from '@shared/types'
import { useAppStore } from '@renderer/store/app'
import { useArtworkStore } from '@renderer/store/artwork'
import { useUiStore } from '@renderer/store/ui'
import { Icon, Spinner } from '@renderer/components/Icon'
import { PlatformSelect } from '@renderer/components/Badges'
import {
  Choice,
  Field,
  NumberInput,
  Section,
  TextInput,
  Toggle,
} from '@renderer/components/SettingsControls'
import { useSettingsSave } from './useSettingsSave'

export function GeneralSettings(): ReactNode {
  const t = useAppStore((state) => state.t)
  const settings = useAppStore((state) => state.settings)
  const toast = useUiStore((state) => state.toast)
  const save = useSettingsSave()
  const [clearing, setClearing] = useState(false)

  const clearArtwork = async (): Promise<void> => {
    if (clearing) return
    setClearing(true)
    try {
      const removed = await window.api.clearArtworkCache()
      useArtworkStore.getState().invalidateAll()
      toast({ kind: 'success', message: t('settings.downloads.artworkCleared', { n: removed }) })
    } catch (error) {
      toast({ kind: 'error', message: String(error) })
    } finally {
      setClearing(false)
    }
  }

  return (
    <>
      <Section title={t('settings.section.appearance')}>
        <Field label={t('settings.appearance.theme')}>
          <Choice<ThemeMode>
            value={settings.theme}
            onChange={(value) => void save({ theme: value })}
            options={[
              { value: 'system', label: t('settings.appearance.theme.system') },
              { value: 'light', label: t('settings.appearance.theme.light') },
              { value: 'dark', label: t('settings.appearance.theme.dark') },
            ]}
          />
        </Field>
        <Field label={t('settings.appearance.language')}>
          <Choice<LocaleMode>
            value={settings.locale}
            onChange={(value) => void save({ locale: value })}
            options={[
              { value: 'system', label: t('settings.appearance.language.system') },
              { value: 'zh-CN', label: '中文' },
              { value: 'en-US', label: 'English' },
            ]}
          />
        </Field>
      </Section>
      <Section title={t('settings.group.browsing')}>
        <Field label={t('settings.downloads.defaultPlatform')}>
          <PlatformSelect
            value={settings.defaultPlatform as Platform}
            onChange={(value) => void save({ defaultPlatform: value })}
            className="w-[190px] max-w-full"
          />
        </Field>
        <Field label={t('settings.downloads.searchLimit')}>
          <NumberInput
            value={settings.searchLimit}
            min={1}
            max={200}
            step={5}
            onChange={(value) => void save({ searchLimit: value })}
          />
        </Field>
        <Field label={t('settings.downloads.pageSize')}>
          <NumberInput
            value={settings.purchasesPageSize}
            min={10}
            max={1000}
            step={10}
            onChange={(value) => void save({ purchasesPageSize: value })}
          />
        </Field>
      </Section>
      <Section title={t('settings.group.artwork')}>
        <Toggle
          checked={settings.artworkEnabled}
          onChange={(value) => void save({ artworkEnabled: value })}
          label={t('settings.downloads.artwork')}
        />
        <Field
          label={t('settings.downloads.artworkCountry')}
          hint={t('settings.downloads.artworkCountryHelp')}
        >
          <TextInput
            value={settings.artworkCountry}
            onChange={(value) => void save({ artworkCountry: value.slice(0, 2).toLowerCase() })}
            mono
            className="input-w-xs text-center uppercase"
          />
        </Field>
        <Field label={t('settings.downloads.clearArtwork')} hint={t('settings.artwork.cacheHelp')}>
          <button
            type="button"
            className="btn"
            disabled={clearing}
            onClick={() => void clearArtwork()}
          >
            {clearing ? <Spinner size={13} /> : <Icon name="trash" size={13} />}
            {t('settings.downloads.clearArtwork')}
          </button>
        </Field>
      </Section>
    </>
  )
}
