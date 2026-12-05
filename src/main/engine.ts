/**
 * Managing the ipatool binary.
 *
 * The repository deliberately ships **no** ipatool executable. Instead the app
 * resolves one at runtime, in this order:
 *
 *   1. an explicit path from settings (or the IPATOOL_PATH env var)
 *   2. the managed copy we installed under userData/bin
 *   3. PATH and a list of well-known install directories
 *
 * If nothing is found and auto-install is enabled, we fetch the matching asset
 * from majd/ipatool's GitHub releases, **verify it against the published
 * .sha256sum sidecar**, and extract the binary with the built-in tar reader.
 * Supply-chain-wise this is the same trust model as `brew install ipatool`, but
 * the checksum is checked rather than assumed.
 *
 * A configured GitHub mirror only ever accelerates the *asset download*. The
 * checksum sidecar is always fetched from the canonical github.com URL: a
 * mirror that served both the binary and its checksum could trivially vouch
 * for a tampered artifact, which would silently void the verification above.
 */

import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'
import { mkdir, rename, rm, writeFile, chmod, readFile } from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import type {
  EngineDownloadProgress,
  EngineErrorCode,
  EngineRelease,
  EngineStatus,
  EngineUpdateCheck,
  TaskKind,
} from '../shared/types'
import {
  engineModuleForTask,
  isBuildChannel,
  safeEngineSelection,
  type BuildChannel,
} from '../shared/engine'
import {
  channelBase,
  GUI_SESSION_PATCH,
  parseBuildManifest,
  type NightlyBuild,
} from './engine-nightly'
import { parseSemver, compareSemver } from '../shared/semver'
import { safeVersionString } from '../shared/validate'
import { parseSha256Sum, parseVersion } from '../shared/ipatool/parse'
import { findTarFile, parseTar } from '../shared/tar'
import {
  applyMirror,
  describeHttpError,
  fetchBuffer,
  fetchJson,
  fetchText,
  fetchTextWithFinalUrl,
  HttpError,
} from './http'
import {
  expandUserPath,
  isExecutable,
  isIpatoolBinaryPath,
  isWindows,
  lookupOnPath,
  managedBinaryPath,
  managedDir,
  resolveEngine,
} from './paths'
import { run } from './runner'
import { settingsStore } from './settings'

const gunzipAsync = promisify(gunzip)

const IPATOOL_REPO = 'majd/ipatool'
const API = `https://api.github.com/repos/${IPATOOL_REPO}`
const REPO_WEB = `https://github.com/${IPATOOL_REPO}`

/**
 * Last known good release, used only when neither the API nor the redirect
 * trick can answer (offline API, blocked mirror, ...). Installing a slightly old
 * ipatool beats failing to install any.
 */
const FALLBACK_VERSION = '2.8.1'

interface GhAsset {
  name: string
  browser_download_url: string
  size: number
}

interface GhRelease {
  tag_name: string
  name: string | null
  published_at: string | null
  prerelease: boolean
  assets: GhAsset[]
}

/** Maps this machine onto ipatool's release asset naming. */
export function platformTokens(): { os: string; arch: string } | null {
  const osMap: Record<string, string> = { darwin: 'macos', linux: 'linux', win32: 'windows' }
  const archMap: Record<string, string> = { x64: 'amd64', arm64: 'arm64' }
  const os = osMap[process.platform]
  const arch = archMap[process.arch]
  if (!os || !arch) return null
  return { os, arch }
}

export function assetNameFor(version: string): string | null {
  const tokens = platformTokens()
  if (!tokens) return null
  return `ipatool-${version}-${tokens.os}-${tokens.arch}.tar.gz`
}

function status(state: EngineStatus['state'], extra: Partial<EngineStatus> = {}): EngineStatus {
  return {
    state,
    path: null,
    version: null,
    source: null,
    message: null,
    code: null,
    download: null,
    ...extra,
  }
}

export class EngineError extends Error {
  constructor(
    message: string,
    readonly code: Exclude<EngineErrorCode, null>,
  ) {
    super(message)
    this.name = 'EngineError'
  }
}

