import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@main/runner', () => ({ run: vi.fn() }))
import { run } from '@main/runner'
import { requireEncryptedSessionEngine } from '@main/credential-protocol'

const directories: string[] = []
async function binary(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ipatool-protocol-'))
  directories.push(root)
  const file = path.join(root, 'ipatool')
  await writeFile(file, 'fake engine')
  return file
}
afterEach(async () => { vi.resetAllMocks(); await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))) })
const help = '\n      --gui-encrypted-session-v1   encrypted session protocol\n      --gui-state-dir string      isolated directory\n'
const outcome = (stdout: string, code = 0) => ({ stdout, code, stderr: '', signal: null, killed: false, timedOut: false })

describe('encrypted session engine compatibility', () => {
  it('only probes help and deduplicates concurrent probes of the same executable', async () => {
    const file = await binary()
    vi.mocked(run).mockResolvedValue(outcome(help))
    await Promise.all([requireEncryptedSessionEngine(file), requireEncryptedSessionEngine(file)])
    expect(run).toHaveBeenCalledExactlyOnceWith(file, { args: ['--help'], timeoutMs: 10_000 })
    await requireEncryptedSessionEngine(file)
    expect(run).toHaveBeenCalledTimes(1)
    await writeFile(file, 'changed engine executable')
    await requireEncryptedSessionEngine(file)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it.each(['normal upstream help', '      --gui-state-dir string', '      --gui-encrypted-session-v10\n      --gui-state-dir string'])('rejects unsupported or lookalike flags: %s', async (text) => {
    const file = await binary()
    vi.mocked(run).mockResolvedValue(outcome(text))
    await expect(requireEncryptedSessionEngine(file)).rejects.toThrow('Stable Patch or Nightly Patch')
    vi.mocked(run).mockResolvedValue(outcome(help))
    await expect(requireEncryptedSessionEngine(file)).resolves.toBeUndefined()
  })

  it('does not trust failed or timed-out probes even when output advertises flags', async () => {
    const file = await binary()
    vi.mocked(run).mockResolvedValue(outcome(help, 1))
    await expect(requireEncryptedSessionEngine(file)).rejects.toThrow()
    vi.mocked(run).mockResolvedValue({ ...outcome(help), timedOut: true })
    await expect(requireEncryptedSessionEngine(file)).rejects.toThrow()
  })
})
