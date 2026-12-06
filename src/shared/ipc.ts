/**
 * The single contract between the main process, the preload bridge and the
 * renderer.
 *
 * `RendererApi` is implemented in `src/preload/index.ts` and consumed by the
 * renderer through `window.api`, so both sides are checked against the same
 * types at compile time - a renamed channel or a changed payload shape is a
 * build error, not a runtime surprise.
 */

import type {
  AccountInfo,
  AccountsSnapshot,
  CredentialStorageMode,
  AppInfoPayload,
  DownloadRequest,
  EngineRelease,
  EngineStatus,
  EngineUpdateCheck,
  LogLine,
  LoginResult,
  Operation,
  Platform,
  ProgressEvent,
  PurchasesResult,
  QueueItem,
  QueueSnapshot,
  RawRunRequest,
  SearchResult,
  Settings,
  TaskRecord,
  UpdateCheckResult,
  AppUpdateState,
  VersionMetadata,
  VersionMetadataBatchItem,
  VersionMetadataBatchResult,
  VersionsResult,
  PurchaseOutcome,
} from './types'
import type { AppSelector } from './ipatool/args'

/** Channel names for `ipcRenderer.invoke` (request/response). */
export const IPC = Object.freeze({
  AppInfo: 'app:info',

  SettingsGet: 'settings:get',
  SettingsUpdate: 'settings:update',
  SettingsReset: 'settings:reset',

  EngineStatus: 'engine:status',
  EngineDetect: 'engine:detect',
  EngineInstall: 'engine:install',
  EngineReleases: 'engine:releases',
  EngineUninstall: 'engine:uninstall',
  EngineCheckUpdate: 'engine:check-update',
  EngineSelections: 'engine:selections',
  EnginePrepare: 'engine:prepare',
  AppCheckUpdate: 'app:check-update',
  AppUpdateState: 'app:update-state',
  AppDownloadUpdate: 'app:download-update',
  AppCancelUpdate: 'app:cancel-update',
  AppInstallUpdate: 'app:install-update',

  AuthLogin: 'auth:login',
  AuthAccount: 'auth:account',
  AuthRefresh: 'auth:refresh',
  AuthRevoke: 'auth:revoke',

  AccountsGet: 'accounts:get',
  AccountsAdd: 'accounts:add',
  AccountsActivate: 'accounts:activate',
  AccountsUpdate: 'accounts:update',
  AccountsStorage: 'accounts:storage',
  AccountsRemove: 'accounts:remove',
  AccountsVerify: 'accounts:verify',
  AccountsRefresh: 'accounts:refresh',

  StoreSearch: 'store:search',
  StoreVersions: 'store:versions',
  StoreVersionMetadata: 'store:version-metadata',
  StoreVersionMetadataBatch: 'store:version-metadata-batch',
  StoreVersionMetadataPool: 'store:version-metadata-pool',
  StoreUpdateMetadataPool: 'store:update-metadata-pool',
  StoreCancelMetadata: 'store:cancel-metadata',
  StorePurchases: 'store:purchases',
  StorePurchase: 'store:purchase',

  QueueEnqueue: 'queue:enqueue',
  QueueControl: 'queue:control',
  QueueClearFinished: 'queue:clear-finished',
  QueueSetConcurrency: 'queue:set-concurrency',
  QueueGet: 'queue:get',
  QueueDeletePartial: 'queue:delete-partial',
  QueueImport: 'queue:import',

  ArtworkGet: 'artwork:get',
  ArtworkClearCache: 'artwork:clear-cache',

  FsPickDirectory: 'fs:pick-directory',
  FsPickFile: 'fs:pick-file',
  FsReveal: 'fs:reveal',
  FsOpenPath: 'fs:open-path',
  FsExists: 'fs:exists',
  FsStatPackage: 'fs:stat-package',
  ShellOpenExternal: 'shell:open-external',
  ShellCopy: 'shell:copy',

  TasksList: 'tasks:list',
  TasksGet: 'tasks:get',
  TasksClear: 'tasks:clear',
  TasksExport: 'tasks:export',
  TasksCancel: 'tasks:cancel',

  RunRaw: 'run:raw',

  WindowMinimize: 'window:minimize',
  WindowToggleMaximize: 'window:toggle-maximize',
  WindowClose: 'window:close',
  /** Dim/undim the OS caption buttons while a modal scrim is showing. */
  WindowSetChromeDimmed: 'window:set-chrome-dimmed',
  // Frozen at runtime too, not just `as const` at compile time: every process
  // shares this live object, so a compromised renderer must not be able to
  // re-point an innocuous channel name at a sensitive handler.
} as const)

