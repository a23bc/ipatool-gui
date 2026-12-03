/**
 * The account registry: several App Store sessions side by side.
 *
 * Four upstream facts drive every decision in this file (all from ipatool v2.6):
 *
 * 1. `cmd/state_directory.go` resolves the session directory from
 *    `$XDG_STATE_HOME/ipatool` (or `$XDG_DATA_HOME/ipatool`) when the variable is
 *    absolute, and falls back to `$HOME/.ipatool` otherwise - preferring that
 *    legacy path whenever it exists, and *renaming it* into the XDG target when
 *    it does not. Both branches make sessions collide, so every invocation gets
 *    an absolute `XDG_STATE_HOME` **and** a sandboxed home directory
 *    (`HOMEDRIVE`/`HOMEPATH` on Windows, `HOME` on Linux). macOS is the exception:
 *    Keychain Services resolves the login keychain relative to HOME, so a
 *    sandboxed HOME makes ipatool fail with errSecNoSuchKeychain (-60006). There
 *    the real HOME is kept and `XDG_STATE_HOME` alone isolates the session; a
 *    real `~/.ipatool` is reconciled at init like the sandbox-off path.
 *
 * 2. `cmd/common.go` + `cmd/constants.go` open the keyring with the constant
 *    service name `ipatool-auth.service` and the backend order
 *    `[keychain, secret-service, file]`, and `keyring.Open` takes the first
 *    backend that opens. Only `file` is scoped to the state directory, so on
 *    macOS the slot is machine-wide for every account - which is why
 *    {@link AccountRegistry.acquire} moves the right record into it (and
 *    serialises access while it is there) whenever {@link detectCredentialStore}
 *    says the account is not self-contained.
 *
 * 3. `pkg/appstore/appstore_login.go` writes the *whole* `Account` struct -
 *    password included - under the key `account`, and every store command reads
 *    it back before doing anything (`cmd/search.go` and friends). A verbatim copy
 *    is therefore the only way to restore a session on a shared-slot platform,
 *    and it is encrypted with `safeStorage` at rest, exactly like the keychain
 *    passphrase. It is written **only** when the account actually needs it.
 *
 * 4. `cmd/auth.go` has no `--account`/`--profile` flag: the "current account" is
 *    nothing but the directory plus the slot, so switching is a filesystem and
 *    (sometimes) keyring operation, never a re-login.
 */

import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import type {
  AccountProfile,
  AccountView,
  AccountsSnapshot,
  CredentialStorageMode,
  CredentialStore,
  NodePlatform,
  StoredSessionIdentity,
  Settings,
} from '../shared/types'
import {
  LEGACY_STATE_DIRNAME,
  XDG_STATE_SUBDIR,
  accountDirName,
  accountDisplayName,
  allocateAccountName,
  identityOf,
  isAccountId,
  newAccountId,
  parseAccountRecord,
  probableCredentialSlot,
  profileIdentity,
  sameIdentity,
  slotOwner,
  sortAccounts,
} from '../shared/accounts'
import type { IpatoolErrorCode } from '../shared/ipatool/errors'
import { fileExists } from './paths'
import { readSlot, slotBridge, writeSlot } from './keyringSlot'
import { decryptSecret, encryptSecret, encryptionAvailable, settingsStore } from './settings'

/** Failure that the IPC layer turns into a translated, actionable message. */
export class AccountError extends Error {
  constructor(
    message: string,
    readonly code: IpatoolErrorCode,
  ) {
    super(message)
    this.name = 'AccountError'
  }
}

const ENCRYPTED_PREFIX = 'enc:v1:'

/* ------------------------------------------------------------------ *
 * paths
 * ------------------------------------------------------------------ */

/** Root that holds every account's session, home sandbox and saved record. */
export function accountsRoot(): string {
  return path.join(app.getPath('userData'), 'accounts')
}

function accountDir(id: string): string {
  return path.join(accountsRoot(), accountDirName(id))
}

/** Value handed to ipatool as `XDG_STATE_HOME`; it appends `/ipatool`. */
export function stateDirFor(id: string): string {
  return path.join(accountDir(id), 'state')
}

export function encryptedStateDirFor(id: string): string {
  return path.join(accountDir(id), 'encrypted-state')
}

/**
 * Per-account home sandbox.
 *
 * ipatool only reads it to build the legacy `$HOME/.ipatool` path, which must
 * never resolve to the user's real home: upstream prefers that directory whenever
 * it exists, so one stray CLI session would otherwise be shared by every account.
 */
export function homeDirFor(id: string): string {
  return path.join(accountDir(id), 'home')
}

function snapshotPathFor(id: string): string {
  return path.join(accountDir(id), 'account.enc')
}

/* ------------------------------------------------------------------ *
 * leases
 * ------------------------------------------------------------------ */

