// North@3581870 projects/anchor/architecture.md#transport — no process capabilities on the companion arm.
import type { Admission, Item, Letter, Station, TrackId } from '../wire/schema.js'
import type { Assignment, Row, Store } from './model.js'

export type StationTransport = Companion | Managed
export interface Companion extends Mailbox {
  readonly mode: 'companion'
  bind(binding: Row<'bindings'>): void
  revoke(trackId: TrackId): void
}
export interface Mailbox {
  letters(trackId: TrackId): readonly Letter[]
  confirm(id: string, receipt: Row<'confirmations'>): void
  relay(trackId: TrackId, item: string): { station: Station; item: string }
}
export type Profile = Omit<Extract<Assignment, { mode: 'managed' }>, 'trackId' | 'mode' | 'generation'>
export type Launch = { resourceId: string; workspace: string; trackId: TrackId; generation: number;
  daemonId: string; profile: Profile; conversation?: string; previousTerminal?: string; title?: string } & ({ kind: 'new' } | { kind: 'resume'; resumeHandle: string })
export type Observation = { state: 'idle' } | { state: 'busy'; turn?: string } | { state: 'blocked'; reason: string }
  | { state: 'unknown'; reason: string; missing?: true; disabled?: true }
export type Packet = { batchId: string; items: readonly Item[] } & ({ mode: 'queue' } | { mode: 'steer'; turn: string })
export interface Session {
  readonly evidence: Launch & { claim: string; resumeHandle: string; terminal?: string }
  /** Refresh cached evidence outside the transaction, in the station lane. */
  refresh?(): Promise<void>
  /** A synchronous snapshot of the driver's own state, never a blocking probe. */
  observe(): Observation
  /** Admission only; never wait for a turn or ACK on its behalf. `not-sent` requires proof of zero input. */
  deliver(packet: Packet): Promise<{ status: Admission; reason?: string } | { status: 'not-sent'; reason: string }>
  /** Only this attempt's newly owned resource, never the saved conversation. */
  release(): Promise<void>
  /** Failed preparation only. May discard a newly created, never-committed local file. */
  abandon?(): Promise<void>
}
export type Unreleased = { terminal: string; resumeHandle: string; reason: string; blocked?: true }
export interface Managed {
  readonly mode: 'managed'
  resolve(request: Partial<Profile>): Profile
  /** Lost ownership: verify disappearance only. Never close the previous daemon's terminal. */
  reconcile?(terminal: string, resourceId: string): Promise<void>
  prepare(intent: Launch, changed: (signal?: { pressure: true } | { failure: string } | { unreleased: Unreleased }) => void): Promise<Session>
}
export function mailbox(store: Store): Mailbox {
  return {
    letters: track => store.all('mailbox').filter(m => m.trackId === track),
    confirm: (id, receipt) => store.put('confirmations', id, receipt),
    relay: (trackId, item) => ({ station: { _tag: 'Mate', trackId }, item }),
  }
}
export function companion(store: Store): Companion {
  return { ...mailbox(store), mode: 'companion',
    bind: b => store.put('bindings', b.trackId, b),
    revoke: track => store.remove('bindings', track) }
}
