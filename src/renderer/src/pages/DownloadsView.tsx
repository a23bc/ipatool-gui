import { memo, useCallback, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { QueueItem } from '@shared/types'
import { formatBytes } from '@shared/format'
import { isStoreReloginRequired } from '@shared/ipatool/errors'
import { useAppStore } from '@renderer/store/app'
import { useQueueStore } from '@renderer/store/queue'
import { useTasksStore } from '@renderer/store/tasks'
import { useUiStore } from '@renderer/store/ui'
import {
  DOWNLOAD_FILTERS,
  downloadError,
  matchesDownloadFilter,
  type DownloadFilter,
} from '@renderer/lib/downloads'
import { AppIcon } from '@renderer/components/AppIcon'
import { QueueStateBadge } from '@renderer/components/Badges'
import { EmptyState } from '@renderer/components/EmptyState'
import { Icon } from '@renderer/components/Icon'
import { Modal } from '@renderer/components/Modal'
import { ProgressBar } from '@renderer/components/ProgressBar'
import { Select } from '@renderer/components/Select'
import { VirtualList } from '@renderer/components/VirtualList'

const ROW_HEIGHT = 112

/** Keep IPC failures visible and prevent repeated clicks during an operation. */
function useDownloadAction(): {
  pending: boolean
  run: (action: () => Promise<unknown>) => Promise<void>
} {
  const [pending, setPending] = useState(false)
  const inFlight = useRef(false)
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    try {
      await action()
    } catch (error) {
      useUiStore.getState().toast({ kind: 'error', message: String(error) })
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }
  return { pending, run }
}

async function openDownload(item: QueueItem, reveal = true): Promise<void> {
  if (!item.outputPath) return
  if (!(await window.api.exists(item.outputPath))) {
    throw new Error(useAppStore.getState().t('toast.fileMissing'))
  }
  if (reveal) await window.api.reveal(item.outputPath)
  else await window.api.openPath(item.outputPath)
}

function fileSize(item: QueueItem): string {
  const size = item.fileSize ?? (item.progress.received > 0 ? item.progress.received : null)
  return size == null ? useAppStore.getState().t('downloads.sizeUnknown') : formatBytes(size)
}

const DownloadRow = memo(function DownloadRow({
  item,
  onDetails,
}: {
  item: QueueItem
  onDetails: (id: string) => void
}): ReactNode {
  const t = useAppStore((state) => state.t)
  const accounts = useAppStore((state) => state.accounts.accounts)
  const control = useQueueStore((state) => state.control)
  const setAuthOpen = useUiStore((state) => state.setAuthOpen)
  const { pending, run } = useDownloadAction()
  const active = ['running', 'waiting', 'queued'].includes(item.state)
  const account = accounts.find((entry) => entry.id === item.accountId)
  const error = downloadError(item, t)
  const relogin = item.state === 'error' && isStoreReloginRequired(item.error?.message)
  const accountLabel =
    account?.remark || account?.email || account?.name || t('downloads.accountUnknown')

  let primary: ReactNode = null
  if (active) {
    primary = (
      <button
        type="button"
        className="btn btn-ghost"
        disabled={pending}
        onClick={() => void run(() => control(item.id, 'pause'))}
      >
        <Icon name="pause" size={13} />
        {t('downloads.action.pause')}
      </button>
    )
  } else if (item.state === 'paused') {
    primary = (
      <button
        type="button"
        className="btn"
        disabled={pending}
        onClick={() => void run(() => control(item.id, 'resume'))}
      >
        <Icon name="play" size={13} />
        {t('downloads.action.resume')}
      </button>
    )
  } else if (relogin) {
    primary = (
      <button type="button" className="btn" onClick={() => setAuthOpen(true)}>
        <Icon name="key" size={13} />
        {t('auth.signIn')}
      </button>
    )
  } else if (item.state === 'error' || item.state === 'canceled') {
    primary = (
      <button
        type="button"
        className="btn"
        disabled={pending}
        onClick={() => void run(() => control(item.id, 'retry'))}
      >
        <Icon name="refresh" size={13} />
        {t('downloads.action.retry')}
      </button>
    )
  } else if (item.state === 'done' && item.outputPath) {
    primary = (
      <button
        type="button"
        className="btn btn-ghost"
        disabled={pending}
        onClick={() => void run(() => openDownload(item))}
      >
        <Icon name="folder" size={13} />
        {t('downloads.action.reveal')}
      </button>
    )
  }

  return (
    <article className="download-row" aria-label={item.name}>
      <AppIcon appId={item.artworkKey ?? item.appId} name={item.name} size={38} />
      <div className="download-row-content">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-medium" title={item.name}>
            {item.name}
          </span>
          {item.version ? <span className="shrink-0 text-[11px] dim">v{item.version}</span> : null}
          {item.platform ? (
            <span className="badge shrink-0">{t('platform.' + item.platform)}</span>
          ) : null}
          <QueueStateBadge state={item.state} />
        </div>
        <div className="download-metadata mono faint">
          <span className="truncate" title={item.bundleID || String(item.appId)}>
            {item.bundleID || 'id ' + item.appId}
          </span>
          {item.externalVersionID ? (
            <span className="truncate" title={t('versions.column.externalId')}>
              #{item.externalVersionID}
            </span>
          ) : null}
          {accounts.length > 1 ? (
            <span className="truncate" title={account?.email || accountLabel}>
              <Icon name="user" size={11} />
              {accountLabel}
            </span>
          ) : null}
        </div>
        {item.state === 'error' ? (
          <button
            type="button"
            className="download-error"
            onClick={() => onDetails(item.id)}
            title={error.summary + (error.hint ? '\n' + error.hint : '')}
          >
            <span className="download-error-summary">{error.summary}</span>
            {error.hint ? <span className="download-error-hint">{error.hint}</span> : null}
          </button>
        ) : item.state === 'done' ? (
          <div className="download-file text-[11.5px] dim">
            <span className="mono shrink-0">{fileSize(item)}</span>
            <span className="truncate" title={item.outputPath ?? undefined}>
              {item.outputPath?.split(/[\\/]/).pop() || t('downloads.fileUnavailable')}
            </span>
          </div>
        ) : item.state === 'running' || item.state === 'paused' ? (
          <ProgressBar itemId={item.id} state={item.state} initialProgress={item.progress} />
        ) : (
          <p className="truncate text-[11.5px] dim">{t('downloads.status.' + item.state)}</p>
        )}
      </div>
      <div className="download-row-actions">
        {primary}
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          title={t('downloads.details')}
          aria-label={t('downloads.details')}
          onClick={() => onDetails(item.id)}
        >
          <Icon name="more" size={16} />
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          disabled={pending}
          title={t(active ? 'downloads.cancelHint' : 'downloads.removeHint')}
          aria-label={t(active ? 'downloads.action.cancel' : 'downloads.action.remove')}
          onClick={() => void run(() => control(item.id, active ? 'cancel' : 'remove'))}
        >
          <Icon name={active ? 'stop' : 'x'} size={14} />
        </button>
      </div>
    </article>
  )
})

function DownloadDetails({ item, onClose }: { item: QueueItem; onClose: () => void }): ReactNode {
  const t = useAppStore((state) => state.t)
  const accounts = useAppStore((state) => state.accounts.accounts)
  const control = useQueueStore((state) => state.control)
  const deletePartial = useQueueStore((state) => state.deletePartial)
  const askConfirm = useUiStore((state) => state.askConfirm)
  const confirming = useUiStore((state) => state.confirm !== null)
  const toast = useUiStore((state) => state.toast)
  const { pending, run } = useDownloadAction()
  const account = accounts.find((entry) => entry.id === item.accountId)
  const error = downloadError(item, t)

  const restart = async (): Promise<void> => {
    if (
      !(await askConfirm({
        title: t('downloads.deletePartial.title'),
        body: t('downloads.deletePartial.body'),
        confirmLabel: t('downloads.deletePartial.confirm'),
        danger: true,
      }))
    )
      return
    await run(async () => {
      if (!(await deletePartial(item.id))) throw new Error(t('downloads.deletePartial.failed'))
      await control(item.id, 'retry')
      onClose()
    })
  }
  const fields = [
    [t('downloads.detail.bundle'), item.bundleID || String(item.appId)],
    [t('platform.label'), t(item.platform ? 'platform.' + item.platform : 'platform.auto')],
    [t('downloads.detail.version'), item.version || '—'],
    ...(item.externalVersionID ? [[t('versions.column.externalId'), item.externalVersionID]] : []),
    [
      t('downloads.detail.account'),
      account?.email || account?.name || t('downloads.accountUnknown'),
    ],
    [t('downloads.detail.destination'), item.outputPath || item.outputDir],
    ...(item.state === 'done' ? [[t('downloads.detail.size'), fileSize(item)]] : []),
    [
      t('downloads.detail.added'),
      new Date(item.addedAt).toLocaleString(useAppStore.getState().locale),
    ],
    [t('downloads.detail.attempts'), String(item.attempts)],
  ]

  return (
    <Modal
      open={!confirming}
      title={t('downloads.details')}
      subtitle={item.name}
      onClose={onClose}
      width={620}
      footer={
        <button type="button" className="btn" onClick={onClose}>
          {t('common.close')}
        </button>
      }
    >
      <div className="mb-4">
        <QueueStateBadge state={item.state} />
      </div>
      <dl className="download-details-fields">
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {item.state === 'error' && item.error ? (
        <section className="download-error-details">
          <h3 className="text-[12px] font-semibold">{error.summary}</h3>
          {error.hint ? <p className="mt-1 text-[12px] dim">{error.hint}</p> : null}
          <h4 className="mb-1 mt-3 text-[11px] dim">{t('downloads.detail.error')}</h4>
          <pre className="mono whitespace-pre-wrap break-words">{item.error.message}</pre>
          <button
            type="button"
            className="btn btn-ghost mt-2"
            disabled={pending}
            onClick={() =>
              void run(async () => {
                await window.api.copyText(item.error!.message)
                toast({ kind: 'success', message: t('toast.copied') })
              })
            }
          >
            <Icon name="copy" size={13} />
            {t('downloads.copyError')}
          </button>
        </section>
      ) : null}
      <div className="mt-4 flex flex-wrap gap-2">
        {item.state === 'done' && item.outputPath ? (
          <>
            <button
              type="button"
              className="btn"
              disabled={pending}
              onClick={() => void run(() => openDownload(item))}
            >
              <Icon name="folder" size={13} />
              {t('downloads.action.reveal')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={pending}
              onClick={() => void run(() => openDownload(item, false))}
            >
              <Icon name="external" size={13} />
              {t('downloads.action.open')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={pending}
              onClick={() =>
                void run(async () => {
                  await window.api.copyText(item.outputPath!)
                  toast({ kind: 'success', message: t('toast.copied') })
                })
              }
            >
              <Icon name="copy" size={13} />
              {t('downloads.action.copyPath')}
            </button>
          </>
        ) : null}
        {item.taskId ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              useTasksStore.getState().select(item.taskId)
              useUiStore.getState().setView('activity')
              onClose()
            }}
          >
            <Icon name="activity" size={13} />
            {t('nav.activity')}
          </button>
        ) : null}
        {item.state === 'error' || item.state === 'paused' ? (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={pending}
            onClick={() => void restart()}
          >
            <Icon name="refresh" size={13} />
            {t('downloads.restart')}
          </button>
        ) : null}
      </div>
    </Modal>
  )
}

