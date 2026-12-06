/**
 * Preload bridge.
 *
 * Runs in a sandboxed, context-isolated world. The renderer never sees
 * `ipcRenderer` - it only gets this typed object, which is the single choke
 * point for everything the UI is allowed to ask the main process to do. That
 * keeps the attack surface to an explicit allow-list instead of "whatever a
 * compromised page can invoke".
 */

import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC,
  type EventChannel,
  type EventPayloadMap,
  type FileFilter,
  type RendererApi,
  type SessionCheck,
} from '../shared/ipc'
import type {
  AccountInfo,
  AccountsSnapshot,
  AppInfoPayload,
  DownloadRequest,
  EngineRelease,
  EngineStatus,
  LoginResult,
  Operation,
  Platform,
  PurchasesResult,
  QueueSnapshot,
  PurchaseOutcome,
  RawRunRequest,
  SearchResult,
  Settings,
  TaskRecord,
  UpdateCheckResult,
  VersionMetadata,
  VersionMetadataBatchResult,
  VersionsResult,
} from '../shared/types'
import type { AppSelector } from '../shared/ipatool/args'
import type { QueueAction, SearchRequest, PurchasesRequest, EnqueueOptions } from '../shared/ipc'

/**
 * Runtime mirror of `EventChannel` (the keyof of a type does not exist at
 * runtime). `on()` validates against it because TypeScript types evaporate
 * across the contextBridge: a compromised page calling
 * `api.on('task:log' as never, ...)` with a made-up or high-frequency channel
 * gets a no-op unsubscribe instead of a live subscription.
 *
 * The `Set<EventChannel>` annotation keeps this list compile-time-checked
 * against the shared contract; when EventPayloadMap grows, add the channel here.
 */
const EVENT_CHANNELS: ReadonlySet<string> = new Set<EventChannel>([
  'engine:status',
  'engine:update',
  'engine:progress',
  'engine:selection-status',
  'accounts:changed',
  'settings:changed',
  'task:created',
  'task:log',
  'task:finished',
  'queue:snapshot',
  'queue:progress',
  'queue:item-finished',
  'system:theme',
  'window:maximized',
  'update:state',
  'store:version-metadata-item',
  'store:version-metadata-pool-state',
])

