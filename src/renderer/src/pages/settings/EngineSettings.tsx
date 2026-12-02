import { BUILD_CHANNELS, isBuildChannel } from '@shared/engine'
import { useEffect, useState, type ReactNode } from 'react'
import type { EngineRelease, EngineStatus } from '@shared/types'
import type { Key } from '@renderer/i18n'
import { useAppStore, engineReady } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import { Icon, Spinner } from '@renderer/components/Icon'
import { Select } from '@renderer/components/Select'
import { EngineRouting } from '@renderer/components/EngineRouting'
import {
  Field,
  Section,
  SettingsDisclosure,
  TextInput,
  Toggle,
} from '@renderer/components/SettingsControls'
import { useSettingsSave } from './useSettingsSave'

// Keyed by the exact source union so lookups stay total (no `| undefined`).
const SOURCE_KEY: Record<NonNullable<EngineStatus['source']>, Key> = {
  settings: 'settings.engine.source.settings',
  env: 'settings.engine.source.env',
  path: 'settings.engine.source.path',
  managed: 'settings.engine.source.managed',
}

export function EngineSettings(): ReactNode {
  const t = useAppStore((state) => state.t)
  const settings = useAppStore((state) => state.settings)
  const update = useSettingsSave()
  const engine = useAppStore((state) => state.engine)
  const engineUpdate = useAppStore((state) => state.engineUpdate)
  const detect = useAppStore((state) => state.detectEngine)
  const install = useAppStore((state) => state.installEngine)
  const appInfo = useAppStore((state) => state.appInfo)
  const toast = useUiStore((state) => state.toast)
  const [releases, setReleases] = useState<EngineRelease[]>([])
  const [releasesLoading, setReleasesLoading] = useState(true)
  const [detecting, setDetecting] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [releasesFailed, setReleasesFailed] = useState(false)
  const [releaseRequest, setReleaseRequest] = useState(0)

  useEffect(() => {
    let alive = true
    setReleasesLoading(true)
    setReleasesFailed(false)
    window.api
      .listEngineReleases()
      .then((result) => {
        if (alive && result.ok)
          setReleases(result.data.filter((release) => release.hasAssetForThisPlatform))
        if (alive && !result.ok) setReleasesFailed(true)
      })
      .catch(() => {
        if (alive) setReleasesFailed(true)
      })
      .finally(() => {
        if (alive) setReleasesLoading(false)
      })
    return () => {
      alive = false
    }
  }, [releaseRequest])

  const redetect = async (): Promise<void> => {
    if (detecting) return
    setDetecting(true)
    try {
      const status = await detect(true)
      toast(
        engineReady(status)
          ? { kind: 'success', message: `${status.path}` }
          : { kind: 'warn', message: status.message ?? t('engine.pill.missing') },
      )
    } catch (error) {
      toast({ kind: 'error', message: t('engine.pill.missing'), detail: String(error) })
    } finally {
      // Always re-enable the button: an IPC rejection used to leave it stuck
      // in the disabled "detecting" state forever.
      setDetecting(false)
    }
  }

  const installSelected = async (): Promise<void> => {
    if (installing || engine.state === 'downloading') return
    setInstalling(true)
    try {
      const hasUpdate = engineUpdate?.hasUpdate === true && !!engineUpdate.latest
      const target = hasUpdate
        ? isBuildChannel(settings.defaultEngine)
          ? settings.defaultEngine
          : engineUpdate!.latest!
        : settings.engineVersion
      if (hasUpdate && !isBuildChannel(settings.defaultEngine)) {
        if (!(await update({ engineVersion: target }))) return
      }
      const status = await install(target, hasUpdate)
      toast(
        engineReady(status)
          ? {
              kind: 'success',
              message: t('toast.engineInstalled', { version: status.version ?? '' }),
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
      setInstalling(false)
    }
  }

  return (
    <Section title={t('settings.group.engineManagement')}>
      <Field label={t('settings.engine.status')} stacked>
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{
                  background: engineReady(engine)
                    ? engineUpdate?.hasUpdate
                      ? 'var(--warn)'
                      : 'var(--success)'
                    : engine.state === 'downloading'
                      ? 'var(--warn)'
                      : 'var(--danger)',
                }}
              />
              <span className="text-[11.5px] dim">{t(`engine.state.${engine.state}`)}</span>
              {engine.version ? (
                <span className="badge badge-accent h-auto min-h-[19px] min-w-0 max-w-full break-all whitespace-normal">
                  {engine.version}
                </span>
              ) : null}
            </div>
            <p
              className="mono break-all text-[11px] leading-relaxed dim"
              title={engine.path ?? undefined}
            >
              {engineReady(engine)
                ? t('settings.engine.detected', {
                    path: engine.path ?? '',
                    source: engine.source ? t(SOURCE_KEY[engine.source]) : '',
                  })
                : t('settings.engine.notDetected')}
            </p>
          </div>
          <button
            type="button"
            className="btn h-[26px] shrink-0"
            onClick={() => void redetect()}
            disabled={detecting}
          >
            {detecting ? <Spinner size={12} /> : <Icon name="refresh" size={12} />}
            {t('settings.engine.redetect')}
          </button>
        </div>
      </Field>

      <Field
        stacked
        label={
          engineUpdate?.hasUpdate && engineUpdate.latest
            ? t('settings.engine.updateTo', { version: engineUpdate.latest })
            : t('settings.engine.version')
        }
        hint={
          engineUpdate?.hasUpdate && engineUpdate.latest
            ? t('settings.engine.updateHelp')
            : t('settings.engine.installHelp')
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          {engineUpdate?.hasUpdate && engineUpdate.latest ? null : (
            <Select
              className="w-[260px]"
              menuMinWidth={260}
              ariaLabel={t('settings.engine.version')}
              value={settings.engineVersion}
              disabled={installing || engine.state === 'downloading'}
              onChange={(value) => void update({ engineVersion: value })}
              options={[
                { value: '', label: t('settings.engine.versionLatest') },
                ...BUILD_CHANNELS.map((channel) => ({
                  value: channel,
                  label: t(`settings.routing.${channel}`),
                })),
                ...(settings.engineVersion &&
                !isBuildChannel(settings.engineVersion) &&
                !releases.some((release) => release.version === settings.engineVersion)
                  ? [{ value: settings.engineVersion, label: settings.engineVersion }]
                  : []),
                ...releases.map((release) => ({
                  value: release.version,
                  label: `${release.version}${release.prerelease ? ' (pre)' : ''}`,
                })),
              ]}
            />
          )}
          <button
            type="button"
            className={`btn h-[30px] ${engineUpdate?.hasUpdate ? 'btn-primary' : ''}`}
            disabled={installing || engine.state === 'downloading'}
            onClick={() => void installSelected()}
          >
            {installing || engine.state === 'downloading' ? (
              <Spinner size={13} />
            ) : (
              <Icon name="download" size={13} />
            )}
            {engineUpdate?.hasUpdate && engineUpdate.latest
              ? t('settings.engine.updateNow', { version: engineUpdate.latest })
              : t('engine.setup.install')}
          </button>
          <span
            role="status"
            aria-atomic="true"
            className="inline-flex items-center gap-1.5 text-[11.5px] dim"
          >
            {releasesLoading ? (
              <>
                <Spinner size={12} />
                {t('settings.engine.releasesLoading')}
              </>
            ) : null}
          </span>
        </div>
      </Field>

      {releasesFailed ? (
        <div
          className="settings-note flex flex-wrap items-center justify-between gap-3"
          role="status"
        >
          <span className="min-w-[160px] flex-1">{t('settings.engine.releasesFailed')}</span>
          <button type="button" className="btn" onClick={() => setReleaseRequest((n) => n + 1)}>
            <Icon name="refresh" size={13} />
            {t('common.retry')}
          </button>
        </div>
      ) : null}

      <EngineRouting releases={releases} />

      <Toggle
        checked={settings.autoCheckEngineUpdates}
        onChange={(value) => void update({ autoCheckEngineUpdates: value })}
        label={t('settings.engine.autoCheck')}
        hint={t('settings.engine.autoCheckHelp')}
      />

      <Toggle
        checked={settings.autoInstallEngine}
        onChange={(value) => void update({ autoInstallEngine: value })}
        label={t('settings.engine.autoInstall')}
        hint={t('settings.engine.autoInstallHelp')}
      />

      <SettingsDisclosure
        title={t('settings.engine.customTitle')}
        hint={t('settings.engine.customHelp')}
      >
        <Field label={t('settings.engine.path')} hint={t('settings.engine.pathHelp')} stacked>
          <div className="settings-path-input">
            <TextInput
              value={settings.ipatoolPath}
              onChange={(value) => void update({ ipatoolPath: value })}
              placeholder="/opt/homebrew/bin/ipatool"
              mono
              className="min-w-0 flex-1"
            />
            <button
              type="button"
              className="btn h-[30px]"
              onClick={() => {
                void window.api
                  .pickFile(t('settings.engine.path'), [
                    {
                      name: 'ipatool',
                      extensions: appInfo?.platform === 'win32' ? ['exe'] : ['*'],
                    },
                  ])
                  .then((picked) => {
                    if (picked) void update({ ipatoolPath: picked })
                  })
                  .catch((error: unknown) => toast({ kind: 'error', message: String(error) }))
              }}
            >
              <Icon name="folder" size={13} />
              {t('common.browse')}
            </button>
          </div>
        </Field>

        <Field label={t('settings.engine.mirror')} hint={t('settings.engine.mirrorHelp')} stacked>
          <TextInput
            value={settings.githubMirror}
            onChange={(value) => void update({ githubMirror: value })}
            placeholder={t('settings.engine.mirrorPlaceholder')}
            mono
            className="w-full"
          />
        </Field>
      </SettingsDisclosure>
    </Section>
  )
}
