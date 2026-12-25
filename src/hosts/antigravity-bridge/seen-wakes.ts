// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as nodeFs from 'node:fs'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as nodePath from 'node:path'
import { pid as processPid } from 'node:process'
import { Option, Schema } from 'effect'

const MAX_SEEN_WAKES = 2_000

const StringArrayJson = Schema.String.pipe(Schema.Array, Schema.fromJsonString)
const decodeStringArrayOption = Schema.decodeUnknownOption(StringArrayJson)
const encodeStringArrayOption = Schema.encodeOption(StringArrayJson)

export class SeenWakeStore {
  private readonly ids: Array<string> = []
  private readonly set = new Set<string>()
  private readonly filePath: string | undefined

  constructor(dataDir: string | undefined) {
    this.filePath = dataDir !== undefined && dataDir.length > 0
      ? nodePath.join(dataDir, 'seen-wakes.json')
      : undefined
    if (this.filePath !== undefined && nodeFs.existsSync(this.filePath)) {
      let raw: string | undefined
      try {
        raw = nodeFs.readFileSync(this.filePath, 'utf8')
      }
      catch {
        raw = undefined
      }
      if (raw !== undefined) {
        const parsedOpt = decodeStringArrayOption(raw)
        if (Option.isSome(parsedOpt)) {
          for (const item of parsedOpt.value) {
            if (!this.set.has(item)) {
              this.set.add(item)
              this.ids.push(item)
            }
          }
        }
      }
    }
  }

  has(wakeId: string): boolean {
    return this.set.has(wakeId)
  }

  record(wakeId: string): void {
    if (this.set.has(wakeId))
      return
    this.set.add(wakeId)
    this.ids.push(wakeId)
    while (this.ids.length > MAX_SEEN_WAKES) {
      const oldest = this.ids.shift()
      if (oldest !== undefined)
        this.set.delete(oldest)
    }
    if (this.filePath !== undefined) {
      const encoded = encodeStringArrayOption(this.ids)
      if (Option.isSome(encoded)) {
        try {
          nodeFs.mkdirSync(nodePath.dirname(this.filePath), { recursive: true, mode: 0o700 })
          const tmp = `${this.filePath}.tmp.${processPid}`
          nodeFs.writeFileSync(tmp, `${encoded.value}\n`, { mode: 0o600 })
          nodeFs.renameSync(tmp, this.filePath)
        }
        catch {
          return undefined
        }
      }
    }
  }
}
