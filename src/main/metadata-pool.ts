import type { ProcessInput } from './runner'

/** Keeps the latest viewport even while the account lease is being acquired. */
export class MetadataPoolInput {
  readonly requested = new Set<string>()
  private ids: string[] = []
  private revision = 0
  private closed = false
  private input: ProcessInput | undefined

  constructor(ids: string[]) { this.update(ids) }

  update(ids: string[] | null): boolean {
    if (this.closed) return false
    if (ids === null) {
      this.closed = true
      this.input?.end()
    } else {
      this.ids = [...ids]
      for (const id of ids) this.requested.add(id)
      this.revision += 1
      this.flush()
    }
    return true
  }

  connect(input: ProcessInput): void {
    this.input = input
    this.flush()
    if (this.closed) input.end()
  }

  private flush(): void {
    this.input?.write(JSON.stringify({ ids: this.ids, revision: this.revision }) + '\n')
  }
}