export type IpcChannel = (typeof IPC)[keyof typeof IPC]

/** Actions the UI can request for a single queue item. */
export type QueueAction =
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'retry'
  | 'remove'
  | 'move-up'
  | 'move-down'
  | 'open'
  | 'reveal'
  | 'copy-path'

/** Payloads for the download options dialog. */
export interface EnqueueOptions {
  items: DownloadRequest[]
  /** Start immediately even if the queue is over capacity. */
  priority?: boolean
}

export interface SearchRequest {
  term: string
  limit?: number
  platform?: Platform
}

export interface PurchasesRequest {
  page?: number
  maxResults?: number
  platform?: Platform
}

export interface FileFilter {
  name: string
  extensions: string[]
}

/** Outcome of an identity probe, mirrored from main/session.ts. */
export interface SessionCheck {
  status: 'ok' | 'signed-out' | 'foreign' | 'unavailable'
  account: AccountInfo | null
  expected: string
  message: string
}

/** Main -> renderer push events. */
export interface EventPayloadMap {
  'engine:status': EngineStatus
  'engine:update': EngineUpdateCheck
  'engine:progress': EngineStatus
  'engine:selection-status': { selection: string; status: EngineStatus }
  'accounts:changed': AccountsSnapshot
  'settings:changed': Settings
  'task:created': TaskRecord
  'task:log': { taskId: string; line: LogLine }
  'task:finished': TaskRecord
  'queue:snapshot': QueueSnapshot
  'queue:progress': ProgressEvent
  'queue:item-finished': QueueItem
  'system:theme': 'light' | 'dark'
  'window:maximized': boolean
  'update:state': AppUpdateState
  'store:version-metadata-item': { requestId: string; item: VersionMetadataBatchItem }
  'store:version-metadata-pool-state': { requestId: string; active: string[]; queued: string[] }
}

export type EventChannel = keyof EventPayloadMap

/**
 * Everything the renderer is allowed to do. Implemented by the preload script
 * via `contextBridge`; the renderer only ever sees this interface.
 */
export interface RendererApi {
  /* --- meta ------------------------------------------------------- */
  getAppInfo(): Promise<AppInfoPayload>

  /**
   * Subscribes to a main-process event. Returns an unsubscribe function.
   * Listeners are invoked outside React's render cycle; high-frequency channels
   * (`queue:progress`) are already throttled in the main process.
   */
  on<K extends EventChannel>(
    channel: K,
    listener: (payload: EventPayloadMap[K]) => void,
  ): () => void

  /* --- settings --------------------------------------------------- */
  getSettings(): Promise<Settings>
  updateSettings(patch: Partial<Settings>): Promise<Settings>
  resetSettings(): Promise<Settings>

  /* --- engine ----------------------------------------------------- */
  getEngineStatus(): Promise<EngineStatus>
  detectEngine(force?: boolean): Promise<EngineStatus>
  installEngine(version?: string, force?: boolean): Promise<EngineStatus>
  getEngineSelections(): Promise<Record<string, EngineStatus>>
  prepareEngine(selection: string, refresh?: boolean): Promise<EngineStatus>
  listEngineReleases(): Promise<Operation<EngineRelease[]>>
  uninstallEngine(): Promise<EngineStatus>
  /** Compares the running ipatool with published releases. */
  checkEngineUpdate(): Promise<EngineUpdateCheck>
  checkAppUpdate(): Promise<UpdateCheckResult>
  getAppUpdateState(): Promise<AppUpdateState>
  downloadAppUpdate(): Promise<AppUpdateState>
  cancelAppUpdate(): Promise<void>
  installAppUpdate(): Promise<AppUpdateState>