const api: RendererApi = {
  getAppInfo: (): Promise<AppInfoPayload> => ipcRenderer.invoke(IPC.AppInfo),

  on<K extends EventChannel>(
    channel: K,
    listener: (payload: EventPayloadMap[K]) => void,
  ): () => void {
    if (!EVENT_CHANNELS.has(channel as string)) {
      console.warn(`[preload] refused subscription to unknown event channel: ${String(channel)}`)
      return () => {}
    }
    const wrapped = (_event: Electron.IpcRendererEvent, payload: EventPayloadMap[K]): void => {
      try {
        listener(payload)
      } catch (error) {
        // A throwing listener must never break the IPC dispatch loop.
        console.error(`[renderer] listener for "${channel}" threw`, error)
      }
    }
    ipcRenderer.on(channel, wrapped)
    return () => {
      ipcRenderer.removeListener(channel, wrapped)
    }
  },

  getSettings: (): Promise<Settings> => ipcRenderer.invoke(IPC.SettingsGet),
  updateSettings: (patch: Partial<Settings>): Promise<Settings> =>
    ipcRenderer.invoke(IPC.SettingsUpdate, patch),
  resetSettings: (): Promise<Settings> => ipcRenderer.invoke(IPC.SettingsReset),

  getEngineStatus: (): Promise<EngineStatus> => ipcRenderer.invoke(IPC.EngineStatus),
  detectEngine: (force?: boolean): Promise<EngineStatus> =>
    ipcRenderer.invoke(IPC.EngineDetect, force),
  installEngine: (version?: string, force?: boolean): Promise<EngineStatus> =>
    ipcRenderer.invoke(IPC.EngineInstall, version, force),
  listEngineReleases: (): Promise<Operation<EngineRelease[]>> =>
    ipcRenderer.invoke(IPC.EngineReleases),
  getEngineSelections: () => ipcRenderer.invoke(IPC.EngineSelections),
  prepareEngine: (selection, refresh) => ipcRenderer.invoke(IPC.EnginePrepare, selection, refresh),
  checkEngineUpdate: () => ipcRenderer.invoke(IPC.EngineCheckUpdate),
  uninstallEngine: (): Promise<EngineStatus> => ipcRenderer.invoke(IPC.EngineUninstall),
  getAppUpdateState: () => ipcRenderer.invoke(IPC.AppUpdateState),
  downloadAppUpdate: () => ipcRenderer.invoke(IPC.AppDownloadUpdate),
  cancelAppUpdate: () => ipcRenderer.invoke(IPC.AppCancelUpdate),
  installAppUpdate: () => ipcRenderer.invoke(IPC.AppInstallUpdate),
  checkAppUpdate: (): Promise<UpdateCheckResult> => ipcRenderer.invoke(IPC.AppCheckUpdate),

  login: (
    email: string,
    password: string,
    authCode?: string,
    accountId?: string,
  ): Promise<LoginResult> =>
    ipcRenderer.invoke(IPC.AuthLogin, email, password, authCode, accountId),
  getAccount: (): Promise<AccountInfo | null> => ipcRenderer.invoke(IPC.AuthAccount),
  refreshAccount: (accountId?: string): Promise<AccountInfo | null> =>
    ipcRenderer.invoke(IPC.AuthRefresh, accountId),
  revoke: (accountId?: string): Promise<Operation<{ revoked: boolean }>> =>
    ipcRenderer.invoke(IPC.AuthRevoke, accountId),

  getAccounts: (): Promise<AccountsSnapshot> => ipcRenderer.invoke(IPC.AccountsGet),
  setAccountCredentialStorage: (id, mode, channel) =>
    ipcRenderer.invoke(IPC.AccountsStorage, id, mode, channel),
  addAccount: (remark?: string): Promise<AccountsSnapshot> =>
    ipcRenderer.invoke(IPC.AccountsAdd, remark),
  activateAccount: (id: string): Promise<{ snapshot: AccountsSnapshot; check: SessionCheck }> =>
    ipcRenderer.invoke(IPC.AccountsActivate, id),
  updateAccount: (id: string, patch: { remark?: string }): Promise<AccountsSnapshot> =>
    ipcRenderer.invoke(IPC.AccountsUpdate, id, patch),
  removeAccount: (
    id: string,
  ): Promise<Operation<{ snapshot: AccountsSnapshot; removedDir: boolean }>> =>
    ipcRenderer.invoke(IPC.AccountsRemove, id),
  verifyAccount: (id: string): Promise<{ snapshot: AccountsSnapshot; check: SessionCheck }> =>
    ipcRenderer.invoke(IPC.AccountsVerify, id),
  refreshAccounts: (): Promise<AccountsSnapshot> => ipcRenderer.invoke(IPC.AccountsRefresh),

  search: (request: SearchRequest): Promise<Operation<SearchResult>> =>
    ipcRenderer.invoke(IPC.StoreSearch, request),
  listVersions: (selector: AppSelector, platform?: Platform): Promise<Operation<VersionsResult>> =>
    ipcRenderer.invoke(IPC.StoreVersions, selector, platform),
  cancelVersionMetadata: (ids) => ipcRenderer.invoke(IPC.StoreCancelMetadata, ids),
  getVersionMetadata: (
    selector: AppSelector,
    externalVersionID: string,
    platform?: Platform,
    requestId?: string,
  ): Promise<Operation<VersionMetadata>> =>
    ipcRenderer.invoke(IPC.StoreVersionMetadata, selector, externalVersionID, platform, requestId),
  getVersionMetadataBatch: (
    selector: AppSelector,
    externalVersionIDs: string[],
    platform?: Platform,
    concurrency?: number,
    requestId?: string,
  ): Promise<Operation<VersionMetadataBatchResult | null>> =>
    ipcRenderer.invoke(IPC.StoreVersionMetadataBatch, selector, externalVersionIDs, platform, concurrency, requestId),
  getVersionMetadataPool: (selector, ids, platform, concurrency, requestId) =>
    ipcRenderer.invoke(IPC.StoreVersionMetadataPool, selector, ids, platform, concurrency, requestId),
  updateVersionMetadataPool: (requestId, ids) =>
    ipcRenderer.invoke(IPC.StoreUpdateMetadataPool, requestId, ids),
  listPurchases: (request?: PurchasesRequest): Promise<Operation<PurchasesResult>> =>
    ipcRenderer.invoke(IPC.StorePurchases, request ?? {}),
  purchase: (selector: AppSelector, platform?: Platform): Promise<Operation<PurchaseOutcome>> =>
    ipcRenderer.invoke(IPC.StorePurchase, selector, platform),

  enqueue: (options: EnqueueOptions): Promise<string[]> =>
    ipcRenderer.invoke(IPC.QueueEnqueue, options),
  controlQueue: (id: string, action: QueueAction): Promise<void> =>
    ipcRenderer.invoke(IPC.QueueControl, id, action),
  clearFinished: (): Promise<void> => ipcRenderer.invoke(IPC.QueueClearFinished),
  setConcurrency: (concurrency: number): Promise<void> =>
    ipcRenderer.invoke(IPC.QueueSetConcurrency, concurrency),
  getQueue: (): Promise<QueueSnapshot> => ipcRenderer.invoke(IPC.QueueGet),
  deletePartial: (id: string): Promise<{ deleted: boolean; path: string | null }> =>
    ipcRenderer.invoke(IPC.QueueDeletePartial, id),
  importQueueFile: (): Promise<number> => ipcRenderer.invoke(IPC.QueueImport),

  getArtwork: (appId: number, country?: string): Promise<string | null> =>
    ipcRenderer.invoke(IPC.ArtworkGet, appId, country),
  clearArtworkCache: (): Promise<number> => ipcRenderer.invoke(IPC.ArtworkClearCache),

  pickDirectory: (title?: string, defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke(IPC.FsPickDirectory, title, defaultPath),
  pickFile: (title?: string, filters?: FileFilter[]): Promise<string | null> =>
    ipcRenderer.invoke(IPC.FsPickFile, title, filters),
  reveal: (targetPath: string): Promise<void> => ipcRenderer.invoke(IPC.FsReveal, targetPath),
  openPath: (targetPath: string): Promise<string> => ipcRenderer.invoke(IPC.FsOpenPath, targetPath),
  exists: (targetPath: string): Promise<boolean> => ipcRenderer.invoke(IPC.FsExists, targetPath),
  statPackage: (targetPath: string): Promise<{ size: number | null; mtime: number | null }> =>
    ipcRenderer.invoke(IPC.FsStatPackage, targetPath),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke(IPC.ShellOpenExternal, url),
  copyText: (text: string): Promise<void> => ipcRenderer.invoke(IPC.ShellCopy, text),

  listTasks: (): Promise<TaskRecord[]> => ipcRenderer.invoke(IPC.TasksList),
  getTask: (id: string): Promise<TaskRecord | null> => ipcRenderer.invoke(IPC.TasksGet, id),
  clearTasks: (): Promise<void> => ipcRenderer.invoke(IPC.TasksClear),
  exportTasks: (): Promise<string | null> => ipcRenderer.invoke(IPC.TasksExport),
  cancelTask: (id: string): Promise<void> => ipcRenderer.invoke(IPC.TasksCancel, id),

  runRaw: (request: RawRunRequest): Promise<Operation<string>> =>
    ipcRenderer.invoke(IPC.RunRaw, request),

  minimize: (): void => {
    ipcRenderer.send(IPC.WindowMinimize)
  },
  toggleMaximize: (): void => {
    ipcRenderer.send(IPC.WindowToggleMaximize)
  },
  close: (): void => {
    ipcRenderer.send(IPC.WindowClose)
  },
  setChromeDimmed: (dimmed: boolean): void => {
    ipcRenderer.send(IPC.WindowSetChromeDimmed, dimmed)
  },
}

// Expose as a frozen object so page scripts cannot monkey-patch the bridge.
contextBridge.exposeInMainWorld('api', Object.freeze(api))

// Typed convenience re-exports for the renderer's `DownloadRequest` usage.
export type { DownloadRequest }
