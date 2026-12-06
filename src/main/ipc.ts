/**
 * IPC wiring.
 *
 * Every handler is `invoke`-based (request/response) except the high-frequency
 * push events, which are throttled in the emitters themselves. Failures are
 * returned as structured `Operation` values rather than thrown, so the renderer
 * always receives a code it can localise instead of a stringified stack.
 */

import {
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  shell,
  nativeTheme,
  app,
  Notification,
} from 'electron'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  AccountInfo,
  AccountsSnapshot,
  AppInfoPayload,
  CredentialStorageMode,
  DownloadRequest,
  EngineStatus,
  Operation,
  OperationFailure,
  QueueItem,
  RawRunRequest,
  Settings,
} from '../shared/types'
import type { QueueAction, SessionCheck } from '../shared/ipc'
import { IPC } from '../shared/ipc'
import { quoteCommand } from '../shared/format'
import { redactArgs } from '../shared/redact'
import { isInsideRoot as sharedIsInsideRoot, safeCountryCode } from '../shared/validate'
import { safeEngineSelection } from '../shared/engine'
import { parseImportList } from '../shared/import'
import { notificationCopy } from '../shared/notifications'
import { expandUserPath } from './paths'
import { AccountError, accounts, assertAccountId } from './accounts'
import { ApiError, ipatoolApi } from './api'
import { artworkCache } from './artwork'
import { downloadQueue } from './queue'
import { engineManager, EngineError } from './engine'
import { requireEncryptedSessionEngine } from './credential-protocol'
import { settingsStore } from './settings'
import { afterLogin, refreshAll, switchTo, verifySession } from './session'
import { taskRegistry } from './tasks'
import { APP_PRODUCT, APP_VERSION, checkAppUpdate } from './update'
import { appUpdater } from './app-updater'
import { syncTitleBarOverlay } from './window'
import { MetadataPoolInput } from './metadata-pool'

const metadataRequests = new Map<string, AbortController>()
const metadataPools = new Map<string, MetadataPoolInput>()

function metadataIDs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64 ||
      value.some((id) => typeof id !== 'string' || !id.trim() || id.length > 128) ||
      new Set(value.map((id: string) => id.trim())).size !== value.length)
    throw new Error('Invalid metadata queue')
  return value.map((id: string) => id.trim())
}

export function broadcast<T>(channel: string, payload: T): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

/**
 * Icon for OS toasts. Windows falls back to the executable's icon when no png
 * is packaged next to the app; without an explicit icon the toast looks blank.
 */
function notificationIconPath(): string | undefined {
  const candidates = [
    path.join(process.resourcesPath, 'icon.png'),
    path.join(app.getAppPath(), 'build', 'icon.png'),
    path.join(app.getAppPath(), '..', 'build', 'icon.png'),
  ]
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      /* keep looking */
    }
  }
  return process.platform === 'win32' ? process.execPath : undefined
}

