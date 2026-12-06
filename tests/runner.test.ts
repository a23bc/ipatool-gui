/**
 * runner.ts unit tests: LineBuffer and progress detection.
 *
 * Both are pure logic (no child processes spawned here); `electron` is mocked
 * because runner -> paths imports it at module load.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/ipatool-runner-test', isReady: () => false }
}))

import { isProgressRender, LineBuffer, startProcess, type ProcessInput } from '@main/runner'

function chunk(text: string): Buffer {
  return Buffer.from(text, 'utf8')
}

describe('encrypted session key pipe', () => {
  it('frames the pool key before queue updates and keeps stdin open until explicitly drained', async () => {
    const key = 'A'.repeat(43)
    let pipe!: ProcessInput
    let first!: () => void
    const received = new Promise<void>((resolve) => { first = resolve })
    const handle = startProcess(process.execPath, {
      args: ['-e', 'let input=""; let key=false; process.stdin.on("data",data=>{input+=data; if(!key && input.length>=43){console.log(input.slice(0,43));input=input.slice(43);key=true;} let end;while((end=input.indexOf("\\n"))>=0){console.log(input.slice(0,end));input=input.slice(end+1);}});'],
      sessionKeyInput: key, timeoutMs: 5000,
      onInput: (value) => { pipe = value; pipe.write('{"ids":["first"]}\n') },
      onLine: (line) => { if (line.includes('first')) first() },
    })
    await received
    expect(handle.pid).not.toBeNull()
    pipe.write('{"ids":["second"]}\n')
    pipe.end()
    const result = await handle.promise
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain(key)
    expect(result.stdout).toContain('••••')
    expect(result.stdout).toContain('first')
    expect(result.stdout).toContain('second')
    pipe.write('after close')
    pipe.end()
  })

  it('sends the key only through stdin, closes the pipe, and redacts an echoed key', async () => {
    const key = 'FAKE-SESSION-KEY-FOR-TRANSPORT-TEST-ONLY'
    const lines: string[] = []
    const args = ['-e', `let s=''; process.stdin.on('data',x=>s+=x); process.stdin.on('end',()=>{console.log(JSON.stringify({argv:process.argv,env:process.env.SESSION_KEY,key:s}));});`]
    const result = await startProcess(process.execPath, { args, sessionKeyInput: key, timeoutMs: 5_000,
      onLine: (line) => lines.push(line) }).promise
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain(key)
    expect(lines.join('')).not.toContain(key)
    const parsed = JSON.parse(result.stdout) as { argv: string[]; env?: string; key: string }
    expect(parsed.key).toBe('••••')
    expect(parsed.argv.join(' ')).not.toContain(key)
    expect(parsed.env).toBeUndefined()
  })
})

describe('LineBuffer', () => {
  it('emits complete newline-terminated lines', () => {
    const buffer = new LineBuffer()
    const pushed = buffer.push(chunk('first\nsecond\n'))
    expect(pushed.lines.map((l) => l.text)).toEqual(['first', 'second'])
    expect(buffer.text).toBe('first\nsecond')
  })

  it('holds back an incomplete trailing line until it terminates', () => {
    const buffer = new LineBuffer()
    expect(buffer.push(chunk('partial')).lines).toEqual([])
    const rest = buffer.push(chunk(' line\n'))
    expect(rest.lines.map((l) => l.text)).toEqual(['partial line'])
  })

  it('splits progress renders on carriage returns', () => {
    const buffer = new LineBuffer()
    const pushed = buffer.push(chunk('downloading 10% [=>  ]\rdownloading 50% [=====>  ]\r'))
    const texts = pushed.lines.map((l) => l.text)
    expect(texts).toEqual(['downloading 10% [=>  ]', 'downloading 50% [=====>  ]'])
    expect(pushed.lines.every((l) => l.progress)).toBe(true)
  })

  it('strips ANSI escapes and trailing whitespace', () => {
    const buffer = new LineBuffer()
    const pushed = buffer.push(chunk('\u001b[32mcoloured\u001b[0m text   \n'))
    expect(pushed.lines[0]?.text).toBe('coloured text')
  })

  it('drops empty / whitespace-only segments', () => {
    const buffer = new LineBuffer()
    expect(buffer.push(chunk('\n\n   \n')).lines).toEqual([])
  })

  it('decodes multi-byte UTF-8 split across chunks', () => {
    const buffer = new LineBuffer()
    const bytes = Buffer.from('下载完成\n', 'utf8')
    // Split in the middle of the first 3-byte character.
    buffer.push(bytes.subarray(0, 4))
    const pushed = buffer.push(bytes.subarray(4))
    expect(pushed.lines[0]?.text).toBe('下载完成')
  })

  it('flags JSON lines as non-progress even when they mention downloading', () => {
    const buffer = new LineBuffer()
    const pushed = buffer.push(chunk('{"level":"info","message":"downloading app","percent":21}\n'))
    expect(pushed.lines[0]?.progress).toBe(false)
  })

  it('flush() returns the trailing partial line exactly once', () => {
    const buffer = new LineBuffer()
    buffer.push(chunk('tail without newline'))
    expect(buffer.flush().map((l) => l.text)).toEqual(['tail without newline'])
    expect(buffer.flush()).toEqual([])
  })

  it('bounds the accumulated sink', () => {
    const buffer = new LineBuffer(3)
    buffer.push(chunk('a\nb\nc\nd\ne\n'))
    expect(buffer.text.split('\n')).toEqual(['c', 'd', 'e'])
  })
})

describe('isProgressRender', () => {
  it('recognises ipatool progress-bar renders', () => {
    expect(isProgressRender('downloading 21% [===>    ] (12/45 MB, 1.2 MB/s)')).toBe(true)
    expect(isProgressRender('  4.2 MiB/s')).toBe(true)
    expect(isProgressRender('[======>            ]')).toBe(true)
  })

  it('never mistakes zerolog JSON for progress', () => {
    expect(isProgressRender('{"level":"info","message":"downloading 50%"}')).toBe(false)
  })

  it('returns false for ordinary text', () => {
    expect(isProgressRender('searching for "telegram"')).toBe(false)
    expect(isProgressRender('')).toBe(false)
  })
})
// Signal semantics are POSIX-specific: on Windows Node's kill() maps to
// TerminateProcess and there is no SIGTERM handler to ignore, so the escalation
// path this pins cannot be exercised there.
const describePosix = process.platform === 'win32' ? describe.skip : describe

describePosix('startProcess kill escalation (audit P2-8)', () => {
  // These spawn real child processes, so they are deliberately small and always
  // wait for the outcome before asserting.
  const node = process.execPath

  it('terminates a child that exits on SIGTERM', async () => {
    let ready!: () => void
    const installed = new Promise<void>((resolve) => { ready = resolve })
    const handle = startProcess(node, {
      args: ['-e', 'process.on("SIGTERM", () => process.exit(0)); console.log("ready"); setInterval(() => {}, 1000)'],
      onLine: (line) => { if (line === 'ready') ready() }
    })
    await installed
    handle.kill()
    const outcome = await handle.promise
    expect(outcome.killed).toBe(true)
    expect(outcome.code === 0 || outcome.signal !== null).toBe(true)
  }, 15000)

  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    // Before the fix this hung until the test timeout: the escalation timer
    // tested `child.killed`, which Node sets the moment SIGTERM is *sent*, so
    // the SIGKILL branch was dead code and the child survived.
    let ready!: () => void
    const installed = new Promise<void>((resolve) => { ready = resolve })
    const handle = startProcess(node, {
      args: ['-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)'],
      onLine: (line) => { if (line === 'ready') ready() }
    })
    // A fixed sleep races child startup when the full suite saturates the CPU.
    await installed
    const started = Date.now()
    handle.kill()
    const outcome = await handle.promise
    const elapsed = Date.now() - started

    expect(outcome.killed).toBe(true)
    // It must actually be gone (the process cannot exit on its own here).
    expect(outcome.signal).toBe('SIGKILL')
    // The escalation fires at 2.5 s; allow generous headroom for CI.
    expect(elapsed).toBeLessThan(12000)
  }, 20000)

})

describe('startProcess spawn failure', () => {
  it('reports a missing binary instead of hanging', async () => {
    const handle = startProcess('/definitely/not/a/real/binary', { args: [] })
    const outcome = await handle.promise
    expect(outcome.code).toBeNull()
    expect(outcome.stderr).toContain('failed to start')
  }, 15000)
})
