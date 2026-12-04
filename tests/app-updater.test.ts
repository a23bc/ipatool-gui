import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { updateAsset, updateChecksum } from '@main/app-update-plan'

const mocks = vi.hoisted(() => ({
  root: '',
  packaged: true,
  mirror: '',
  check: vi.fn(),
  fetchText: vi.fn(),
  fetchToFile: vi.fn(),
  install: vi.fn(),
  quit: vi.fn(),
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => mocks.root,
    get isPackaged() {
      return mocks.packaged
    },
    quit: mocks.quit,
  },
}))
vi.mock('@main/update', () => ({ APP_REPO: 'a23bc/ipatool-gui', checkAppUpdate: mocks.check }))
vi.mock('@main/settings', () => ({
  settingsStore: { getInternal: () => ({ githubMirror: mocks.mirror }) },
}))
vi.mock('@main/http', () => ({
  fetchText: mocks.fetchText,
  fetchToFile: mocks.fetchToFile,
  applyMirror: (url: string, mirror: string) => (mirror ? mirror + '/' + url : url),
}))
vi.mock('@main/app-installer', () => ({ installVerifiedUpdate: mocks.install }))
import { AppUpdater } from '@main/app-updater'

const bytes = Buffer.from('test GUI update package')
const digest = createHash('sha256').update(bytes).digest('hex')
let updater: AppUpdater
let name: string
beforeEach(async () => {
  vi.clearAllMocks()
  mocks.root = await mkdtemp(path.join(os.tmpdir(), 'gui-update-test-'))
  mocks.packaged = true
  mocks.mirror = ''
  vi.stubEnv('PORTABLE_EXECUTABLE_FILE', undefined)
  vi.stubEnv('APPIMAGE', undefined)
  name = updateAsset('0.5.0', process.platform, process.arch)
  updater = new AppUpdater()
  mocks.check.mockResolvedValue({ latest: '0.5.0', hasUpdate: true, error: null })
  mocks.fetchText.mockResolvedValue(digest + '  ' + name + '\n')
  mocks.fetchToFile.mockImplementation(async (_url, file, options) => {
    await writeFile(file, bytes)
    options.onProgress(bytes.length, bytes.length)
  })
  mocks.install.mockResolvedValue('installer-opened')
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await rm(mocks.root, { recursive: true, force: true })
})

