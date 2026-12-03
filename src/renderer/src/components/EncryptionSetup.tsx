import { useState, type ReactNode } from 'react'
import type { PatchedChannel } from '@shared/engine'
import type { EngineStatus } from '@shared/types'
import { useAppStore } from '@renderer/store/app'
import { Modal } from './Modal'
import { Spinner } from './Icon'

export function EncryptionSetup({
  open,
  busy,
  error,
  progress,
  onClose,
  onConfirm,
}: {
  open: boolean
  busy: boolean
  error: string
  progress: EngineStatus | null
  onClose: () => void
  onConfirm: (channel?: PatchedChannel) => void
}): ReactNode {
  const t = useAppStore((state) => state.t)
  const [choice, setChoice] = useState<PatchedChannel | 'current'>('stable-patch')
  return (
    <Modal
      open={open}
      title={t('encryption.title')}
      width={620}
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => onConfirm(choice === 'current' ? undefined : choice)}
          >
            {busy ? <Spinner size={13} /> : null}
            {t(
              busy
                ? 'encryption.preparing'
                : choice === 'current'
                  ? 'encryption.enable'
                  : 'encryption.download',
            )}
          </button>
        </>
      }
    >
      <div className="space-y-4 text-[12px] leading-relaxed dim">
        <p>{t('encryption.intro')}</p>
        <div>
          <h3 className="mb-1.5 font-medium text-[var(--text)]">{t('encryption.benefits')}</h3>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t('encryption.benefit.prompts')}</li>
            <li>{t('encryption.benefit.isolation')}</li>
          </ul>
        </div>
        <div>
          <h3 className="mb-1.5 font-medium text-[var(--text)]">{t('encryption.limits')}</h3>
          <ul className="list-disc space-y-1 pl-5">
            <li>{t('encryption.limit.trust')}</li>
            <li>{t('encryption.limit.system')}</li>
            <li>{t('encryption.limit.recovery')}</li>
            <li>{t('encryption.limit.session')}</li>
          </ul>
        </div>
        <label className="block space-y-2">
          <span className="block font-medium text-[var(--text)]">{t('encryption.engine')}</span>
          <select
            className="input w-full"
            aria-label={t('encryption.engine')}
            disabled={busy}
            value={choice}
            onChange={(event) => setChoice(event.target.value as PatchedChannel | 'current')}
          >
            <option value="stable-patch">{t('settings.routing.stable-patch')}</option>
            <option value="nightly-patch">{t('settings.routing.nightly-patch')}</option>
            <option value="current">{t('encryption.current')}</option>
          </select>
          <span className="block">
            {t(
              choice === 'current'
                ? 'encryption.currentHelp'
                : choice === 'stable-patch'
                  ? 'encryption.stableHelp'
                  : 'encryption.nightlyHelp',
            )}
          </span>
        </label>
        <p className="rounded-md border p-3" style={{ borderColor: 'var(--border)' }}>
          {t(choice === 'current' ? 'encryption.keepRouting' : 'encryption.routing')}
        </p>
        {busy ? (
          <p role="status">
            {t('encryption.preparing')}
            {progress?.download?.percent != null
              ? ` · ${Math.round(progress.download.percent)}%`
              : ''}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="break-words" style={{ color: 'var(--danger)' }}>
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  )
}
