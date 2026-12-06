/** The renderer never supplies a URL, executable path or checksum. */
export function updateAsset(
  version: string,
  platform: string,
  arch: string,
  portable = false,
  appImage = false,
): string {
  if (version !== version.trim() || !/^\d+\.\d+\.\d+$/.test(version))
    throw new Error('Invalid stable update version')
  if (arch !== 'x64' && arch !== 'arm64') throw new Error('Unsupported update architecture')
  const base = 'ipatool-gui-' + version + '-'
  if (platform === 'darwin') return base + 'mac-' + arch + '.dmg'
  if (platform === 'win32' && arch === 'x64')
    return base + 'win-x64-' + (portable ? 'portable' : 'setup') + '.exe'
  if (platform === 'linux') {
    if (appImage) return base + (arch === 'x64' ? 'x86_64' : 'arm64') + '.AppImage'
    return base + (arch === 'x64' ? 'amd64' : 'arm64') + '.deb'
  }
  throw new Error('Unsupported update platform')
}
export function updateChecksum(manifest: string, name: string): string {
  if (manifest.length > 128 * 1024) throw new Error('Update manifest is too large')
  const matches = manifest.split(/\r?\n/).flatMap((line) => {
    const match = /^([a-fA-F0-9]{64}) [ *]([^/\\]+)$/.exec(line)
    return match?.[2] === name ? [match[1]!.toLowerCase()] : []
  })
  if (matches.length !== 1) throw new Error('No unique checksum for the update package')
  return matches[0]!
}
