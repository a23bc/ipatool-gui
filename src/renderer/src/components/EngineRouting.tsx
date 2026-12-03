import { useEffect, useState, type ReactNode } from 'react'
import type { EngineModule, EngineRelease, EngineStatus } from '@shared/types'
import { BUILD_CHANNELS, ENGINE_MODULES, isBuildChannel } from '@shared/engine'
import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import { Field } from './SettingsControls'
import { Select } from './Select'
import { Icon, Spinner } from './Icon'

export function EngineRouting({ releases }: { releases: EngineRelease[] }): ReactNode {
  const t = useAppStore((state) => state.t)
  const settings = useAppStore((state) => state.settings)
  const update = useAppStore((state) => state.updateSettings)
  const toast = useUiStore((state) => state.toast)
  const [statuses, setStatuses] = useState<Record<string, EngineStatus>>({})
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [restoring, setRestoring] = useState(false)
  const hasOverrides = ENGINE_MODULES.some((module) => settings.moduleEngines[module] !== '')
  const selectionsKey = JSON.stringify([settings.defaultEngine, settings.moduleEngines])

  useEffect(() => {
    let alive = true
    const unsubscribe = window.api.on('engine:selection-status', ({ selection, status }) => {
      if (alive) setStatuses((current) => ({ ...current, [selection]: status }))
    })
    void window.api
      .getEngineSelections()
      .then((result) => {
        if (alive) setStatuses((current) => ({ ...current, ...result }))
      })
      .catch(() => {})
    return () => {
      alive = false
      unsubscribe()
    }
  }, [selectionsKey])

  const restoreDefaults = async (): Promise<void> => {
    if (restoring || !hasOverrides) return
    setRestoring(true)
    try {
      await update({ moduleEngines: { search: '', purchases: '', versions: '', download: '' } })
      toast({ kind: 'success', message: t('settings.routing.restored') })
    } catch (error) {
      toast({ kind: 'error', message: String(error) })
    } finally {
      setRestoring(false)
    }
  }

  const prepare = async (selection: string): Promise<void> => {
    setBusy((current) => ({ ...current, [selection]: true }))
    try {
      const status = await window.api.prepareEngine(selection, isBuildChannel(selection))
      setStatuses((current) => ({ ...current, [selection]: status }))
      toast(
        status.state === 'ready'
          ? {
              kind: 'success',
              message: t('toast.engineInstalled', { version: status.version ?? selection }),
            }
          : {
              kind: 'error',
              message: t('toast.engineFailed'),
              detail: status.message ?? undefined,
            },
      )
    } catch (error) {
      toast({ kind: 'error', message: t('toast.engineFailed'), detail: String(error) })
    } finally {
      setBusy((current) => ({ ...current, [selection]: false }))
    }
  }

  const row = (module: EngineModule | 'default'): ReactNode => {
    const isDefault = module === 'default'
    const selected = isDefault ? settings.defaultEngine : settings.moduleEngines[module]
    const ownsSelection = isDefault || selected !== ''
    const effective = selected || (isDefault ? '' : settings.defaultEngine)
    const status = statuses[effective]
    const pending =
      busy[effective] || status?.state === 'downloading' || status?.state === 'checking'
    const versions = [
      ...new Set([
        ...(selected && !isBuildChannel(selected) ? [selected] : []),
        ...releases.map((release) => release.version),
        '2.8.1',
        '2.8.0',
      ]),
    ]
    const label = t(('settings.routing.' + module) as 'settings.routing.default')
    return (
      <Field
        key={module}
        label={label}
        hint={isDefault ? t('settings.routing.defaultHelp') : undefined}
        stacked
      >
        <div className="flex flex-wrap items-center gap-2">
          <Select
            className="w-[220px]"
            menuMinWidth={240}
            ariaLabel={label}
            value={selected}
            disabled={restoring}
            options={[
              {
                value: '',
                label: t(isDefault ? 'settings.routing.system' : 'settings.routing.inherit'),
              },
              ...BUILD_CHANNELS.map((channel) => ({
                value: channel,
                label: t(`settings.routing.${channel}`),
              })),
              ...versions.map((version) => ({ value: version, label: 'v' + version })),
            ]}
            onChange={(value) => {
              const patch = isDefault
                ? { defaultEngine: value }
                : {
                    moduleEngines: {
                      ...useAppStore.getState().settings.moduleEngines,
                      [module]: value,
                    },
                  }
              void update(patch).catch((error: unknown) =>
                toast({ kind: 'error', message: String(error) }),
              )
            }}
          />
          {effective && ownsSelection ? (
            <button
              type="button"
              className="btn h-[30px]"
              disabled={pending || restoring}
              onClick={() => void prepare(effective)}
            >
              {pending ? <Spinner size={12} /> : null}
              {t(
                isBuildChannel(effective)
                  ? 'settings.routing.refreshChannel'
                  : 'settings.routing.prepare',
              )}
            </button>
          ) : null}
          {ownsSelection && status?.download ? (
            <span className="text-[11px] dim" role="status">
              {status.download.percent === null
                ? t('settings.routing.preparing')
                : Math.round(status.download.percent) + '%'}
            </span>
          ) : null}
        </div>
        {ownsSelection && status?.state === 'ready' ? (
          <p className="mono break-all text-[11px] dim" title={status.path ?? undefined}>
            {status.version}
            {status.upstreamCommit ? ' · ' + status.upstreamCommit.slice(0, 12) : ''}
            {status.builtAt ? ' · ' + status.builtAt : ''}
          </p>
        ) : ownsSelection && effective && !pending ? (
          <p
            className="text-[11px]"
            style={{ color: status?.state === 'error' ? 'var(--danger)' : 'var(--text-dim)' }}
          >
            {status?.state === 'error'
              ? status.message
              : t(
                  settings.autoInstallEngine
                    ? 'settings.routing.onDemand'
                    : 'settings.routing.manual',
                )}
          </p>
        ) : null}
      </Field>
    )
  }

  return (
    <details className="group border-b last:border-b-0" style={{ borderColor: 'var(--border)' }}>
      <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 hover:bg-[var(--row-hover)] [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-medium">{t('settings.routing.title')}</span>
          <span className="mt-0.5 block text-[11.5px] leading-relaxed faint">
            {t('settings.routing.expandHelp')}
          </span>
        </span>
        <span className="shrink-0 dim transition-transform group-open:rotate-90">
          <Icon name="chevronRight" size={14} />
        </span>
      </summary>
      <div className="border-t" style={{ borderColor: 'var(--border)' }}>
        {row('default')}
        {ENGINE_MODULES.map(row)}
        <div className="px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-[200px] flex-1 text-[11.5px] leading-relaxed dim">
              {t('settings.routing.restoreHelp')}
            </p>
            <button
              type="button"
              className="btn shrink-0"
              disabled={restoring || !hasOverrides}
              onClick={() => void restoreDefaults()}
            >
              {restoring ? <Spinner size={13} /> : <Icon name="refresh" size={13} />}
              {t('settings.routing.restoreDefaults')}
            </button>
          </div>
          <p className="mt-3 text-[11.5px] leading-relaxed faint">{t('settings.routing.help')}</p>
        </div>
      </div>
    </details>
  )
}
