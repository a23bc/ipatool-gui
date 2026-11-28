import { memo, useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import type { QueueProgress, QueueState } from '@shared/types'
import { clampPercent, formatBytes, formatEta, formatSpeed } from '@shared/format'
import { progressBus } from '@renderer/lib/progressBus'
import { useAppStore } from '@renderer/store/app'

export interface ProgressBarProps {
  itemId: string
  state: QueueState
  initialProgress: QueueProgress
  showText?: boolean
  className?: string
}

/** Progress updates bypass React; the snapshot seeds restored/remounted rows. */
export const ProgressBar = memo(function ProgressBar({
  itemId,
  state,
  initialProgress,
  showText = true,
  className = '',
}: ProgressBarProps): ReactNode {
  const t = useAppStore((store) => store.t)
  const trackRef = useRef<HTMLDivElement>(null)
  const fillRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLSpanElement>(null)
  const busy = state === 'running' || state === 'waiting'

  useEffect(() => {
    const render = (progress: QueueProgress): void => {
      const percent = progress.percent == null ? null : clampPercent(progress.percent)
      const unknown = percent == null || progress.total == null
      const track = trackRef.current
      track?.classList.toggle('progress-indeterminate', unknown && busy)
      if (unknown) track?.removeAttribute('aria-valuenow')
      else track?.setAttribute('aria-valuenow', String(percent))
      if (fillRef.current) {
        fillRef.current.style.transform =
          'scaleX(' + (unknown ? 0 : ((percent ?? 0) / 100).toFixed(4)) + ')'
      }
      const bytes = progress.total
        ? formatBytes(progress.received) + ' / ' + formatBytes(progress.total)
        : formatBytes(progress.received)
      const parts = percent == null ? [bytes] : [Math.floor(percent) + '%', bytes]
      if (progress.speed > 0 && busy) parts.push(formatSpeed(progress.speed))
      if (progress.etaSec != null && busy) {
        parts.push(t('downloads.progress.remaining', { eta: formatEta(progress.etaSec) }))
      }
      const next = parts.join(' · ')
      track?.setAttribute('aria-valuetext', next)
      if (showText && textRef.current && textRef.current.textContent !== next) {
        textRef.current.textContent = next
      }
    }
    render(initialProgress)
    return progressBus.subscribe(itemId, render)
  }, [itemId, initialProgress, state, showText, busy, t])

  return (
    <div className={'download-progress ' + className}>
      <div
        ref={trackRef}
        className="progress"
        role="progressbar"
        aria-label={t('downloads.progress.label')}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div ref={fillRef} className="progress-fill" />
      </div>
      {showText ? <span ref={textRef} className="mono tabular-nums dim" /> : null}
    </div>
  )
})