function failure(error: unknown, taskId = ''): OperationFailure {
  if (error instanceof ApiError) {
    return {
      ok: false,
      error: error.message,
      hint: error.code,
      code: error.code,
      taskId: error.taskId || taskId,
      exitCode: error.exitCode,
    }
  }
  if (error instanceof AccountError) {
    // Account problems carry the same stable codes the i18n layer already
    // translates (`profile-required`, `profile-not-found`, `session-mismatch`),
    // so they reach the user as an explanation instead of a stack.
    return {
      ok: false,
      error: error.message,
      hint: error.code,
      code: error.code,
      taskId,
      exitCode: null,
    }
  }
  if (error instanceof EngineError) {
    return {
      ok: false,
      error: error.message,
      hint: error.code,
      code: error.code,
      taskId,
      exitCode: null,
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, error: message, hint: null, code: 'internal', taskId, exitCode: null }
}

function ok<T>(data: T, taskId = ''): Operation<T> {
  return { ok: true, data, taskId }
}

/** Wraps a handler so thrown errors become structured failures. */
function wrap<T>(fn: () => Promise<T>): Promise<Operation<T>> {
  return fn().then(
    (data) => ok(data),
    (error) => failure(error),
  )
}

/** File extensions the renderer may ask `shell.openPath` about. */
const OPENABLE_FILE = /\.(ipa|pkg|txt|log)$/i

/** True when `resolved` is `root` itself or lives inside it. */
function isInsideRoot(resolved: string, root: string): boolean {
  return sharedIsInsideRoot(resolved, root, process.platform === 'win32')
}

/**
 * Runtime mirror of the shared `QueueAction` union, validated on the main side
 * because IPC payloads are untyped at runtime.
 */
const QUEUE_ACTIONS: ReadonlySet<string> = new Set<QueueAction>([
  'pause',
  'resume',
  'cancel',
  'retry',
  'remove',
  'move-up',
  'move-down',
  'open',
  'reveal',
  'copy-path',
])

/** Read-only ipatool subcommands the raw console may run (see IPC.RunRaw). */
const RAW_ALLOWED_SUBCOMMANDS = new Set([
  'search',
  'list-versions',
  'list-purchases',
  'get-version-metadata',
])
const RAW_ALLOWED_AUTH_SUBCOMMANDS = new Set(['info'])

function rawFailure(message: string): OperationFailure {
  return { ok: false, error: message, hint: null, code: 'bad-request', taskId: '', exitCode: null }
}

function mainWindow(): BrowserWindow | null {
  const windows = BrowserWindow.getAllWindows()
  return windows[0] ?? null
}

function appInfo(): AppInfoPayload {
  return {
    appVersion: APP_VERSION,
    electronVersion: process.versions.electron ?? '',
    chromeVersion: process.versions.chrome ?? '',
    nodeVersion: process.versions.node ?? '',
    platform: process.platform as AppInfoPayload['platform'],
    arch: process.arch,
    locale: app.getLocale(),
    isDev: Boolean(process.env.IPATOOL_GUI_DEV_URL),
    paths: {
      userData: app.getPath('userData'),
      downloads: app.getPath('downloads'),
      documents: app.getPath('documents'),
    },
  }
}

let cachedAccount: AccountInfo | null = null

/**
 * Publishes the account list and returns it.
 *
 * The whole snapshot is broadcast rather than a bare identity: the active
 * account is what every ipatool command will run as, so the renderer has to see
 * the active pointer, the per-account session state and any slot conflict
 * together - a partial update could briefly show account A as active while the
 * main process is already running as B.
 */
export async function publishAccounts(): Promise<AccountsSnapshot> {
  const snapshot = await accounts.snapshot()
  const active = snapshot.accounts.find((account) => account.id === snapshot.activeId)
  cachedAccount = active && active.signedIn ? { name: active.name, email: active.email } : null
  broadcast('accounts:changed', snapshot)
  return snapshot
}

/** Cached identity of the active account, for the cheap `auth:account` read. */
export function currentAccount(): AccountInfo | null {
  return cachedAccount
}

export function registerIpc(): void {
  /* ---------------------------------------------------------------- *
   * meta
   * ---------------------------------------------------------------- */

  ipcMain.handle(IPC.AppInfo, () => appInfo())

  /* ---------------------------------------------------------------- *
   * settings
   * ---------------------------------------------------------------- */

  ipcMain.handle(IPC.SettingsGet, () => settingsStore.get())

  // Side effects (theme, log cap, broadcast) come from the store's change event,
  // registered once in index.ts - calling applySettings here too would double-fire.
  ipcMain.handle(IPC.SettingsUpdate, (_event, patch: Partial<Settings>) => {
    const next = settingsStore.update(patch ?? {})
    if (patch && (patch.defaultEngine !== undefined || patch.ipatoolPath !== undefined)) {
      void engineManager.detect(true).catch(() => undefined)
    }
    return next
  })

  ipcMain.handle(IPC.SettingsReset, () => {
    const next = settingsStore.reset()
    void engineManager.detect(true).catch(() => undefined)
    return next
  })

  /* ---------------------------------------------------------------- *
   * engine
   * ---------------------------------------------------------------- */

  ipcMain.handle(IPC.EngineStatus, () => engineManager.state)
  ipcMain.handle(IPC.EngineDetect, (_e, force?: boolean) => engineManager.detect(force === true))
  ipcMain.handle(IPC.EngineInstall, (_e, version?: string, force?: boolean) => {
    // `version` is interpolated into the GitHub release URL and into the temp
    // file name beside the managed binary, so only a real version shape is
    // accepted. An empty string still means "resolve the newest release".
    const requested = version === undefined || version === null ? '' : String(version)
    if (requested.trim() !== '' && safeEngineSelection(requested) === '') {
      return Promise.resolve(
        engineManager.state.state === 'error'
          ? engineManager.state
          : {
              ...engineManager.state,
              state: 'error' as const,
              message: `"${requested}" is not a valid ipatool version`,
              code: 'unsupported-arch' as const,
            },
      )
    }
    return engineManager.install(
      version === undefined ? undefined : safeEngineSelection(requested),
      force === true,
    )
  })
  ipcMain.handle(IPC.EngineSelections, () => engineManager.selectionStatuses())
  ipcMain.handle(IPC.EnginePrepare, (_event, selection: unknown, refresh?: boolean) => {
    const requested = safeEngineSelection(selection)
    if (requested === '') throw new Error('Invalid engine selection')
    return engineManager.prepareSelection(requested, refresh === true)
  })
  ipcMain.handle(IPC.EngineUninstall, () => engineManager.uninstall())
  ipcMain.handle(IPC.EngineReleases, () => wrap(() => engineManager.releases(30)))
  ipcMain.handle(IPC.EngineCheckUpdate, () => engineManager.checkUpdate())
  ipcMain.handle(IPC.AppCheckUpdate, () => checkAppUpdate())
  ipcMain.handle(IPC.AppUpdateState, () => appUpdater.state)
  ipcMain.handle(IPC.AppDownloadUpdate, () => appUpdater.download())
  ipcMain.handle(IPC.AppCancelUpdate, () => appUpdater.cancel())
  ipcMain.handle(IPC.AppInstallUpdate, async () => {
    const releaseQueue = downloadQueue.holdForUpdate()
    try {
      const result = await appUpdater.install()
      if (result.state !== 'installing') releaseQueue()
      return result
    } catch (error) {
      releaseQueue()
      throw error
    }
  })

  /* ---------------------------------------------------------------- *
   * accounts
   * ---------------------------------------------------------------- */

  ipcMain.handle(IPC.AccountsGet, () => accounts.snapshot())

  ipcMain.handle(IPC.AccountsAdd, async (_e, remark?: string) => {
    accounts.add(typeof remark === 'string' ? remark : '')
    return publishAccounts()
  })

  ipcMain.handle(IPC.AccountsActivate, async (_e, id: string) => {
    const result = await switchTo(assertAccountId(id))
    const snapshot = result.snapshot
    const active = snapshot.accounts.find((account) => account.id === snapshot.activeId)
    cachedAccount = active && active.signedIn ? { name: active.name, email: active.email } : null
    broadcast('accounts:changed', snapshot)
    return result
  })

  ipcMain.handle(IPC.AccountsUpdate, async (_e, id: string, patch?: { remark?: string }) => {
    accounts.setRemark(assertAccountId(id), typeof patch?.remark === 'string' ? patch.remark : '')
    return publishAccounts()
  })

  ipcMain.handle(
    IPC.AccountsStorage,
    async (_e, id: string, mode: CredentialStorageMode, channel?: unknown) => {
      const accountId = assertAccountId(id)
      if (mode !== 'system' && mode !== 'encrypted-file')
        throw new Error('Invalid credential storage mode')
      if (
        channel !== undefined &&
        (mode !== 'encrypted-file' || (channel !== 'stable-patch' && channel !== 'nightly-patch'))
      ) {
        throw new Error(
          'Independent encryption requires Stable Patch or Nightly Patch, not ordinary Nightly.',
        )
      }
      if (!accounts.get(accountId))
        throw new AccountError('That account no longer exists', 'profile-not-found')
      const busy = downloadQueue
        .snapshot()
        .items.some(
          (item) =>
            item.accountId === accountId && !['done', 'canceled', 'error'].includes(item.state),
        )
      if (busy)
        throw new Error(
          'Clear or finish this account’s queued downloads before changing credential storage.',
        )
      if (mode === 'encrypted-file') {
        if (channel) {
          const prepared = await engineManager.prepareSelection(channel)
          if (prepared.state !== 'ready' || !prepared.path)
            throw new Error(prepared.message || 'Could not install the patched engine')
          await requireEncryptedSessionEngine(prepared.path)
          // Recheck after downloading: a queue may have started while it was in flight.
          if (
            downloadQueue
              .snapshot()
              .items.some(
                (item) =>
                  item.accountId === accountId &&
                  !['done', 'canceled', 'error'].includes(item.state),
              )
          ) {
            throw new Error(
              'Clear or finish this account’s queued downloads before changing credential storage.',
            )
          }
          await accounts.setCredentialStorage(accountId, mode, {
            defaultEngine: channel,
            engineVersion: channel,
            moduleEngines: { search: '', purchases: '', versions: '', download: '' },
          })
          await engineManager.detect(true)
          return publishAccounts()
        }
        const binaries = new Set<string>()
        for (const kind of ['account', 'search', 'purchases', 'versions', 'download'] as const) {
          const detected = await engineManager.detectForTask(
            kind,
            kind === 'account' ? ['auth', 'info'] : [],
          )
          if (detected.state !== 'ready' || !detected.path) {
            throw new Error(
              `The ${kind} engine is not installed. Download Stable Patch or Nightly Patch before enabling independent encryption.`,
            )
          }
          const binary = detected.path
          if (!binaries.has(binary)) {
            await requireEncryptedSessionEngine(binary)
            binaries.add(binary)
          }
        }
      }
      await accounts.setCredentialStorage(accountId, mode)
      return publishAccounts()
    },
  )

  ipcMain.handle(IPC.AccountsRemove, (_e, id: string) =>
    wrap(async () => {
      const accountId = assertAccountId(id)
      const removed = await downloadQueue.withAccountRemoval(accountId, () =>
        accounts.remove(accountId),
      )
      const snapshot = await publishAccounts()
      return { snapshot, removedDir: removed.removedDir }
    }),
  )

  ipcMain.handle(IPC.AccountsVerify, async (_e, id: string) => {
    const accountId = assertAccountId(id)
    const check: SessionCheck = await verifySession(accountId)
    return { snapshot: await publishAccounts(), check }
  })

  ipcMain.handle(IPC.AccountsRefresh, () => refreshAll(false).then(() => publishAccounts()))

  /* ---------------------------------------------------------------- *
   * auth
   * ---------------------------------------------------------------- */

  ipcMain.handle(
    IPC.AuthLogin,
    async (_e, email: string, password: string, authCode?: string, accountId?: string) => {
      const requested = accountId === undefined ? accounts.activeId : assertAccountId(accountId)
      return accounts.withLoginSession(requested, String(email ?? ''), async (target) => {
        const result = await ipatoolApi.login(
          String(email ?? ''),
          String(password ?? ''),
          authCode,
          target,
        )
        if (result.status === 'ok' && result.account) {
          // Keep an explicit switch made during sign-in, otherwise select the reused session.
          if (target !== requested && accounts.activeId === requested) accounts.activate(target)
          // Records the learned identity, probes which credential store ipatool
          // chose, and saves the record when the platform only has one shared slot.
          await afterLogin(target, result.account).catch(() => undefined)
          return { ...result, snapshot: await publishAccounts() }
        }
        return result
      })
    },
  )

  ipcMain.handle(IPC.AuthAccount, () => currentAccount())

  ipcMain.handle(IPC.AuthRefresh, async (_e, accountId?: string) => {
    const target = accountId === undefined ? accounts.activeId : assertAccountId(accountId)
    const check = await verifySession(target)
    await publishAccounts()
    return check.status === 'ok' ? check.account : null
  })

  ipcMain.handle(IPC.AuthRevoke, async (_e, accountId?: string) => {
    const target = accountId === undefined ? accounts.activeId : assertAccountId(accountId)
    return accounts.withSessionOperation(target, async () => {
      const result = await wrap(() => ipatoolApi.revoke(target))
      if (result.ok) {
        const profile = accounts.get(target)
        if (profile) {
          // The saved copy is the same secret ipatool just removed, so keeping it
          // would leave a usable Apple ID password behind after an explicit sign-out.
          await accounts.clearSnapshot(profile)
          accounts.markIdentity(target, { email: '', dsid: '', name: profile.name })
        }
        await publishAccounts()
      }
      return result
    })
  })

  /* ---------------------------------------------------------------- *
   * store
   * ---------------------------------------------------------------- */

  ipcMain.handle(
    IPC.StoreSearch,
    (_e, request: { term: string; limit?: number; platform?: Settings['defaultPlatform'] }) =>
      wrap(() => ipatoolApi.search(String(request?.term ?? ''), request?.limit, request?.platform)),
  )

  ipcMain.handle(
    IPC.StoreVersions,
    (_e, selector: { appId?: number; bundleID?: string }, platform?: Settings['defaultPlatform']) =>
      wrap(() => ipatoolApi.listVersions(selector ?? {}, platform)),
  )

  ipcMain.handle(IPC.StoreCancelMetadata, (event, ids: string[]) => {
    if (!Array.isArray(ids) || ids.length > 100) throw new Error('Invalid metadata request IDs')
    for (const id of ids) metadataRequests.get(String(event.sender.id) + ':' + String(id))?.abort()
  })
  ipcMain.handle(IPC.StoreUpdateMetadataPool, (event, requestId: string, ids: string[] | null) => {
    if (!/^version-\d+-\d+$/.test(requestId)) throw new Error('Invalid metadata pool request ID')
    const validated = ids === null ? null : metadataIDs(ids)
    const key = String(event.sender.id) + ':' + requestId
    if (metadataRequests.get(key)?.signal.aborted) return false
    return metadataPools.get(key)?.update(validated) ?? false
  })
  ipcMain.handle(IPC.StoreVersionMetadataPool, (event, selector, ids, platform, concurrency, requestId) => {
    const validated = metadataIDs(ids)
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
      throw new Error('Invalid metadata concurrency')
    if (typeof requestId !== 'string' || !/^version-\d+-\d+$/.test(requestId))
      throw new Error('Invalid metadata pool request ID')
    if (metadataRequests.size >= 64) throw new Error('Too many metadata requests')
    const key = String(event.sender.id) + ':' + requestId
    const controller = new AbortController()
    const input = new MetadataPoolInput(validated)
    metadataRequests.get(key)?.abort()
    metadataRequests.set(key, controller)
    metadataPools.set(key, input)
    const onDestroyed = (): void => controller.abort()
    event.sender.once('destroyed', onDestroyed)
    const live = (): boolean => !controller.signal.aborted &&
      metadataRequests.get(key) === controller && !event.sender.isDestroyed()
    return wrap(() => ipatoolApi.getVersionMetadataPool(
      selector ?? {}, input, platform, concurrency, controller.signal,
      (item) => { if (live()) event.sender.send('store:version-metadata-item', { requestId, item }) },
      (state) => { if (live()) event.sender.send('store:version-metadata-pool-state', { requestId, ...state }) },
    )).finally(() => {
      input.update(null)
      event.sender.removeListener('destroyed', onDestroyed)
      if (metadataRequests.get(key) === controller) {
        metadataRequests.delete(key)
        metadataPools.delete(key)
      }
    })
  })
  ipcMain.handle(
    IPC.StoreVersionMetadata,
    (
      event,
      selector: { appId?: number; bundleID?: string },
      externalVersionID: string,
      platform?: Settings['defaultPlatform'],
      requestId?: string,
    ) => {
      if (requestId !== undefined && !/^version-\d+-\d+$/.test(requestId))
        throw new Error('Invalid metadata request ID')
      if (metadataRequests.size >= 64) throw new Error('Too many metadata requests')
      if (!requestId)
        return wrap(() =>
          ipatoolApi.getVersionMetadata(selector ?? {}, String(externalVersionID), platform),
        )
      const key = String(event.sender.id) + ':' + requestId
      const controller = new AbortController()
      const onDestroyed = (): void => {
        controller.abort()
      }
      if (requestId) {
        metadataRequests.get(key)?.abort()
        metadataRequests.set(key, controller)
        event.sender.once('destroyed', onDestroyed)
      }
      return wrap(() =>
        ipatoolApi.getVersionMetadata(
          selector ?? {},
          String(externalVersionID),
          platform,
          controller.signal,
        ),
      ).finally(() => {
        if (requestId) event.sender.removeListener('destroyed', onDestroyed)
        if (requestId && metadataRequests.get(key) === controller) metadataRequests.delete(key)
      })
    },
  )

  ipcMain.handle(
    IPC.StoreVersionMetadataBatch,
    (
      event,
      selector: { appId?: number; bundleID?: string },
      externalVersionIDs: string[],
      platform?: Settings['defaultPlatform'],
      concurrency?: number,
      requestId?: string,
    ) => {
      if (
        !Array.isArray(externalVersionIDs) ||
        externalVersionIDs.length === 0 ||
        externalVersionIDs.length > 64 ||
        externalVersionIDs.some((id) => typeof id !== 'string' || !id.trim() || id.length > 128) ||
        new Set(externalVersionIDs.map((id) => id.trim())).size !== externalVersionIDs.length
      )
        throw new Error('Invalid metadata batch')
      if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8))
        throw new Error('Invalid metadata concurrency')
      if (requestId !== undefined && !/^version-\d+-\d+$/.test(requestId))
        throw new Error('Invalid metadata batch request ID')
      if (metadataRequests.size >= 64) throw new Error('Too many metadata requests')
      if (!requestId)
        return wrap(() =>
          ipatoolApi.getVersionMetadataBatch(
            selector ?? {},
            externalVersionIDs.map((id) => id.trim()),
            platform,
            concurrency ?? 8,
          ),
        )
      const key = String(event.sender.id) + ':' + requestId
      const controller = new AbortController()
      const onDestroyed = (): void => controller.abort()
      metadataRequests.get(key)?.abort()
      metadataRequests.set(key, controller)
      event.sender.once('destroyed', onDestroyed)
      return wrap(() =>
        ipatoolApi.getVersionMetadataBatch(
          selector ?? {},
          externalVersionIDs.map((id) => id.trim()),
          platform,
          concurrency ?? 8,
          controller.signal,
          (item) => {
            if (controller.signal.aborted || metadataRequests.get(key) !== controller || event.sender.isDestroyed()) return
            event.sender.send('store:version-metadata-item', { requestId, item })
          },
        ),
      ).finally(() => {
        event.sender.removeListener('destroyed', onDestroyed)
        if (metadataRequests.get(key) === controller) metadataRequests.delete(key)
      })
    },
  )

  ipcMain.handle(
    IPC.StorePurchases,
    (
      _e,
      request?: { page?: number; maxResults?: number; platform?: Settings['defaultPlatform'] },
    ) =>
      wrap(() =>
        ipatoolApi.listPurchases(request?.page ?? 1, request?.maxResults, request?.platform),
      ),
  )

  ipcMain.handle(
    IPC.StorePurchase,
    (_e, selector: { appId?: number; bundleID?: string }, platform?: Settings['defaultPlatform']) =>
      wrap(() => ipatoolApi.purchase(selector ?? {}, platform)),
  )

  /* ---------------------------------------------------------------- *
   * queue
   * ---------------------------------------------------------------- */

  ipcMain.handle(IPC.QueueGet, () => downloadQueue.snapshot())

  ipcMain.handle(IPC.QueueEnqueue, async (_e, options: { items?: DownloadRequest[] }) => {
    const items = Array.isArray(options?.items) ? options.items : []
    const settings = settingsStore.getInternal()
    await mkdir(settings.downloadDir, { recursive: true }).catch(() => {})
    return downloadQueue.enqueue(items)
  })

  ipcMain.handle(IPC.QueueControl, (_e, id: string, action: string) => {
    const requested = String(action ?? '')
    // The preload contract types this as QueueAction, but types do not exist at
    // runtime: validate against the same union before handing it to the queue.
    if (!QUEUE_ACTIONS.has(requested as QueueAction)) return
    return downloadQueue.control(String(id), requested)
  })

  ipcMain.handle(IPC.QueueClearFinished, () => downloadQueue.clearFinished())

  ipcMain.handle(IPC.QueueSetConcurrency, (_e, value: number) => {
    downloadQueue.setConcurrency(Number(value) || 1)
    settingsStore.update({ concurrency: Math.min(8, Math.max(1, Math.round(Number(value) || 1))) })
  })

  ipcMain.handle(IPC.QueueDeletePartial, (_e, id: string) =>
    downloadQueue.deletePartial(String(id)),
  )

  ipcMain.handle(IPC.QueueImport, async () => {
    const win = mainWindow()
    if (!win) return 0
    const picked = await dialog.showOpenDialog(win, {
      title: 'Import a download list',
      properties: ['openFile'],
      filters: [
        { name: 'JSON / text', extensions: ['json', 'txt'] },
        { name: 'All files', extensions: ['*'] },
      ],
    })
    const file = picked.filePaths[0]
    if (picked.canceled || !file) return 0

    const text = await readFile(file, 'utf8')
    const requests = parseImportList(text)
    if (requests.length === 0) return 0
    downloadQueue.enqueue(requests)
    return requests.length
  })

  /* ---------------------------------------------------------------- *
   * artwork
   * ---------------------------------------------------------------- */

  ipcMain.handle(IPC.ArtworkGet, (_e, appId: number, country?: string) =>
    // The country becomes part of the cache file name; normalise it here so an
    // out-of-range value cannot even reach the cache layer.
    artworkCache.get(Number(appId), safeCountryCode(country)).catch(() => null),
  )
  ipcMain.handle(IPC.ArtworkClearCache, () => artworkCache.clear())

  /* ---------------------------------------------------------------- *
   * filesystem & shell
   * ---------------------------------------------------------------- */

  ipcMain.handle(IPC.FsPickDirectory, async (_e, title?: string, defaultPath?: string) => {
    const win = mainWindow()
    const options: Electron.OpenDialogOptions = {
      title: title ?? 'Choose a folder',
      properties: ['openDirectory', 'createDirectory'],
      ...(defaultPath ? { defaultPath } : {}),
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  ipcMain.handle(IPC.FsPickFile, async (_e, title?: string, filters?: Electron.FileFilter[]) => {
    const win = mainWindow()
    const options: Electron.OpenDialogOptions = {
      title: title ?? 'Choose a file',
      properties: ['openFile'],
      ...(Array.isArray(filters) && filters.length > 0 ? { filters } : {}),
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  ipcMain.handle(IPC.FsReveal, (_e, target: string) => {
    if (typeof target === 'string' && target !== '') shell.showItemInFolder(target)
  })

  ipcMain.handle(IPC.FsOpenPath, async (_e, target: string) => {
    const raw = String(target ?? '').trim()
    if (raw === '') throw new Error('No path given')
    const resolved = path.resolve(expandUserPath(raw))

    // shell.openPath launches executables, so a compromised renderer must
    // never be able to point it at an arbitrary file. Only paths the app
    // plausibly owns are allowed: the download directory and our userData - and
    // inside those, only package/log files or directories (opening a folder in
    // the file manager is harmless).
    //
    // The trusted roots must NOT be derived from queue output directories: those
    // are renderer-supplied, so including them let a compromised renderer widen
    // this allow-list simply by enqueueing an item. enqueue() now rejects
    // out-of-tree destinations instead, keeping this list fixed and owned by the
    // main process.
    const roots = [settingsStore.getInternal().downloadDir, app.getPath('userData')]
      .filter((dir): dir is string => typeof dir === 'string' && dir.trim() !== '')
      .map((dir) => path.resolve(expandUserPath(dir)))
    if (!roots.some((root) => isInsideRoot(resolved, root))) {
      throw new Error('Refused to open a path outside the download / userData directories')
    }

    let isDirectory = false
    try {
      isDirectory = (await stat(resolved)).isDirectory()
    } catch {
      // A missing file falls through to openPath, which reports it readably.
    }
    if (!isDirectory && !OPENABLE_FILE.test(resolved)) {
      throw new Error('Refused to open a file with a disallowed extension')
    }
    return shell.openPath(resolved)
  })

  ipcMain.handle(IPC.FsExists, async (_e, target: string) => {
    try {
      await stat(String(target ?? ''))
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle(IPC.FsStatPackage, async (_e, target: string) => {
    try {
      const info = await stat(String(target ?? ''))
      return { size: info.size, mtime: info.mtimeMs }
    } catch {
      return { size: null, mtime: null }
    }
  })

  ipcMain.handle(IPC.ShellOpenExternal, (_e, url: string) => {
    // Never let the renderer hand us file:// or a custom scheme.
    if (/^https?:\/\//i.test(String(url ?? ''))) return shell.openExternal(String(url))
    return Promise.resolve()
  })

  ipcMain.handle(IPC.ShellCopy, (_e, text: string) => {
    clipboard.writeText(String(text ?? ''))
  })

  /* ---------------------------------------------------------------- *
   * tasks & logs
   * ---------------------------------------------------------------- */

  ipcMain.handle(IPC.TasksList, () => taskRegistry.list())
  ipcMain.handle(IPC.TasksGet, (_e, id: string) => taskRegistry.get(String(id)))
  ipcMain.handle(IPC.TasksClear, () => taskRegistry.clear())
  ipcMain.handle(IPC.TasksCancel, (_e, id: string) => {
    taskRegistry.cancel(String(id))
  })

  ipcMain.handle(IPC.TasksExport, async () => {
    const win = mainWindow()
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const options: Electron.SaveDialogOptions = {
      title: 'Export activity log',
      defaultPath: path.join(app.getPath('documents'), `ipatool-gui-log-${stamp}.txt`),
    }
    const picked = win
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options)
    if (picked.canceled || !picked.filePath) return null

    const lines: string[] = [
      `${APP_PRODUCT} ${APP_VERSION} - activity log`,
      `exported: ${new Date().toISOString()}`,
      `platform: ${process.platform}/${process.arch}`,
      `engine: ${engineManager.state.path ?? 'not found'} (${engineManager.state.version ?? '?'})`,
      '',
    ]
    for (const task of taskRegistry.list()) {
      lines.push(
        `=== [${task.id}] ${task.kind} - ${task.label} - ${task.state} (exit ${task.exitCode ?? '-'}) ===`,
      )
      lines.push(`cmd: ${task.command}`)
      for (const line of task.lines) {
        lines.push(`${new Date(line.t).toISOString()} ${line.stream}/${line.level}: ${line.text}`)
      }
      lines.push('')
    }
    await writeFile(picked.filePath, lines.join('\n'), 'utf8')
    return picked.filePath
  })

  /* ---------------------------------------------------------------- *
   * raw console
   * ---------------------------------------------------------------- */

  ipcMain.handle(IPC.RunRaw, (_e, request: RawRunRequest) => {
    const args = Array.isArray(request?.args) ? request.args.map(String) : []
    if (args.length === 0) {
      return Promise.resolve(rawFailure('No arguments given'))
    }
    if (args.some((arg) => arg === '--' || /^--gui-/.test(arg))) {
      return Promise.resolve(
        rawFailure('GUI session flags and option terminators are reserved for account isolation.'),
      )
    }
    // Confused-deputy guard: the raw console is a passthrough for *read-only*
    // commands. Write-side subcommands (auth login/revoke, download --purchase,
    // purchase) must use their dedicated IPC channels, which carry 2FA
    // handling, profile scoping and credential storage. Without this, a
    // compromised renderer could sign the machine into an attacker's Apple ID
    // or buy apps on the user's account.
    const sub = args[0] ?? ''
    if (sub === 'auth') {
      const authSub = args[1] ?? ''
      if (!RAW_ALLOWED_AUTH_SUBCOMMANDS.has(authSub)) {
        return Promise.resolve(
          rawFailure(
            `Refused: 'auth ${authSub || '...'}' must use the dedicated sign-in / sign-out controls, not the raw console`,
          ),
        )
      }
    } else if (!RAW_ALLOWED_SUBCOMMANDS.has(sub)) {
      return Promise.resolve(
        rawFailure(
          `Refused: subcommand '${sub}' is not allowed in the raw console (read-only commands only)`,
        ),
      )
    }
    return wrap(() => ipatoolApi.runRaw(args, request?.interactive === true))
  })

  /* ---------------------------------------------------------------- *
   * window
   * ---------------------------------------------------------------- */

  ipcMain.on(IPC.WindowMinimize, () => mainWindow()?.minimize())
  ipcMain.on(IPC.WindowToggleMaximize, () => {
    const win = mainWindow()
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.on(IPC.WindowClose, () => mainWindow()?.close())
  ipcMain.on(IPC.WindowSetChromeDimmed, (_e, dimmed: boolean) => {
    syncTitleBarOverlay(mainWindow(), dimmed === true)
  })
}

/** Applies side effects whenever settings change. */
export function applySettings(settings: Settings): void {
  nativeTheme.themeSource = settings.theme
  syncTitleBarOverlay(mainWindow())
  taskRegistry.setLineCap(settings.maxLogLines)
  // The queue reads its limit from here rather than from the settings object at
  // start time, so editing concurrency on the Settings page must reach it too -
  // otherwise the value is persisted and echoed in the UI while the running pool
  // keeps the old limit until the app restarts. setConcurrency is idempotent and
  // re-pumps, so calling it on every change is safe.
  downloadQueue.setConcurrency(settings.concurrency)
  broadcast('settings:changed', settings)
}

/** Emits task/queue events to the renderer and raises OS notifications. */
export function registerEventForwarding(): void {
  appUpdater.on('state', (state) => broadcast('update:state', state))
  taskRegistry.on('created', (task) => broadcast('task:created', task))
  taskRegistry.on('log', (payload) => broadcast('task:log', payload))
  taskRegistry.on('finished', (task) => broadcast('task:finished', task))

  engineManager.on('status', (status: EngineStatus) => {
    broadcast('engine:status', status)
  })
  engineManager.on('selection-status', (payload: { selection: string; status: EngineStatus }) => {
    broadcast('engine:selection-status', payload)
  })

  downloadQueue.on('snapshot', (snapshot) => broadcast('queue:snapshot', snapshot))
  downloadQueue.on('progress', (progress) => broadcast('queue:progress', progress))
  downloadQueue.on('item-finished', (item: QueueItem) => {
    broadcast('queue:item-finished', item)

    // Taskbar flash is always on - it is the quiet "look here" cue and does not
    // depend on the notification setting.
    const win = mainWindow()
    if (win && !win.isDestroyed() && !win.isFocused()) {
      try {
        win.flashFrame(true)
        win.once('focus', () => {
          if (!win.isDestroyed()) win.flashFrame(false)
        })
      } catch {
        /* flash is best effort */
      }
    }

    // The setting only gates the OS toast.
    if (!settingsStore.getInternal().notifyOnComplete) return
    if (!Notification.isSupported()) return
    try {
      const copy = notificationCopy(item, settingsStore.getInternal().locale || 'en')
      const notification = new Notification({
        title: APP_PRODUCT,
        body: `${copy.title} · ${copy.body}`,
        icon: notificationIconPath(),
        silent: item.state === 'done',
      })
      notification.on('click', () => {
        if (item.state === 'done' && item.outputPath) shell.showItemInFolder(item.outputPath)
        mainWindow()?.show()
      })
      notification.show()
    } catch {
      /* notifications are best effort */
    }
  })

  nativeTheme.on('updated', () => {
    broadcast('system:theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
    syncTitleBarOverlay(mainWindow())
  })
}

/** Preview of the command the raw console is about to run. */
export function previewRawCommand(args: string[]): string {
  return `ipatool ${quoteCommand(redactArgs(args))}`
}
