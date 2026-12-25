import type { HttpClient } from 'effect/http'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as nodeFs from 'node:fs'
import { homedir } from 'node:os'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect, Option, Schema, String as Str } from 'effect'
import { HttpClientRequest } from 'effect/http'

const opt = Schema.optionalKey

const FolderResourceSchema = Schema.Struct({
  folderUri: opt(Schema.String),
})

const ProjectResourceEntrySchema = Schema.Struct({
  folderUri: opt(Schema.String),
  gitFolder: opt(FolderResourceSchema),
  folder: opt(FolderResourceSchema),
  workspace: opt(FolderResourceSchema),
})

const ProjectManifestSchema = Schema.Struct({
  id: Schema.String,
  projectResources: opt(Schema.Struct({
    resources: ProjectResourceEntrySchema.pipe(Schema.Array, opt),
  })),
})

const CreateConversationResponseSchema = Schema.Struct({
  conversation: opt(Schema.Struct({
    id: Schema.String,
  })),
})

const GetConversationResponseSchema = Schema.Struct({
  annotations: opt(Schema.Struct({
    archived: opt(Schema.Boolean),
  })),
  state: opt(Schema.Struct({
    updateTime: opt(Schema.String),
    summary: opt(Schema.String),
  })),
})

const ConnectErrorSchema = Schema.Struct({
  code: opt(Schema.String),
  message: opt(Schema.String),
})

const decodeProjectManifest = Schema.decodeUnknownOption(Schema.fromJsonString(ProjectManifestSchema))
const decodeCreateConversationResponse = Schema.decodeUnknownOption(Schema.fromJsonString(CreateConversationResponseSchema))
const decodeGetConversationResponse = Schema.decodeUnknownOption(Schema.fromJsonString(GetConversationResponseSchema))
const decodeConnectError = Schema.decodeUnknownOption(Schema.fromJsonString(ConnectErrorSchema))

function normalizeFsPath(rawPath: string): string {
  const abs = nodePath.resolve(rawPath)
  try {
    return nodeFs.realpathSync(abs)
  }
  catch {
    return abs
  }
}

function collectManifestFolderUris(manifest: typeof ProjectManifestSchema.Type): ReadonlyArray<string> {
  const out: Array<string> = []
  const resources = manifest.projectResources?.resources ?? []
  for (const entry of resources) {
    const candidates = [
      entry.folderUri,
      entry.gitFolder?.folderUri,
      entry.folder?.folderUri,
      entry.workspace?.folderUri,
    ]
    for (const candidate of candidates) {
      if (candidate !== undefined && Str.startsWith('file://')(candidate))
        out.push(candidate)
    }
  }
  return out
}

export function resolveAntigravityProjectIdForWorkspace(
  workspaceRoot: string,
  projectsDir = nodePath.join(homedir(), '.gemini', 'config', 'projects'),
): string | undefined {
  if (!nodeFs.existsSync(projectsDir))
    return undefined
  const target = normalizeFsPath(workspaceRoot)
  let entries: ReadonlyArray<string>
  try {
    entries = nodeFs.readdirSync(projectsDir)
  }
  catch {
    return undefined
  }
  for (const file of entries) {
    if (!Str.endsWith('.json')(file))
      continue
    let raw: string
    try {
      raw = nodeFs.readFileSync(nodePath.join(projectsDir, file), 'utf8')
    }
    catch {
      continue
    }
    const manifestOpt = decodeProjectManifest(raw)
    if (Option.isNone(manifestOpt) || manifestOpt.value.id.length === 0)
      continue
    for (const uri of collectManifestFolderUris(manifestOpt.value)) {
      let folderPath: string
      try {
        folderPath = fileURLToPath(uri)
      }
      catch {
        continue
      }
      if (normalizeFsPath(folderPath) === target)
        return manifestOpt.value.id
    }
  }
  return undefined
}

