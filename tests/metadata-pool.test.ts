import { describe, expect, it, vi } from 'vitest'
import { MetadataPoolInput } from '@main/metadata-pool'

describe('metadata pool queue transport', () => {
  it('coalesces startup updates and sends later updates in order', () => {
    const input = new MetadataPoolInput(['a', 'b'])
    input.update(['b', 'c'])
    const pipe = { write: vi.fn(), end: vi.fn() }
    input.connect(pipe)
    expect(JSON.parse(pipe.write.mock.calls[0]![0])).toEqual({ ids: ['b', 'c'], revision: 2 })
    input.update(['d'])
    expect(JSON.parse(pipe.write.mock.calls[1]![0])).toEqual({ ids: ['d'], revision: 3 })
    expect([...input.requested]).toEqual(['a', 'b', 'c', 'd'])
    expect(input.update(null)).toBe(true)
    expect(pipe.end).toHaveBeenCalledOnce()
    expect(input.update(['late'])).toBe(false)
    expect(input.update(null)).toBe(false)
    expect(pipe.write).toHaveBeenCalledTimes(2)
  })

  it('drains the initial queue if finished before the pipe is connected', () => {
    const input = new MetadataPoolInput(['a'])
    input.update(null)
    const pipe = { write: vi.fn(), end: vi.fn() }
    input.connect(pipe)
    expect(JSON.parse(pipe.write.mock.calls[0]![0]).ids).toEqual(['a'])
    expect(pipe.end).toHaveBeenCalledOnce()
  })
})
