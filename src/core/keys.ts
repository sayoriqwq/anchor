import type { HostBinding, MateId, Station, WakeTarget } from '@/wire'
import { Brand } from 'effect'

export type StationKey = string & Brand.Brand<'StationKey'>
const StationKeyBrand = Brand.nominal<StationKey>()

export type SessionKey = string & Brand.Brand<'SessionKey'>
const SessionKeyBrand = Brand.nominal<SessionKey>()

export function stationKey(target: Station | WakeTarget): StationKey {
  switch (target._tag) {
    case 'Firstmate':
      return StationKeyBrand('firstmate')
    case 'Mate':
      return StationKeyBrand(`mate:${target.mateId}`)
  }
}

export function firstmateStationKey(): StationKey {
  return StationKeyBrand('firstmate')
}

export function mateStationKey(mateId: MateId): StationKey {
  return StationKeyBrand(`mate:${mateId}`)
}

export function hostSessionKey(binding: HostBinding): SessionKey {
  switch (binding._tag) {
    case 'Pi':
      return SessionKeyBrand(`pi:${binding.sessionFile}`)
    case 'AgyCli':
      return binding.conversationId !== undefined
        ? SessionKeyBrand(`agy-cli:conv:${binding.conversationId}`)
        : SessionKeyBrand(`agy-cli:tab:${binding.herdrTabId}`)
    case 'CodexApp':
      return SessionKeyBrand(`codex-app:${binding.threadId}`)
    case 'AntigravityApp':
      return SessionKeyBrand(`antigravity-app:${binding.conversationId}`)
  }
}
