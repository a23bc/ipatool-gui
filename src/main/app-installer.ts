import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, copyFile, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { app, shell } from 'electron'

const exec = promisify(execFile)
// Variable values are positional arguments, never shell source.
export const POSIX_REPLACE = `#!/bin/sh
set -eu
parent_pid="$1"; staged="$2"; target="$3"; backup="$4"; mode="$5"; work="$6"; user_data="$7"
count=0
while kill -0 "$parent_pid" 2>/dev/null; do
  count=$((count + 1))
  [ "$count" -le 120 ] || exit 1
  sleep 0.5
done
[ -e "$staged" ] && [ -e "$target" ] && [ ! -e "$backup" ] || exit 1
mv "$target" "$backup" || exit 1
if ! mv "$staged" "$target"; then mv "$backup" "$target"; exit 1; fi
ready="$work/ready"
if [ "$mode" = mac ]; then
  "$target/Contents/MacOS/IPATool GUI" "--user-data-dir=$user_data" "--gui-update-ready=$ready" >/dev/null 2>&1 &
else
  "$target" "--user-data-dir=$user_data" "--gui-update-ready=$ready" >/dev/null 2>&1 &
fi
new_pid=$!
count=0
while [ ! -f "$ready" ] && kill -0 "$new_pid" 2>/dev/null; do
  count=$((count + 1))
  [ "$count" -le 300 ] || break
  sleep 0.1
done
if [ -f "$ready" ]; then
  rm -rf "$backup" "$work"
else
  kill "$new_pid" 2>/dev/null || true
  sleep 0.2
  kill -9 "$new_pid" 2>/dev/null || true
  rm -rf "$target"; mv "$backup" "$target"
  if [ "$mode" = mac ]; then
    "$target/Contents/MacOS/IPATool GUI" "--user-data-dir=$user_data" --gui-update-failed >/dev/null 2>&1 &
  else
    "$target" "--user-data-dir=$user_data" --gui-update-failed >/dev/null 2>&1 &
  fi
  exit 1
fi
`
export const WINDOWS_REPLACE = `param([int]$ParentProcessId, [string]$Staged, [string]$Target, [string]$Backup, [string]$UserData, [string]$Work)
$ErrorActionPreference = 'Stop'
$parent = Get-Process -Id $ParentProcessId -ErrorAction SilentlyContinue
if ($parent) { if (-not $parent.WaitForExit(60000)) { exit 1 } }
if (Test-Path -LiteralPath $Backup) { exit 1 }
Move-Item -LiteralPath $Target -Destination $Backup
$next = $null
try {
  Move-Item -LiteralPath $Staged -Destination $Target
  $ready = Join-Path $Work 'ready'
  $next = Start-Process -FilePath $Target -ArgumentList @(('"--user-data-dir=' + $UserData + '"'), ('"--gui-update-ready=' + $ready + '"')) -PassThru
  $deadline = (Get-Date).AddSeconds(30)
  while (-not (Test-Path -LiteralPath $ready) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 100
    if ($next.HasExited) { break }
  }
  if (-not (Test-Path -LiteralPath $ready)) { throw 'Updated application did not start' }
} catch {
  if ($next -and -not $next.HasExited) {
    Stop-Process -Id $next.Id -Force -ErrorAction SilentlyContinue
    $next.WaitForExit(5000) | Out-Null
  }
  if (Test-Path -LiteralPath $Target) { Remove-Item -LiteralPath $Target -Force }
  Move-Item -LiteralPath $Backup -Destination $Target
  Start-Process -FilePath $Target -ArgumentList @(('"--user-data-dir=' + $UserData + '"'), '--gui-update-failed')
  exit 1
}
Remove-Item -LiteralPath $Work -Recurse -Force
`

async function launch(binary: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}
async function openInstaller(file: string): Promise<'installer-opened'> {
  const error = await shell.openPath(file)
  if (error) throw new Error(error)
  return 'installer-opened'
}