export interface AntigravityConversationApi {
  readonly createConversation: (input: {
    readonly projectId?: string | undefined
    readonly title: string
    readonly model?: string | undefined
    readonly tags: ReadonlyArray<string>
  }) => Effect.Effect<{ readonly ok: true, readonly conversationId: string } | { readonly ok: false, readonly status: number, readonly message: string }>
  readonly deleteConversation: (
    conversationId: string,
  ) => Effect.Effect<{ readonly ok: true } | { readonly ok: false, readonly status: number, readonly message: string }>
  readonly getConversation: (
    conversationId: string,
  ) => Effect.Effect<
    | {
      readonly ok: true
      readonly archived: boolean
      readonly hasHistory: boolean
    }
    | { readonly ok: false, readonly notFound: boolean, readonly message: string }
  >
}

function extractConnectError(text: string, status: number): { readonly code: string, readonly message: string } {
  const errOpt = decodeConnectError(text)
  if (Option.isSome(errOpt)) {
    return {
      code: errOpt.value.code ?? '',
      message: errOpt.value.message ?? (text.length > 0
        ? text
        : `HTTP ${status}`),
    }
  }
  return {
    code: '',
    message: text.length > 0
      ? text
      : `HTTP ${status}`,
  }
}

export function makeHttpConversationApi(
  httpClient: HttpClient.HttpClient,
  lsAddress: string,
  csrfToken: string,
): AntigravityConversationApi {
  const baseUrl = `http://${lsAddress}/product.v1.ConversationService`

  const post = (method: string, body: unknown) =>
    Effect.gen(function* () {
      const req = yield* HttpClientRequest.post(`${baseUrl}/${method}`).pipe(
        HttpClientRequest.setHeader('Content-Type', 'application/json'),
        HttpClientRequest.setHeader('Connect-Protocol-Version', '1'),
        HttpClientRequest.setHeader('x-antigravity-csrf-token', csrfToken),
        HttpClientRequest.bodyJson(body),
      )
      const res = yield* httpClient.execute(req)
      const text = yield* res.text
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        text,
      }
    }).pipe(
      Effect.timeoutOption('15 seconds'),
      Effect.map(optRes =>
        Option.isSome(optRes)
          ? optRes.value
          : {
              status: 0,
              ok: false,
              text: `ConversationService/${method} timed out after 15 seconds`,
            },
      ),
      Effect.catch(err =>
        Effect.succeed({
          status: 0,
          ok: false,
          text: String(err),
        }),
      ),
    )

  return {
    createConversation: input =>
      post('CreateConversation', {
        ...(input.projectId !== undefined
          ? { projectId: input.projectId }
          : {}),
        title: input.title,
        ...(input.model !== undefined
          ? { model: input.model }
          : {}),
        tags: [...input.tags],
      }).pipe(
        Effect.map((res) => {
          if (!res.ok) {
            const err = extractConnectError(res.text, res.status)
            return { ok: false as const, status: res.status, message: err.message }
          }
          const parsedOpt = decodeCreateConversationResponse(res.text)
          const id = Option.isSome(parsedOpt)
            ? parsedOpt.value.conversation?.id
            : undefined
          if (id === undefined || Str.trim(id).length === 0)
            return { ok: false as const, status: 500, message: 'CreateConversation response missing conversation.id' }
          return { ok: true as const, conversationId: id }
        }),
      ),

    deleteConversation: conversationId =>
      post('DeleteConversation', { conversationId }).pipe(
        Effect.map((res) => {
          if (!res.ok) {
            const err = extractConnectError(res.text, res.status)
            return { ok: false as const, status: res.status, message: err.message }
          }
          return { ok: true as const }
        }),
      ),

    getConversation: conversationId =>
      post('GetConversation', { conversationId }).pipe(
        Effect.map((res) => {
          if (!res.ok) {
            const err = extractConnectError(res.text, res.status)
            const notFound = res.status === 404 || err.code === 'not_found'
            return { ok: false as const, notFound, message: err.message }
          }
          const parsedOpt = decodeGetConversationResponse(res.text)
          if (Option.isNone(parsedOpt)) {
            return {
              ok: false as const,
              notFound: false,
              message: 'GetConversation returned invalid JSON payload',
            }
          }
          const parsed = parsedOpt.value
          const archived = parsed.annotations?.archived === true
          const updateTime = parsed.state?.updateTime
          const summary = parsed.state?.summary
          const hasHistory = (updateTime !== undefined && updateTime.length > 0)
            || (summary !== undefined && summary.length > 0)
          return {
            ok: true as const,
            archived,
            hasHistory,
          }
        }),
      ),
  }
}
