import { useEffect, useState, type ReactNode } from 'react'
import type { AppUpdateState } from '@shared/types'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import { Spinner } from './Icon'

const idle: AppUpdateState = { state: 'idle', version: null, received: 0, total: null, error: null }
export function AppUpdatePanel(): ReactNode {
  const t = useAppStore((state) => state.t)
  const info = useAppStore((state) => state.appUpdate)
  const [update, setUpdate] = useState(idle)
  useEffect(() => {
    let active = true
    let pushed = false
    const off = window.api.on('update:state', (state) => {
      pushed = true
      if (active) setUpdate(state)
    })
    void window.api
      .getAppUpdateState?.()
      .then((state) => {
        if (active && !pushed) setUpdate(state)
      })
      .catch(() => {})
    return () => {
      active = false
      off()
    }
  }, [])
  const run = async (operation: () => Promise<AppUpdateState>): Promise<void> => {
    try {
      setUpdate(await operation())
    } catch (error) {
      useUiStore
        .getState()
        .toast({ kind: 'error', message: t('appUpdate.failed'), detail: String(error) })
    }
  }
  if (!info?.hasUpdate && update.state === 'idle') return null
  const busy = ['checking', 'downloading', 'verifying', 'installing'].includes(update.state)
  const percent = update.total
    ? Math.min(100, Math.floor((update.received / update.total) * 100))
    : null
  return (
    <div className="flex flex-col gap-2 px-4 py-3 text-[12px]" aria-live="polite">
      <p className="font-medium">
        {update.version || info?.hasUpdate
          ? t('settings.about.updateAvailable', { version: update.version ?? info?.latest ?? '' })
          : t('appUpdate.title')}
      </p>
      <p className="dim leading-relaxed">{t('appUpdate.help')}</p>
      {busy ? (
        <div className="flex items-center gap-2">
          <Spinner size={12} />
          {t('appUpdate.' + update.state)}{' '}
          {update.state === 'downloading' && percent !== null ? percent + '%' : ''}
        </div>
      ) : null}
      {update.state === 'downloading' ? (
        <progress
          className="w-full"
          max={100}
          value={percent ?? undefined}
          aria-label={t('appUpdate.downloading')}
        />
      ) : null}
      {update.state === 'downloaded' ? <p>{t('appUpdate.downloaded')}</p> : null}
      {update.state === 'installer-opened' ? <p>{t('appUpdate.installerOpened')}</p> : null}
      {update.error ? (
        <p role="alert" className="break-words" style={{ color: 'var(--danger)' }}>
          {t('appUpdate.failed')}: {update.error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {update.state === 'downloaded' ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() =>
              void (async () => {
                const confirmed = await useUiStore.getState().askConfirm({
                  title: t('appUpdate.install'),
                  body: t('appUpdate.confirm'),
                  confirmLabel: t('appUpdate.install'),
                })
                if (confirmed) await run(() => window.api.installAppUpdate())
              })()
            }
          >
            {t('appUpdate.install')}
          </button>
        ) : null}
        {!busy && update.state !== 'downloaded' ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void run(() => window.api.downloadAppUpdate())}
          >
            {t('appUpdate.download')}
          </button>
        ) : null}
        {busy && update.state !== 'installing' ? (
          <button type="button" className="btn" onClick={() => void window.api.cancelAppUpdate()}>
            {t('common.cancel')}
          </button>
        ) : null}
        {info?.url ? (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => void window.api.openExternal(info.url!)}
          >
            {t('appUpdate.releaseNotes')}
          </button>
        ) : null}
      </div>
    </div>
  )
}
