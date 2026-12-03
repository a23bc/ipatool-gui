import type { EngineModule, TaskKind } from './types'
import { safeVersionString } from './validate'

export const ENGINE_MODULES: readonly EngineModule[] = [
  'search',
  'purchases',
  'versions',
  'download',
]

export const BUILD_CHANNELS = ['stable-patch', 'nightly', 'nightly-patch'] as const
export type BuildChannel = (typeof BUILD_CHANNELS)[number]
export type PatchedChannel = Exclude<BuildChannel, 'nightly'>

export function isBuildChannel(value: unknown): value is BuildChannel {
  return BUILD_CHANNELS.some((channel) => channel === value)
}

/** Empty means the existing custom/system engine, or inherit for a module. */
export function safeEngineSelection(value: unknown): string {
  return isBuildChannel(value) ? value : safeVersionString(value)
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
