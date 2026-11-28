export const NIGHTLY_REPO = 'a23bc/ipatool-nightly'
export const NIGHTLY_BASE = `https://github.com/${NIGHTLY_REPO}/releases/download/nightly`

export interface NightlyBuild {
  version: string
  upstreamCommit: string
  builtAt: string
  target: string
  asset: string
  sha256: string
  size: number
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid nightly manifest')
  return value as Record<string, unknown>
}

/** Only the configured build repository and upstream are trusted, never remote URLs. */
export function parseNightlyManifest(value: unknown, target: string): NightlyBuild {
  const manifest = record(value)
  const { version, upstream_commit: commit, built_at: builtAt } = manifest
  if (
    manifest.schema_version !== 1 ||
    manifest.channel !== 'nightly' ||
    manifest.upstream_repository !== 'majd/ipatool' ||
    manifest.upstream_ref !== 'main' ||
    manifest.build_repository !== NIGHTLY_REPO ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+\.\d+\+[a-f0-9]{12}$/.test(version) ||
    typeof commit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    !version.endsWith(`+${commit.slice(0, 12)}`) ||
    typeof builtAt !== 'string' ||
    !Number.isFinite(Date.parse(builtAt)) ||
    !Array.isArray(manifest.assets)
  )
    throw new Error('Invalid nightly source identity')
  const matches = manifest.assets.filter((entry: unknown) => record(entry).target === target)
  if (matches.length !== 1) throw new Error(`No unique nightly build for ${target}`)
  const asset = record(matches[0])
  const name = `ipatool-nightly-${target}.tar.gz`
  if (
    asset.version !== version ||
    asset.upstream_commit !== commit ||
    asset.channel !== 'nightly' ||
    asset.upstream_repository !== manifest.upstream_repository ||
    asset.build_repository !== NIGHTLY_REPO ||
    asset.asset !== name ||
    asset.url !== `${NIGHTLY_BASE}/${name}` ||
    asset.checksum_url !== `${NIGHTLY_BASE}/${name}.sha256sum` ||
    typeof asset.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(asset.sha256) ||
    typeof asset.size !== 'number' ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0
  ) {
    throw new Error('Invalid nightly asset identity')
  }
  return {
    version,
    upstreamCommit: commit,
    builtAt,
    target,
    asset: name,
    sha256: asset.sha256,
    size: asset.size,
  }
}