/**
 * Download progress is throttled to this interval. fetchBuffer reports every
 * streamed chunk (~16 KB), which for a 20 MB asset would be ~1250 IPC
 * broadcasts; 10 Hz matches the download queue's progress cadence and is
 * plenty smooth for a progress bar.
 */
const STATUS_THROTTLE_MS = 100

export class EngineManager extends EventEmitter {
  private readonly selections = new Map<string, EngineManager>()
  private channelBuild: NightlyBuild | null = null
  private resolutionKey = ''
  private installingDefault: string | null = null
  private current: EngineStatus = status('idle')
  private detecting: Promise<EngineStatus> | null = null
  private installing: Promise<EngineStatus> | null = null
  private statusTimer: NodeJS.Timeout | null = null
  private pendingStatus: EngineStatus | null = null
  private lastPhase: EngineStatus['state'] = 'idle'
  private lastDownloadPhase: EngineDownloadProgress['phase'] | null = null

  constructor(private readonly selection = '') {
    super()
    if (selection !== '' && safeEngineSelection(selection) !== selection)
      throw new Error('Invalid engine selection')
  }

  /** Each selection has its own probe, install lock and immutable executable. */
  private managed(selection: string): EngineManager {
    if (selection === '' || safeEngineSelection(selection) !== selection)
      throw new Error('Invalid engine selection')
    let manager = this.selections.get(selection)
    if (!manager) {
      manager = new EngineManager(selection)
      manager.on('status', (state: EngineStatus) => {
        this.emit('selection-status', { selection, status: state })
        if (
          settingsStore.getInternal().defaultEngine === selection ||
          this.installingDefault === selection
        )
          this.set(state)
      })
      this.selections.set(selection, manager)
    }
    return manager
  }

  private binaryFor(version: string): string {
    return path.join(
      app.getPath('userData'),
      'engines',
      isBuildChannel(this.selection) ? this.selection : 'stable',
      version,
      isWindows() ? 'ipatool.exe' : 'ipatool',
    )
  }

  private get channelPointer(): string {
    return path.join(app.getPath('userData'), 'engines', this.selection, 'current.json')
  }

  async selectionStatuses(): Promise<Record<string, EngineStatus>> {
    const settings = settingsStore.getInternal()
    const choices = new Set([
      settings.defaultEngine,
      ...Object.values(settings.moduleEngines ?? {}),
    ])
    const entries = await Promise.all(
      [...choices]
        .filter((choice): choice is string => Boolean(choice))
        .map(async (choice) => [choice, await this.managed(choice).detect()] as const),
    )
    return Object.fromEntries(entries)
  }

  /** Explicit preparation never changes the default or another module's selection. */
  async prepareSelection(selection: string, refresh = false): Promise<EngineStatus> {
    const manager = this.managed(selection)
    return manager.install(selection, refresh)
  }

  get state(): EngineStatus {
    const selected = settingsStore.getInternal().defaultEngine
    if (this.selection === '' && selected && !this.installingDefault)
      return this.managed(selected).state
    return this.current
  }

  private set(next: EngineStatus): EngineStatus {
    this.current = next

    // Phase transitions (idle -> downloading -> ... -> ready, and the
    // resolve/download/verify/extract sub-phases) must fire immediately; only
    // intra-phase byte progress is throttled.
    const downloadPhase = next.download?.phase ?? null
    const phaseChanged = next.state !== this.lastPhase || downloadPhase !== this.lastDownloadPhase
    this.lastPhase = next.state
    this.lastDownloadPhase = downloadPhase

    if (phaseChanged || next.state !== 'downloading') {
      this.pendingStatus = null
      if (this.statusTimer) {
        clearTimeout(this.statusTimer)
        this.statusTimer = null
      }
      this.emit('status', next)
      return next
    }

    this.pendingStatus = next
    if (!this.statusTimer) {
      this.statusTimer = setTimeout(() => {
        this.statusTimer = null
        const pending = this.pendingStatus
        this.pendingStatus = null
        if (pending) this.emit('status', pending)
      }, STATUS_THROTTLE_MS)
      this.statusTimer.unref?.()
    }
    return next
  }

