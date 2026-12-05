import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import type { Settings } from '@shared/types'
import { engineModuleForTask, safeEngineSelection, type BuildChannel } from '@shared/engine'
import { parseVersion } from '@shared/ipatool/parse'

const state = vi.hoisted(() => ({
  root: '',
  settings: {
    ipatoolPath: '/custom/ipatool',
    engineVersion: '',
    defaultEngine: '',
    githubMirror: '',
    autoInstallEngine: true,
    moduleEngines: { search: '', purchases: '', versions: '', download: '' },
  } as Settings,
  files: new Map<string, string | Uint8Array>(),
  manifest: null as unknown,
  downloads: [] as string[],
  requests: [] as string[],
}))
vi.mock('electron', () => ({ app: { getPath: () => state.root, isReady: () => false } }))
vi.mock('@main/settings', () => ({
  settingsStore: {
    getInternal: () => state.settings,
    update: (patch: Partial<Settings>) => Object.assign(state.settings, patch),
  },
}))
vi.mock('@main/paths', () => ({
  isExecutable: async (file: string) => {
    try {
      await access(file)
      return true
    } catch {
      return false
    }
  },
  isIpatoolBinaryPath: () => true,
  isWindows: () => process.platform === 'win32',
  lookupOnPath: vi.fn(async () => '/unwanted/path/ipatool'),
  managedBinaryPath: () => path.join(state.root, 'bin', 'ipatool'),
  managedDir: () => path.join(state.root, 'bin'),
  resolveEngine: async () => ({ path: '/custom/ipatool', source: 'settings' }),
  expandUserPath: (p: string) => p,
}))
vi.mock('@main/runner', () => ({
  run: async (binary: string) => ({
    code: 0,
    stdout: binary === '/custom/ipatool' ? 'ipatool version 2.7.0' : await readFile(binary, 'utf8'),
    stderr: '',
  }),
}))
vi.mock('@main/http', () => ({
  HttpError: class HttpError extends Error {},
  describeHttpError: (error: Error) => error.message,
  applyMirror: (url: string, mirror: string) => (mirror ? mirror + url : url),
  fetchJson: async (url: string) => {
    state.requests.push(url)
    return state.manifest
  },
  fetchText: async (url: string) => {
    state.requests.push(url)
    const value = state.files.get(url)
    if (typeof value !== 'string') throw new Error('No checksum')
    return value
  },
  fetchBuffer: async (url: string) => {
    state.downloads.push(url)
    const value = state.files.get(url)
    if (!(value instanceof Uint8Array)) throw new Error('No asset')
    return value
  },
  fetchTextWithFinalUrl: async () => {
    throw new Error('offline')
  },
}))

import { EngineManager, platformTokens } from '@main/engine'
import {
  NIGHTLY_BASE,
  NIGHTLY_REPO,
  channelBase,
  parseBuildManifest,
  parseNightlyManifest,
} from '@main/engine-nightly'
import { lookupOnPath } from '@main/paths'

const target = (() => {
  const t = platformTokens()!
  return t.os + '-' + t.arch
})()
const commit = 'a'.repeat(40)
const version = (run = 1) => '2.8.1-nightly.20261129.' + run + '.1+' + commit.slice(0, 12)

function archive(files: Record<string, string>): Buffer {
  const parts: Buffer[] = []
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text)
    const header = Buffer.alloc(512)
    header.write(name)
    header.write('0000755\0', 100)
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
    header.fill(32, 148, 156)
    header.write('0', 156)
    header.write('ustar\0', 257)
    const sum = header.reduce((a, b) => a + b, 0)
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    parts.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))
}

function publish(stable: string): void {
  const asset = 'ipatool-' + stable + '-' + target + '.tar.gz'
  const url = 'https://github.com/majd/ipatool/releases/download/v' + stable + '/' + asset
  const bytes = archive({
    ['bin/ipatool' + (process.platform === 'win32' ? '.exe' : '')]: 'ipatool version ' + stable,
  })
  state.files.set(url, bytes)
  state.files.set(
    url + '.sha256sum',
    createHash('sha256').update(bytes).digest('hex') + '  ' + asset,
  )
}

