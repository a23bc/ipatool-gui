import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import type { AppUpdateState } from '../shared/types'
import { applyMirror, fetchText, fetchToFile } from './http'
import { settingsStore } from './settings'
import { APP_REPO, checkAppUpdate } from './update'
import { updateAsset, updateChecksum } from './app-update-plan'
import { installVerifiedUpdate } from './app-installer'

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
export class AppUpdater extends EventEmitter {
  private controller: AbortController | null = null
  private pending: { file: string; digest: string; version: string; size: number } | null = null
  private installing = false
  private value: AppUpdateState = {
    state: 'idle',
    version: null,
    received: 0,
    total: null,
    error: null,
  }
  constructor() {
    super()
    if (app.commandLine?.hasSwitch?.('gui-update-failed'))
      this.value = {
        ...this.value,
        state: 'error',
        error: 'The update could not start. The previous application was restored.',
      }
  }
  get state(): AppUpdateState {
    return { ...this.value }
  }
  private publish(patch: Partial<AppUpdateState>): AppUpdateState {
    this.value = { ...this.value, ...patch }
    this.emit('state', this.state)
    return this.state
  }
  cancel(): void {
    this.controller?.abort()
  }
  async download(): Promise<AppUpdateState> {
    if (this.controller || this.installing) return this.state
    if (!app.isPackaged)
      return this.publish({
        state: 'error',
        error: 'Updates can only be installed by a packaged app',
      })
    const controller = new AbortController()
    this.controller = controller
    const timer = setTimeout(
      () => controller.abort(new Error('Update download timed out')),
      10 * 60_000,
    )
    timer.unref?.()
    let root: string | null = null
    this.publish({ state: 'checking', version: null, received: 0, total: null, error: null })
    try {
      const info = await checkAppUpdate()
      controller.signal.throwIfAborted()
      if (info.error) throw new Error(info.error)
      if (!info.hasUpdate || !info.latest) {
        this.pending = null
        return this.publish({ state: 'idle' })
      }
      if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(APP_REPO))
        throw new Error('Invalid release repository')
      const version = info.latest
      const name = updateAsset(
        version,
        process.platform,
        process.arch,
        Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
        Boolean(process.env.APPIMAGE),
      )
      const base = 'https://github.com/' + APP_REPO + '/releases/download/v' + version + '/'
      // Checksums always come from the configured repository over HTTPS, never a mirror.
      const manifest = await fetchText(base + 'SHA256SUMS.txt', { signal: controller.signal })
      const digest = updateChecksum(manifest, name)
      const parent = path.join(app.getPath('userData'), 'updates')
      await mkdir(parent, { recursive: true, mode: 0o700 })
      root = await mkdtemp(path.join(parent, 'download-'))
      const file = path.join(root, name)
      const part = file + '.part'
      const canonical = base + name
      const mirrored = applyMirror(canonical, settingsStore.getInternal().githubMirror)
      const candidates = [...new Set([mirrored, canonical])]
      let lastProgress = 0
      for (let index = 0; index < candidates.length; index += 1) {
        try {
          this.publish({ state: 'downloading', version, received: 0, total: null })
          await fetchToFile(candidates[index]!, part, {
            signal: controller.signal,
            onProgress: (received, total) => {
              if (Date.now() - lastProgress > 100 || received === total) {
                lastProgress = Date.now()
                this.publish({ received, total })
              }
            },
          })
          this.publish({ state: 'verifying' })
          if ((await sha256(part)) !== digest) throw new Error('Update checksum mismatch')
          break
        } catch (error) {
          await rm(part, { force: true })
          controller.signal.throwIfAborted()
          if (index === candidates.length - 1) throw error
        }
      }
      controller.signal.throwIfAborted()
      await rename(part, file)
      const size = (await stat(file)).size
      const previous = this.pending
      this.pending = { file, digest, version, size }
      if (previous)
        await rm(path.dirname(previous.file), { recursive: true, force: true }).catch(() => {})
      root = null
      return this.publish({
        state: 'downloaded',
        version,
        received: size,
        total: size,
        error: null,
      })
    } catch (error) {
      const cancelled = controller.signal.aborted && controller.signal.reason?.name === 'AbortError'
      return this.publish({
        state: cancelled ? 'idle' : 'error',
        error: cancelled ? null : String(controller.signal.reason ?? error),
      })
    } finally {
      clearTimeout(timer)
      if (root) await rm(root, { recursive: true, force: true }).catch(() => {})
      this.controller = null
    }
  }
  async install(): Promise<AppUpdateState> {
    if (this.installing || this.controller) return this.state
    if (!this.pending) throw new Error('Download and verify an update first')
    const pending = this.pending
    this.installing = true
    this.publish({ state: 'installing', error: null })
    try {
      // Re-check the saved package immediately before passing it to the installer.
      if (
        (await stat(pending.file)).size !== pending.size ||
        (await sha256(pending.file)) !== pending.digest
      )
        throw new Error('Update package changed after verification')
      const result = await installVerifiedUpdate(pending.file, pending.version)
      if (result === 'installing') setTimeout(() => app.quit(), 500)
      else this.installing = false
      return this.publish({ state: result })
    } catch (error) {
      this.installing = false
      return this.publish({ state: 'error', error: String(error) })
    }
  }
}
export const appUpdater = new AppUpdater()