  /** Cheap accessor used before every ipatool invocation. */
  get binaryPath(): string | null {
    const state = this.state
    return state.state === 'ready' ? state.path : null
  }

  /**
   * Resolves the binary and asks it for its version. Concurrent callers share a
   * single in-flight probe so a burst of UI requests does not spawn N processes.
   */
  async detect(force = false): Promise<EngineStatus> {
    if (this.selection !== '' && this.current.state === 'downloading') return this.current
    const selected = settingsStore.getInternal().defaultEngine
    if (this.selection === '') {
      const key = `${selected ?? ''}\0${settingsStore.getInternal().ipatoolPath}`
      if (key !== this.resolutionKey) {
        this.current = status('idle')
        force = true
        this.resolutionKey = key
      }
    }
    if (this.selection === '' && selected)
      return this.set(await this.managed(selected).detect(force))
    if (!force && this.current.state === 'ready') return this.current
    if (this.detecting) return this.detecting

    this.detecting = (async () => {
      this.set(status('checking', { message: null }))
      if (this.selection !== '') {
        if (isBuildChannel(this.selection) && !this.channelBuild) {
          try {
            const cached = JSON.parse(await readFile(this.channelPointer, 'utf8')) as unknown
            const tokens = platformTokens()
            if (tokens)
              this.channelBuild = parseBuildManifest(
                cached,
                `${tokens.os}-${tokens.arch}`,
                this.selection,
              )
          } catch {
            /* no verified cached nightly */
          }
        }
        const version = isBuildChannel(this.selection) ? this.channelBuild?.version : this.selection
        const binary = version ? this.binaryFor(version) : null
        const detected =
          binary && (await isExecutable(binary)) ? await this.probeVersion(binary) : null
        if (!binary || !detected || detected !== version) {
          return this.set(
            status('missing', { code: 'not-found', message: `${this.selection} is not installed` }),
          )
        }
        return this.set(
          status('ready', {
            path: binary,
            version: detected,
            source: 'managed',
            ...(this.channelBuild
              ? {
                  upstreamCommit: this.channelBuild.upstreamCommit,
                  builtAt: this.channelBuild.builtAt,
                }
              : {}),
          }),
        )
      }
      const override = settingsStore.getInternal().ipatoolPath
      const resolved = await resolveEngine(override)

      if (!resolved) {
        // A configured-but-rejected override is reported separately from "not
        // installed": the user pointed the app at something that is not an
        // ipatool binary, and silently falling back would hide that (and, before
        // the name check existed, would have executed it).
        if (override.trim() !== '' && !isIpatoolBinaryPath(expandUserPath(override))) {
          return this.set(
            status('error', {
              message: `"${override}" is not an ipatool binary; refusing to run it`,
              code: 'not-executable',
            }),
          )
        }
        return this.set(
          status('missing', {
            message: 'ipatool was not found on this machine',
            code: 'not-found',
          }),
        )
      }

      const version = await this.probeVersion(resolved.path)
      if (!version) {
        return this.set(
          status('error', {
            path: resolved.path,
            source: resolved.source,
            message: `"${resolved.path}" did not respond to --version`,
            code: 'not-executable',
          }),
        )
      }

      return this.set(
        status('ready', {
          path: resolved.path,
          version,
          source: resolved.source,
          message: null,
        }),
      )
    })().finally(() => {
      this.detecting = null
    })

    return this.detecting
  }

  private async probeVersion(binary: string): Promise<string | null> {
    try {
      const outcome = await run(binary, {
        args: ['--version'],
        timeoutMs: 15_000,
        env: this.childEnv(),
      })
      if (outcome.code !== 0 && !outcome.stdout && !outcome.stderr) return null
      return parseVersion(`${outcome.stdout}\n${outcome.stderr}`)
    } catch {
      return null
    }
  }

  /**
   * Base env for ipatool invocations.
   *
   * Session isolation is supplied per call by the account registry
   * (`accounts.acquire`), which owns the state directory and the home sandbox;
   * this only exists so callers have one place to add process-wide variables.
   */
  childEnv(extra: Record<string, string> = {}): Record<string, string> {
    return { ...extra }
  }

