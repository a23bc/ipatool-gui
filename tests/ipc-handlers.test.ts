/**
 * IPC trust-boundary handlers (audit P2-16).
 *
 * src/main/ipc.ts was at 0% coverage while implementing the documented security
 * model: the fs:open-path allow-list, the run:raw subcommand allow-list and the
 * queue-action validation. These tests register the real handlers against a
 * stubbed ipcMain and call them, so a regression in an allow-list fails the
 * build instead of shipping.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
}))

const state = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  opened: [] as string[],
  userData: '/tmp/ipatool-ipc-userdata',
  downloadDir: '/tmp/ipatool-ipc-downloads',
  rawCalls: [] as string[][],
  queueControl: [] as Array<[string, string]>,
  installCalls: [] as Array<[string, boolean]>,
  activeDownloads: 0,
  updateResult: 'installer-opened',
  updateFailure: false,
  releasedUpdateHolds: 0,
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  clipboard: { writeText: () => {} },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
  },
  ipcMain: {
    handle: (channel: string, handler: Handler) => state.handlers.set(channel, handler),
    on: (channel: string, handler: Handler) => state.handlers.set(channel, handler),
  },
  shell: {
    openPath: async (target: string) => {
      state.opened.push(target)
      return ''
    },
    showItemInFolder: (target: string) => state.opened.push(target),
    openExternal: async (url: string) => {
      state.opened.push(url)
    },
  },
  nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on: () => {} },
  app: {
    getPath: (name: string) => (name === 'userData' ? state.userData : '/tmp/ipatool-ipc-other'),
    getLocale: () => 'en-US',
    getAppPath: () => '/tmp/ipatool-ipc-app',
    isPackaged: false,
  },
  Notification: { isSupported: () => false },
}))

vi.mock('@main/settings', () => ({
  settingsStore: {
    get: () => ({ downloadDir: state.downloadDir }),
    getInternal: () => ({
      downloadDir: state.downloadDir,
      concurrency: 2,
      maxLogLines: 2000,
      notifyOnComplete: false,
      locale: 'en-US',
      theme: 'system',
      artworkEnabled: true,
      artworkCountry: 'us',
      ipatoolPath: '',
      engineVersion: '',
      githubMirror: '',
      autoInstallEngine: true,
    }),
    update: (patch: unknown) => patch,
    reset: () => ({}),
    on: () => {},
  },
}))

vi.mock('@main/accounts', () => ({
  accounts: {
    snapshot: async () => ({
      accounts: [],
      activeId: '',
      credentialSlot: 'file',
      slotBridge: 'not-needed',
      slotDetail: '',
      legacy: null,
    }),
    add: () => {},
    get: () => null,
    activeId: 'a1bcdefg',
    setRemark: () => {},
    activate: () => null,
    remove: async () => ({ removedDir: false, path: null }),
    clearSnapshot: async () => {},
    markIdentity: () => {},
    setCredentialStorage: async () => {},
    withSessionOperation: async <T>(_id: string, operation: () => Promise<T>) => operation(),
    withLoginSession: async <T>(
      id: string,
      _email: string,
      operation: (target: string) => Promise<T>,
    ) => operation(id),
  },
  AccountError: class AccountError extends Error {
    constructor(
      message: string,
      readonly code: string,
    ) {
      super(message)
    }
  },
  assertAccountId: (value: unknown) => {
    const id = typeof value === 'string' ? value.trim() : ''
    if (!/^a[0-9a-z]{6,40}$/.test(id)) throw new Error('bad account id')
    return id
  },
}))

vi.mock('@main/api', () => {
  class ApiError extends Error {
    constructor(
      message: string,
      readonly code: string,
      readonly taskId = '',
      readonly exitCode: number | null = null,
    ) {
      super(message)
    }
  }
  return {
    ApiError,
    ipatoolApi: {
      runRaw: async (args: string[]) => {
        state.rawCalls.push(args)
        return 'ok'
      },
      search: async () => ({ count: 0, apps: [] }),
      listVersions: async () => ({ bundleID: '', externalVersionIdentifiers: [] }),
      getVersionMetadata: async () => ({ externalVersionID: '', displayVersion: '' }),
      getVersionMetadataBatch: vi.fn(async () => ({ items: [] })),
      getVersionMetadataPool: vi.fn(async () => ({ items: [] })),
      listPurchases: async () => ({ count: 0, totalCount: 0, page: 1, apps: [] }),
      purchase: async () => ({ alreadyOwned: false }),
      login: async () => ({ status: 'ok', account: null, message: '', taskId: 't' }),
      accountInfoOrNull: async () => null,
      revoke: async () => ({ revoked: true }),
    },
  }
})

vi.mock('@main/artwork', () => ({ artworkCache: { get: async () => null, clear: async () => 0 } }))

vi.mock('@main/queue', () => ({
  downloadQueue: {
    holdForUpdate: () => {
      if (state.activeDownloads) throw new Error('Pause active downloads')
      return () => { state.releasedUpdateHolds += 1 }
    },
    snapshot: () => ({ items: [], concurrency: 2, active: 0 }),
    enqueue: () => [],
    control: (id: string, action: string) => {
      state.queueControl.push([id, action])
    },
    clearFinished: () => {},
    withAccountRemoval: async <T>(_id: string, removeSession: () => Promise<T>) => removeSession(),
    on: () => {},
    setConcurrency: () => {},
    deletePartial: async () => ({ deleted: false, path: null }),
  },
}))
vi.mock('@main/app-updater', () => ({
  appUpdater: {
    state: { state: 'idle', version: null, received: 0, total: null, error: null },
    on: () => {},
    install: async () => {
      if (state.updateFailure) throw new Error('installer failed')
      return { state: state.updateResult }
    },
  },
}))

vi.mock('@main/engine', () => {
  class EngineError extends Error {
    constructor(
      message: string,
      readonly code: string,
    ) {
      super(message)
    }
  }
  return {
    EngineError,
    engineManager: {
      state: {
        state: 'idle',
        path: null,
        version: null,
        source: null,
        message: null,
        code: null,
        download: null,
      },
      detect: async () => ({ state: 'idle' }),
      ensure: async () => '/test/ipatool',
      detectForTask: async () => ({ state: 'ready', path: '/test/ipatool' }),
      install: (version: string, force: boolean) => {
        state.installCalls.push([version, force])
        return { state: 'idle' }
      },
      uninstall: async () => ({ state: 'idle' }),
      releases: async () => [],
      selectionStatuses: async () => ({}),
      prepareSelection: async (selection: string) => ({
        state: 'ready',
        version: selection,
        path: '/test/patch/ipatool',
      }),
      checkUpdate: async () => ({ current: '', latest: null, hasUpdate: false, error: null }),
      on: () => {},
    },
  }
})

vi.mock('@main/session', () => ({
  afterLogin: async () => {},
  refreshAll: async () => {},
  switchTo: async () => ({ snapshot: {}, check: {} }),
  verifySession: async () => ({ status: 'ok', account: null, expected: '', message: '' }),
}))

vi.mock('@main/credential-protocol', () => ({
  requireEncryptedSessionEngine: vi.fn(async () => {}),
}))

vi.mock('@main/tasks', () => ({
  taskRegistry: {
    list: () => [],
    get: () => null,
    clear: () => {},
    cancel: () => {},
    on: () => {},
    setLineCap: () => {},
  },
}))
vi.mock('@main/update', () => ({
  APP_PRODUCT: 'IPATool GUI',
  APP_VERSION: '0.1.1',
  checkAppUpdate: async () => ({}),
}))
vi.mock('@main/window', () => ({ syncTitleBarOverlay: () => {} }))
vi.mock('@main/paths', () => ({ expandUserPath: (value: string) => value }))

import {
  applySettings,
  broadcast,
  publishAccounts,
  registerEventForwarding,
  registerIpc,
} from '@main/ipc'
import { IPC } from '@shared/ipc'
import type {
  AccountProfile,
  AccountsSnapshot,
  QueueItem,
  Settings,
  TaskRecord,
} from '@shared/types'
import { BrowserWindow, clipboard, dialog, nativeTheme, Notification } from 'electron'
import { accounts, AccountError } from '@main/accounts'
import { ipatoolApi, ApiError } from '@main/api'
import { engineManager, EngineError } from '@main/engine'
import { settingsStore } from '@main/settings'
import { downloadQueue } from '@main/queue'
import { taskRegistry } from '@main/tasks'
import * as session from '@main/session'
import { artworkCache } from '@main/artwork'
import { requireEncryptedSessionEngine } from '@main/credential-protocol'
import * as fs from 'node:fs/promises'

function call(channel: string, ...args: unknown[]): unknown {
  const handler = state.handlers.get(channel)
  if (!handler) throw new Error('no handler for ' + channel)
  return handler({}, ...args)
}

beforeEach(() => {
  vi.restoreAllMocks()
  state.handlers.clear()
  state.opened.length = 0
  state.rawCalls.length = 0
  state.queueControl.length = 0
  state.installCalls.length = 0
  registerIpc()
})

const profile: AccountProfile = {
  id: 'a1bcdefg',
  name: 'Account 1',
  remark: '',
  email: 'me@example.com',
  dsid: '1',
  credentialStore: 'file',
  passphrase: 'secret',
  createdAt: 1,
  lastUsedAt: 1,
}
const signedIn: AccountsSnapshot = {
  accounts: [
    { ...profile, signedIn: true, active: true, stateDir: '/sessions/account', conflict: null },
  ],
  activeId: profile.id,
  credentialSlot: 'file',
  slotBridge: 'not-needed',
  slotDetail: '',
  legacy: null,
}

function liveWindow() {
  const win = {
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    minimize: vi.fn(),
    maximize: vi.fn(),
    unmaximize: vi.fn(),
    close: vi.fn(),
    show: vi.fn(),
    flashFrame: vi.fn(),
    once: vi.fn(),
    webContents: { send: vi.fn() },
  }
  vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([win as unknown as BrowserWindow])
  return win
}

describe('IPC forwarding and structured failures', () => {
  it('returns metadata, preferences and engine capabilities', async () => {
    expect(call(IPC.AppInfo)).toMatchObject({
      appVersion: '0.1.1',
      locale: 'en-US',
      paths: { userData: state.userData },
    })
    expect(call(IPC.SettingsGet)).toEqual({ downloadDir: state.downloadDir })
    expect(call(IPC.SettingsUpdate, { theme: 'dark' })).toEqual({ theme: 'dark' })
    expect(call(IPC.SettingsUpdate, null)).toEqual({})
    expect(call(IPC.SettingsReset)).toEqual({})
    expect(call(IPC.EngineStatus)).toMatchObject({ state: 'idle' })
    expect(await call(IPC.EngineDetect, true)).toMatchObject({ state: 'idle' })
    expect(await call(IPC.EngineUninstall)).toMatchObject({ state: 'idle' })
    expect(await call(IPC.EngineReleases)).toEqual({ ok: true, data: [], taskId: '' })
    expect(await call(IPC.EngineCheckUpdate)).toMatchObject({ hasUpdate: false })
    expect(await call(IPC.AppCheckUpdate)).toEqual({})
    expect(await call(IPC.AccountsGet)).toMatchObject({ activeId: '' })
    await call(IPC.EngineInstall)
    await call(IPC.EngineInstall, null)
    // Omitted version honours the selected default; explicit empty means resolve a release.
    expect(state.installCalls).toEqual([
      [undefined, false],
      ['', false],
    ])
  })

  it('forwards store selectors and supplies defaults for missing requests', async () => {
    const search = vi.spyOn(ipatoolApi, 'search')
    expect(
      await call(IPC.StoreSearch, { term: 'app', limit: 5, platform: 'iphone' }),
    ).toMatchObject({ ok: true })
    expect(search).toHaveBeenLastCalledWith('app', 5, 'iphone')
    await call(IPC.StoreSearch)
    expect(search).toHaveBeenLastCalledWith('', undefined, undefined)
    const versions = vi.spyOn(ipatoolApi, 'listVersions')
    await call(IPC.StoreVersions, { appId: 42 }, 'ipad')
    expect(versions).toHaveBeenLastCalledWith({ appId: 42 }, 'ipad')
    await call(IPC.StoreVersions)
    expect(versions).toHaveBeenLastCalledWith({}, undefined)
    const metadata = vi.spyOn(ipatoolApi, 'getVersionMetadata')
    await call(IPC.StoreVersionMetadata, null, 123)
    expect(metadata).toHaveBeenLastCalledWith({}, '123', undefined)
    const metadataBatch = vi.mocked(ipatoolApi.getVersionMetadataBatch)
    metadataBatch.mockClear()
    await call(IPC.StoreVersionMetadataBatch, { appId: 42 }, ['123', '456'], 'ipad', 8)
    expect(metadataBatch).toHaveBeenLastCalledWith({ appId: 42 }, ['123', '456'], 'ipad', 8)
    const purchases = vi.spyOn(ipatoolApi, 'listPurchases')
    await call(IPC.StorePurchases)
    expect(purchases).toHaveBeenLastCalledWith(1, undefined, undefined)
    await call(IPC.StorePurchases, { page: 3, maxResults: 50, platform: 'macos' })
    expect(purchases).toHaveBeenLastCalledWith(3, 50, 'macos')
    const purchase = vi.spyOn(ipatoolApi, 'purchase')
    await call(IPC.StorePurchase, null)
    expect(purchase).toHaveBeenCalledWith({}, undefined)
  })

  it.each([
    [
      new ApiError('network failed', 'network', 'task-1', 1),
      { code: 'network', taskId: 'task-1', exitCode: 1 },
    ],
    [
      new ApiError('missing', 'not-signed-in', '', null),
      { code: 'not-signed-in', taskId: '', exitCode: null },
    ],
    [
      new AccountError('wrong session', 'session-mismatch'),
      { code: 'session-mismatch', exitCode: null },
    ],
    [new EngineError('no engine', 'not-found'), { code: 'not-found', exitCode: null }],
    [new Error('unexpected'), { code: 'internal', error: 'unexpected' }],
    ['bridge unavailable', { code: 'internal', error: 'bridge unavailable' }],
  ])('preserves actionable failure details for %s', async (error, expected) => {
    vi.spyOn(ipatoolApi, 'search').mockRejectedValueOnce(error)
    expect(await call(IPC.StoreSearch, { term: 'app' })).toMatchObject({ ok: false, ...expected })
  })
})

describe('encrypted credential storage IPC', () => {
  it('validates the account and storage mode before changing anything', async () => {
    const change = vi.spyOn(accounts, 'setCredentialStorage')
    await expect(call(IPC.AccountsStorage, '../../bad', 'encrypted-file')).rejects.toThrow(
      'bad account id',
    )
    await expect(call(IPC.AccountsStorage, profile.id, 'plaintext')).rejects.toThrow(
      'Invalid credential',
    )
    await expect(call(IPC.AccountsStorage, profile.id, 'encrypted-file')).rejects.toThrow(
      'no longer exists',
    )
    expect(change).not.toHaveBeenCalled()
  })

  it.each(['queued', 'running', 'waiting', 'paused'])(
    'blocks changing storage with %s downloads',
    async (state) => {
      vi.spyOn(accounts, 'get').mockReturnValue(profile)
      vi.spyOn(downloadQueue, 'snapshot').mockReturnValue({
        items: [{ accountId: profile.id, state } as QueueItem],
        concurrency: 2,
        active: 0,
      })
      const change = vi.spyOn(accounts, 'setCredentialStorage')
      await expect(call(IPC.AccountsStorage, profile.id, 'encrypted-file')).rejects.toThrow(
        'queued downloads',
      )
      expect(change).not.toHaveBeenCalled()
    },
  )

  it('rejects incompatible engines before saving the new mode', async () => {
    vi.spyOn(accounts, 'get').mockReturnValue(profile)
    vi.mocked(requireEncryptedSessionEngine).mockRejectedValueOnce(
      new Error('compatible Nightly required'),
    )
    const change = vi.spyOn(accounts, 'setCredentialStorage')
    await expect(call(IPC.AccountsStorage, profile.id, 'encrypted-file')).rejects.toThrow(
      'compatible Nightly',
    )
    expect(change).not.toHaveBeenCalled()
  })

  it('rejects ordinary Nightly as an encryption setup channel', async () => {
    await expect(
      call(IPC.AccountsStorage, profile.id, 'encrypted-file', 'nightly'),
    ).rejects.toThrow('not ordinary Nightly')
  })

  it('keeps the account untouched when downloading the Patch fails', async () => {
    vi.spyOn(accounts, 'get').mockReturnValue(profile)
    vi.spyOn(engineManager, 'prepareSelection').mockResolvedValueOnce({
      state: 'error',
      message: 'download offline',
    } as never)
    const change = vi.spyOn(accounts, 'setCredentialStorage')
    await expect(
      call(IPC.AccountsStorage, profile.id, 'encrypted-file', 'stable-patch'),
    ).rejects.toThrow('download offline')
    expect(change).not.toHaveBeenCalled()
  })

  it.each(['stable-patch', 'nightly-patch'])(
    'prepares and verifies %s before atomically changing storage and routing',
    async (channel) => {
      vi.spyOn(accounts, 'get').mockReturnValue(profile)
      const prepared = vi.spyOn(engineManager, 'prepareSelection')
      const change = vi.spyOn(accounts, 'setCredentialStorage')
      await call(IPC.AccountsStorage, profile.id, 'encrypted-file', channel)
      expect(prepared).toHaveBeenCalledWith(channel)
      expect(requireEncryptedSessionEngine).toHaveBeenCalledWith('/test/patch/ipatool')
      expect(change).toHaveBeenCalledWith(profile.id, 'encrypted-file', {
        defaultEngine: channel,
        engineVersion: channel,
        moduleEngines: { search: '', purchases: '', versions: '', download: '' },
      })
    },
  )

  it('rechecks downloads that start while a Patch is being prepared', async () => {
    vi.spyOn(accounts, 'get').mockReturnValue(profile)
    const queue = vi.spyOn(downloadQueue, 'snapshot')
    queue.mockReturnValueOnce({ items: [], concurrency: 2, active: 0 })
    queue.mockReturnValue({
      items: [{ accountId: profile.id, state: 'queued' } as QueueItem],
      concurrency: 2,
      active: 0,
    })
    const change = vi.spyOn(accounts, 'setCredentialStorage')
    await expect(
      call(IPC.AccountsStorage, profile.id, 'encrypted-file', 'stable-patch'),
    ).rejects.toThrow('queued downloads')
    expect(change).not.toHaveBeenCalled()
  })

  it('checks module overrides as well as the default when keeping current engines', async () => {
    vi.spyOn(accounts, 'get').mockReturnValue(profile)
    const ensure = vi.spyOn(engineManager, 'detectForTask')
    ensure
      .mockResolvedValueOnce({ state: 'ready', path: '/default/ipatool' } as never)
      .mockResolvedValueOnce({ state: 'ready', path: '/search/ipatool' } as never)
    vi.mocked(requireEncryptedSessionEngine)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('incompatible search module'))
    const change = vi.spyOn(accounts, 'setCredentialStorage')
    await expect(call(IPC.AccountsStorage, profile.id, 'encrypted-file')).rejects.toThrow(
      'incompatible search module',
    )
    expect(change).not.toHaveBeenCalled()
  })

  it('checks the engine on enable and permits returning to original storage', async () => {
    vi.spyOn(accounts, 'get').mockReturnValue(profile)
    const change = vi.spyOn(accounts, 'setCredentialStorage')
    const probe = vi.mocked(requireEncryptedSessionEngine)
    probe.mockClear()
    await call(IPC.AccountsStorage, profile.id, 'encrypted-file')
    expect(probe).toHaveBeenCalledWith('/test/ipatool')
    expect(change).toHaveBeenCalledWith(profile.id, 'encrypted-file')
    probe.mockClear()
    await call(IPC.AccountsStorage, profile.id, 'system')
    expect(probe).not.toHaveBeenCalled()
    expect(change).toHaveBeenLastCalledWith(profile.id, 'system')
  })
})

describe('IPC account lifecycle', () => {
  it('publishes the signed-in active identity and clears it when the account is absent', async () => {
    vi.spyOn(accounts, 'snapshot').mockResolvedValueOnce(signedIn)
    expect(await publishAccounts()).toEqual(signedIn)
    expect(call(IPC.AuthAccount)).toEqual({ name: profile.name, email: profile.email })
    await publishAccounts()
    expect(call(IPC.AuthAccount)).toBeNull()
  })

  it('validates account IDs and sanitizes remarks', async () => {
    const add = vi.spyOn(accounts, 'add')
    await call(IPC.AccountsAdd, 'Personal')
    await call(IPC.AccountsAdd, 42)
    expect(add.mock.calls).toEqual([['Personal'], ['']])
    const remark = vi.spyOn(accounts, 'setRemark')
    await call(IPC.AccountsUpdate, profile.id, { remark: 'Home' })
    await call(IPC.AccountsUpdate, profile.id, {})
    expect(remark.mock.calls).toEqual([
      [profile.id, 'Home'],
      [profile.id, ''],
    ])
    await expect(call(IPC.AccountsUpdate, '../../bad', {})).rejects.toThrow()
    expect(await call(IPC.AccountsVerify, profile.id)).toMatchObject({ check: { status: 'ok' } })
    expect(await call(IPC.AccountsRefresh)).toMatchObject({ accounts: [] })
  })

  it('updates the cached identity when activating or signing out an account', async () => {
    const activate = vi.spyOn(session, 'switchTo')
    activate.mockResolvedValueOnce({
      snapshot: signedIn,
      check: { status: 'ok', account: null, expected: profile.id, message: '' },
    })
    expect(await call(IPC.AccountsActivate, profile.id)).toMatchObject({ snapshot: signedIn })
    expect(call(IPC.AuthAccount)).toEqual({ name: profile.name, email: profile.email })
    activate.mockResolvedValueOnce({
      snapshot: { ...signedIn, accounts: [] },
      check: { status: 'signed-out', account: null, expected: profile.id, message: '' },
    })
    await call(IPC.AccountsActivate, profile.id)
    expect(call(IPC.AuthAccount)).toBeNull()
  })

  it.each(['queued', 'running', 'waiting', 'paused', 'done', 'canceled', 'error'])(
    'drains account downloads before removal with %s records',
    async (state) => {
      vi.spyOn(downloadQueue, 'snapshot').mockReturnValue({
        items: [{ accountId: profile.id, state } as QueueItem],
        concurrency: 2,
        active: 0,
      })
      let drained = false
      const drain = vi
        .spyOn(downloadQueue, 'withAccountRemoval')
        .mockImplementation(async (_id, removeSession) => {
          drained = true
          return removeSession()
        })
      const remove = vi.spyOn(accounts, 'remove').mockImplementation(async () => {
        expect(drained).toBe(true)
        return { removedDir: true, path: '/test/session' }
      })
      expect(await call(IPC.AccountsRemove, profile.id)).toMatchObject({
        ok: true,
        data: { removedDir: true, snapshot: { accounts: [] } },
      })
      expect(drain).toHaveBeenCalledWith(profile.id, expect.any(Function))
      expect(remove).toHaveBeenCalledWith(profile.id)
    },
  )

  it('returns a structured failure and keeps the account if downloads cannot stop', async () => {
    vi.spyOn(downloadQueue, 'withAccountRemoval').mockRejectedValue(
      new AccountError('still stopping', 'profile-busy'),
    )
    const remove = vi.spyOn(accounts, 'remove')
    expect(await call(IPC.AccountsRemove, profile.id)).toMatchObject({
      ok: false,
      code: 'profile-busy',
    })
    expect(remove).not.toHaveBeenCalled()
    expect(await call(IPC.AccountsRemove, '../../bad')).toMatchObject({ ok: false })
  })

  it('pins login to the requested account and captures successful sessions', async () => {
    const login = vi.spyOn(ipatoolApi, 'login').mockResolvedValueOnce({
      status: 'ok',
      account: { name: 'Me', email: profile.email },
      message: '',
      taskId: 't',
    })
    const captured = vi.spyOn(session, 'afterLogin')
    await call(IPC.AuthLogin, profile.email, 'password', '123456', profile.id)
    expect(login).toHaveBeenCalledWith(profile.email, 'password', '123456', profile.id)
    expect(captured).toHaveBeenCalledWith(profile.id, { name: 'Me', email: profile.email })
    await call(IPC.AuthLogin, null, null)
    expect(login).toHaveBeenLastCalledWith('', '', undefined, profile.id)
  })

  it('keeps successful auth results when the optional session probe fails', async () => {
    vi.spyOn(session, 'afterLogin').mockRejectedValue(new Error('probe failed'))
    vi.spyOn(ipatoolApi, 'login').mockResolvedValueOnce({
      status: 'ok',
      account: { name: 'Me', email: profile.email },
      message: '',
      taskId: 't',
    })
    expect(await call(IPC.AuthLogin, profile.email, 'password')).toMatchObject({ status: 'ok' })
  })

  it('publishes the reused login session as active and returns the same snapshot to the caller', async () => {
    const existing = 'aexisting123'
    const snapshot = {
      ...signedIn,
      activeId: existing,
      accounts: [{ ...signedIn.accounts[0]!, id: existing }],
    }
    const resolver = vi
      .spyOn(accounts, 'withLoginSession')
      .mockImplementation(async (_id, _email, operation) => operation(existing))
    const activate = vi.spyOn(accounts, 'activate')
    const captured = vi.spyOn(session, 'afterLogin')
    const login = vi.spyOn(ipatoolApi, 'login').mockResolvedValueOnce({
      status: 'ok',
      account: { name: 'Me', email: profile.email },
      message: '',
      taskId: 't',
    })
    vi.spyOn(accounts, 'snapshot').mockResolvedValue(snapshot)
    const result = await call(IPC.AuthLogin, profile.email, 'password', undefined, profile.id)
    expect(resolver).toHaveBeenCalledWith(profile.id, profile.email, expect.any(Function))
    expect(login).toHaveBeenCalledWith(profile.email, 'password', undefined, existing)
    expect(activate).toHaveBeenCalledExactlyOnceWith(existing)
    expect(captured).toHaveBeenCalledWith(existing, { name: 'Me', email: profile.email })
    expect(result).toMatchObject({ status: 'ok', snapshot })
  })

  it.each(['needs-2fa', 'bad-credentials'] as const)(
    'does not select the reused session while login reports %s',
    async (status) => {
      vi.spyOn(accounts, 'withLoginSession').mockImplementation(async (_id, _email, operation) =>
        operation('aexisting123'),
      )
      const activate = vi.spyOn(accounts, 'activate')
      const captured = vi.spyOn(session, 'afterLogin')
      vi.spyOn(ipatoolApi, 'login').mockResolvedValueOnce({
        status,
        account: null,
        message: '',
        taskId: 't',
      })
      expect(await call(IPC.AuthLogin, profile.email, 'password')).toMatchObject({ status })
      expect(activate).not.toHaveBeenCalled()
      expect(captured).not.toHaveBeenCalled()
    },
  )

  it('keeps a user-selected active account when a background login succeeds elsewhere', async () => {
    const requested = 'adraft123'
    vi.spyOn(accounts, 'withLoginSession').mockImplementation(async (_id, _email, operation) =>
      operation('aexisting123'),
    )
    const activate = vi.spyOn(accounts, 'activate')
    vi.spyOn(accounts, 'snapshot').mockResolvedValue(signedIn)
    vi.spyOn(ipatoolApi, 'login').mockResolvedValueOnce({
      status: 'ok',
      account: { name: 'Elsewhere', email: 'elsewhere@example.invalid' },
      message: '',
      taskId: 't',
    })
    expect(
      await call(IPC.AuthLogin, 'elsewhere@example.invalid', 'password', undefined, requested),
    ).toMatchObject({
      status: 'ok',
      snapshot: signedIn,
    })
    expect(activate).not.toHaveBeenCalled()
  })

  it('refreshes through the identity check and never adopts a foreign session as a login', async () => {
    const info = { name: 'Me', email: profile.email }
    const verify = vi
      .spyOn(session, 'verifySession')
      .mockResolvedValueOnce({ status: 'ok', account: info, expected: profile.email, message: '' })
    const login = vi.spyOn(session, 'afterLogin')
    expect(await call(IPC.AuthRefresh, profile.id)).toEqual(info)
    expect(verify).toHaveBeenCalledWith(profile.id)
    for (const status of ['foreign', 'signed-out', 'unavailable'] as const) {
      verify.mockResolvedValueOnce({
        status,
        account: status === 'foreign' ? { name: 'Other', email: 'other@example.com' } : null,
        expected: profile.email,
        message: status,
      })
      expect(await call(IPC.AuthRefresh)).toBeNull()
    }
    expect(login).not.toHaveBeenCalled()
  })

  it('deletes the saved credential snapshot only after a successful revoke', async () => {
    vi.spyOn(accounts, 'get').mockReturnValue(profile)
    const clear = vi.spyOn(accounts, 'clearSnapshot')
    const mark = vi.spyOn(accounts, 'markIdentity')
    expect(await call(IPC.AuthRevoke, profile.id)).toMatchObject({ ok: true })
    expect(clear).toHaveBeenCalledWith(profile)
    expect(mark).toHaveBeenCalledWith(profile.id, { email: '', dsid: '', name: profile.name })
    clear.mockClear()
    vi.spyOn(ipatoolApi, 'revoke').mockRejectedValueOnce(
      new ApiError('offline', 'network', '', null),
    )
    expect(await call(IPC.AuthRevoke)).toMatchObject({ ok: false, code: 'network' })
    expect(clear).not.toHaveBeenCalled()
  })
})

describe('fs:open-path allow-list (audit P2-16)', () => {
  it('opens a package inside the download directory', async () => {
    // path.resolve() runs on the host, so compare on the resolved tail rather
    // than on the raw string: Windows turns /tmp/... into C:\tmp\...
    const target = state.downloadDir + '/App.ipa'
    await expect(call('fs:open-path', target)).resolves.toBe('')
    expect(state.opened).toHaveLength(1)
    expect(state.opened[0]).toMatch(/App\.ipa$/)
  })

  it('refuses a path outside the allowed roots', async () => {
    await expect(call('fs:open-path', '/etc/passwd')).rejects.toThrow(/Refused/)
    expect(state.opened).toHaveLength(0)
  })

  it('refuses an executable extension even inside the download directory', async () => {
    await expect(call('fs:open-path', state.downloadDir + '/evil.exe')).rejects.toThrow(/extension/)
    expect(state.opened).toHaveLength(0)
  })

  it('refuses an empty path', async () => {
    await expect(call('fs:open-path', '   ')).rejects.toThrow(/No path given/)
  })
})

describe('run:raw subcommand allow-list (audit P2-16)', () => {
  it('allows the read-only subcommands', async () => {
    for (const sub of ['search', 'list-versions', 'list-purchases', 'get-version-metadata']) {
      state.rawCalls.length = 0
      const result = (await call('run:raw', { args: [sub, 'x'] })) as { ok: boolean }
      expect(result.ok, sub).toBe(true)
      expect(state.rawCalls).toHaveLength(1)
    }
  })

  it('allows auth info but not auth login/revoke', async () => {
    const info = (await call('run:raw', { args: ['auth', 'info'] })) as { ok: boolean }
    expect(info.ok).toBe(true)

    for (const sub of ['login', 'revoke']) {
      const refused = (await call('run:raw', { args: ['auth', sub] })) as {
        ok: boolean
        error: string
      }
      expect(refused.ok, sub).toBe(false)
      expect(refused.error).toMatch(/dedicated sign-in/)
    }
  })

  it('refuses write-side subcommands', async () => {
    for (const sub of ['download', 'purchase', 'install', 'rm']) {
      const refused = (await call('run:raw', { args: [sub] })) as { ok: boolean; error: string }
      expect(refused.ok, sub).toBe(false)
      expect(refused.error).toMatch(/read-only/)
    }
  })
})

describe('queue:control action validation (audit P2-16)', () => {
  it('forwards a known action', async () => {
    await call('queue:control', 'd1', 'pause')
    expect(state.queueControl).toEqual([['d1', 'pause']])
  })

  it('drops an unknown action instead of forwarding it', async () => {
    await call('queue:control', 'd1', 'rm -rf /')
    expect(state.queueControl).toHaveLength(0)
  })
})

describe('engine:install version validation (audit P2-16)', () => {
  it('accepts the explicit nightly channel and validates standalone preparation', async () => {
    await call('engine:install', 'nightly', true)
    expect(state.installCalls).toEqual([['nightly', true]])
    expect(await call('engine:prepare', 'nightly')).toMatchObject({
      state: 'ready',
      version: 'nightly',
    })
    expect(await call('engine:selections')).toEqual({})
    expect(() => call('engine:prepare', '../../evil')).toThrow('Invalid engine selection')
  })
  it('forwards a real version', async () => {
    await call('engine:install', '2.6.0', true)
    expect(state.installCalls).toEqual([['2.6.0', true]])
  })

  it('refuses a traversal-shaped version', async () => {
    const result = (await call('engine:install', '../../evil', true)) as { state: string }
    expect(result.state).toBe('error')
    expect(state.installCalls).toHaveLength(0)
  })
})

describe('IPC queue and artwork operations', () => {
  it('forwards queue commands and persists a bounded concurrency', async () => {
    expect(call(IPC.QueueGet)).toEqual({ items: [], concurrency: 2, active: 0 })
    const enqueue = vi.spyOn(downloadQueue, 'enqueue')
    vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined)
    await call(IPC.QueueEnqueue, { items: [{ appId: 42 }] })
    expect(enqueue).toHaveBeenLastCalledWith([{ appId: 42 }])
    await call(IPC.QueueEnqueue, null)
    expect(enqueue).toHaveBeenLastCalledWith([])
    const clear = vi.spyOn(downloadQueue, 'clearFinished')
    call(IPC.QueueClearFinished)
    expect(clear).toHaveBeenCalledTimes(1)
    const update = vi.spyOn(settingsStore, 'update')
    const concurrency = vi.spyOn(downloadQueue, 'setConcurrency')
    call(IPC.QueueSetConcurrency, 99)
    expect(update).toHaveBeenLastCalledWith({ concurrency: 8 })
    call(IPC.QueueSetConcurrency, 'invalid')
    expect(update).toHaveBeenLastCalledWith({ concurrency: 1 })
    expect(concurrency).toHaveBeenLastCalledWith(1)
    expect(await call(IPC.QueueDeletePartial, 42)).toEqual({ deleted: false, path: null })
    call(IPC.QueueControl, 'd1', null)
    expect(state.queueControl).toEqual([])
  })

  it('handles cancellation and imports only parsed download entries', async () => {
    expect(await call(IPC.QueueImport)).toBe(0)
    liveWindow()
    const picker = vi.spyOn(dialog, 'showOpenDialog')
    picker.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await call(IPC.QueueImport)).toBe(0)
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [] })
    expect(await call(IPC.QueueImport)).toBe(0)
    picker.mockResolvedValue({ canceled: false, filePaths: ['/imports/apps.txt'] })
    const read = vi.spyOn(fs, 'readFile')
    read.mockResolvedValueOnce('# comment only')
    expect(await call(IPC.QueueImport)).toBe(0)
    read.mockResolvedValueOnce(['com.example.app', '4242'].join(String.fromCharCode(10)))
    const enqueue = vi.spyOn(downloadQueue, 'enqueue')
    expect(await call(IPC.QueueImport)).toBe(2)
    expect(enqueue).toHaveBeenCalledWith([
      expect.objectContaining({ bundleID: 'com.example.app' }),
      expect.objectContaining({ appId: 4242 }),
    ])
  })

  it('normalizes artwork inputs and treats fetch failures as optional', async () => {
    const get = vi.spyOn(artworkCache, 'get')
    expect(await call(IPC.ArtworkGet, '42', 'GB')).toBeNull()
    expect(get).toHaveBeenLastCalledWith(42, 'gb')
    get.mockRejectedValueOnce(new Error('offline'))
    expect(await call(IPC.ArtworkGet, 42, '../../bad')).toBeNull()
    expect(get).toHaveBeenLastCalledWith(42, 'us')
    expect(await call(IPC.ArtworkClearCache)).toBe(0)
  })
})

describe('IPC files and shell operations', () => {
  it('handles canceled, missing and selected directory/file picker results', async () => {
    const picker = vi.spyOn(dialog, 'showOpenDialog')
    expect(await call(IPC.FsPickDirectory)).toBeNull()
    expect(await call(IPC.FsPickFile)).toBeNull()
    liveWindow()
    picker.mockResolvedValueOnce({ canceled: false, filePaths: ['/downloads'] })
    expect(await call(IPC.FsPickDirectory, 'Downloads', '/default')).toBe('/downloads')
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [] })
    expect(await call(IPC.FsPickDirectory)).toBeNull()
    picker.mockResolvedValueOnce({ canceled: false, filePaths: ['/engine/ipatool'] })
    expect(await call(IPC.FsPickFile, 'Engine', [{ name: 'Binary', extensions: ['*'] }])).toBe(
      '/engine/ipatool',
    )
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [] })
    expect(await call(IPC.FsPickFile, undefined, [])).toBeNull()
  })

  it('only opens external http(s) links and converts copied payloads to text', async () => {
    await call(IPC.ShellOpenExternal, 'https://example.com')
    await call(IPC.ShellOpenExternal, 'file:///etc/passwd')
    await call(IPC.ShellOpenExternal, null)
    expect(state.opened).toEqual(['https://example.com'])
    const copy = vi.spyOn(clipboard, 'writeText')
    call(IPC.ShellCopy, 42)
    expect(copy).toHaveBeenLastCalledWith('42')
    call(IPC.ShellCopy, null)
    expect(copy).toHaveBeenLastCalledWith('')
    call(IPC.FsReveal, '/downloads/app.ipa')
    call(IPC.FsReveal, '')
    call(IPC.FsReveal, null)
    expect(state.opened).toEqual(['https://example.com', '/downloads/app.ipa'])
  })

  it('returns safe metadata for files that exist or disappear', async () => {
    const info = vi.spyOn(fs, 'stat')
    info.mockResolvedValue({ size: 123, mtimeMs: 456, isDirectory: () => false } as Awaited<
      ReturnType<typeof fs.stat>
    >)
    expect(await call(IPC.FsExists, '/downloads/app.ipa')).toBe(true)
    expect(await call(IPC.FsStatPackage, '/downloads/app.ipa')).toEqual({ size: 123, mtime: 456 })
    info.mockRejectedValue(new Error('missing'))
    expect(await call(IPC.FsExists, null)).toBe(false)
    expect(await call(IPC.FsStatPackage, null)).toEqual({ size: null, mtime: null })
    info.mockResolvedValue({ isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>)
    expect(await call(IPC.FsOpenPath, state.downloadDir)).toBe('')
  })

  it('exports actual task records only when the save dialog returns a path', async () => {
    const picker = vi.spyOn(dialog, 'showSaveDialog')
    expect(await call(IPC.TasksExport)).toBeNull()
    liveWindow()
    picker.mockResolvedValueOnce({ canceled: false, filePath: '' })
    expect(await call(IPC.TasksExport)).toBeNull()
    picker.mockResolvedValueOnce({ canceled: false, filePath: '/exports/log.txt' })
    const task = {
      id: 't1',
      kind: 'search',
      label: 'Search',
      state: 'succeeded',
      exitCode: 0,
      command: 'ipatool search app',
      lines: [{ t: 0, stream: 'stdout', level: 'info', text: 'found' }],
    } as TaskRecord
    vi.spyOn(taskRegistry, 'list').mockReturnValue([task])
    const write = vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined)
    expect(await call(IPC.TasksExport)).toBe('/exports/log.txt')
    expect(write).toHaveBeenCalledWith(
      '/exports/log.txt',
      expect.stringContaining('stdout/info: found'),
      'utf8',
    )
    expect(call(IPC.TasksList)).toEqual([task])
    const get = vi.spyOn(taskRegistry, 'get')
    call(IPC.TasksGet, 1)
    expect(get).toHaveBeenCalledWith('1')
    const cancel = vi.spyOn(taskRegistry, 'cancel')
    call(IPC.TasksCancel, 1)
    expect(cancel).toHaveBeenCalledWith('1')
    const clear = vi.spyOn(taskRegistry, 'clear')
    call(IPC.TasksClear)
    expect(clear).toHaveBeenCalledTimes(1)
  })
})

describe('IPC window and event forwarding', () => {
  it('ignores closed windows and forwards native window controls', () => {
    call(IPC.WindowToggleMaximize)
    call(IPC.WindowMinimize)
    call(IPC.WindowClose)
    call(IPC.WindowSetChromeDimmed, true)
    const win = liveWindow()
    broadcast('test', { value: 1 })
    expect(win.webContents.send).toHaveBeenLastCalledWith('test', { value: 1 })
    win.isDestroyed.mockReturnValueOnce(true)
    broadcast('test', { value: 2 })
    expect(win.webContents.send).toHaveBeenCalledTimes(1)
    call(IPC.WindowMinimize)
    expect(win.minimize).toHaveBeenCalledTimes(1)
    call(IPC.WindowToggleMaximize)
    expect(win.maximize).toHaveBeenCalledTimes(1)
    win.isMaximized.mockReturnValueOnce(true)
    call(IPC.WindowToggleMaximize)
    expect(win.unmaximize).toHaveBeenCalledTimes(1)
    call(IPC.WindowClose)
    expect(win.close).toHaveBeenCalledTimes(1)
  })

  it('applies settings to the actual queue and log cap', () => {
    const concurrency = vi.spyOn(downloadQueue, 'setConcurrency')
    const lineCap = vi.spyOn(taskRegistry, 'setLineCap')
    applySettings({ theme: 'dark', concurrency: 4, maxLogLines: 500 } as Settings)
    expect(concurrency).toHaveBeenCalledWith(4)
    expect(lineCap).toHaveBeenCalledWith(500)
    expect(nativeTheme.themeSource).toBe('dark')
  })

  it('broadcasts source events and flashes only an unfocused live window', () => {
    const listeners = new Map<string, (...args: unknown[]) => void>()
    vi.spyOn(taskRegistry, 'on').mockImplementation((channel, fn) => {
      listeners.set('task:' + String(channel), fn)
      return taskRegistry
    })
    vi.spyOn(engineManager, 'on').mockImplementation((channel, fn) => {
      listeners.set('engine:' + String(channel), fn)
      return engineManager
    })
    vi.spyOn(downloadQueue, 'on').mockImplementation((channel, fn) => {
      listeners.set('queue:' + String(channel), fn)
      return downloadQueue
    })
    vi.spyOn(nativeTheme, 'on').mockImplementation((channel, fn) => {
      listeners.set('theme:' + channel, fn)
      return nativeTheme
    })
    const win = liveWindow()
    registerEventForwarding()
    for (const [source, channel] of [
      ['task:created', 'task:created'],
      ['task:log', 'task:log'],
      ['task:finished', 'task:finished'],
      ['engine:status', 'engine:status'],
      ['queue:snapshot', 'queue:snapshot'],
      ['queue:progress', 'queue:progress'],
    ]) {
      listeners.get(source!)!({ id: 'event' })
      expect(win.webContents.send).toHaveBeenLastCalledWith(channel, { id: 'event' })
    }
    listeners.get('queue:item-finished')!({ state: 'done' })
    expect(win.flashFrame).toHaveBeenCalledWith(true)
    const focus = win.once.mock.calls[0]![1] as () => void
    focus()
    expect(win.flashFrame).toHaveBeenLastCalledWith(false)
    win.isFocused.mockReturnValueOnce(true)
    listeners.get('queue:item-finished')!({ state: 'error' })
    expect(win.flashFrame).toHaveBeenCalledTimes(2)
    listeners.get('theme:updated')!()
    expect(win.webContents.send).toHaveBeenLastCalledWith('system:theme', 'light')
    expect(Notification.isSupported()).toBe(false)
  })
})

describe('metadata cancellation ownership', () => {
  it('isolates pool queue updates and output to the renderer that owns the process', async () => {
    const { EventEmitter } = await import('node:events')
    const first = Object.assign(new EventEmitter(), { id: 501, send: vi.fn(), isDestroyed: () => false })
    const second = Object.assign(new EventEmitter(), { id: 502, send: vi.fn() })
    let resolve!: (value: { items: [] }) => void
    let input!: import('@main/metadata-pool').MetadataPoolInput
    let signal!: AbortSignal
    let emit!: (item: { externalVersionID: string; displayVersion: string }) => void
    let status!: (value: { active: string[]; queued: string[] }) => void
    vi.spyOn(ipatoolApi, 'getVersionMetadataPool').mockImplementationOnce(
      (_selector, queue, _platform, _concurrency, requestSignal, onItem, onState) => {
        input = queue; signal = requestSignal; emit = onItem; status = onState
        return new Promise((done) => { resolve = done })
      },
    )
    const pending = state.handlers.get(IPC.StoreVersionMetadataPool)!({ sender: first }, { appId: 42 }, ['a', 'b'], 'iphone', 8, 'version-5-1')
    expect(state.handlers.get(IPC.StoreUpdateMetadataPool)!({ sender: second }, 'version-5-1', ['foreign'])).toBe(false)
    expect(state.handlers.get(IPC.StoreUpdateMetadataPool)!({ sender: first }, 'version-5-1', ['b', 'c'])).toBe(true)
    expect(input.requested.has('c')).toBe(true)
    expect(input.requested.has('foreign')).toBe(false)
    status({ active: ['b'], queued: ['c'] })
    emit({ externalVersionID: 'b', displayVersion: '2' })
    expect(first.send).toHaveBeenCalledTimes(2)
    expect(second.send).not.toHaveBeenCalled()
    state.handlers.get(IPC.StoreCancelMetadata)!({ sender: second }, ['version-5-1'])
    expect(signal.aborted).toBe(false)
    state.handlers.get(IPC.StoreCancelMetadata)!({ sender: first }, ['version-5-1'])
    emit({ externalVersionID: 'c', displayVersion: '3' })
    status({ active: [], queued: [] })
    expect(first.send).toHaveBeenCalledTimes(2)
    expect(state.handlers.get(IPC.StoreUpdateMetadataPool)!({ sender: first }, 'version-5-1', ['late'])).toBe(false)
    resolve({ items: [] })
    await pending
    expect(first.listenerCount('destroyed')).toBe(0)
    expect(state.handlers.get(IPC.StoreUpdateMetadataPool)!({ sender: first }, 'version-5-1', null)).toBe(false)
  })

  it('validates metadata pool limits and replacement queue input', () => {
    expect(() => call(IPC.StoreVersionMetadataPool, {}, ['a', 'a'], 'iphone', 8, 'version-1-1')).toThrow('Invalid metadata queue')
    expect(() => call(IPC.StoreVersionMetadataPool, {}, ['a'], 'iphone', 9, 'version-1-1')).toThrow('Invalid metadata concurrency')
    expect(() => call(IPC.StoreVersionMetadataPool, {}, ['a'], 'iphone', 8, '../bad')).toThrow('Invalid metadata pool request ID')
    expect(() => call(IPC.StoreUpdateMetadataPool, 'version-1-1', Array.from({ length: 65 }, (_, i) => String(i)))).toThrow('Invalid metadata queue')
    expect(() => call(IPC.StoreUpdateMetadataPool, '../bad', null)).toThrow('Invalid metadata pool request ID')
  })

  it('streams items only to the requesting renderer while its batch is active', async () => {
    const { EventEmitter } = await import('node:events')
    const first = Object.assign(new EventEmitter(), { id: 401, send: vi.fn(), isDestroyed: () => false })
    const second = Object.assign(new EventEmitter(), { id: 402, send: vi.fn() })
    let resolve!: (value: { items: [] }) => void
    let emit!: (item: { externalVersionID: string; displayVersion: string }) => void
    vi.spyOn(ipatoolApi, 'getVersionMetadataBatch').mockImplementationOnce(
      (_selector, _ids, _platform, _concurrency, _signal, onItem) => {
        emit = onItem!
        return new Promise((done) => { resolve = done })
      },
    )
    const pending = state.handlers.get(IPC.StoreVersionMetadataBatch)!(
      { sender: first }, {}, ['1', '2'], undefined, 2, 'version-4-1',
    )
    const item = { externalVersionID: '1', displayVersion: '1.0' }
    emit(item)
    expect(first.send).toHaveBeenCalledExactlyOnceWith('store:version-metadata-item', { requestId: 'version-4-1', item })
    expect(second.send).not.toHaveBeenCalled()
    state.handlers.get(IPC.StoreCancelMetadata)!({ sender: first }, ['version-4-1'])
    emit({ externalVersionID: '2', displayVersion: '2.0' })
    expect(first.send).toHaveBeenCalledOnce()
    resolve({ items: [] })
    await pending
    emit(item)
    expect(first.send).toHaveBeenCalledOnce()
    expect(first.listenerCount('destroyed')).toBe(0)
  })

  it('cancels only requests created by the same renderer and releases them after completion', async () => {
    const { EventEmitter } = await import('node:events')
    const first = Object.assign(new EventEmitter(), { id: 101 })
    const second = Object.assign(new EventEmitter(), { id: 102 })
    let resolve!: (value: { externalVersionID: string; displayVersion: string }) => void
    let signal: AbortSignal | undefined
    vi.spyOn(ipatoolApi, 'getVersionMetadata').mockImplementationOnce(
      (_selector, _id, _platform, requestSignal) => {
        signal = requestSignal
        return new Promise((done) => {
          resolve = done
        })
      },
    )
    const pending = state.handlers.get(IPC.StoreVersionMetadata)!(
      { sender: first },
      {},
      '123',
      'iphone',
      'version-1-1',
    )
    state.handlers.get(IPC.StoreCancelMetadata)!({ sender: second }, ['version-1-1'])
    expect(signal!.aborted).toBe(false)
    state.handlers.get(IPC.StoreCancelMetadata)!({ sender: first }, ['version-1-1'])
    expect(signal!.aborted).toBe(true)
    resolve({ externalVersionID: '123', displayVersion: '1.0' })
    await pending
    expect(first.listenerCount('destroyed')).toBe(0)
  })

  it('forwards and cancels a batch only from the renderer that created it', async () => {
    const { EventEmitter } = await import('node:events')
    const first = Object.assign(new EventEmitter(), { id: 201 })
    const second = Object.assign(new EventEmitter(), { id: 202 })
    let resolve!: (value: { items: [] }) => void
    let signal: AbortSignal | undefined
    vi.spyOn(ipatoolApi, 'getVersionMetadataBatch').mockImplementationOnce(
      (_selector, _ids, _platform, _concurrency, requestSignal) => {
        signal = requestSignal
        return new Promise((done) => {
          resolve = done
        })
      },
    )
    const pending = state.handlers.get(IPC.StoreVersionMetadataBatch)!(
      { sender: first },
      { appId: 42 },
      ['123', '456'],
      'iphone',
      8,
      'version-2-1',
    )
    state.handlers.get(IPC.StoreCancelMetadata)!({ sender: second }, ['version-2-1'])
    expect(signal!.aborted).toBe(false)
    state.handlers.get(IPC.StoreCancelMetadata)!({ sender: first }, ['version-2-1'])
    expect(signal!.aborted).toBe(true)
    resolve({ items: [] })
    await pending
    expect(first.listenerCount('destroyed')).toBe(0)
  })

  it('rejects arbitrary tokens and oversized cancellation requests', () => {
    expect(() => call(IPC.StoreVersionMetadata, {}, '123', undefined, '../../untrusted')).toThrow(
      'Invalid metadata request',
    )
    expect(() => call(IPC.StoreCancelMetadata, Array(101).fill('version-1-1'))).toThrow(
      'Invalid metadata request',
    )
    expect(() => call(IPC.StoreVersionMetadataBatch, {}, [])).toThrow('Invalid metadata batch')
    for (const ids of [['same', ' same '], [''], ['x'.repeat(129)], Array(65).fill('1'), [null]]) {
      expect(() => call(IPC.StoreVersionMetadataBatch, {}, ids)).toThrow('Invalid metadata batch')
    }
    for (const concurrency of [0, 9, 1.5, NaN, '8']) {
      expect(() => call(IPC.StoreVersionMetadataBatch, {}, ['1'], undefined, concurrency)).toThrow(
        'Invalid metadata concurrency',
      )
    }
  })

  it('aborts a batch when its renderer is destroyed and releases the listener when it settles', async () => {
    const { EventEmitter } = await import('node:events')
    const sender = Object.assign(new EventEmitter(), { id: 301 })
    let resolve!: (value: { items: [] }) => void
    let signal: AbortSignal | undefined
    vi.spyOn(ipatoolApi, 'getVersionMetadataBatch').mockImplementationOnce(
      (_selector, _ids, _platform, _concurrency, requestSignal) => {
        signal = requestSignal
        return new Promise((done) => { resolve = done })
      },
    )
    const pending = state.handlers.get(IPC.StoreVersionMetadataBatch)!(
      { sender }, {}, ['1'], undefined, 8, 'version-3-1',
    )
    expect(signal!.aborted).toBe(false)
    sender.emit('destroyed')
    expect(signal!.aborted).toBe(true)
    resolve({ items: [] })
    await pending
    expect(sender.listenerCount('destroyed')).toBe(0)
  })
})

describe('GUI install queue coordination', () => {
  beforeEach(() => {
    state.activeDownloads = 0
    state.updateFailure = false
    state.releasedUpdateHolds = 0
    state.updateResult = 'installer-opened'
  })
  it('releases the queue for a system installer but holds it through replacement', async () => {
    await call(IPC.AppInstallUpdate)
    expect(state.releasedUpdateHolds).toBe(1)
    state.updateResult = 'installing'
    await call(IPC.AppInstallUpdate)
    expect(state.releasedUpdateHolds).toBe(1)
  })
  it('restores queue scheduling after a failed install and refuses active downloads', async () => {
    state.updateFailure = true
    await expect(call(IPC.AppInstallUpdate)).rejects.toThrow('installer failed')
    expect(state.releasedUpdateHolds).toBe(1)
    state.activeDownloads = 1
    await expect(call(IPC.AppInstallUpdate)).rejects.toThrow('Pause active downloads')
  })
})
