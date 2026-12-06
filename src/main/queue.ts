/**
 * The download queue.
 *
 * ipatool has no daemon and no `--resume` flag, but its `downloadFile()` opens the
 * destination `.tmp`, stats it and sends `Range: bytes=<size>-` before seeking to
 * the end. That means **killing the process is a valid pause**: the partial file
 * survives, and re-running the identical command continues where it stopped. This
 * queue is built around that fact, which is why pause/resume are real operations
 * here rather than cancel-and-restart.
 *
 * Progress is fused from two independent sources:
 *   - ipatool's own progress bar, which is the only place the *total* size is
 *     known, and
 *   - polling the `.tmp` file on disk, which yields an exact byte count even if
 *     the bar's layout ever changes between ipatool releases.
 *
 * Emission is throttled (snapshots at 4 Hz, progress at 10 Hz) so a full queue
 * cannot flood the IPC channel or force the renderer to re-render at 60 Hz.
 */

import { EventEmitter } from 'node:events'
import { mkdir, readdir, readFile, rm, stat, writeFile, rename } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { DownloadRequest, Platform, ProgressEvent, QueueItem, QueueSnapshot, QueueState } from '../shared/types'
import { RateEstimator } from '../shared/format'
import { mergeProgress, type ProgressSample } from '../shared/ipatool/parse'
import { classifyError, shorten } from '../shared/ipatool/errors'
import { isInsideRoot } from '../shared/validate'
import { expandUserPath } from './paths'
import { ApiError, ipatoolApi } from './api'
import { AccountError, accounts } from './accounts'
import { settingsStore } from './settings'
import { taskRegistry } from './tasks'

const SNAPSHOT_INTERVAL_MS = 250
const PROGRESS_INTERVAL_MS = 100
const POLL_INTERVAL_MS = 500
const PERSIST_DEBOUNCE_MS = 600
const ACCOUNT_REMOVAL_TIMEOUT_MS = 15_000
/** progressbar renders a bogus `(0/1 B)` blank state before the real size is known. */
const MIN_PLAUSIBLE_TOTAL = 4096
const PARTIAL_SUFFIXES = ['.ipa.tmp', '.pkg.tmp']
const FINAL_SUFFIXES = ['.ipa', '.pkg']

interface RunningDownload {
  accountId: string
  done: Promise<void>
  finish: () => void
  cancel: () => void
  timer: NodeJS.Timeout | null
  pollTimer: NodeJS.Timeout | null
  stopRequested: boolean
}

export class DownloadQueue extends EventEmitter {
  private items: QueueItem[] = []
  private readonly running = new Map<string, RunningDownload>()
  private concurrency = 2
  private snapshotTimer: NodeJS.Timeout | null = null
  private readonly progressStamps = new Map<string, number>()
  private persistTimer: NodeJS.Timeout | null = null
  private started = false
  private updateHolds = 0
  /** Also retains removed IDs, so stale renderer requests cannot re-add them. */
  private readonly unavailableAccounts = new Set<string>()

  /**
   * The queue file path is resolved lazily: `app.getPath()` is only safe once
   * the app is ready, but this singleton is constructed at module load.
   */
  constructor(private readonly fileProvider: () => string) {
    super()
  }

  private get file(): string {
    return this.fileProvider()
  }

  /* ---------------------------------------------------------------- *
   * lifecycle
   * ---------------------------------------------------------------- */

  async load(): Promise<void> {
    this.concurrency = settingsStore.getInternal().concurrency
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { items?: Partial<QueueItem>[] }
      const restored = Array.isArray(parsed?.items) ? parsed.items : []
      this.items = restored.map((item) => this.hydrate(item)).filter((item): item is QueueItem => item !== null)
    } catch {
      this.items = []
    }

    const resume = settingsStore.getInternal().resumeQueueOnLaunch
    for (const item of this.items) {
      // Anything mid-flight when we last exited cannot still be running; mark it
      // paused so its partial file can be resumed deliberately.
      if (item.state === 'running' || item.state === 'waiting') item.state = 'paused'
      else if (item.state === 'queued' && !resume) item.state = 'paused'
      item.progress.speed = 0
      item.progress.etaSec = null
    }