export interface AccountLease {
  account: AccountProfile
  /** Environment fragment selecting this account's session. */
  env: Record<string, string>
  /** `--keychain-passphrase` value for this account. */
  passphrase: string
  encryptedSession?: boolean
  /** Must be called once the command has finished. */
  release: () => void
}

/* ------------------------------------------------------------------ *
 * registry
 * ------------------------------------------------------------------ */

export class AccountRegistry extends EventEmitter {
  private started = false
  private migration: Promise<{ adopted: boolean; quarantined: string | null } | null> | null = null
  /** Accounts whose session last answered with a foreign identity. */
  private readonly conflicts = new Map<string, AccountView['conflict']>()
  /** Keep the remembered identity when a probe finds that its session is gone. */
  private readonly signedOut = new Set<string>()
  /** FIFO lock serialising use of a machine-wide credential slot. */
  private slotChain: Promise<void> = Promise.resolve()
  private readonly passphraseRequests = new Map<string, Promise<string>>()
  private readonly activeLeases = new Map<string, number>()
  private readonly storageChanges = new Set<string>()
  private readonly sessionChains = new Map<string, Promise<void>>()
  /** Resolve repeated sign-ins after the preceding login has recorded its identity. */
  private loginChain: Promise<void> = Promise.resolve()

  /* ---------------- accessors ---------------- */

  list(): AccountProfile[] {
    return settingsStore.getInternal().accounts
  }

  get(id: string): AccountProfile | null {
    return this.list().find((account) => account.id === id) ?? null
  }

  active(): AccountProfile {
    const settings = settingsStore.getInternal()
    return this.get(settings.activeAccountId) ?? sortAccounts(this.list())[0] ?? this.create('')
  }

  get activeId(): string {
    return this.active().id
  }

  /** True once a login has taught us an identity for this account. */
  hasRecordedSession(profile: AccountProfile): boolean {
    return profile.email.trim() !== '' || profile.dsid.trim() !== ''
  }

  /**
   * True for an account that has never been used: no identity, no user note.
   *
   * ipatool needs at least one account to exist as soon as the app runs, so one
   * is created up front - but it is a *slot*, not an account the user made. It is
   * therefore hidden from the UI and reused by {@link add}, which is what stops
   * "add account" on a fresh install from creating an "Account 2" that makes the
   * first slot look pointless.
   */
  private isUnused(profile: AccountProfile): boolean {
    return (
      !this.hasRecordedSession(profile) &&
      profile.remark.trim() === '' &&
      !profile.alternateSession?.email &&
      !profile.alternateSession?.dsid
    )
  }

  view(profile: AccountProfile): AccountView {
    return {
      id: profile.id,
      name: profile.name,
      remark: profile.remark,
      email: profile.email,
      signedIn: this.hasRecordedSession(profile) && !this.signedOut.has(profile.id),
      active: profile.id === this.activeId,
      credentialStore:
        profile.credentialStorage === 'encrypted-file' ? 'file' : profile.credentialStore,
      credentialStorage: profile.credentialStorage ?? 'system',
      stateDir: this.stateDir(profile),
      createdAt: profile.createdAt,
      lastUsedAt: profile.lastUsedAt,
      conflict: this.conflicts.get(profile.id) ?? null,
    }
  }

  async snapshot(): Promise<AccountsSnapshot> {
    const bridge = await slotBridge()
    const activeId = this.activeId
    const profiles = sortAccounts(this.list())
    const shared = profiles.some((profile) => this.effectiveStore(profile) === 'os')
    return {
      // Unused slots are not listed: the switcher must not offer a nameless
      // "Account 1" before the user has ever signed in. `activeId` still points
      // at one, which is exactly why the UI treats "active but not listed" as
      // "not signed in".
      accounts: profiles
        .filter((profile) => !this.isUnused(profile))
        .map((profile) => this.view(profile)),
      activeId,
      credentialSlot: shared ? 'os' : 'file',
      slotBridge: shared ? (bridge.available ? 'available' : 'unavailable') : 'not-needed',
      slotDetail: bridge.detail,
      legacy: this.migration ? await this.migration.catch(() => null) : null,
    }
  }

  /* ---------------- lifecycle ---------------- */

  /**
   * Guarantees at least one account exists and reconciles the legacy directory
   * when the home sandbox is switched off.
   */
  async init(): Promise<void> {
    if (this.started) return
    this.started = true
    const first = sortAccounts(this.list())[0] ?? this.create('')

    // macOS never uses the HOME sandbox (Keychain needs the real home), so it
    // must reconcile a real ~/.ipatool exactly like the disabled-sandbox path.
    if (!settingsStore.getInternal().isolateSessionHome || process.platform === 'darwin') {
      this.migration = this.reconcileLegacyState(first)
      await this.migration.catch(() => null)
    }
  }

