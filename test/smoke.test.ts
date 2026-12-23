import { env } from 'node:process'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ANCHOR_WIRE_VERSION } from '@/wire'

describe('anchor v2 scaffold', () => {
  it.effect('isolates test environment and exposes wire version', () =>
    Effect.sync(() => {
      expect(ANCHOR_WIRE_VERSION).toBe('v1')
      expect(env.HERDR_SOCKET).toBeUndefined()
      expect(env.ANCHOR_RUNTIME).toBeUndefined()
    }))
})
