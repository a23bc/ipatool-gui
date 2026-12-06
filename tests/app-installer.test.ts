import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import path from 'node:path'
import os from 'node:os'

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  spawn: vi.fn(),
  open: vi.fn(),
  packaged: true,
  marker: '',
  executable: '',
}))
vi.mock('electron', () => ({
  app: {
    commandLine: { getSwitchValue: () => mocks.marker },
    getPath: () => mocks.executable,
    get isPackaged() {
      return mocks.packaged
    },
  },
  shell: { openPath: mocks.open },
}))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: mocks.exec })
  return { ...actual, execFile, spawn: mocks.spawn }
})
import {
  installVerifiedUpdate,
  markUpdatedAppReady,
  POSIX_REPLACE,
  type InstallRuntime,
} from '@main/app-installer'

let root: string
let file: string
let runtime: InstallRuntime
beforeEach(async () => {
  vi.clearAllMocks()
  mocks.packaged = true
  mocks.marker = ''
  root = await mkdtemp(path.join(os.tmpdir(), 'gui-installer-'))
  file = path.join(root, 'verified.dmg')
  await writeFile(file, 'verified payload')
  runtime = {
    platform: 'darwin',
    arch: 'x64',
    executable: path.join(
      root,
      'Applications',
      'IPATool GUI.app',
      'Contents',
      'MacOS',
      'IPATool GUI',
    ),
    userData: path.join(root, 'user-data'),
  }
  await mkdir(path.dirname(path.dirname(path.dirname(runtime.executable))), { recursive: true })
  mocks.executable = runtime.executable
  mocks.open.mockResolvedValue('')
  mocks.exec.mockImplementation(async (binary, args) => ({
    stdout: binary.endsWith('PlistBuddy')
      ? args.includes('Print :CFBundleIdentifier')
        ? 'dev.ipatoolgui.desktop\n'
        : '0.5.0\n'
      : binary.endsWith('lipo')
        ? 'x86_64\n'
        : '',
    stderr: '',
  }))
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
    queueMicrotask(() => child.emit('spawn'))
    return child
  })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('platform update installers', () => {
  it('writes readiness only inside a sibling update staging directory', async () => {
    if (process.platform !== 'darwin') mocks.executable = path.join(root, 'Applications', 'ipatool')
    const work = await mkdtemp(path.join(root, 'Applications', '.ipatool-update-'))
    mocks.marker = path.join(work, 'ready')
    await markUpdatedAppReady()
    expect(await readFile(mocks.marker, 'utf8')).toBe('ready')
    const wrong = await mkdtemp(path.join(root, '.ipatool-update-'))
    mocks.marker = path.join(wrong, 'ready')
    await markUpdatedAppReady()
    expect(await readdir(wrong)).toEqual([])
    mocks.marker = path.join(work, 'other')
    await markUpdatedAppReady()
    expect(await readdir(work)).toEqual(['ready'])
  })
  it('stages and verifies macOS before scheduling a detached replacement', async () => {
    expect(await installVerifiedUpdate(file, '0.5.0', runtime)).toBe('installing')
    expect(mocks.exec.mock.calls.filter((c) => String(c[0]).endsWith('codesign'))).toHaveLength(2)
    expect(mocks.exec.mock.calls.find((c) => String(c[0]).endsWith('hdiutil'))![1]).toEqual(
      expect.arrayContaining(['-readonly', '-nobrowse']),
    )
    const call = mocks.spawn.mock.calls[0]!
    expect(call[0]).toBe('/bin/sh')
    expect(call[1]).toContain(runtime.userData)
    expect(mocks.exec.mock.calls.at(-1)![1]).toContain('detach')
  })
  it('rejects another app or architecture without launching a helper', async () => {
    mocks.exec.mockResolvedValue({ stdout: 'wrong identity', stderr: '' })
    await expect(installVerifiedUpdate(file, '0.5.0', runtime)).rejects.toThrow('identity mismatch')
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(await readdir(path.join(root, 'Applications'))).toEqual(['IPATool GUI.app'])
  })
  it('opens the DMG when running from a mounted volume rather than replacing that copy', async () => {
    runtime.executable = '/Volumes/IPATool GUI/IPATool GUI.app/Contents/MacOS/IPATool GUI'
    expect(await installVerifiedUpdate(file, '0.5.0', runtime)).toBe('installer-opened')
    expect(mocks.open).toHaveBeenCalledWith(file)
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
  it('reports installer launch errors and never schedules a replacement for a dev app', async () => {
    mocks.packaged = false
    await expect(installVerifiedUpdate(file, '0.5.0', runtime)).rejects.toThrow('packaged')
    mocks.packaged = true
    runtime.platform = 'linux'
    mocks.open.mockResolvedValue('No package installer')
    await expect(installVerifiedUpdate(file, '0.5.0', runtime)).rejects.toThrow(
      'No package installer',
    )
  })
  it('uses NSIS for installed Windows apps and a staged helper for single-file portable apps', async () => {
    runtime.platform = 'win32'
    expect(await installVerifiedUpdate(file, '0.5.0', runtime)).toBe('installing')
    expect(mocks.spawn.mock.calls[0]![0]).toBe(file)
    runtime.portable = path.join(root, 'Portable App.exe')
    await writeFile(runtime.portable, 'previous')
    expect(await installVerifiedUpdate(file, '0.5.0', runtime)).toBe('installing')
    const call = mocks.spawn.mock.calls[1]!
    expect(call[0]).toBe('powershell.exe')
    expect(call[1]).toContain(runtime.portable)
    expect(call[1]).toContain(runtime.userData)
    expect(await readFile(call[1][call[1].indexOf('-Staged') + 1], 'utf8')).toBe('verified payload')
    expect(await readFile(runtime.portable, 'utf8')).toBe('previous')
  })
  it('checks AppImage architecture, stages on the target filesystem and keeps the original until exit', async () => {
    runtime.platform = 'linux'
    runtime.appImage = path.join(root, 'AppImage')
    await writeFile(runtime.appImage, 'previous')
    const elf = Buffer.alloc(64)
    elf.write('7f454c46', 0, 'hex')
    elf.writeUInt16LE(62, 18)
    await writeFile(file, elf)
    expect(await installVerifiedUpdate(file, '0.5.0', runtime)).toBe('installing')
    expect(mocks.spawn.mock.calls[0]![1]).toContain(runtime.appImage)
    expect(await readFile(runtime.appImage, 'utf8')).toBe('previous')
    runtime.arch = 'arm64'
    await expect(installVerifiedUpdate(file, '0.5.0', runtime)).rejects.toThrow(
      'architecture mismatch',
    )
  })
})

// Real shell execution, confined to disposable fake applications. No GUI or Apple credentials.
describe('replacement helper rollback', () => {
  async function helper(
    stagedSource: string,
  ): Promise<{ target: string; work: string; script: string }> {
    const work = path.join(root, 'staging')
    await mkdir(work)
    const target = path.join(root, "App $(touch UNEXPECTED) 'quoted'.AppImage")
    await writeFile(target, '#!/bin/sh\nsleep 2\n')
    await chmod(target, 0o755)
    const staged = path.join(work, 'next')
    await writeFile(staged, stagedSource)
    await chmod(staged, 0o755)
    const script = path.join(work, 'replace.sh')
    await writeFile(script, POSIX_REPLACE)
    return { target, work, script }
  }
  it('replaces paths literally and removes staging only after a successful launch', async () => {
    const { target, work, script } = await helper(
      '#!/bin/sh\nfor arg in "$@"; do case "$arg" in --gui-update-ready=*) marker="$(printf %s "$arg" | cut -d= -f2-)"; printf ready > "$marker";; esac; done\nsleep 3\n',
    )
    const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    await promisify(real.execFile)('/bin/sh', [
      script,
      '2147483647',
      path.join(work, 'next'),
      target,
      path.join(work, 'previous'),
      'linux',
      work,
      runtime.userData,
    ])
    expect(await readFile(target, 'utf8')).toContain('sleep 3')
    expect(await readdir(root)).not.toContain('UNEXPECTED')
    expect(await readdir(root)).not.toContain('staging')
  })
  it('restores the previous app when launching the new app fails', async () => {
    const { target, work, script } = await helper('#!/bin/sh\nexit 1\n')
    const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    await expect(
      promisify(real.execFile)('/bin/sh', [
        script,
        '2147483647',
        path.join(work, 'next'),
        target,
        path.join(work, 'previous'),
        'linux',
        work,
        runtime.userData,
      ]),
    ).rejects.toThrow()
    expect(await readFile(target, 'utf8')).toContain('sleep 2')
  })
})
