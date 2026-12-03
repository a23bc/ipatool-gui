import { stat } from 'node:fs/promises'
import { run } from './runner'

const probes = new Map<string, Promise<void>>()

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