export interface InstallRuntime {
  platform: string
  arch: string
  executable: string
  userData: string
  portable?: string
  appImage?: string
}
/** Returns before quitting; the detached helper waits for the old process. */
export async function installVerifiedUpdate(
  file: string,
  version: string,
  runtime: InstallRuntime = {
    platform: process.platform,
    arch: process.arch,
    executable: app.getPath('exe'),
    userData: app.getPath('userData'),
    portable: process.env.PORTABLE_EXECUTABLE_FILE,
    appImage: process.env.APPIMAGE,
  },
): Promise<'installing' | 'installer-opened'> {
  if (!app.isPackaged) throw new Error('Install updates from a packaged application')
  if (runtime.platform === 'win32') {
    const portable = runtime.portable
    if (portable) {
      const work = await mkdtemp(path.join(path.dirname(portable), '.ipatool-update-'))
      const staged = path.join(work, 'update.exe')
      try {
        await copyFile(file, staged)
        const script = path.join(work, 'replace-portable.ps1')
        await writeFile(script, '\ufeff' + WINDOWS_REPLACE, { mode: 0o600 })
        await launch('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-ParentProcessId',
          String(process.pid),
          '-Staged',
          staged,
          '-Target',
          portable,
          '-Backup',
          path.join(work, 'previous.exe'),
          '-UserData',
          runtime.userData,
          '-Work',
          work,
        ])
      } catch (error) {
        await rm(work, { recursive: true, force: true })
        throw error
      }
    } else {
      // NSIS performs its normal per-user install and elevation checks.
      await launch(file, ['--updated'])
    }
    return 'installing'
  }
  if (runtime.platform === 'linux') {
    const target = runtime.appImage
    if (!target) return openInstaller(file)
    const work = await mkdtemp(path.join(path.dirname(target), '.ipatool-update-'))
    const staged = path.join(work, 'update.AppImage')
    try {
      const input = await open(file, 'r')
      try {
        const header = Buffer.alloc(24)
        await input.read(header, 0, header.length, 0)
        if (header.subarray(0, 4).toString('hex') !== '7f454c46')
          throw new Error('Invalid AppImage')
        const cpu = header.readUInt16LE(18)
        if (cpu !== (runtime.arch === 'arm64' ? 183 : 62))
          throw new Error('Update architecture mismatch')
      } finally {
        await input.close()
      }
      await copyFile(file, staged)
      await chmod(staged, 0o755)
      const script = path.join(work, 'replace.sh')
      await writeFile(script, POSIX_REPLACE, { mode: 0o700 })
      await launch('/bin/sh', [
        script,
        String(process.pid),
        staged,
        target,
        path.join(work, 'previous.AppImage'),
        'linux',
        work,
        runtime.userData,
      ])
      return 'installing'
    } catch (error) {
      await rm(work, { recursive: true, force: true })
      throw error
    }
  }
  if (runtime.platform !== 'darwin') throw new Error('Unsupported update platform')
  const target = path.resolve(path.dirname(runtime.executable), '..', '..')
  // A mounted DMG or Gatekeeper-translocated copy cannot update itself in place.
  if (
    !target.endsWith('.app') ||
    target.startsWith('/Volumes/') ||
    target.includes('/AppTranslocation/')
  )
    return openInstaller(file)
  let work: string
  try {
    work = await mkdtemp(path.join(path.dirname(target), '.ipatool-update-'))
  } catch {
    return openInstaller(file)
  }
  const mount = path.join(path.dirname(file), 'mounted-update')
  const staged = path.join(work, 'IPATool GUI.app')
  let attached = false
  try {
    await mkdir(mount, { recursive: true, mode: 0o700 })
    await exec(
      '/usr/bin/hdiutil',
      ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, file],
      { timeout: 60_000 },
    )
    attached = true
    const source = path.join(mount, 'IPATool GUI.app')
    const plist = path.join(source, 'Contents', 'Info.plist')
    const id = await exec('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', plist])
    const found = await exec('/usr/libexec/PlistBuddy', [
      '-c',
      'Print :CFBundleShortVersionString',
      plist,
    ])
    if (id.stdout.trim() !== 'dev.ipatoolgui.desktop' || found.stdout.trim() !== version)
      throw new Error('Update app identity mismatch')
    const binaryArch = await exec('/usr/bin/lipo', [
      '-archs',
      path.join(source, 'Contents', 'MacOS', 'IPATool GUI'),
    ])
    if (
      !binaryArch.stdout
        .trim()
        .split(/\s+/)
        .includes(runtime.arch === 'x64' ? 'x86_64' : runtime.arch)
    )
      throw new Error('Update architecture mismatch')
    await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', source], { timeout: 60_000 })
    await exec('/usr/bin/ditto', [source, staged], { timeout: 120_000 })
    // The user explicitly requested this verified update; preserve its signature.
    await exec('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', staged])
    await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged], { timeout: 60_000 })
    const script = path.join(work, 'replace.sh')
    await writeFile(script, POSIX_REPLACE, { mode: 0o700 })
    await launch('/bin/sh', [
      script,
      String(process.pid),
      staged,
      target,
      path.join(work, 'previous.app'),
      'mac',
      work,
      runtime.userData,
    ])
    return 'installing'
  } catch (error) {
    await rm(work, { recursive: true, force: true })
    throw error
  } finally {
    if (attached)
      await exec('/usr/bin/hdiutil', ['detach', mount], { timeout: 30_000 })
        .then(() => rm(mount, { force: true, recursive: true }))
        .catch(() => {})
  }
}

/** A successful first window tells the detached helper it may discard the backup. */
export async function markUpdatedAppReady(): Promise<void> {
  const marker = app.commandLine.getSwitchValue('gui-update-ready')
  if (!marker || path.basename(marker) !== 'ready') return
  const work = path.dirname(marker)
  if (!/^\.ipatool-update-[a-zA-Z0-9]+$/.test(path.basename(work))) return
  const target =
    process.platform === 'darwin'
      ? path.resolve(path.dirname(app.getPath('exe')), '..', '..')
      : process.env.APPIMAGE || process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe')
  if (path.dirname(work) !== path.dirname(target)) return
  await writeFile(marker, 'ready', { flag: 'wx', mode: 0o600 })
}