  /**
   * Lists published releases, newest first.
   *
   * Prefers the API, but falls back to scraping the releases page (mirror-aware)
   * because api.github.com is the endpoint most likely to 403 on shared IPs.
   */
  async releases(limit = 25): Promise<EngineRelease[]> {
    const tokens = platformTokens()

    try {
      const releases = await fetchJson<GhRelease[]>(`${API}/releases?per_page=${limit}`)
      return releases
        .map((release) => {
          const version = release.tag_name.replace(/^v/, '')
          const asset = tokens ? `ipatool-${version}-${tokens.os}-${tokens.arch}.tar.gz` : ''
          return {
            version,
            publishedAt: release.published_at,
            prerelease: release.prerelease,
            hasAssetForThisPlatform: asset !== '' && release.assets.some((a) => a.name === asset),
          }
        })
        .filter((entry) => entry.version !== '')
    } catch {
      const mirror = settingsStore.getInternal().githubMirror.trim()
      const url =
        mirror !== '' ? applyMirror(`${REPO_WEB}/releases`, mirror) : `${REPO_WEB}/releases`
      const { text } = await fetchTextWithFinalUrl(url)
      const tags: string[] = []
      for (const match of text.matchAll(/\/releases\/tag\/v?([\w.-]+)/g)) {
        const tag = match[1]
        if (tag && !tags.includes(tag)) tags.push(tag)
        if (tags.length >= limit) break
      }
      return tags.map((version) => ({
        version,
        publishedAt: null,
        prerelease: /rc|beta|alpha/i.test(version),
        hasAssetForThisPlatform: tokens !== null,
      }))
    }
  }

