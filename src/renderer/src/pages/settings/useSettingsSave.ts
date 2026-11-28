import { useAppStore } from '@renderer/store/app'
import { useUiStore } from '@renderer/store/ui'
import type { Settings } from '@shared/types'

/** Keep the existing persistence path, with feedback for rejected saves. */
export function useSettingsSave(): (patch: Partial<Settings>) => Promise<boolean> {
  const update = useAppStore((state) => state.updateSettings)
  const toast = useUiStore((state) => state.toast)
  const t = useAppStore((state) => state.t)
  return async (patch) => {
    try {
      await update(patch)
      return true
    } catch (error) {
      toast({ kind: 'error', message: t('settings.saveFailed'), detail: String(error) })
      return false
    }
  }
}
