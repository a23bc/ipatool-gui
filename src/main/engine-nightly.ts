import type { BuildChannel } from '../shared/engine'

export const NIGHTLY_REPO = 'a23bc/ipatool-nightly'
export const GUI_SESSION_PATCH = 'gui-encrypted-session-v1'
export const channelBase = (channel: BuildChannel): string =>
  `https://github.com/${NIGHTLY_REPO}/releases/download/${channel}`
export const NIGHTLY_BASE = channelBase('nightly')

export interface NightlyBuild {
  channel: BuildChannel
  version: string
  upstreamRef: string
  upstreamCommit: string
  builtAt: string
  target: string
  asset: string
  sha256: string
  size: number
  guiSessionProtocol: number
  recipe: string | null
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid engine build manifest')
  return value as Record<string, unknown>
}

/** Source, patch capability and asset URLs must match the requested channel. */
export function parseBuildManifest(
  value: unknown,
  target: string,
  channel: BuildChannel,
): NightlyBuild {
  const manifest = record(value)
  const { version, upstream_commit: commit, built_at: builtAt, upstream_ref: ref } = manifest
  const patched = channel !== 'nightly'
  const protocol = manifest.gui_session_protocol ?? 0
  const patches = manifest.source_patches ?? []
  const recipe = manifest.build_recipe_sha256 ?? null
  const pattern = new RegExp(
    `^\\d+\\.\\d+\\.\\d+-${channel}\\.\\d{8}\\.\\d+\\.\\d+\\+[a-f0-9]{12}$`,
  )
  if (
    manifest.schema_version !== 1 ||
    manifest.channel !== channel ||
    manifest.upstream_repository !== 'majd/ipatool' ||
    (channel === 'stable-patch'
      ? typeof ref !== 'string' || !/^v?\d+\.\d+\.\d+$/.test(ref)
      : ref !== 'main') ||
    manifest.build_repository !== NIGHTLY_REPO ||
    typeof version !== 'string' ||
    !pattern.test(version) ||
    (channel === 'stable-patch' &&
      !version.startsWith(`${String(ref).replace(/^v/, '')}-stable-patch.`)) ||
    typeof commit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    !version.endsWith(`+${commit.slice(0, 12)}`) ||
    typeof builtAt !== 'string' ||
    !Number.isFinite(Date.parse(builtAt)) ||
    protocol !== (patched ? 1 : 0) ||
    !Array.isArray(patches) ||
    JSON.stringify(patches) !== JSON.stringify(patched ? [GUI_SESSION_PATCH] : []) ||
    (patched && (typeof recipe !== 'string' || !/^[a-f0-9]{64}$/.test(recipe))) ||
    (recipe !== null && (typeof recipe !== 'string' || !/^[a-f0-9]{64}$/.test(recipe))) ||
    !Array.isArray(manifest.assets)
  )
    throw new Error('Invalid engine channel source or patch identity')
  const matches = manifest.assets.filter((entry: unknown) => record(entry).target === target)
  if (matches.length !== 1) throw new Error(`No unique ${channel} build for ${target}`)
  const asset = record(matches[0])
  const name = `ipatool-${channel}-${target}.tar.gz`
  const base = channelBase(channel)
  if (
    asset.version !== version ||
    asset.upstream_commit !== commit ||
    asset.channel !== channel ||
    asset.upstream_repository !== manifest.upstream_repository ||
    asset.build_repository !== NIGHTLY_REPO ||
    (patched &&
      (asset.upstream_ref !== ref ||
        asset.gui_session_protocol !== protocol ||
        asset.build_recipe_sha256 !== recipe ||
        JSON.stringify(asset.source_patches) !== JSON.stringify(patches))) ||
    asset.asset !== name ||
    asset.url !== `${base}/${name}` ||
    asset.checksum_url !== `${base}/${name}.sha256sum` ||
    typeof asset.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(asset.sha256) ||
    typeof asset.size !== 'number' ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0
  )
    throw new Error('Invalid engine channel asset identity')
  return {
    channel,
    version,
    upstreamRef: String(ref),
    upstreamCommit: commit,
    builtAt,
    target,
    asset: name,
    sha256: asset.sha256,
    size: asset.size,
    guiSessionProtocol: patched ? 1 : 0,
    recipe: recipe as string | null,
  }
}

export function parseNightlyManifest(value: unknown, target: string): NightlyBuild {
  return parseBuildManifest(value, target, 'nightly')
}