    this.started = true
    this.emitSnapshot(true)
    if (resume) this.pump()
  }

  /** Rebuilds a persisted item, dropping fields that must not survive a restart. */
  private hydrate(raw: Partial<QueueItem>): QueueItem | null {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null
    const progress = raw.progress
    return {
      id: raw.id,
      appId: Number(raw.appId ?? 0),
      bundleID: String(raw.bundleID ?? ''),
      name: String(raw.name ?? raw.bundleID ?? raw.id),
      version: String(raw.version ?? ''),
      platform: (raw.platform ?? '') as Platform,
      externalVersionID: String(raw.externalVersionID ?? ''),
      purchase: raw.purchase !== false,
      outputDir: String(raw.outputDir ?? settingsStore.getInternal().downloadDir),
      state: (raw.state as QueueState) ?? 'paused',
      // Preserved verbatim: a download must finish as the account that started
      // it, and an item saved by an older version has no account at all - it then
      // falls back to whoever is active when it is resumed.
      accountId: typeof raw.accountId === 'string' ? raw.accountId : '',
      progress: {
        received: Number(progress?.received ?? 0),
        total: typeof progress?.total === 'number' ? progress.total : null,
        percent: typeof progress?.percent === 'number' ? progress.percent : null,
        speed: 0,
        etaSec: null
      },
      outputPath: typeof raw.outputPath === 'string' ? raw.outputPath : null,
      fileSize: typeof raw.fileSize === 'number' ? raw.fileSize : null,
      error: raw.error ?? null,
      taskId: null,
      attempts: Number(raw.attempts ?? 0),
      addedAt: Number(raw.addedAt ?? Date.now()),
      startedAt: null,
      finishedAt: typeof raw.finishedAt === 'number' ? raw.finishedAt : null,
      artworkKey: Number.isFinite(raw.artworkKey as number) ? (raw.artworkKey as number | null) : null
    }
  }

  private persist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.flush()
    }, PERSIST_DEBOUNCE_MS)
    this.persistTimer.unref?.()
  }

  /** Atomic save: temp file then rename, so a crash cannot truncate the queue. */
  private async flush(): Promise<void> {
    const payload = JSON.stringify({ version: 1, items: this.items })
    const tmp = `${this.file}.${process.pid}.tmp`
    try {
      await writeFile(tmp, payload, 'utf8')
      await rename(tmp, this.file)
    } catch {
      await rm(tmp, { force: true }).catch(() => {})
    }
  }

  shutdown(): void {
    this.started = false
    for (const handle of this.running.values()) {
      handle.stopRequested = true
      handle.cancel()
      if (handle.timer) clearInterval(handle.timer)
      if (handle.pollTimer) clearInterval(handle.pollTimer)
      handle.finish()
    }
    this.running.clear()
    for (const item of this.items) {
      if (item.state === 'running' || item.state === 'waiting') item.state = 'paused'
    }
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer)
    if (this.persistTimer) clearTimeout(this.persistTimer)
    try {
      writeFileSync(this.file, JSON.stringify({ version: 1, items: this.items }), 'utf8')
    } catch {
      /* never block shutdown on a failed save */
    }
  }

  /* ---------------------------------------------------------------- *
   * public API
   * ---------------------------------------------------------------- */

  enqueue(requests: DownloadRequest[]): string[] {
    const settings = settingsStore.getInternal()
    const ids: string[] = []

    for (const request of requests) {
      if (this.unavailableAccounts.has(request.accountId?.trim() || accounts.activeId)) {
        throw new AccountError('This account is being removed or has already been removed.', 'profile-busy')
      }
    }

    for (const request of requests) {
      const appId = Number(request.appId ?? 0)
      const bundleID = String(request.bundleID ?? '')
      if (!appId && !bundleID) continue

      const platform = (request.platform ?? settings.defaultPlatform ?? '') as Platform
      const externalVersionID = String(request.externalVersionID ?? '')
      // The destination is renderer-supplied and is used for `mkdir -p`, as the
      // child process cwd and as `ipatool -o`, so it is confined to the
      // configured download directory. A request outside it falls back to the
      // default rather than creating directories anywhere on disk.
      const requestedDir = request.outputDir?.trim() || ''
      const outputDir = requestedDir === '' ? settings.downloadDir : this.confineOutputDir(requestedDir, settings.downloadDir)
      // Pin the account now, not at start time: the user may switch accounts
      // while the item is queued, and the download - and any purchase it triggers
      // - has to happen on the account that was selected when it was added.
      const accountId = request.accountId?.trim() || accounts.activeId

      // De-duplicate: the same app + version + platform + account is already
      // tracked. Including the account matters: the same app is a different
      // download for a different Apple ID (different licences, different
      // storefront), so it must not be collapsed into one row.
      //
      // `error` is deliberately NOT a match: a failed row must not swallow a
      // fresh download click - the user is explicitly asking for another try.
      // `done` / `canceled` are likewise free to be re-queued. `paused` still
      // collapses, because a second row would race the same output file.
      const existing = this.items.find(
        (item) =>
          item.appId === appId &&
          item.bundleID === bundleID &&
          item.externalVersionID === externalVersionID &&
          item.platform === platform &&
          item.accountId === accountId &&
          item.state !== 'done' &&
          item.state !== 'canceled' &&
          item.state !== 'error'
      )
      if (existing) {
        ids.push(existing.id)
        continue
      }

      const id = `d${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      this.items.push({
        id,
        // Remember the account: resuming under a different session would fail
        // (or worse, purchase under the wrong Apple ID).
        accountId,
        appId,
        bundleID,
        name: request.name?.trim() || bundleID || `App ${appId}`,
        version: request.version ?? '',
        platform,
        externalVersionID,
        purchase: request.purchase ?? settings.autoPurchase,
        outputDir,
        state: 'queued',
        progress: { received: 0, total: null, percent: null, speed: 0, etaSec: null },
        outputPath: null,
        fileSize: null,
        error: null,
        taskId: null,
        attempts: 0,
        addedAt: Date.now(),
        startedAt: null,
        finishedAt: null,
        artworkKey: appId || null
      })
      ids.push(id)
    }

    this.persist()
    this.emitSnapshot(true)
    this.pump()
    return ids
  }

  async control(id: string, action: string): Promise<void> {
    const item = this.items.find((i) => i.id === id)
    if (!item) return

    switch (action) {
      case 'pause':
        this.stop(item, 'paused')
        break
      case 'cancel':
        this.stop(item, 'canceled')
        break
      case 'resume':
      case 'retry':
        if (this.unavailableAccounts.has(item.accountId || accounts.activeId)) {
          throw new AccountError('This account is being removed.', 'profile-busy')
        }
        if (item.state === 'running' || item.state === 'waiting') break
        item.error = null
        item.state = 'queued'
        item.finishedAt = null
        this.emitSnapshot(true)
        this.pump()
        break
      case 'remove':
        this.stop(item, 'canceled')
        this.items = this.items.filter((i) => i.id !== id)
        this.progressStamps.delete(id)
        this.emitSnapshot(true)
        break
      case 'move-up':
        this.reorder(id, -1)
        break
      case 'move-down':
        this.reorder(id, 1)
        break
      default:
        break
    }
    this.persist()
  }

  /**
   * Keeps a requested download destination inside the configured download dir.
   *
   * `outputDir` comes from the renderer and is later used for `mkdir -p`, as the
   * child process cwd and as `ipatool -o`, so an out-of-tree value would let a
   * compromised renderer write anywhere. Out-of-tree requests degrade to the
   * default directory instead of failing the whole enqueue: the user still gets
   * their download, just in the place the app owns.
   */
  private confineOutputDir(requested: string, downloadDir: string): string {
    const base = path.resolve(expandUserPath(downloadDir))
    const candidate = path.resolve(expandUserPath(requested))
    return isInsideRoot(candidate, base, process.platform === 'win32') ? candidate : base
  }

  private reorder(id: string, delta: number): void {
    const index = this.items.findIndex((i) => i.id === id)
    const target = index + delta
    if (index < 0 || target < 0 || target >= this.items.length) return
    const [item] = this.items.splice(index, 1)
    if (!item) return
    this.items.splice(target, 0, item)
    this.emitSnapshot(true)
  }

  clearFinished(): void {
    for (const item of this.items) {
      if (item.state === 'done' || item.state === 'canceled') this.progressStamps.delete(item.id)
    }
    this.items = this.items.filter((item) => item.state !== 'done' && item.state !== 'canceled')
    this.persist()
    this.emitSnapshot(true)
  }

  /** Cancel this account's writers before removing its session and queue rows. */
  async withAccountRemoval<T>(accountId: string, removeSession: () => Promise<T>): Promise<T> {
    if (this.unavailableAccounts.has(accountId)) {
      throw new AccountError('This account is already being removed.', 'profile-busy')
    }
    this.unavailableAccounts.add(accountId)
    let removed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const owned = this.items.filter((item) =>
      (item.accountId || accounts.activeId) === accountId)
    const ownedIds = new Set(owned.map((item) => item.id))
    const handles = [...this.running.entries()].filter(([, handle]) => handle.accountId === accountId)
    try {
      // Cancel all pending rows before pumping, so the next row cannot start
      // while we are stopping the previous one.
      for (const item of owned) {
        if (!['done', 'canceled', 'error'].includes(item.state)) {
          item.state = 'canceled'
          item.finishedAt = Date.now()
        }
        item.progress.speed = 0
        item.progress.etaSec = null
      }
      for (const [id, handle] of handles) {
        handle.stopRequested = true
        handle.cancel()
        this.clearTimers(handle)
        this.progressStamps.delete(id)
      }
      this.persist()
      this.emitSnapshot(true)
      this.pump()
      if (handles.length > 0) {
        await Promise.race([
          Promise.all(handles.map(([, handle]) => handle.done)),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new AccountError(
              'Downloads are still stopping. The account has been kept; try again after they stop.',
              'profile-busy'
            )), ACCOUNT_REMOVAL_TIMEOUT_MS)
          })
        ])
      }
      const result = await removeSession()
      this.items = this.items.filter((item) => !ownedIds.has(item.id))
      for (const id of ownedIds) this.progressStamps.delete(id)
      this.persist()
      this.emitSnapshot(true)
      removed = true
      return result
    } finally {
      if (timer) clearTimeout(timer)
      if (!removed) this.unavailableAccounts.delete(accountId)
    }
  }

  setConcurrency(value: number): void {
    this.concurrency = Math.min(8, Math.max(1, Math.round(value)))
    this.emitSnapshot(true)
    this.pump()
  }

  snapshot(): QueueSnapshot {
    return {
      items: this.items.map((item) => ({ ...item, progress: { ...item.progress } })),
      concurrency: this.concurrency,
      active: this.running.size
    }
  }

  /**
   * Deletes the resumable partial file so the next attempt starts from zero.
   * Needed when Apple rejects our byte range (HTTP 416) after a long pause.
   */
  async deletePartial(id: string): Promise<{ deleted: boolean; path: string | null }> {
    const item = this.items.find((i) => i.id === id)
    if (!item) return { deleted: false, path: null }
    const tmp = await this.findTempFile(item)
    if (!tmp) return { deleted: false, path: null }
    try {
      await rm(tmp, { force: true })
      item.progress = { received: 0, total: null, percent: null, speed: 0, etaSec: null }
      this.persist()
      this.emitSnapshot(true)
      return { deleted: true, path: tmp }
    } catch {
      return { deleted: false, path: tmp }
    }
  }

  get activeCount(): number {
    return this.running.size
  }

  /** Keep new jobs queued while a GUI installer is being prepared. */
  holdForUpdate(): () => void {
    if (this.running.size > 0)
      throw new Error('Pause active downloads before installing the GUI update')
    this.updateHolds += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.updateHolds -= 1
      this.pump()
    }
  }

  get hasActiveDownloads(): boolean {
    return this.running.size > 0 || this.items.some((i) => i.state === 'queued')
  }

  /* ---------------------------------------------------------------- *
   * state transitions
   * ---------------------------------------------------------------- */

  /** Kills the child (if any) and moves the item to a terminal/idle state. */
  private stop(item: QueueItem, state: Extract<QueueState, 'paused' | 'canceled'>): void {
    const handle = this.running.get(item.id)
    if (handle) {
      handle.stopRequested = true
      handle.cancel()
      if (handle.timer) clearInterval(handle.timer)
      if (handle.pollTimer) clearInterval(handle.pollTimer)
      // Retain the reservation until the child has actually exited. A quick
      // resume must not start a second writer against the same partial file.
      // The throttle stamp only matters while progress is being emitted.
      this.progressStamps.delete(item.id)
    }
    if (item.state === 'running' || item.state === 'waiting' || item.state === 'queued') {
      item.state = state
      if (state === 'canceled') item.finishedAt = Date.now()
    }
    item.progress.speed = 0
    item.progress.etaSec = null
    this.emitSnapshot(true)
    this.pump()
  }

  private pump(): void {
    if (!this.started || this.updateHolds > 0) return
    while (this.running.size < this.concurrency) {
      const next = this.items.find((item) => item.state === 'queued' && !this.running.has(item.id) &&
        !this.unavailableAccounts.has(item.accountId || accounts.activeId))
      if (!next) break
      // `start()` reserves its slot synchronously (before its first await), so
      // `running.size` is already incremented when this loop re-tests the
      // condition. Without that reservation the loop saw the pre-await size and
      // launched every queued item at once, making the 1..8 setting decorative.
      void this.start(next)
    }
  }

  /* ---------------------------------------------------------------- *
   * execution
   * ---------------------------------------------------------------- */

  private async start(item: QueueItem): Promise<void> {
    // Legacy rows have no owner until their first resume. Pin that owner on
    // the row too, so switching accounts cannot change who later removes it.
    if (!item.accountId) item.accountId = accounts.activeId
    item.state = 'waiting'
    item.startedAt = Date.now()
    item.error = null
    item.taskId = null
    item.attempts += 1

    // Reserve the concurrency slot *before* the first await. pump() decides how
    // many downloads may run by reading `running.size`, so a reservation made
    // after `await mkdir(...)` let the loop start every queued item at once.
    const controller = new AbortController()
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    const handle: RunningDownload = {
      accountId: item.accountId,
      done,
      finish,
      cancel: () => controller.abort(),
      timer: null,
      pollTimer: null,
      stopRequested: false
    }
    this.running.set(item.id, handle)
    this.emitSnapshot()

    // Only ever drop *this* handle. After pause -> immediate resume a second
    // start() may already own the slot; deleting by id unconditionally would
    // release the new download's reservation and let the pool over-subscribe.
    const release = (): void => {
      this.clearTimers(handle)
      if (this.running.get(item.id) === handle) this.running.delete(item.id)
      handle.finish()
    }
    const stopped = (): boolean => handle.stopRequested || this.running.get(item.id) !== handle
    const settleStopped = (): boolean => {
      if (!stopped()) return false
      release()
      this.emitSnapshot(true)
      this.pump()
      return true
    }

    try {
      await mkdir(item.outputDir, { recursive: true })
    } catch (error) {
      if (settleStopped()) return
      release()
      this.fail(item, `Could not create the output folder: ${(error as Error).message}`)
      return
    }
    if (settleStopped()) return

    const rate = new RateEstimator(0.25)
    let sample: ProgressSample | null = null

    // The task id only exists once execute() has allocated it; if the user asked
    // to stop in the meantime, cancel immediately when it arrives.
    let taskId: string | null = null
    const onTask = (id: string): void => {
      taskId = id
      if (stopped()) {
        taskRegistry.cancel(id)
        return
      }
      item.taskId = id
    }
    handle.cancel = (): void => {
      controller.abort()
      if (taskId) taskRegistry.cancel(taskId)
    }

    const publish = (): void => {
      if (stopped()) return
      const received = Math.max(0, item.progress.received)

      // A candidate total is only usable when it is both plausible *and* larger
      // than what is already on disk. progressbar is created before ipatool
      // calls ChangeMax64, and the parser can derive a total from a lone size
      // plus a percentage - so on a resumed download a derived total can be
      // smaller than the seeded byte count. Accepting it pinned the row at 100%
      // with a 0 ETA for the rest of the transfer.
      const candidates = [sample?.total ?? null, item.progress.total ?? null]
      const total =
        candidates.find(
          (value): value is number =>
            typeof value === 'number' && value >= MIN_PLAUSIBLE_TOTAL && value > received
        ) ?? null

      item.progress.received = received
      item.progress.total = total
      item.progress.percent =
        total && total > 0 ? Math.min(100, (received / total) * 100) : (sample?.percent ?? item.progress.percent)
      const speed = rate.speed()
      item.progress.speed = speed
      item.progress.etaSec = total && speed > 1024 ? Math.max(0, (total - received) / speed) : null
      this.emitProgress(item)
    }

    const onProgress = (next: ProgressSample): void => {
      if (stopped()) return
      sample = mergeProgress(sample, next)
      if (sample?.received != null && sample.received >= item.progress.received) {
        item.progress.received = sample.received
      }
      // Trust progressbar's own rate when it prints one — that is what the CLI
      // shows, over a window progressbar chose. Do NOT derive a rate here from
      // `received`: those updates share the disk poll's counter but not its
      // cadence, and mixing the two inflates speed (see RateEstimator).
      if (next.speed != null) rate.observeUpstreamSpeed(next.speed)
    }

    item.state = 'running'
    this.emitSnapshot()

    // Display tick only publishes; rate is sampled by the disk poll below.
    handle.timer = setInterval(() => {
      publish()
    }, PROGRESS_INTERVAL_MS)
    handle.timer.unref?.()

    handle.pollTimer = setInterval(() => {
      void this.readPartialSize(item).then((size) => {
        if (stopped() || size === null) return
        if (size > item.progress.received) item.progress.received = size
        // One sample per poll, over the poll's real interval — never the
        // 100 ms display tick.
        rate.observeBytes(size)
      })
    }, POLL_INTERVAL_MS)
    handle.pollTimer.unref?.()

    // Seed the counter from an existing partial file so a resume does not
    // visually restart at 0%.
    const seeded = await this.readPartialSize(item)
    if (settleStopped()) return
    if (seeded !== null) {
      item.progress.received = Math.max(item.progress.received, seeded)
      rate.reset(item.progress.received)
    }

    let outcomePath = ''
    try {
      const outcome = await ipatoolApi.download(
        {
          selector: {
            ...(item.appId ? { appId: item.appId } : {}),
            ...(item.bundleID ? { bundleID: item.bundleID } : {})
          },
          output: item.outputDir,
          signal: controller.signal,
          ...(item.externalVersionID ? { externalVersionID: item.externalVersionID } : {}),
          ...(item.platform ? { platform: item.platform } : {}),
          purchase: item.purchase,
          // Run as the account that was active when the item was queued, not
          // whoever happens to be active now: the purchase and the download are
          // that Apple ID's licence, and the row is labelled with it. Legacy
          // rows are bound to their first resumed account above.
          accountId: handle.accountId
        },
        onProgress,
        onTask
      )
      outcomePath = outcome.output
    } catch (error) {
      if (settleStopped()) return
      release()

      const message =
        error instanceof ApiError
          ? error.message
          : ((error as Error)?.message ?? 'Download failed')
      this.fail(item, message, error instanceof ApiError ? error.code : undefined)
      return
    }

    if (settleStopped()) return
    const finalPath = outcomePath || (await this.findFinishedFile(item)) || ''
    const fileInfo = finalPath ? await stat(finalPath).catch(() => null) : null
    if (settleStopped()) return
    release()
    this.progressStamps.delete(item.id)
    item.state = 'done'
    item.outputPath = finalPath || null
    item.finishedAt = Date.now()
    item.error = null
    item.progress.speed = 0
    item.progress.percent = 100
    if (fileInfo) {
      item.fileSize = fileInfo.size
      item.progress.received = fileInfo.size
      item.progress.total = fileInfo.size
    }
    this.persist()
    this.emitSnapshot(true)
    this.emit('item-finished', this.publicItem(item))
    this.pump()
  }

  private clearTimers(handle: RunningDownload): void {
    if (handle.timer) clearInterval(handle.timer)
    if (handle.pollTimer) clearInterval(handle.pollTimer)
    handle.timer = null
    handle.pollTimer = null
  }

  private fail(item: QueueItem, message: string, code?: string): void {
    const classified = classifyError(message)
    this.progressStamps.delete(item.id)
    item.state = 'error'
    item.finishedAt = Date.now()
    item.progress.speed = 0
    item.error = {
      message: shorten(classified.message || message, 500),
      // The renderer maps this code onto a translated, actionable hint.
      hint: code ?? classified.code
    }
    this.persist()
    this.emitSnapshot(true)
    this.emit('item-finished', this.publicItem(item))
    this.pump()
  }

  /* ---------------------------------------------------------------- *
   * file helpers
   * ---------------------------------------------------------------- */

  private async readPartialSize(item: QueueItem): Promise<number | null> {
    const tmp = await this.findTempFile(item)
    if (!tmp) return null
    try {
      const info = await stat(tmp)
      return info.size
    } catch {
      return null
    }
  }

  private async findTempFile(item: QueueItem): Promise<string | null> {
    const matches = await this.scanDir(item, PARTIAL_SUFFIXES)
    return matches[0] ?? null
  }

  private async findFinishedFile(item: QueueItem): Promise<string | null> {
    const matches = await this.scanDir(item, FINAL_SUFFIXES)
    return matches[0] ?? null
  }

  /**
   * Finds files belonging to this item in the output folder.
   *
   * ipatool names packages `<bundleID>_<appID>_<version>.<ext>`, so matching on
   * the app ID keeps concurrent downloads in a shared folder from picking up
   * each other's partial files. Files older than the item's start time are
   * ignored so stale leftovers from previous sessions do not confuse the counter.
   */
  private async scanDir(item: QueueItem, suffixes: string[]): Promise<string[]> {
    // Without at least one identifying token every suffixed file in the folder
    // would "belong" to this item - in a shared download directory that means
    // claiming another instance's (or the user's own) package as ours.
    if (!item.appId && !item.bundleID) return []

    let names: string[]
    try {
      names = await readdir(item.outputDir)
    } catch {
      return []
    }

    const wantsPartials = suffixes.some((s) => s.endsWith('.tmp'))
    const idToken = item.appId ? `_${item.appId}_` : ''
    const bundleToken = item.bundleID ? `${item.bundleID}_` : ''
    const since = (item.startedAt ?? item.addedAt) - 60_000

    const candidates: Array<{ full: string; mtime: number }> = []
    for (const name of names) {
      const isPartial = name.endsWith('.tmp')
      if (isPartial !== wantsPartials) continue
      if (!suffixes.some((suffix) => name.endsWith(suffix))) continue
      if (idToken && !name.includes(idToken) && !(bundleToken && name.startsWith(bundleToken))) continue
      if (!idToken && bundleToken && !name.startsWith(bundleToken)) continue

      const full = path.join(item.outputDir, name)
      try {
        const info = await stat(full)
        if (info.mtimeMs < since) continue
        candidates.push({ full, mtime: info.mtimeMs })
      } catch {
        /* vanished mid-scan */
      }
    }

    candidates.sort((a, b) => b.mtime - a.mtime)
    return candidates.map((c) => c.full)
  }

  /* ---------------------------------------------------------------- *
   * emission
   * ---------------------------------------------------------------- */

  private publicItem(item: QueueItem): QueueItem {
    return { ...item, progress: { ...item.progress } }
  }

  /** Coalesces bursts of state changes into one snapshot per tick. */
  private emitSnapshot(immediate = false): void {
    if (immediate) {
      if (this.snapshotTimer) {
        clearTimeout(this.snapshotTimer)
        this.snapshotTimer = null
      }
      this.emit('snapshot', this.snapshot())
      return
    }
    if (this.snapshotTimer) return
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null
      this.emit('snapshot', this.snapshot())
    }, SNAPSHOT_INTERVAL_MS)
    this.snapshotTimer.unref?.()
  }

  private emitProgress(item: QueueItem): void {
    const last = this.progressStamps.get(item.id) ?? 0
    const now = Date.now()
    if (now - last < PROGRESS_INTERVAL_MS) return
    this.progressStamps.set(item.id, now)
    const event: ProgressEvent = {
      id: item.id,
      received: item.progress.received,
      total: item.progress.total,
      percent: item.progress.percent,
      speed: item.progress.speed,
      etaSec: item.progress.etaSec
    }
    this.emit('progress', event)
  }

  get queueFile(): string {
    return this.file
  }
}

/**
 * The process-wide queue. Constructed at module load, but it does not touch the
 * filesystem (or `app.getPath`) until `load()` is called after app ready.
 */
export const downloadQueue = new DownloadQueue(() => path.join(app.getPath('userData'), 'queue.json'))
