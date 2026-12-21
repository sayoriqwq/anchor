// North@3581870 projects/anchor/architecture.md#transport — no process capabilities on the companion arm.
import type { Item, Letter, Station, TrackId } from '../wire/schema.js'
import type { Row, Store } from './model.js'

export type StationTransport = Companion | Managed
export interface Companion {
  readonly mode: 'companion'
  bind(binding: Row<'bindings'>): void
  revoke(trackId: TrackId): void
  letters(trackId: TrackId): readonly Letter[]
  confirm(id: string, receipt: Row<'confirmations'>): void
  relay(trackId: TrackId, item: string): { station: Station; item: string }
}
export interface Managed {
  readonly mode: 'managed'
  prepare(intent: { kind: 'new' } | { kind: 'resume'; resumeHandle: string }): Promise<{ resumeHandle: string; evidence: string }>
  deliver(bucket: 'queue' | 'steer', items: readonly Item[]): Promise<'accepted' | 'rejected' | 'unknown'>
  release(ownedHandle: string): Promise<'released' | 'unknown'>
}
export function companion(store: Store): Companion {
  return {
    mode: 'companion',
    bind: b => store.put('bindings', b.trackId, b),
    revoke: track => store.remove('bindings', track),
    letters: track => store.all('mailbox').filter(m => m.trackId === track),
    confirm: (id, receipt) => store.put('confirmations', id, receipt),
    relay: (trackId, item) => ({ station: { _tag: 'Mate', trackId }, item }),
  }
}