function publishNightly(run = 1, archiveCommit = commit): ReturnType<typeof nightlyManifest> {
  const bytes = archive({
    ['bin/ipatool' + (process.platform === 'win32' ? '.exe' : '')]:
      'ipatool version ' + version(run),
    'build-info.json': JSON.stringify({
      version: version(run),
      upstream_commit: archiveCommit,
      target,
    }),
  })
  const manifest = nightlyManifest(bytes, run)
  state.manifest = manifest
  state.files.set(manifest.assets[0]!.url, bytes)
  state.files.set(
    manifest.assets[0]!.checksum_url,
    manifest.assets[0]!.sha256 + '  ' + manifest.assets[0]!.asset,
  )
  return manifest
}

function nightlyManifest(bytes: Buffer, run = 1) {
  const identity = {
    schema_version: 1,
    channel: 'nightly',
    version: version(run),
    upstream_repository: 'majd/ipatool',
    upstream_ref: 'main',
    upstream_commit: commit,
    built_at: '2026-11-29T00:00:00Z',
    build_repository: NIGHTLY_REPO,
  }
  const asset = 'ipatool-nightly-' + target + '.tar.gz'
  return {
    ...identity,
    assets: [
      {
        ...identity,
        target,
        asset,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
        url: NIGHTLY_BASE + '/' + asset,
        checksum_url: NIGHTLY_BASE + '/' + asset + '.sha256sum',
      },
    ],
  }
}

beforeEach(async () => {
  state.root = await mkdtemp(path.join(os.tmpdir(), 'ipatool-selection-'))
  Object.assign(state.settings, {
    defaultEngine: '',
    engineVersion: '',
    githubMirror: '',
    autoInstallEngine: true,
    moduleEngines: { search: '', purchases: '', versions: '', download: '' },
  })
  state.files.clear()
  state.downloads = []
  state.requests = []
  state.manifest = null
  vi.clearAllMocks()
  publish('2.8.0')
  publish('2.8.1')
  publishNightly()
})
afterEach(async () => {
  await rm(state.root, { recursive: true, force: true })
})

describe('module engine routing', () => {
  it('maps metadata, licence acquisition and raw read-only commands to their modules', () => {
    expect(engineModuleForTask('metadata')).toBe('versions')
    expect(engineModuleForTask('purchase')).toBe('download')
    expect(engineModuleForTask('purchases')).toBe('purchases')
    expect(engineModuleForTask('raw', ['list-versions'])).toBe('versions')
    expect(engineModuleForTask('raw', ['get-version-metadata'])).toBe('versions')
    expect(engineModuleForTask('raw', ['list-purchases'])).toBe('purchases')
    expect(engineModuleForTask('raw', ['search'])).toBe('search')
    expect(engineModuleForTask('login')).toBeNull()
    expect(engineModuleForTask('raw', ['auth', 'info'])).toBeNull()
    expect(safeEngineSelection('../../nightly')).toBe('')
    expect(safeEngineSelection('nightly')).toBe('nightly')
    expect(parseVersion('ipatool version ' + version())).toBe(version())
  })

  it('keeps custom default for accounts while modules select separate builds', async () => {
    const manager = new EngineManager()
    state.settings.moduleEngines = {
      search: '2.8.0',
      purchases: '2.8.1',
      versions: 'nightly',
      download: 'nightly',
    }
    const search = await manager.ensure('search')
    const purchase = await manager.ensure('purchases')
    const download = await manager.ensure('download')
    expect(search).toContain(path.join('stable', '2.8.0'))
    expect(purchase).toContain(path.join('stable', '2.8.1'))
    expect(download).toContain(path.join('nightly', version()))
    expect(await manager.ensure('metadata')).toBe(download)
    expect(await manager.ensure('purchase')).toBe(download)
    expect(await manager.ensure('account')).toBe('/custom/ipatool')
    expect(state.settings.defaultEngine).toBe('')
  })

  it('installs different versions concurrently, shares same-version work and leaves paths immutable', async () => {
    const manager = new EngineManager()
    const [a, b, same] = await Promise.all([
      manager.prepareSelection('2.8.0'),
      manager.prepareSelection('2.8.1'),
      manager.prepareSelection('2.8.0'),
    ])
    expect(a.state).toBe('ready')
    expect(b.state).toBe('ready')
    expect(same.path).toBe(a.path)
    expect(state.downloads).toHaveLength(2)
    state.settings.defaultEngine = '2.8.1'
    expect(await manager.ensure('search')).toBe(b.path)
    expect(await readFile(a.path!, 'utf8')).toContain('2.8.0')
    state.settings.defaultEngine = ''
    expect((await manager.detect()).path).toBe('/custom/ipatool')
  })

  it('fails for missing explicit overrides with automatic installation off instead of falling back', async () => {
    state.settings.autoInstallEngine = false
    state.settings.moduleEngines.search = '2.8.0'
    await expect(new EngineManager().ensure('search')).rejects.toMatchObject({ code: 'not-found' })
    expect(lookupOnPath).not.toHaveBeenCalled()
    expect(state.downloads).toHaveLength(0)
  })

  it('installs a chosen default without replacing the custom engine or module selections', async () => {
    const manager = new EngineManager()
    state.settings.moduleEngines.search = '2.8.0'
    expect((await manager.install('2.8.1')).state).toBe('ready')
    expect(state.settings.defaultEngine).toBe('2.8.1')
    expect(state.settings.ipatoolPath).toBe('/custom/ipatool')
    expect(state.settings.moduleEngines.search).toBe('2.8.0')
    expect(await manager.ensure('search')).toContain(path.join('stable', '2.8.0'))
    expect(await manager.ensure('account')).toContain(path.join('stable', '2.8.1'))
  })
})