  /* ---------------- mutations ---------------- */

  private commit(accounts: AccountProfile[], activeId: string, counter?: number): void {
    settingsStore.replaceAccounts(accounts, activeId, counter)
    this.emit('change')
  }

  /** Creates a fresh, empty account. */
  create(remark: string): AccountProfile {
    const current = this.list()
    const credentialStorage =
      this.get(settingsStore.getInternal().activeAccountId)?.credentialStorage ?? 'system'
    const { name, counter } = allocateAccountName(
      current,
      settingsStore.getInternal().accountCounter,
    )
    const now = Date.now()
    const profile: AccountProfile = {
      id: newAccountId(now, randomBytes(4).toString('hex')),
      name,
      remark: remark.trim().slice(0, 200),
      email: '',
      dsid: '',
      credentialStore: 'unknown',
      passphrase: '',
      credentialStorage,
      // Inherit the policy, never another account's encryption key.
      encryptedSessionKey:
        credentialStorage === 'encrypted-file'
          ? encryptSecret(randomBytes(32).toString('base64url'))
          : '',
      createdAt: now,
      lastUsedAt: now,
    }
    this.commit([...current, profile], profile.id, counter)
    return profile
  }

  /**
   * Adds an account and makes it active.
   *
   * Reuses a never-used slot when there is one, so the first "add account" on a
   * fresh install signs in to *that* slot instead of leaving an empty "Account 1"
   * behind and starting at "Account 2". A note is still honoured even when no
   * account has been signed in yet - in that case the caller asked for a distinct,
   * named entry.
   */
  add(remark = ''): AccountProfile {
    const note = remark.trim()
    const storage =
      this.get(settingsStore.getInternal().activeAccountId)?.credentialStorage ?? 'system'
    const reusable =
      note === ''
        ? sortAccounts(this.list()).find(
            (account) =>
              this.isUnused(account) && (account.credentialStorage ?? 'system') === storage,
          )
        : undefined
    if (reusable) {
      this.activate(reusable.id)
      void this.ensureDirs(reusable)
      return this.get(reusable.id) ?? reusable
    }

    const profile = this.create(note)
    void this.ensureDirs(profile)
    return profile
  }

  setRemark(id: string, remark: string): AccountProfile | null {
    const accounts = this.list().map((account) =>
      account.id === id ? { ...account, remark: remark.trim().slice(0, 200) } : account,
    )
    this.commit(accounts, this.activeId)
    return this.get(id)
  }

  setCredentialStore(id: string, store: CredentialStore): void {
    const target = this.get(id)
    if (!target || target.credentialStore === store) return
    const accounts = this.list().map((account) =>
      account.id === id ? { ...account, credentialStore: store } : account,
    )
    this.commit(accounts, this.activeId)
  }

