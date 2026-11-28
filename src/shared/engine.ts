import type { EngineModule, TaskKind } from './types'
import { safeVersionString } from './validate'

export const ENGINE_MODULES: readonly EngineModule[] = [
  'search',
  'purchases',
  'versions',
  'download',
]

/** Empty means the existing custom/system engine, or inherit for a module. */
export function safeEngineSelection(value: unknown): string {
  return value === 'nightly' ? 'nightly' : safeVersionString(value)
}

export function engineModuleForTask(
  kind: TaskKind,
  args: readonly string[] = [],
): EngineModule | null {
  const command = kind === 'raw' ? args[0] : kind
  switch (command) {
    case 'search':
      return 'search'
    case 'purchases':
    case 'list-purchases':
      return 'purchases'
    case 'versions':
    case 'metadata':
    case 'list-versions':
    case 'get-version-metadata':
      return 'versions'
    case 'download':
    case 'purchase':
      return 'download'
    default:
      return null
  }
}