describe('GUI update asset and checksum selection', () => {
  it.each([
    ['darwin', 'x64', false, false, 'mac-x64.dmg'],
    ['darwin', 'arm64', false, false, 'mac-arm64.dmg'],
    ['win32', 'x64', false, false, 'win-x64-setup.exe'],
    ['win32', 'x64', true, false, 'win-x64-portable.exe'],
    ['linux', 'x64', false, true, 'x86_64.AppImage'],
    ['linux', 'arm64', false, true, 'arm64.AppImage'],
    ['linux', 'x64', false, false, 'amd64.deb'],
    ['linux', 'arm64', false, false, 'arm64.deb'],
  ])('selects %s %s without crossing platforms', (platform, arch, portable, image, suffix) => {
    expect(updateAsset('0.5.0', platform, arch, portable, image)).toBe(
      'ipatool-gui-0.5.0-' + suffix,
    )
  })
  it('rejects invalid versions, unsupported platforms and ambiguous manifests', () => {
    for (const version of ['../evil', '0.5.0-rc1', 'v0.5.0', '0.5.0\n'])
      expect(() => updateAsset(version, 'darwin', 'x64')).toThrow()
    expect(() => updateAsset('0.5.0', 'win32', 'arm64')).toThrow()
    expect(() => updateAsset('0.5.0', 'darwin', 'ia32')).toThrow()
    expect(() => updateChecksum('0'.repeat(64) + '  other', name)).toThrow()
    expect(() => updateChecksum((digest + '  ' + name + '\n').repeat(2), name)).toThrow()
    expect(() => updateChecksum('x'.repeat(128 * 1024 + 1), name)).toThrow()
    expect(updateChecksum(digest.toUpperCase() + ' *' + name + '\r\n', name)).toBe(digest)
  })
})
describe('GUI update lifecycle', () => {
  it('keeps the installation lock until exit, including repeated IPC calls', async () => {
    await updater.download()
    vi.useFakeTimers()
    mocks.install.mockResolvedValue('installing')
    expect((await updater.install()).state).toBe('installing')
    await updater.install()
    await updater.download()
    expect(mocks.install).toHaveBeenCalledTimes(1)
    expect(mocks.check).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(500)
    expect(mocks.quit).toHaveBeenCalledTimes(1)
  })
  it('downloads from the GUI repository, verifies, and installs only on request', async () => {
    const states: string[] = []
    updater.on('state', (state) => states.push(state.state))
    expect((await updater.download()).state).toBe('downloaded')
    expect(states).toEqual(
      expect.arrayContaining(['checking', 'downloading', 'verifying', 'downloaded']),
    )
    expect(mocks.install).not.toHaveBeenCalled()
    expect(mocks.fetchText).toHaveBeenCalledWith(
      'https://github.com/a23bc/ipatool-gui/releases/download/v0.5.0/SHA256SUMS.txt',
      expect.anything(),
    )
    expect(mocks.fetchToFile.mock.calls[0]![0]).not.toContain('ipatool-nightly')
    expect((await updater.install()).state).toBe('installer-opened')
    expect(mocks.install.mock.calls[0]![1]).toBe('0.5.0')
  })
  it('refuses modified downloads and removes partial data', async () => {
    mocks.fetchToFile.mockImplementation(async (_url, file) => writeFile(file, 'corrupt'))
    expect((await updater.download()).state).toBe('error')
    expect(await readdir(path.join(mocks.root, 'updates'))).toEqual([])
    await expect(updater.install()).rejects.toThrow('Download and verify')
    expect(mocks.install).not.toHaveBeenCalled()
  })
  it('detects tampering after download, immediately before installation', async () => {
    await updater.download()
    const dirs = await readdir(path.join(mocks.root, 'updates'))
    const file = path.join(mocks.root, 'updates', dirs[0]!, name)
    expect(await readFile(file)).toEqual(bytes)
    await writeFile(file, 'changed')
    expect((await updater.install()).error).toContain('changed after verification')
    expect(mocks.install).not.toHaveBeenCalled()
  })
  it('falls back from a corrupt mirror but never mirrors the checksum', async () => {
    mocks.mirror = 'https://mirror.example'
    mocks.fetchToFile.mockImplementation(async (url, file) =>
      writeFile(file, url.startsWith(mocks.mirror) ? 'bad mirror' : bytes),
    )
    expect((await updater.download()).state).toBe('downloaded')
    expect(mocks.fetchToFile).toHaveBeenCalledTimes(2)
    expect(mocks.fetchText.mock.calls[0]![0]).toMatch(/^https:\/\/github.com\//)
  })
  it('serializes downloads and cancellation never launches an installer', async () => {
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    mocks.fetchToFile.mockImplementation(async (_url, _file, options) => {
      started()
      await new Promise((_resolve, reject) =>
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        }),
      )
    })
    const first = updater.download()
    await ready
    expect((await updater.download()).state).toBe('downloading')
    expect(mocks.check).toHaveBeenCalledTimes(1)
    updater.cancel()
    expect((await first).state).toBe('idle')
    expect(await readdir(path.join(mocks.root, 'updates'))).toEqual([])
    expect(mocks.install).not.toHaveBeenCalled()
  })
  it('reports an automatic timeout instead of treating it as a user cancellation', async () => {
    vi.useFakeTimers()
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    mocks.fetchToFile.mockImplementation(async (_url, _file, options) => {
      started()
      await new Promise((_resolve, reject) =>
        options.signal.addEventListener('abort', () => reject(options.signal.reason), {
          once: true,
        }),
      )
    })
    const download = updater.download()
    await ready
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(await download).toMatchObject({
      state: 'error',
      error: expect.stringContaining('timed out'),
    })
  })
  it('rejects dev installs, bad manifests, server errors, and non-stable versions', async () => {
    mocks.packaged = false
    expect((await updater.download()).state).toBe('error')
    expect(mocks.check).not.toHaveBeenCalled()
    mocks.packaged = true
    mocks.check.mockResolvedValueOnce({ latest: null, hasUpdate: false, error: 'offline' })
    expect((await updater.download()).error).toContain('offline')
    mocks.fetchText.mockResolvedValueOnce('invalid manifest')
    expect((await updater.download()).error).toContain('checksum')
    mocks.check.mockResolvedValueOnce({ latest: '0.5.0-rc1', hasUpdate: true, error: null })
    expect((await updater.download()).error).toContain('stable update version')
  })
  it('does nothing when no newer release exists and reports installer failures', async () => {
    mocks.check.mockResolvedValueOnce({ latest: '0.4.0', hasUpdate: false, error: null })
    expect((await updater.download()).state).toBe('idle')
    expect(mocks.fetchText).not.toHaveBeenCalled()
    await updater.download()
    mocks.install.mockRejectedValue(new Error('permission denied'))
    expect((await updater.install()).error).toContain('permission denied')
  })
})
