// North@3581870 projects/anchor/surface.md#background — Firstmate local 5s auto-background command.
// Runs locally in Pi's real cwd/env (NEVER in Anchor Daemon). Online -> local followUp; offline -> Wire notice.emit.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { call } from '../client/wire.js'

export interface BackgroundExitReceipt {
  readonly jobId: string
  readonly command: string
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly logPath: string
  readonly tail: string
  readonly durationMs: number
}
export type BackgroundOutcome =
  | { readonly status: 'completed'; readonly exitCode: number | null; readonly signal: NodeJS.Signals | null; readonly output: string; readonly durationMs: number }
  | { readonly status: 'backgrounded'; readonly jobId: string; readonly pid: number | undefined; readonly logPath: string }

export interface AutoBackgroundInput {
  readonly command: string
  readonly cwd: string
  readonly workspaceRoot: string
  readonly workspaceId: string
  readonly socketPath: string
  readonly waitMs?: number
  readonly maxTailBytes?: number
  readonly isActive: () => boolean
  readonly onActiveExit: (receipt: BackgroundExitReceipt) => void
  readonly onNoticeFallback?: (receipt: BackgroundExitReceipt, delivered: boolean) => void
}

export function runAutoBackground(input: AutoBackgroundInput): Promise<BackgroundOutcome> {
  const waitMs = input.waitMs ?? 5_000
  const maxTail = input.maxTailBytes ?? 4_000
  const jobId = randomUUID().slice(0, 12)
  const startedAt = Date.now()
  const jobsDir = join(input.workspaceRoot, '.anchor', 'jobs')
  mkdirSync(jobsDir, { mode: 0o700, recursive: true })
  const logPath = join(jobsDir, `${jobId}.log`)

  const shell = process.env.SHELL || '/bin/sh'
  const child = spawn(shell, ['-lc', input.command], {
    cwd: input.cwd,
    env: process.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let tail = ''
  let backgrounded = false
  let logStream: ReturnType<typeof createWriteStream> | undefined
  const append = (chunk: Buffer) => {
    const text = chunk.toString('utf8')
    tail = (tail + text).slice(-maxTail)
    logStream?.write(chunk)
  }
  child.stdout?.on('data', append)
  child.stderr?.on('data', append)

  return new Promise<BackgroundOutcome>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      backgrounded = true
      logStream = createWriteStream(logPath, { mode: 0o600, flags: 'a' })
      if (tail) logStream.write(tail)
      child.unref()
      resolve({ status: 'backgrounded', jobId, pid: child.pid, logPath })
    }, waitMs)
    timer.unref()

    child.once('error', error => {
      clearTimeout(timer)
      logStream?.end()
      if (!settled) { settled = true; reject(error) }
    })

    child.once('close', (exitCode, signal) => {
      clearTimeout(timer)
      const durationMs = Date.now() - startedAt
      if (!settled) {
        settled = true
        resolve({ status: 'completed', exitCode, signal, output: tail, durationMs })
        return
      }
      logStream?.end()
      if (!backgrounded) return
      const receipt: BackgroundExitReceipt = { jobId, command: input.command, exitCode, signal, logPath, tail, durationMs }
      let handledOnline = false
      if (input.isActive()) {
        try {
          input.onActiveExit(receipt)
          handledOnline = true
        } catch { handledOnline = false }
      }
      if (!handledOnline) {
        const noticeId = `bg:${jobId}`
        const summary = `Background command exited (${exitCode ?? signal ?? 'unknown'}): ${input.command.slice(0, 120)}`
        void call({ socketPath: input.socketPath }, {
          workspace: input.workspaceRoot,
          opId: `notice-${jobId}`,
          command: {
            verb: 'notice.emit',
            notice: {
              noticeId,
              workspace: input.workspaceId,
              kind: 'background-exit',
              summary,
              evidence: logPath,
            },
          },
        }).then(
          res => input.onNoticeFallback?.(receipt, res.state === 'committed'),
          () => input.onNoticeFallback?.(receipt, false),
        )
      }
    })
  })
}