export function DownloadsView(): ReactNode {
  const t = useAppStore((state) => state.t)
  const directory = useAppStore((state) => state.settings.downloadDir)
  const items = useQueueStore((state) => state.items)
  const stats = useQueueStore((state) => state.stats)
  const concurrency = useQueueStore((state) => state.concurrency)
  const setConcurrency = useQueueStore((state) => state.setConcurrency)
  const clearFinished = useQueueStore((state) => state.clearFinished)
  const pauseAll = useQueueStore((state) => state.pauseAll)
  const resumeAll = useQueueStore((state) => state.resumeAll)
  const retryFailed = useQueueStore((state) => state.retryFailed)
  const importList = useQueueStore((state) => state.importList)
  const openFolder = useQueueStore((state) => state.openFolder)
  const setView = useUiStore((state) => state.setView)
  const [filter, setFilter] = useState<DownloadFilter>('all')
  const [detailsId, setDetailsId] = useState<string | null>(null)
  const { pending, run } = useDownloadAction()
  const visible = useMemo(
    () => items.filter((item) => matchesDownloadFilter(item, filter)),
    [items, filter],
  )
  const selected = items.find((item) => item.id === detailsId)
  const counts: Record<DownloadFilter, number> = {
    all: stats.total,
    active: stats.running + stats.queued,
    paused: stats.paused,
    error: stats.error,
    done: stats.done,
    canceled: stats.canceled,
  }
  const keyOf = useCallback((item: QueueItem) => item.id, [])
  const renderItem = useCallback(
    (item: QueueItem) => <DownloadRow item={item} onDetails={setDetailsId} />,
    [],
  )

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="downloads-header">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-[15px] font-semibold">{t('downloads.title')}</h1>
          <span className="text-[12px] tabular-nums dim">
            {t('downloads.total', { n: stats.total })}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-[11.5px] dim">
              {t('downloads.concurrency')}
              <Select
                ariaLabel={t('downloads.concurrency')}
                value={concurrency}
                disabled={pending}
                options={Array.from({ length: 8 }, (_, i) => ({
                  value: i + 1,
                  label: String(i + 1),
                }))}
                onChange={(value) => void run(() => setConcurrency(value))}
              />
            </label>
            <button
              type="button"
              className="btn"
              disabled={pending}
              onClick={() => void run(importList)}
            >
              <Icon name="file" size={13} />
              {t('downloads.import')}
            </button>
          </div>
        </div>
        <button
          type="button"
          className="download-directory"
          onClick={() => openFolder()}
          title={directory || t('downloads.openFolder')}
          aria-label={t('downloads.openFolder')}
        >
          <Icon name="folder" size={13} />
          <span className="shrink-0">{t('downloads.destination')}</span>
          <span className="truncate">{directory || t('downloads.openFolder')}</span>
          <Icon name="external" size={11} />
        </button>
      </header>
      <div className="downloads-toolbar">
        <div className="download-filters" role="group" aria-label={t('downloads.filterLabel')}>
          {DOWNLOAD_FILTERS.map((value) => (
            <button
              key={value}
              type="button"
              className="download-filter"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {t('downloads.filter.' + value)}
              <span className="tabular-nums">{counts[value]}</span>
            </button>
          ))}
        </div>
        <div className="download-bulk-actions" title={t('downloads.batchScope')}>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={pending || stats.running + stats.queued === 0}
            onClick={() => void run(pauseAll)}
          >
            <Icon name="pause" size={12} />
            {t('downloads.pauseAll')}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={pending || stats.paused === 0}
            onClick={() => void run(resumeAll)}
          >
            <Icon name="play" size={12} />
            {t('downloads.resumeAll')}
          </button>
          {stats.error > 0 ? (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={pending}
              onClick={() => void run(retryFailed)}
            >
              <Icon name="refresh" size={12} />
              {t('downloads.retryFailed')}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost"
            title={t('downloads.clearHint')}
            disabled={pending || stats.done + stats.canceled === 0}
            onClick={() => void run(clearFinished)}
          >
            <Icon name="trash" size={12} />
            {t('downloads.clearFinished')}
          </button>
        </div>
      </div>
      <VirtualList
        key={filter}
        items={visible}
        rowHeight={ROW_HEIGHT}
        keyOf={keyOf}
        renderItem={renderItem}
        className="min-h-0"
        empty={
          items.length === 0 ? (
            <EmptyState
              icon="download"
              title={t('downloads.empty.title')}
              body={t('downloads.empty.body')}
              tips={[t('downloads.resumeHint')]}
            >
              <button type="button" className="btn" onClick={() => setView('search')}>
                <Icon name="search" size={13} />
                {t('nav.search')}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void run(importList)}
                disabled={pending}
              >
                {t('downloads.import')}
              </button>
            </EmptyState>
          ) : (
            <EmptyState
              icon="filter"
              title={t('downloads.filteredEmpty')}
              body={t('downloads.filteredEmptyHint')}
            >
              <button type="button" className="btn" onClick={() => setFilter('all')}>
                {t('downloads.showAll')}
              </button>
            </EmptyState>
          )
        }
      />
      {selected ? <DownloadDetails item={selected} onClose={() => setDetailsId(null)} /> : null}
    </div>
  )
}