  /** Switch directories and identities, leaving the other mode intact for rollback. */
  async setCredentialStorage(
    id: string,
    mode: CredentialStorageMode,
    routing?: Pick<Settings, 'defaultEngine' | 'engineVersion' | 'moduleEngines'>,
  ): Promise<void> {
    if (mode !== 'system' && mode !== 'encrypted-file')
      throw new Error('Invalid credential storage mode')
    const profile = this.get(id)
    if (!profile) throw new AccountError('That account no longer exists', 'profile-not-found')
    if (this.storageChanges.has(id)) {
      throw new Error('Credential storage is being changed. Try again after it finishes.')
    }
    if ((profile.credentialStorage ?? 'system') === mode) return
    if ((this.activeLeases.get(id) ?? 0) > 0) {
      throw new Error(
        'Wait for this account’s running commands to finish before changing credential storage.',
      )
    }
    this.storageChanges.add(id)
    try {
      let sealedKey = profile.encryptedSessionKey ?? ''
      if (mode === 'encrypted-file') {
        if (!encryptionAvailable())
          throw new Error(
            'Secure OS encryption is unavailable. Encrypted session storage cannot be enabled.',
          )
        if (!sealedKey) {
          const files = await readdir(path.join(encryptedStateDirFor(id), XDG_STATE_SUBDIR)).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return []
              throw error
            },
          )
          if (files.some((file) => file.endsWith('.enc'))) {
            throw new Error(
              'The encrypted session key is missing. Restore its settings backup before continuing.',
            )
          }
          sealedKey = encryptSecret(randomBytes(32).toString('base64url'))
        }
        if (!/^[A-Za-z0-9_-]{43}$/.test(decryptSecret(sealedKey))) {
          throw new Error('The encrypted session key cannot be unlocked with this OS account.')
        }
      }
      const previous: StoredSessionIdentity = {
        name: profile.name,
        email: profile.email,
        dsid: profile.dsid,
        credentialStore: profile.credentialStore,
      }
      const target = profile.alternateSession ?? {
        name: profile.name,
        email: '',
        dsid: '',
        credentialStore: 'unknown' as const,
      }
      const before = this.list()
      const activeId = this.activeId
      const { defaultEngine, engineVersion, moduleEngines } = settingsStore.getInternal()
      const previousRouting = { defaultEngine, engineVersion, moduleEngines }
      if (routing) settingsStore.update(routing)
      settingsStore.replaceAccounts(
        before.map((account) =>
          account.id === id
            ? {
                ...account,
                ...target,
                credentialStorage: mode,
                encryptedSessionKey: sealedKey,
                alternateSession: previous,
              }
            : account,
        ),
        activeId,
      )
      try {
        await settingsStore.persistNow()
      } catch (error) {
        if (routing) settingsStore.update(previousRouting)
        settingsStore.replaceAccounts(
          this.list().map((account) => (account.id === id ? profile : account)),
          this.activeId,
        )
        await settingsStore.persistNow().catch(() => {})
        throw error
      }
      this.conflicts.delete(id)
      this.signedOut.delete(id)
      this.emit('change')
    } finally {
      this.storageChanges.delete(id)
    }
  }

  /**
   * Records the identity a session actually reported.
   *
   * Names come from the session and follow the verified identity. User-written
   * labels live in remark; keeping an old learned name can mix two identities.
   */
  markIdentity(id: string, identity: { email: string; dsid: string; name: string }): void {
    const email = identity.email.trim()
    const dsid = identity.dsid.trim()
    const learned = identity.name.trim() || email
    const accounts = this.list().map((account) => {
      if (account.id !== id) return account
      return {
        ...account,
        email,
        dsid,
        name: learned || account.name,
      }
    })
    // A verified identity also clears whatever the previous probe complained about.
    this.conflicts.delete(id)
    this.signedOut.delete(id)
    this.commit(accounts, this.activeId)
  }

  markSignedOut(id: string): void {
    this.signedOut.add(id)
    this.conflicts.delete(id)
    this.emit('change')
  }

  /** Flags (or clears) a session/identity mismatch for the UI. */
  setConflict(id: string, conflict: AccountView['conflict']): void {
    const previous = this.conflicts.get(id) ?? null
    if (previous === conflict) return
    if (conflict === null) this.conflicts.delete(id)
    else this.conflicts.set(id, conflict)
    this.emit('change')
  }

  touch(id: string): void {
    const accounts = this.list().map((account) =>
      account.id === id ? { ...account, lastUsedAt: Date.now() } : account,
    )
    settingsStore.replaceAccounts(accounts, this.activeId)
  }

  activate(id: string): AccountProfile | null {
    const profile = this.get(id)
    if (!profile) return null
    const accounts = this.list().map((account) =>
      account.id === id ? { ...account, lastUsedAt: Date.now() } : account,
    )
    this.commit(accounts, id)
    return this.get(id)
  }

  /**
   * Removes an account and everything the app created for it.
   *
   * Only managed directories are touched - there is no way to point an account at
   * a path outside {@link accountsRoot}, so nothing the user made can be
   * destroyed here. The last account is replaced rather than removed, because
   * ipatool always needs somewhere to write.
   */
  async remove(id: string): Promise<{ removedDir: boolean; path: string | null }> {
    const profile = this.get(id)
    if (!profile) return { removedDir: false, path: null }
    if (this.storageChanges.has(id) || (this.activeLeases.get(id) ?? 0) > 0) {
      throw new AccountError(
        'Wait for this account’s current operation to finish before removing it.',
        'profile-busy',
      )
    }
    this.storageChanges.add(id)
    try {
      // Prepare a replacement before deleting the final profile. A refused OS
      // encryption request must leave its existing session and key intact.
      const replacement: AccountProfile | null =
        !this.list().some(
          (account) =>
            account.id !== id &&
            (!this.isUnused(account) ||
              (account.credentialStorage ?? 'system') === (profile.credentialStorage ?? 'system')),
        )
          ? {
              id: newAccountId(Date.now(), randomBytes(4).toString('hex')),
              name: 'Account 1',
              remark: '',
              email: '',
              dsid: '',
              credentialStore: 'unknown',
              passphrase: '',
              credentialStorage: profile.credentialStorage ?? 'system',
              encryptedSessionKey:
                profile.credentialStorage === 'encrypted-file'
                  ? encryptSecret(randomBytes(32).toString('base64url'))
                  : '',
              createdAt: Date.now(),
              lastUsedAt: Date.now(),
            }
          : null
      try {
        await rm(accountDir(profile.id), { recursive: true, force: true })
      } catch {
        throw new AccountError(
          'Could not remove the account’s session directory. The account has been kept.',
          'disk',
        )
      }

      this.conflicts.delete(profile.id)
      this.signedOut.delete(profile.id)
      const remaining = this.list().filter((account) => account.id !== id)
      if (replacement) remaining.push(replacement)
      if (remaining.length > 0) {
        const ordered = sortAccounts(remaining)
        const successor =
          ordered.find((account) => !this.isUnused(account)) ??
          ordered.find(
            (account) => (account.credentialStorage ?? 'system') === (profile.credentialStorage ?? 'system'),
          ) ?? ordered[0]!
        const activeId =
          settingsStore.getInternal().activeAccountId === id ? successor.id : this.activeId
        this.commit(remaining, activeId, replacement && remaining.length === 1 ? 2 : undefined)
      }
      await settingsStore.persistNow()
      return { removedDir: true, path: accountDir(profile.id) }
    } finally {
      this.storageChanges.delete(id)
    }
  }

  /* ---------------- environment ---------------- */

  /** Creates the account's state and home directories. */
  async ensureDirs(profile: AccountProfile): Promise<void> {
    await mkdir(this.stateDir(profile), { recursive: true, mode: 0o700 })
    await mkdir(homeDirFor(profile.id), { recursive: true }).catch(() => {})
  }

  /**
   * Environment that pins one ipatool invocation to one account.
   *
   * `XDG_STATE_HOME` selects the cookies and (on the file backend) the credential
   * record; on Windows/Linux the sandboxed home removes the legacy fallback that
   * would otherwise override both. macOS keeps the real HOME for Keychain.
   */
  envFor(profile: AccountProfile): Record<string, string> {
    const env: Record<string, string> = { XDG_STATE_HOME: this.stateDir(profile) }
    if (!settingsStore.getInternal().isolateSessionHome) return env

    // macOS must keep the real HOME: Keychain Services resolves the login
    // keychain relative to it, and a sandboxed HOME makes ipatool fail with
    // errSecNoSuchKeychain (-60006). XDG_STATE_HOME still isolates the session.
    if (process.platform === 'darwin') return env

    const home = homeDirFor(profile.id)
    if (process.platform === 'win32') {
      // `machine.HomeDirectory()` joins HOMEDRIVE and HOMEPATH, so the path has
      // to be split exactly the way it will be re-joined.
      const parsed = path.parse(home)
      env.HOMEDRIVE = parsed.root.replace(/[\\/]+$/, '')
      env.HOMEPATH = home.slice(parsed.root.length - 1)
    } else {
      env.HOME = home
    }
    return env
  }

  /**
   * The `--keychain-passphrase` for this account.
   *
   * Under the default `auto` policy every account gets its own generated value,
   * so a passphrase that leaks (or is captured by a backup) unlocks exactly one
   * session instead of the machine. `manual` reuses the user's global value and
   * `none` passes nothing at all, matching upstream's own options.
   */
  async passphraseFor(profile: AccountProfile): Promise<string> {
    const mode = settingsStore.getInternal().passphraseMode
    if (mode !== 'auto') return settingsStore.effectivePassphrase()

    // In memory the value is plaintext - `SettingsStore.load()` decrypts on the
    // way in and `persist()` re-encrypts on the way out.
    const current = this.get(profile.id)
    if (!current) throw new AccountError('No account is selected', 'profile-required')
    if (current.passphrase !== '') return current.passphrase

    const pending = this.passphraseRequests.get(profile.id)
    if (pending) return pending
    const request = this.generatePassphraseFor(current)
    this.passphraseRequests.set(profile.id, request)
    try {
      return await request
    } finally {
      this.passphraseRequests.delete(profile.id)
    }
  }

  private async generatePassphraseFor(profile: AccountProfile): Promise<string> {
    // A passphrase only exists to unlock ipatool's own encrypted record, so the
    // only case that cannot be recovered is a record already written with a value
    // we no longer have (a different OS user, a rotated master key, a restored
    // settings file). Generating a replacement would leave the account unable to
    // read its own credentials, so it is reported instead.
    if (
      (await this.resolveCredentialStore(profile)) === 'file' &&
      (await fileExists(this.keyringRecordPath(profile)))
    ) {
      throw new AccountError(
        `The saved keychain passphrase for "${accountDisplayName(profile)}" is missing or unreadable. ` +
          'Sign in to this account again to create a new session.',
        'passphrase-invalid',
      )
    }

    const generated = await settingsStore.generateAccountPassphrase()
    if (generated === '') return ''
    // Another lease may have held an older profile object across an await.
    const current = this.get(profile.id)
    if (!current) throw new AccountError('No account is selected', 'profile-required')
    if (current.passphrase !== '') return current.passphrase
    const accounts = this.list().map((account) =>
      account.id === profile.id ? { ...account, passphrase: generated } : account,
    )
    settingsStore.replaceAccounts(accounts, this.activeId)
    return generated
  }

  /* ---------------- credential store ---------------- */

  private stateDir(profile: AccountProfile): string {
    return profile.credentialStorage === 'encrypted-file'
      ? encryptedStateDirFor(profile.id)
      : stateDirFor(profile.id)
  }

  /** Where the `file` backend keeps this account's encrypted record. */
  private keyringRecordPath(profile: AccountProfile): string {
    return path.join(
      this.stateDir(profile),
      XDG_STATE_SUBDIR,
      profile.credentialStorage === 'encrypted-file' ? 'account.enc' : 'account',
    )
  }

  /**
   * Which credential store ipatool will use for this account.
   *
   * The `file` backend writes its record into `keyring.Config.FileDir`, which
   * `cmd/common.go` sets to the state directory, so the record's presence is
   * direct proof that the account is self-contained. Everything else is the
   * machine-wide slot, and is only believed once a record in it can be attributed
   * to this account.
   */
  private async detectCredentialStore(profile: AccountProfile): Promise<CredentialStore | null> {
    if (await fileExists(this.keyringRecordPath(profile))) return 'file'

    const { raw } = await readSlot()
    const record = parseAccountRecord(raw)
    if (record && sameIdentity(identityOf(record), profileIdentity(profile))) return 'os'
    return null
  }

  /**
   * The store to assume before anything is known about an account.
   *
   * Linux is forced onto the file backend by making the session bus unreachable
   * (see `runner.ts`), so it behaves like Windows here even though upstream's
   * default order would pick the Secret Service.
   */
  private expectedStore(): CredentialStore {
    if (process.platform === 'linux') return 'file'
    return probableCredentialSlot(process.platform as NodePlatform)
  }

  /** Resolves, persists and returns the effective store for an account. */
  async resolveCredentialStore(profile: AccountProfile): Promise<CredentialStore> {
    if (profile.credentialStorage === 'encrypted-file') return 'file'
    if (profile.credentialStore !== 'unknown') return profile.credentialStore
    const detected = await this.detectCredentialStore(profile)
    if (detected !== null) {
      this.setCredentialStore(profile.id, detected)
      return detected
    }
    return this.expectedStore()
  }

  private effectiveStore(profile: AccountProfile): CredentialStore {
    if (profile.credentialStorage === 'encrypted-file') return 'file'
    return profile.credentialStore === 'unknown' ? this.expectedStore() : profile.credentialStore
  }

  /* ---------------- saved records ---------------- */

  /**
   * Reads the account's saved credential record, or null.
   *
   * The record contains the Apple ID password (upstream stores the whole
   * `Account` struct), so it is only ever kept encrypted and never crosses the
   * IPC boundary.
   */
  async readSnapshot(profile: AccountProfile): Promise<string | null> {
    let stored: string
    try {
      stored = (await readFile(snapshotPathFor(profile.id), 'utf8')).trim()
    } catch {
      return null
    }
    if (stored === '') return null
    const raw = stored.startsWith(ENCRYPTED_PREFIX) ? decryptSecret(stored) : ''
    if (raw === '') return null
    return parseAccountRecord(raw) ? raw : null
  }

  /** Persists a verbatim record so a shared slot can be restored without a re-login. */
  async saveSnapshot(profile: AccountProfile, raw: string): Promise<boolean> {
    if (!parseAccountRecord(raw)) return false
    let sealed: string
    try {
      sealed = encryptSecret(raw)
    } catch {
      // Writing it in cleartext would put the Apple ID password on disk next to
      // the session, which is precisely what the keyring exists to avoid.
      return false
    }
    await mkdir(accountDir(profile.id), { recursive: true }).catch(() => {})
    await writeFile(snapshotPathFor(profile.id), sealed, { encoding: 'utf8', mode: 0o600 }).catch(
      () => {},
    )
    return true
  }

  async clearSnapshot(profile: AccountProfile): Promise<void> {
    if (profile.credentialStorage === 'encrypted-file') return
    await rm(snapshotPathFor(profile.id), { force: true }).catch(() => {})
  }

  /** Records the current slot occupant as `profile`'s saved session, if it is ours. */
  async captureSlotIdentity(profile: AccountProfile): Promise<boolean> {
    const { raw } = await readSlot()
    const record = parseAccountRecord(raw)
    // `parseAccountRecord` already rejected null, but TypeScript cannot see that
    // through the function boundary.
    if (!record || raw === null) return false

    const observed = identityOf(record)
    const known = profileIdentity(profile)
    // Only adopt a record that cannot belong to somebody else. A slot with no
    // usable identity at all is still worth saving: it is the session we just
    // created, and refusing it would strand the account on a shared-slot system.
    if (known.email !== '' || known.dsid !== '') {
      if (!sameIdentity(known, observed)) return false
    }
    return this.saveSnapshot(profile, raw)
  }

  /* ---------------- leases ---------------- */

  /** Reuse an Apple ID only within the selected storage mode; keep its key and directory. */
  async withLoginSession<T>(
    id: string,
    email: string,
    operation: (accountId: string) => Promise<T>,
  ): Promise<T> {
    return this.withSessionOperation(id, async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      const previous = this.loginChain
      this.loginChain = previous.then(() => held)
      await previous
      try {
        const requested = this.get(id)
        if (!requested) throw new AccountError('That account no longer exists', 'profile-not-found')
        const storage = requested.credentialStorage ?? 'system'
        const identity = { email, dsid: '' }
        const matches = sortAccounts(this.list()).filter(
          (account) =>
            (account.credentialStorage ?? 'system') === storage &&
            sameIdentity(profileIdentity(account), identity),
        )
        const target = matches.find((account) => account.id === id) ?? matches[0] ?? requested
        if (target.id === id) return await operation(id)
        return await this.withSessionOperation(target.id, () => operation(target.id))
      } finally {
        release()
      }
    })
  }

  /** Keep storage pinned through identity bookkeeping after a command exits. */
  async withSessionOperation<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const finish = this.pinStorage(id)
    try {
      return await operation()
    } finally {
      finish()
    }
  }

  private pinStorage(id: string): () => void {
    if (this.storageChanges.has(id))
      throw new Error('Credential storage is being changed. Try again after it finishes.')
    this.activeLeases.set(id, (this.activeLeases.get(id) ?? 0) + 1)
    return () => {
      const count = (this.activeLeases.get(id) ?? 1) - 1
      if (count > 0) this.activeLeases.set(id, count)
      else this.activeLeases.delete(id)
    }
  }

  /** FIFO lock; resolves with the function that must be called to release it. */
  private lockSlot(): Promise<() => void> {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const previous = this.slotChain
    this.slotChain = previous.then(() => held)
    return previous.then(() => release)
  }

  /**
   * Makes the shared slot describe `profile`, if the account needs it.
   *
   * Read before write, always. Two cases, one rule:
   *
   *  - the occupant belongs to another account this app manages - it is copied
   *    into that account's saved record first, because on a shared-slot platform
   *    the incumbent account and the slot entry are the same object;
   *  - the occupant cannot be attributed to anyone (an older ipatool build's
   *    format, another tool using the same service name) - it is overwritten, and
   *    has to be, since nothing could restore it later and refusing would make the
   *    account permanently unusable.
   *
   * Deleting first is never an option: `security` updates in place and
   * `secret-tool store` overwrites, so a crash mid-switch cannot leave the user
   * with no record at all.
   */
  private async ensureSlot(
    profile: AccountProfile,
    options?: { forLogin?: boolean },
  ): Promise<void> {
    const bridge = await slotBridge()
    if (!bridge.available) {
      throw new AccountError(
        `This system stores ipatool credentials in one shared slot and the app cannot manage it: ${bridge.detail}`,
        'session-mismatch',
      )
    }

    const { raw } = await readSlot()
    const current = parseAccountRecord(raw)
    if (current && sameIdentity(identityOf(current), profileIdentity(profile))) return

    if (current && raw !== null) {
      // An encrypted-file profile can describe the same Apple ID, but its
      // dormant system snapshot is a different session and must stay intact.
      const occupant = slotOwner(
        current,
        this.list().filter((account) => account.credentialStorage !== 'encrypted-file'),
      )
      if (occupant && occupant.id !== profile.id) await this.saveSnapshot(occupant, raw)
    }

    const saved = await this.readSnapshot(profile)
    if (!saved) {
      // First sign-in: there is nothing to restore *yet*. `auth login` will
      // write the slot, and afterLogin() then captures a snapshot for later
      // switches. Refusing here made the very first macOS login impossible.
      if (options?.forLogin) return
      throw new AccountError(
        `"${accountDisplayName(profile)}" has no restorable session. Sign in to it once to enable switching.`,
        'session-mismatch',
      )
    }

    const written = await writeSlot(saved)
    if (!written.ok) {
      throw new AccountError(
        `Could not restore the saved credentials: ${written.detail}`,
        'session-mismatch',
      )
    }
  }

  /**
   * Reserves one account for the duration of a command.
   *
   * On a shared-slot platform the slot is only correct for one account at a time,
   * so the lease doubles as a lock: concurrent downloads for different accounts
   * would otherwise overwrite each other's records mid-request. When credentials
   * are per-directory (Windows, Linux) there is no lock and the download pool
   * keeps its full parallelism.
   */
  async acquire(
    id?: string,
    options?: { touch?: boolean; forLogin?: boolean },
  ): Promise<AccountLease> {
    const target = id ?? this.activeId
    const finish = this.pinStorage(target)
    try {
      const lease = await this.acquireSession(target, options)
      const release = lease.release
      let released = false
      lease.release = () => {
        if (released) return
        released = true
        lease.passphrase = ''
        release()
        finish()
      }
      return lease
    } catch (error) {
      finish()
      throw error
    }
  }

  private async acquireSession(
    id?: string,
    options?: { touch?: boolean; forLogin?: boolean },
  ): Promise<AccountLease> {
    const profile = id ? this.get(id) : this.active()
    if (!profile) {
      throw new AccountError('No account is selected', 'profile-required')
    }

    await this.ensureDirs(profile)
    if (profile.credentialStorage === 'encrypted-file') {
      // Serialize one account's complete invocation to avoid lost cookie updates.
      const previous = this.sessionChains.get(profile.id) ?? Promise.resolve()
      let unlock!: () => void
      const current = new Promise<void>((resolve) => {
        unlock = resolve
      })
      const chain = previous.then(() => current)
      this.sessionChains.set(profile.id, chain)
      await previous
      const release = (): void => {
        unlock()
        if (this.sessionChains.get(profile.id) === chain) this.sessionChains.delete(profile.id)
      }
      try {
        if (!encryptionAvailable())
          throw new Error(
            'Secure OS encryption is unavailable; refusing to open the encrypted session.',
          )
        const passphrase = decryptSecret(profile.encryptedSessionKey ?? '')
        if (!/^[A-Za-z0-9_-]{43}$/.test(passphrase))
          throw new Error(
            'The encrypted session key is missing or cannot be unlocked. Restore the matching settings backup.',
          )
        if (options?.touch !== false) this.touch(profile.id)
        return {
          account: profile,
          env: this.envFor(profile),
          passphrase,
          encryptedSession: true,
          release,
        }
      } catch (error) {
        release()
        throw error
      }
    }
    // The store is resolved before the passphrase: whether a passphrase is even
    // needed depends on it, and resolving it once keeps the persisted value and
    // the decision in step.
    const store = await this.resolveCredentialStore(profile)
    const passphrase = await this.passphraseFor(profile)
    const env = this.envFor(profile)
    // `touch` bumps lastUsedAt (and thus list order). Session checks must not
    // do that - re-checking a lower row would otherwise look like a switch.
    const shouldTouch = options?.touch !== false

    if (store !== 'os') {
      if (shouldTouch) this.touch(profile.id)
      return { account: profile, env, passphrase, release: () => {} }
    }

    const release = await this.lockSlot()
    try {
      await this.ensureSlot(profile, { forLogin: options?.forLogin === true })
    } catch (error) {
      release()
      throw error
    }
    if (shouldTouch) this.touch(profile.id)
    return { account: profile, env, passphrase, release }
  }

  /* ---------------- legacy directory ---------------- */

  /**
   * One-time reconciliation of `~/.ipatool`, needed only when the home sandbox is
   * disabled.
   *
   * Upstream prefers that directory whenever it exists, and otherwise *renames*
   * it into whatever XDG target runs first - so leaving it in place would either
   * put every account back on one session or move the user's session into an
   * arbitrary account. It is adopted into the first account, or - if that
   * account already has state - parked under {@link accountsRoot} so nothing is
   * ever destroyed.
   */
  private async reconcileLegacyState(profile: AccountProfile): Promise<{
    adopted: boolean
    quarantined: string | null
  } | null> {
    const legacy = path.join(os.homedir(), LEGACY_STATE_DIRNAME)
    const exists = async (candidate: string): Promise<boolean> => {
      try {
        return (await stat(candidate)).isDirectory()
      } catch {
        return false
      }
    }
    if (!(await exists(legacy))) return null

    const target = path.join(stateDirFor(profile.id), XDG_STATE_SUBDIR)
    if (!(await exists(target))) {
      await mkdir(path.dirname(target), { recursive: true }).catch(() => {})
      try {
        await rename(legacy, target)
        return { adopted: true, quarantined: null }
      } catch {
        return null
      }
    }

    const parked = path.join(accountsRoot(), `legacy-${Date.now().toString(36)}`)
    try {
      await mkdir(accountsRoot(), { recursive: true })
      await rename(legacy, parked)
      return { adopted: false, quarantined: parked }
    } catch {
      return null
    }
  }
}

export const accounts = new AccountRegistry()

/** True when `value` can safely be used as an account id from IPC. */
export function assertAccountId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!isAccountId(id)) {
    throw new AccountError('No account is selected', 'profile-required')
  }
  return id
}
