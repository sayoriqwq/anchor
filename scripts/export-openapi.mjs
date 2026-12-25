import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const defaultOut = path.join(process.cwd(), 'macos', 'Sources', 'AnchorAPI', 'openapi.json')
const targetPath = process.argv[2] !== undefined
  ? path.resolve(process.argv[2])
  : defaultOut

const entryUrl = pathToFileURL(path.join(process.cwd(), 'dist', 'entry', 'openapi.js')).href
const { buildAnchorRestOpenApiSpec } = await import(entryUrl)

function unwrapNullableAnyOf(schema) {
  if (schema === null || typeof schema !== 'object' || !Array.isArray(schema.anyOf) || schema.anyOf.length !== 2) {
    return null
  }
  const nonNull = schema.anyOf.filter(branch => !(branch && typeof branch === 'object' && branch.type === 'null'))
  return nonNull.length === 1
    ? nonNull[0]
    : null
}

function normalizeNullableSchemas(node) {
  if (Array.isArray(node)) {
    return node.map(normalizeNullableSchemas)
  }
  if (node === null || typeof node !== 'object') {
    return node
  }
  const next = {}
  const nullableKeys = new Set()
  if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
    const nextProps = {}
    for (const [propKey, propSchema] of Object.entries(node.properties)) {
      const unwrapped = unwrapNullableAnyOf(propSchema)
      if (unwrapped !== null) {
        nullableKeys.add(propKey)
        nextProps[propKey] = normalizeNullableSchemas(unwrapped)
      }
      else {
        nextProps[propKey] = normalizeNullableSchemas(propSchema)
      }
    }
    next.properties = nextProps
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties') {
      continue
    }
    if (key === 'required' && Array.isArray(value) && nullableKeys.size > 0) {
      next.required = value.filter(reqKey => !nullableKeys.has(reqKey))
      continue
    }
    next[key] = normalizeNullableSchemas(value)
  }
  return next
}

const spec = normalizeNullableSchemas(buildAnchorRestOpenApiSpec())
const serialized = `${JSON.stringify(spec, null, 2)}\n`

if (serialized.includes('x-effect-stream') || serialized.includes('"/v1/events"')) {
  process.stderr.write('export-openapi: pure JSON OpenAPI spec must not include SSE endpoints or x-effect-stream\n')
  process.exit(1)
}

fs.mkdirSync(path.dirname(targetPath), { recursive: true })
fs.writeFileSync(targetPath, serialized, 'utf8')
process.stdout.write(
  `exported OpenAPI ${spec.openapi} (${Object.keys(spec.paths).length} paths, ${Object.keys(spec.components.schemas).length} component schemas) -> ${targetPath}\n`,
)
