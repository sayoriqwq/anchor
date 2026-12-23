import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { ANCHOR_WIRE_VERSION } from '@/wire'

export default function anchorPiExtension(_pi: ExtensionAPI): void {
  void ANCHOR_WIRE_VERSION
}
