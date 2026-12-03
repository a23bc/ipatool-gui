import type { QueueItem } from '@shared/types'
import { classifyError, IPATOOL_ERROR_CODES, isStoreReloginRequired } from '@shared/ipatool/errors'
import type { Translator } from '@renderer/i18n'

export const DOWNLOAD_FILTERS = ['all', 'active', 'paused', 'error', 'done', 'canceled'] as const
export type DownloadFilter = (typeof DOWNLOAD_FILTERS)[number]

export function matchesDownloadFilter(item: QueueItem, filter: DownloadFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return ['queued', 'waiting', 'running'].includes(item.state)
  return item.state === filter
}

/** Keep progress/JSON output out of the row; retain the original in Details. */
export function downloadError(item: QueueItem, t: Translator): { summary: string; hint: string } {
  const message = item.error?.message ?? ''
  if (isStoreReloginRequired(message)) {
    return { summary: t('downloads.reloginRequired'), hint: t('downloads.reloginHint') }
  }
  const reported = item.error?.hint
  const code =
    reported && IPATOOL_ERROR_CODES.some((known) => known === reported)
      ? reported
      : classifyError(message).code
  if (code !== 'unknown') {
    return { summary: t(`errors.${code}`), hint: t(`errors.${code}.hint`) }
  }
  try {
    const start = message.indexOf('{')
    const end = message.lastIndexOf('}')
    if (start >= 0 && end > start) {
      const record = JSON.parse(message.slice(start, end + 1)) as Record<string, unknown>
      const detail = [record.error, record.message].find(
        (value): value is string => typeof value === 'string' && value.trim() !== '',
      )
      if (detail) return { summary: detail.trim(), hint: '' }
    }
  } catch {
    // Persisted output may be truncated or come from a non-JSON engine.
  }
  return { summary: message || t('errors.unknown'), hint: '' }
}
