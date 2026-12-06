import { stat } from 'node:fs/promises'
import { run } from './runner'

const probes = new Map<string, Promise<void>>()
const commandProbes = new Map<string, Promise<boolean>>()
const pendingCommandProbes = new Map<string, Promise<boolean>>()

/** Probe help, which old upstream engines handle without opening Keychain. */
export async function requireEncryptedSessionEngine(binary: string): Promise<void> {
  const info = await stat(binary)
  const fingerprint = `${binary}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
  const cached = probes.get(fingerprint)
  if (cached) return cached
  const probe = (async () => {
    const result = await run(binary, { args: ['--help'], timeoutMs: 10_000 })
    if (
      result.code !== 0 ||
      result.killed ||
      result.timedOut ||
      !/^\s+--gui-encrypted-session-v1(?:\s|$)/m.test(result.stdout) ||
      !/^\s+--gui-state-dir(?:\s|$)/m.test(result.stdout)
    ) {
      throw new Error(
        'This ipatool engine does not support encrypted GUI sessions. Install our Stable Patch or Nightly Patch for the default and any module override, or return to original storage. Ordinary Nightly has no encryption patch.',
      )
    }
  })()
  probes.set(fingerprint, probe)
  if (probes.size > 32) probes.delete(probes.keys().next().value!)
  try {
    await probe
  } catch (error) {
    probes.delete(fingerprint)
    throw error
  }
}

/** Returns whether a patched engine exposes a GUI-only command. */
export async function supportsEngineCommand(binary: string, command: string): Promise<boolean> {
  const key = JSON.stringify([binary, command])
  const pending = pendingCommandProbes.get(key)
  if (pending) return pending
  // Share the stat as well as the help process so a fast failed probe cannot
  // trigger another help process for callers already waiting on the same file.
  const probe = probeEngineCommand(binary, command).finally(() => {
    pendingCommandProbes.delete(key)
  })
  pendingCommandProbes.set(key, probe)
  return probe
}

async function probeEngineCommand(binary: string, command: string): Promise<boolean> {
  const info = await stat(binary)
  const fingerprint = `${binary}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${command}`
  const cached = commandProbes.get(fingerprint)
  if (cached) return cached
  const probe = (async () => {
    const result = await run(binary, { args: ['--help'], timeoutMs: 10_000 })
    if (result.code !== 0 || result.killed || result.timedOut)
      throw new Error('Could not detect optional engine commands')
    const output = result.stdout + '\n' + result.stderr
    return output.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === command)
  })().catch(() => {
    commandProbes.delete(fingerprint)
    return false
  })
  commandProbes.set(fingerprint, probe)
  if (commandProbes.size > 64) commandProbes.delete(commandProbes.keys().next().value!)
  return probe
}