describe('nightly installation and provenance', () => {
  it('persists full source identity, restores offline, and refreshes to another immutable build', async () => {
    const manager = new EngineManager()
    const old = await manager.prepareSelection('nightly')
    expect(old).toMatchObject({ state: 'ready', version: version(), upstreamCommit: commit })
    state.settings.defaultEngine = 'nightly'
    expect((await new EngineManager().detect()).path).toBe(old.path)
    expect((await manager.checkUpdate()).hasUpdate).toBe(false)
    publishNightly(2)
    expect((await manager.checkUpdate()).hasUpdate).toBe(true)
    const next = await manager.prepareSelection('nightly', true)
    expect(next.path).not.toBe(old.path)
    expect(await readFile(old.path!, 'utf8')).toContain(version())
    expect(await manager.ensure('download')).toBe(next.path)
    expect((await manager.checkUpdate()).hasUpdate).toBe(false)
  })

  it('only mirrors binary downloads; manifest and checksum remain canonical', async () => {
    state.settings.githubMirror = 'https://mirror.example/'
    const asset = state.manifest as ReturnType<typeof nightlyManifest>
    const url = asset.assets[0]!.url
    state.files.set(state.settings.githubMirror + url, state.files.get(url)!)
    expect((await new EngineManager().prepareSelection('nightly')).state).toBe('ready')
    expect(state.downloads).toEqual([state.settings.githubMirror + url])
    expect(state.requests.every((url) => url.startsWith(NIGHTLY_BASE))).toBe(true)
  })

  it('rejects checksum disagreement before downloading or executing', async () => {
    const manifest = state.manifest as ReturnType<typeof nightlyManifest>
    manifest.assets[0]!.sha256 = 'f'.repeat(64)
    const installed = await new EngineManager().prepareSelection('nightly')
    expect(installed.code).toBe('checksum-mismatch')
    expect(state.downloads).toHaveLength(0)
  })

  it('rejects mismatched archive provenance and keeps the previous nightly usable', async () => {
    const manager = new EngineManager()
    const good = await manager.prepareSelection('nightly')
    publishNightly(2, 'b'.repeat(40))
    expect((await manager.prepareSelection('nightly', true)).code).toBe('checksum-mismatch')
    state.settings.defaultEngine = 'nightly'
    expect((await new EngineManager().detect()).path).toBe(good.path)
  })

  it('rejects untrusted manifest source, target, URL, hash and version', () => {
    for (const mutate of [
      (m: ReturnType<typeof nightlyManifest>) => {
        m.build_repository = 'other/repo'
      },
      (m: ReturnType<typeof nightlyManifest>) => {
        m.upstream_repository = 'other/repo'
      },
      (m: ReturnType<typeof nightlyManifest>) => {
        m.version = '../../evil'
      },
      (m: ReturnType<typeof nightlyManifest>) => {
        m.upstream_commit = 'b'.repeat(40)
      },
      (m: ReturnType<typeof nightlyManifest>) => {
        m.assets[0]!.url = 'https://evil.example/ipatool'
      },
      (m: ReturnType<typeof nightlyManifest>) => {
        m.assets[0]!.target = 'wrong-arch'
      },
      (m: ReturnType<typeof nightlyManifest>) => {
        m.assets[0]!.sha256 = 'bad'
      },
      (m: ReturnType<typeof nightlyManifest>) => {
        m.assets[0]!.size = -1
      },
      (m: ReturnType<typeof nightlyManifest>) => {
        m.assets.push(m.assets[0]!)
      },
    ]) {
      const manifest = structuredClone(state.manifest) as ReturnType<typeof nightlyManifest>
      mutate(manifest)
      expect(() => parseNightlyManifest(manifest, target)).toThrow()
    }
  })
})

