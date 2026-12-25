import { OpenApi } from 'effect/http-api'
import { AnchorRestApi } from './api'

export function buildAnchorRestOpenApiSpec() {
  return OpenApi.fromApi(AnchorRestApi)
}