  /* --- accounts --------------------------------------------------- */
  /**
   * Every registered account plus the platform's credential-slot capability.
   * The active account's identity is part of this snapshot, so the UI never has
   * to guess which of several sessions a command will run as.
   */
  getAccounts(): Promise<AccountsSnapshot>
  /** Creates an empty account and makes it active, ready for a sign-in. */
  addAccount(remark?: string): Promise<AccountsSnapshot>
  /** Selects an account and verifies that its session is really usable. */
  activateAccount(id: string): Promise<{ snapshot: AccountsSnapshot; check: SessionCheck }>
  updateAccount(id: string, patch: { remark?: string }): Promise<AccountsSnapshot>
  setAccountCredentialStorage(
    id: string,
    mode: CredentialStorageMode,
    channel?: import('./engine').PatchedChannel,
  ): Promise<AccountsSnapshot>
  removeAccount(id: string): Promise<Operation<{ snapshot: AccountsSnapshot; removedDir: boolean }>>
  /** Re-runs the identity probe for one account (and adopts a CLI-created session). */
  verifyAccount(id: string): Promise<{ snapshot: AccountsSnapshot; check: SessionCheck }>
  /** Probes every account; used when the accounts panel opens. */
  refreshAccounts(): Promise<AccountsSnapshot>

  /* --- auth ------------------------------------------------------- */
  login(
    email: string,
    password: string,
    authCode?: string,
    accountId?: string,
  ): Promise<LoginResult>
  /** Identity of the active account, or null when it has no usable session. */
  getAccount(): Promise<AccountInfo | null>
  refreshAccount(accountId?: string): Promise<AccountInfo | null>
  revoke(accountId?: string): Promise<Operation<{ revoked: boolean }>>

  /* --- store ------------------------------------------------------ */
  search(request: SearchRequest): Promise<Operation<SearchResult>>
  listVersions(selector: AppSelector, platform?: Platform): Promise<Operation<VersionsResult>>
  cancelVersionMetadata(requestIds: string[]): Promise<void>
  getVersionMetadata(
    selector: AppSelector,
    externalVersionID: string,
    platform?: Platform,
    requestId?: string,
  ): Promise<Operation<VersionMetadata>>
  getVersionMetadataBatch(
    selector: AppSelector,
    externalVersionIDs: string[],
    platform?: Platform,
    concurrency?: number,
    requestId?: string,
  ): Promise<Operation<VersionMetadataBatchResult | null>>
  getVersionMetadataPool(
    selector: AppSelector,
    externalVersionIDs: string[],
    platform: Platform | undefined,
    concurrency: number,
    requestId: string,
  ): Promise<Operation<VersionMetadataBatchResult | null>>
  updateVersionMetadataPool(requestId: string, externalVersionIDs: string[] | null): Promise<boolean>
  listPurchases(request?: PurchasesRequest): Promise<Operation<PurchasesResult>>
  purchase(selector: AppSelector, platform?: Platform): Promise<Operation<PurchaseOutcome>>

  /* --- downloads -------------------------------------------------- */
  enqueue(options: EnqueueOptions): Promise<string[]>
  controlQueue(id: string, action: QueueAction): Promise<void>
  clearFinished(): Promise<void>
  setConcurrency(concurrency: number): Promise<void>
  getQueue(): Promise<QueueSnapshot>
  /** Deletes the resumable `.tmp` so the next retry starts from scratch. */
  deletePartial(id: string): Promise<{ deleted: boolean; path: string | null }>
  importQueueFile(): Promise<number>

  /* --- artwork ---------------------------------------------------- */
  /** Returns a data URL, or null when unavailable. Cached on disk by main. */
  getArtwork(appId: number, country?: string): Promise<string | null>
  clearArtworkCache(): Promise<number>

  /* --- filesystem & shell ----------------------------------------- */
  pickDirectory(title?: string, defaultPath?: string): Promise<string | null>
  pickFile(title?: string, filters?: FileFilter[]): Promise<string | null>
  reveal(targetPath: string): Promise<void>
  openPath(targetPath: string): Promise<string>
  exists(targetPath: string): Promise<boolean>
  statPackage(targetPath: string): Promise<{ size: number | null; mtime: number | null }>
  openExternal(url: string): Promise<void>
  copyText(text: string): Promise<void>

  /* --- tasks & logs ----------------------------------------------- */
  listTasks(): Promise<TaskRecord[]>
  getTask(id: string): Promise<TaskRecord | null>
  clearTasks(): Promise<void>
  exportTasks(): Promise<string | null>
  cancelTask(id: string): Promise<void>

  /* --- power user ------------------------------------------------- */
  runRaw(request: RawRunRequest): Promise<Operation<string>>

  /* --- window ----------------------------------------------------- */
  minimize(): void
  toggleMaximize(): void
  close(): void
  /** Dim OS caption buttons while a modal scrim is covering the window. */
  setChromeDimmed(dimmed: boolean): void
}

declare global {
  interface Window {
    api: RendererApi
  }
}
