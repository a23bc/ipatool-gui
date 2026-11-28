import type { ReactNode } from 'react'
import './settings/settings.css'
import { useAppStore } from '@renderer/store/app'
import { useUiStore, type SettingsCategory } from '@renderer/store/ui'
import { Icon, type IconName } from '@renderer/components/Icon'
import type { Key } from '@renderer/i18n'
import { GeneralSettings } from './settings/GeneralSettings'
import { DownloadSettings } from './settings/DownloadSettings'
import { EngineSettings } from './settings/EngineSettings'
import { AccountSettings } from './settings/AccountSettings'
import { AdvancedSettings } from './settings/AdvancedSettings'
import { AboutSettings } from './settings/AboutSettings'

const CATEGORIES = [
  { id: 'general', title: 'settings.section.general', icon: 'settings', panel: GeneralSettings },
  {
    id: 'downloads',
    title: 'settings.section.downloads',
    icon: 'download',
    panel: DownloadSettings,
  },
  { id: 'engine', title: 'settings.section.engine', icon: 'box', panel: EngineSettings },
  { id: 'account', title: 'settings.section.account', icon: 'user', panel: AccountSettings },
  { id: 'advanced', title: 'settings.section.advanced', icon: 'terminal', panel: AdvancedSettings },
  { id: 'about', title: 'settings.section.about', icon: 'info', panel: AboutSettings },
] as const satisfies ReadonlyArray<{
  id: SettingsCategory
  title: Key
  icon: IconName
  panel: () => ReactNode
}>

export function SettingsView(): ReactNode {
  const t = useAppStore((state) => state.t)
  const active = useUiStore((state) => state.settingsCategory)
  const openSettings = useUiStore((state) => state.openSettings)
  const category = CATEGORIES.find((item) => item.id === active)!
  const Panel = category.panel

  return (
    <div className="settings-page" aria-labelledby="settings-title">
      <header className="settings-header">
        <div>
          <h1 id="settings-title" className="text-[19px] font-semibold tracking-tight">
            {t('settings.title')}
          </h1>
          <p className="mt-1 text-[12px] dim">{t('settings.subtitle')}</p>
        </div>
        <span className="settings-autosave">
          <Icon name="checkCircle" size={14} />
          {t('settings.autosave')}
        </span>
      </header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={t('settings.categories')}>
          {CATEGORIES.map((item) => (
            <button
              key={item.id}
              type="button"
              className="settings-nav-item"
              aria-current={active === item.id ? 'page' : undefined}
              aria-controls="settings-panel"
              onClick={() => openSettings(item.id)}
            >
              <Icon name={item.icon} size={16} />
              {t(item.title)}
            </button>
          ))}
        </nav>
        <div
          key={active}
          id="settings-panel"
          className="settings-panel"
          role="region"
          aria-labelledby="settings-category-title"
          tabIndex={-1}
        >
          <div className="settings-panel-heading">
            <h2 id="settings-category-title" className="text-[16px] font-semibold">
              {t(category.title)}
            </h2>
            <p className="mt-1 text-[12px] leading-relaxed dim">
              {t('settings.description.' + category.id)}
            </p>
          </div>
          <Panel />
        </div>
      </div>
    </div>
  )
}