  /**
   * Compares the installed ipatool with the newest published release.
   *
   * `checkAppUpdate` is about *this* GUI; engine updates are separate and only
   * look at majd/ipatool tags. Prereleases never count as "newer".
   */
  async checkUpdate(): Promise<EngineUpdateCheck> {
    const current = (this.state.version ?? '').replace(/^v/, '')
    const channel = this.selection || settingsStore.getInternal().defaultEngine
    const checkedPath = this.state.path
    const stillCurrent = (): boolean =>
      this.state.path === checkedPath &&
      (this.state.version ?? '').replace(/^v/, '') === current &&
      (this.selection || settingsStore.getInternal().defaultEngine) === channel
    if (isBuildChannel(channel)) {
      try {
        const manifest = await this.fetchBuild(channel)
        return {
          current,
          latest: manifest.build.version,
          hasUpdate:
            stillCurrent() && current !== '' && compareSemver(manifest.build.version, current) > 0,
          error: null,
        }
      } catch (error) {
        return {
          current,
          latest: null,
          hasUpdate: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
    // Custom/prerelease builds have no authoritative upstream stable comparison.
    // In particular, an upstream 2.8.1 is not an update to 2.8.1-nightly.*.
    const parsed = parseSemver(current)
    if (!parsed || parsed.prerelease.length > 0 || current.includes('+')) {
      return { current, latest: null, hasUpdate: false, error: null }
    }
    try {
      const list = await this.releases(15)
      const stable = list
        .filter((r) => !r.prerelease && r.hasAssetForThisPlatform)
        .map((r) => r.version.replace(/^v/, ''))
      const latest = stable.length > 0 ? (stable[0] ?? '') : ''
      // releases() is newest-first; pick the max in case GitHub order shifts.
      let newest = latest
      for (const v of stable) {
        if (compareSemver(v, newest) > 0) newest = v
      }
      const hasUpdate =
        stillCurrent() && current !== '' && newest !== '' && compareSemver(newest, current) > 0
      return { current, latest: newest === '' ? null : newest, hasUpdate, error: null }
    } catch (error) {
      return {
        current,
        latest: null,
        hasUpdate: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Downloads, verifies and installs ipatool. Emits progress through the
   * `status` event so the UI can show a real percentage.
   *
   * When `force` is false and the resolved version is already the running
   * binary, nothing is downloaded - the current status is returned. The UI
   * uses `force` after asking "already installed, download again?".
   */
  async install(version?: string, force = false): Promise<EngineStatus> {
    if (this.selection === '') {
      if (this.installing) return this.installing
      this.installing = (async () => {
        const requested =
          version ??
          (settingsStore.getInternal().defaultEngine || settingsStore.getInternal().engineVersion)
        const resolved = isBuildChannel(requested)
          ? requested
          : (await this.resolveVersion(requested)).version
        this.installingDefault = resolved
        const installed = await this.prepareSelection(resolved, force)
        if (installed.state === 'ready')
          settingsStore.update({ defaultEngine: resolved, engineVersion: resolved })
        return this.set(installed)
      })().finally(() => {
        this.installing = null
        this.installingDefault = null
      })
      return this.installing
    }
    if (this.installing) return this.installing

    this.installing = (async () => {
      const tokens = platformTokens()
      if (!tokens) {
        return this.set(
          status('error', {
            message: `No ipatool build for ${process.platform}/${process.arch}`,
            code: 'unsupported-arch',
          }),
        )
      }

      try {
        if (!force) {
          const current = await this.detect()
          if (current.state === 'ready' && current.path) {
            // That exact build is already installed - do not re-download.
            return current
          }
        }

        this.set(
          status('downloading', {
            download: { received: 0, total: null, percent: null, phase: 'resolve' },
          }),
        )
        const nightly = isBuildChannel(this.selection)
          ? await this.fetchBuild(this.selection)
          : null
        const tag = nightly?.build.version ?? this.selection
        const urls = nightly ? this.buildUrls(nightly.build) : this.assetUrls(tag)

        if (!urls) {
          throw new EngineError('No ipatool build for this platform', 'unsupported-arch')
        }

        const { assetName, downloadUrl, checksumUrl, mirrored } = urls

        // The checksum is fetched first so a missing sidecar fails fast and
        // loudly instead of after a 20 MB download.
        //
        // This is a precondition, not an enrichment: the asset is a binary that
        // gets chmod'd and executed, so "could not verify" must mean "do not
        // install". The previous code set expectedHash = null on any failure and
        // then skipped the comparison entirely, which turned a blocked mirror or
        // a 404 on the sidecar into a silent supply-chain downgrade.
        let expectedHash: string
        try {
          const sidecar = parseSha256Sum(await fetchText(checksumUrl))
          if (!sidecar) {
            throw new EngineError(
              `The checksum file for ${assetName} could not be read; refusing to install an unverified binary`,
              'checksum-mismatch',
            )
          }
          // The sidecar names the asset it belongs to. A body that verifies but
          // describes a *different* file (e.g. another arch's archive) would let
          // a mismatched pair pass, so the name is checked too.
          if (sidecar.file !== '' && sidecar.file !== assetName) {
            throw new EngineError(
              `The checksum file describes "${sidecar.file}", not ${assetName}; refusing to install`,
              'checksum-mismatch',
            )
          }
          expectedHash = sidecar.hash
          if (nightly && expectedHash !== nightly.build.sha256) {
            throw new EngineError(
              'Engine build manifest and checksum disagree; retry after publication finishes',
              'checksum-mismatch',
            )
          }
        } catch (error) {
          if (error instanceof EngineError) throw error
          throw new EngineError(
            `Could not fetch the checksum for ${assetName} (a mirror only proxies the binary, never the checksum): ` +
              `${(error as Error).message}`,
            'checksum-mismatch',
          )
        }

        // Size is unknown until headers arrive; fetchBuffer reports it.
        const total: number | null = null
        const archive = await fetchBuffer(downloadUrl, {
          onProgress: (received, streamedTotal) => {
            const size = streamedTotal ?? total
            this.set(
              status('downloading', {
                download: {
                  received,
                  total: size,
                  percent: size ? Math.min(100, (received / size) * 100) : null,
                  phase: 'download',
                },
              }),
            )
          },
        })

        this.set(
          status('downloading', {
            download: { received: archive.byteLength, total, percent: 100, phase: 'verify' },
          }),
        )

        const actualHash = createHash('sha256').update(archive).digest('hex')
        if (expectedHash !== actualHash || (nightly && archive.byteLength !== nightly.build.size)) {
          throw new EngineError(
            `Checksum mismatch: expected ${expectedHash.slice(0, 12)}…, got ${actualHash.slice(0, 12)}…`,
            'checksum-mismatch',
          )
        }

        this.set(
          status('downloading', {
            download: { received: archive.byteLength, total, percent: 100, phase: 'extract' },
          }),
        )

        const binary = await this.extractBinary(archive, tag, nightly?.build)
        const installedVersion = await this.probeVersion(binary)
        if (installedVersion !== tag)
          throw new EngineError(
            'Installed engine version does not match the selected build',
            'not-executable',
          )
        if (nightly) {
          const tmp = `${this.channelPointer}.${process.pid}.tmp`
          await writeFile(tmp, JSON.stringify(nightly.manifest))
          await rename(tmp, this.channelPointer)
          this.channelBuild = nightly.build
        }

        return this.set(
          status('ready', {
            path: binary,
            version: installedVersion ?? tag,
            source: 'managed',
            ...(nightly
              ? { upstreamCommit: nightly.build.upstreamCommit, builtAt: nightly.build.builtAt }
              : {}),
            message: mirrored
              ? 'Downloaded via the configured GitHub mirror; checksum verified against github.com'
              : null,
          }),
        )
      } catch (error) {
        if (error instanceof EngineError) {
          return this.set(status('error', { message: error.message, code: error.code }))
        }
        if (error instanceof HttpError) {
          return this.set(
            status('error', {
              message: describeHttpError(error, API),
              code: error.status >= 500 ? 'network' : 'download-failed',
            }),
          )
        }
        const message = error instanceof Error ? error.message : String(error)
        return this.set(status('error', { message, code: 'download-failed' }))
      }
    })().finally(() => {
      this.installing = null
    })

    return this.installing
  }

  /**
   * Resolves which ipatool version to install, without depending on the GitHub
   * API being reachable:
   *   1. explicit argument (settings picker / manual install),
   *   2. pinned version from settings,
   *   3. the /releases/latest redirect (mirror-aware, API-free),
   *   4. the built-in last-known-good version.
   */
  private async resolveVersion(version: string): Promise<{ version: string; source: string }> {
    // Both inputs can originate outside the app's control (a renderer-supplied
    // install version, or a hand-edited settings.json), and the result is used
    // both in a release URL and in a temp file name - so an unsafe shape is
    // discarded rather than propagated.
    const explicit = safeVersionString(version.trim().replace(/^v/, ''))
    if (explicit !== '') return { version: explicit, source: 'explicit' }

    const pinned = safeVersionString(
      settingsStore.getInternal().engineVersion.trim().replace(/^v/, ''),
    )
    if (pinned !== '') return { version: pinned, source: 'pinned' }

    const discovered = await this.discoverLatest()
    if (discovered) return { version: discovered, source: 'latest' }

    return { version: FALLBACK_VERSION, source: 'fallback' }
  }

  /** Mirror-aware "what is newest" lookup via the releases/latest redirect. */
  private async discoverLatest(): Promise<string | null> {
    const mirror = settingsStore.getInternal().githubMirror.trim()
    const candidates = [
      mirror !== '' ? applyMirror(`${REPO_WEB}/releases/latest`, mirror) : null,
      `${REPO_WEB}/releases/latest`,
    ]

    for (const url of candidates) {
      if (!url) continue
      try {
        const { text, url: finalUrl } = await fetchTextWithFinalUrl(url)
        const fromUrl = finalUrl.match(/\/releases\/tag\/v?([\w.-]+)/)?.[1]
        if (fromUrl && safeVersionString(fromUrl)) return fromUrl
        const fromBody = text.match(/\/releases\/tag\/v?([\w.-]+)/)?.[1]
        if (fromBody && safeVersionString(fromBody)) return fromBody
      } catch {
        /* try the next candidate */
      }
    }
    return null
  }

  /**
   * Deterministic asset URLs.
   *
   * Release assets follow a fixed naming scheme, so neither the asset list nor
   * its size needs the API: the size arrives as Content-Length during download,
   * which is all the progress bar needs.
   */
  private assetUrls(version: string): {
    assetName: string
    downloadUrl: string
    checksumUrl: string
    mirrored: boolean
  } | null {
    const tokens = platformTokens()
    if (!tokens) return null
    const assetName = `ipatool-${version}-${tokens.os}-${tokens.arch}.tar.gz`
    const base = `${REPO_WEB}/releases/download/v${version}/${assetName}`
    const mirror = settingsStore.getInternal().githubMirror.trim()
    const downloadUrl = applyMirror(base, mirror)
    return {
      assetName,
      // The download may be mirrored for performance ...
      downloadUrl,
      // ... but the checksum MUST come from the canonical GitHub source.
      // Mirroring both would let a malicious mirror serve a tampered binary
      // together with a matching .sha256sum, voiding supply-chain verification.
      checksumUrl: `${base}.sha256sum`,
      mirrored: downloadUrl !== base,
    }
  }

  private async fetchBuild(
    channel: BuildChannel,
  ): Promise<{ build: NightlyBuild; manifest: unknown }> {
    const tokens = platformTokens()
    if (!tokens)
      throw new EngineError('No engine channel build for this platform', 'unsupported-arch')
    const manifest = await fetchJson<unknown>(`${channelBase(channel)}/manifest.json`)
    try {
      return {
        manifest,
        build: parseBuildManifest(manifest, `${tokens.os}-${tokens.arch}`, channel),
      }
    } catch (error) {
      throw new EngineError((error as Error).message, 'checksum-mismatch')
    }
  }

  private buildUrls(build: NightlyBuild): NonNullable<ReturnType<EngineManager['assetUrls']>> {
    const base = `${channelBase(build.channel)}/${build.asset}`
    const downloadUrl = applyMirror(base, settingsStore.getInternal().githubMirror.trim())
    return {
      assetName: build.asset,
      downloadUrl,
      checksumUrl: `${base}.sha256sum`,
      mirrored: downloadUrl !== base,
    }
  }

  /** Gunzips, untars and installs the binary into the managed directory. */
  private async extractBinary(
    archive: Uint8Array,
    tag: string,
    nightly?: NightlyBuild,
  ): Promise<string> {
    let entries
    try {
      // Async gunzip: a synchronous 20 MB inflate blocks the main process for
      // tens of milliseconds, freezing every IPC handler and the UI with it.
      const raw = await gunzipAsync(Buffer.from(archive))
      entries = parseTar(raw)
    } catch (error) {
      throw new EngineError(
        `Could not read the release archive: ${(error as Error).message}`,
        'extract-failed',
      )
    }

    // Release archives nest the binary under `bin/ipatool-<v>-<os>-<arch>[.exe]`.
    const entry =
      findTarFile(
        entries,
        (base) => base.startsWith('ipatool-') && this.matchesBinarySuffix(base),
      ) ?? findTarFile(entries, (base) => base.startsWith('ipatool'))

    if (!entry || !entry.data) {
      throw new EngineError(
        'The release archive did not contain an ipatool binary',
        'extract-failed',
      )
    }
    if (nightly) {
      const info = findTarFile(entries, (base) => base === 'build-info.json')
      let metadata: Record<string, unknown> | null = null
      try {
        metadata = info?.data
          ? (JSON.parse(Buffer.from(info.data).toString('utf8')) as Record<string, unknown>)
          : null
      } catch {
        /* rejected below */
      }
      if (
        !metadata ||
        metadata.version !== tag ||
        metadata.upstream_commit !== nightly.upstreamCommit ||
        metadata.target !== nightly.target ||
        (metadata.channel !== undefined && metadata.channel !== nightly.channel) ||
        (nightly.guiSessionProtocol === 1 &&
          (metadata.channel !== nightly.channel ||
            metadata.upstream_ref !== nightly.upstreamRef ||
            metadata.gui_session_protocol !== 1 ||
            metadata.build_recipe_sha256 !== nightly.recipe ||
            JSON.stringify(metadata.source_patches) !== JSON.stringify([GUI_SESSION_PATCH])))
      ) {
        throw new EngineError(
          'Engine build archive has mismatched build provenance',
          'checksum-mismatch',
        )
      }
    }

    const target = this.binaryFor(tag)
    const dir = path.dirname(target)
    await mkdir(dir, { recursive: true })
    // Never overwrite a binary that a running task may be using (Windows locks it).
    if (await isExecutable(target)) {
      const existing = await readFile(target)
      if (!existing.equals(Buffer.from(entry.data))) {
        throw new EngineError(
          'This build already exists with different bytes; refusing to replace a cached engine',
          'checksum-mismatch',
        )
      }
      return target
    }
    // `tag` reaches this point from a release lookup or an explicit request, and
    // it becomes part of a file name next to the managed binary: sanitise it so a
    // separator or `..` can never move the temp file out of `bin/`.
    const safeTag = tag.replace(/[^0-9A-Za-z.-]/g, '_')
    const tmp = `${target}.${safeTag}.${process.pid}.tmp`

    await writeFile(tmp, entry.data)
    if (!isWindows()) await chmod(tmp, 0o755)

    try {
      await rename(tmp, target)
    } catch (error) {
      await rm(tmp, { force: true })
      throw new EngineError(
        `Could not install to ${target}: ${(error as Error).message}`,
        'extract-failed',
      )
    }
    if (!isWindows()) await chmod(target, 0o755)

    if (!(await isExecutable(target))) {
      throw new EngineError(`Installed binary at ${target} is not executable`, 'not-executable')
    }
    return target
  }

  private matchesBinarySuffix(base: string): boolean {
    return isWindows() ? base.endsWith('.exe') : !base.endsWith('.exe')
  }

  /** Removes the managed copy (a system install is left alone). */
  async uninstall(): Promise<EngineStatus> {
    await rm(managedBinaryPath(), { force: true })
    return this.detect(true)
  }

  /** Inspect the effective installed engine without downloading or changing routing. */
  async detectForTask(kind: TaskKind, args: readonly string[] = []): Promise<EngineStatus> {
    if (this.selection !== '') return this.detect()
    const settings = settingsStore.getInternal()
    const module = engineModuleForTask(kind, args)
    const selected = (module ? settings.moduleEngines?.[module] : '') || settings.defaultEngine
    return selected ? this.managed(selected).detect() : this.detect()
  }

  /**
   * Ensures a usable binary exists, installing on demand.
   * Throws EngineError when the app cannot proceed.
   */
  async ensure(kind?: TaskKind, args: readonly string[] = []): Promise<string> {
    if (this.selection === '') {
      const settings = settingsStore.getInternal()
      const module = kind ? engineModuleForTask(kind, args) : null
      const selected = (module ? settings.moduleEngines?.[module] : '') || settings.defaultEngine
      if (selected) return this.managed(selected).ensure()
    }
    const detected = await this.detect()
    if (detected.state === 'ready' && detected.path) return detected.path

    if (settingsStore.getInternal().autoInstallEngine) {
      const installed = await this.install(
        this.selection || settingsStore.getInternal().engineVersion,
      )
      if (installed.state === 'ready' && installed.path) return installed.path
      throw new EngineError(
        installed.message ?? 'Failed to install ipatool',
        installed.code ?? 'download-failed',
      )
    }

    // Last chance: maybe it appeared on PATH since we last looked.
    const onPath =
      this.selection === '' ? await lookupOnPath(isWindows() ? 'ipatool.exe' : 'ipatool') : null
    if (onPath) {
      const version = await this.probeVersion(onPath)
      if (version) {
        this.set(status('ready', { path: onPath, version, source: 'path' }))
        return onPath
      }
    }

    throw new EngineError(
      'ipatool is not installed and automatic installation is disabled. Install it (brew install ipatool, or download a release) or enable auto-install in Settings.',
      'not-found',
    )
  }

  /** Informational block shown in Settings. */
  describe(): Record<string, string> {
    return {
      managedDir: managedDir(),
      userData: app.getPath('userData'),
      platform: `${process.platform}/${process.arch}`,
      asset: assetNameFor('<version>') ?? 'unsupported',
    }
  }
}

export const engineManager = new EngineManager()