function publishChannel(
  channel: BuildChannel,
  run = 1,
  embeddedChanges: Record<string, unknown> = {},
) {
  const identity = {
    schema_version: 1,
    channel,
    version: '2.8.1-' + channel + '.20261202.' + run + '.1+' + commit.slice(0, 12),
    upstream_repository: 'majd/ipatool',
    upstream_ref: channel === 'stable-patch' ? 'v2.8.1' : 'main',
    upstream_commit: commit,
    built_at: '2026-12-02T00:00:00Z',
    build_repository: NIGHTLY_REPO,
    source_patches: channel === 'nightly' ? [] : ['gui-encrypted-session-v1'],
    gui_session_protocol: channel === 'nightly' ? 0 : 1,
    build_recipe_sha256: 'b'.repeat(64),
  }
  const bytes = archive({
    ['bin/ipatool' + (process.platform === 'win32' ? '.exe' : '')]:
      'ipatool version ' + identity.version,
    'build-info.json': JSON.stringify({ ...identity, target, ...embeddedChanges }),
  })
  const asset = 'ipatool-' + channel + '-' + target + '.tar.gz'
  const url = channelBase(channel) + '/' + asset
  const manifest = {
    ...identity,
    assets: [
      {
        ...identity,
        target,
        asset,
        url,
        checksum_url: url + '.sha256sum',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    ],
  }
  state.manifest = manifest
  state.files.set(url, bytes)
  state.files.set(url + '.sha256sum', manifest.assets[0]!.sha256 + '  ' + asset)
  return manifest
}

describe('three distinct engine build channels', () => {
  it.each(['stable-patch', 'nightly-patch'] as const)(
    'installs, caches offline and updates %s without touching ordinary nightly',
    async (channel) => {
      const manager = new EngineManager()
      const plain = await manager.prepareSelection('nightly')
      const manifest = publishChannel(channel)
      const installed = await manager.install(channel)
      expect(installed).toMatchObject({
        state: 'ready',
        version: manifest.version,
        upstreamCommit: commit,
      })
      expect(installed.path).toContain('/' + channel + '/')
      expect(state.settings.defaultEngine).toBe(channel)
      expect(state.requests).toContain(channelBase(channel) + '/manifest.json')
      state.manifest = null
      expect((await new EngineManager().detect()).path).toBe(installed.path)
      publishChannel(channel, 2)
      expect((await manager.checkUpdate()).hasUpdate).toBe(true)
      const updated = await manager.install(channel, true)
      expect(updated.state).toBe('ready')
      expect(updated.path).not.toBe(installed.path)
      expect(await readFile(installed.path!, 'utf8')).toContain(manifest.version)
      expect(await readFile(plain.path!, 'utf8')).toContain(version())
      expect((await manager.checkUpdate()).hasUpdate).toBe(false)
    },
  )

  it('rejects patch capabilities in ordinary nightly and cross-channel manifests', () => {
    const patched = publishChannel('nightly-patch')
    expect(() => parseBuildManifest(patched, target, 'nightly')).toThrow()
    const plain = publishChannel('nightly')
    plain.gui_session_protocol = 1
    plain.source_patches = ['gui-encrypted-session-v1']
    expect(() => parseBuildManifest(plain, target, 'nightly')).toThrow()
  })

  it.each(['stable-patch', 'nightly-patch'] as const)(
    'rejects missing patch provenance inside %s archive',
    async (channel) => {
      publishChannel(channel, 1, { source_patches: [], gui_session_protocol: 0 })
      const result = await new EngineManager().install(channel)
      expect(result.code).toBe('checksum-mismatch')
      expect(state.settings.defaultEngine).toBe('')
    },
  )

  it('rejects stable patch built from main, absent recipe or asset capability mismatch', () => {
    const good = publishChannel('stable-patch')
    for (const changes of [
      { upstream_ref: 'main' },
      { gui_session_protocol: 0 },
      { build_recipe_sha256: '' },
    ]) {
      expect(() => parseBuildManifest({ ...good, ...changes }, target, 'stable-patch')).toThrow()
    }
    good.assets[0]!.gui_session_protocol = 0
    expect(() => parseBuildManifest(good, target, 'stable-patch')).toThrow()
    expect(safeEngineSelection('stable-patch')).toBe('stable-patch')
    expect(safeEngineSelection('nightly-patch')).toBe('nightly-patch')
  })
})

it('checks existing module engines without installing or changing any selection', async () => {
  state.settings.defaultEngine = 'nightly-patch'
  state.settings.moduleEngines.search = '2.8.0'
  const manager = new EngineManager()
  expect((await manager.detectForTask('search')).state).toBe('missing')
  expect((await manager.detectForTask('account')).state).toBe('missing')
  expect(state.downloads).toHaveLength(0)
  expect(state.requests).toHaveLength(0)
  expect(state.settings.defaultEngine).toBe('nightly-patch')
  expect(state.settings.moduleEngines.search).toBe('2.8.0')
})

describe('engine update source boundaries', () => {
  it('drops an update result when its engine source changes during the request', async () => {
    const manager = new EngineManager()
    await manager.detect()
    const releases = vi.spyOn(manager, 'releases').mockImplementation(async () => {
      state.settings.defaultEngine = 'nightly'
      return [{ version: '9.0.0', prerelease: false, hasAssetForThisPlatform: true, publishedAt: null }]
    })
    expect((await manager.checkUpdate()).hasUpdate).toBe(false)
    releases.mockRestore()
  })
  it('does not compare custom nightly or patch builds against upstream stable releases', async () => {
    for (const version of [
      '2.8.1-nightly.20261204.1.1+aaaaaaaaaaaa',
      '2.8.1-stable-patch.20261204.1.1+aaaaaaaaaaaa',
      '2.8.1+custom',
    ]) {
      const manager = new EngineManager()
      vi.spyOn(manager, 'state', 'get').mockReturnValue({
        state: 'ready',
        path: '/custom/ipatool',
        source: 'settings',
        version,
        message: null,
        code: null,
        download: null,
      })
      state.settings.defaultEngine = ''
      const before = state.requests.length
      expect(await manager.checkUpdate()).toMatchObject({
        hasUpdate: false,
        latest: null,
        error: null,
      })
      expect(state.requests).toHaveLength(before)
    }
  })
  it('does not offer an older nightly manifest as an update', async () => {
    publishNightly(2)
    const manager = new EngineManager()
    await manager.install('nightly')
    publishNightly(1)
    expect((await manager.checkUpdate()).hasUpdate).toBe(false)
  })
})
