import { NodeRuntime } from '@effect/platform-node'
import { Console } from 'effect'
import { ANCHOR_WIRE_VERSION } from '@/wire'

NodeRuntime.runMain(Console.log(`anchor cli scaffold (${ANCHOR_WIRE_VERSION})`))
