import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
vi.mock('electron', () => ({ app: { isReady: () => false }, net: {} }))
import { fetchToFile } from '@main/http'
let root: string
let file: string
const request = vi.fn()
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'gui-http-'))
  file = path.join(root, 'update.part')
  request.mockReset()
  vi.stubGlobal('fetch', request)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})
describe('streaming GUI package downloads', () => {
  it('writes a private file and reports progress without buffering the complete response', async () => {
    request.mockResolvedValue(new Response('package', { headers: { 'content-length': '7' } }))
    const progress = vi.fn()
    await fetchToFile('https://github.com/example/update', file, { onProgress: progress })
    expect(await readFile(file, 'utf8')).toBe('package')
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(progress).toHaveBeenCalledWith(7, 7)
  })
  it('rejects short bodies, HTTP failures, empty bodies and oversized downloads', async () => {
    request.mockResolvedValueOnce(new Response('short', { headers: { 'content-length': '20' } }))
    await expect(fetchToFile('https://example.com', file)).rejects.toThrow('Incomplete')
    await rm(file)
    request.mockResolvedValueOnce(new Response('error', { status: 500 }))
    await expect(fetchToFile('https://example.com', file)).rejects.toThrow('HTTP 500')
    request.mockResolvedValueOnce(new Response(null))
    await expect(fetchToFile('https://example.com', file)).rejects.toThrow('Empty')
    request.mockResolvedValueOnce(
      new Response('oversized', { headers: { 'content-length': String(3 * 1024 ** 3) } }),
    )
    await expect(fetchToFile('https://example.com', file)).rejects.toThrow('too large')
  })
  it('closes a canceled download and refuses to overwrite an existing file', async () => {
    const controller = new AbortController()
    request.mockResolvedValueOnce(new Response('package'))
    await expect(
      fetchToFile('https://example.com', file, {
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
    ).rejects.toThrow()
    await writeFile(file, 'preserved')
    request.mockResolvedValueOnce(new Response('replacement'))
    await expect(fetchToFile('https://example.com', file)).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe('preserved')
  })
})
