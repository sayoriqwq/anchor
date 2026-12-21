// The local Pi client owns the command. A detached receipt process survives UI exit; the daemon sees only a Notice.
import { fork, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { assertPrivateDir } from '../client/wire.js'

export interface BackgroundExitReceipt {
  jobId: string; command: string; exitCode: number | null; signal: NodeJS.Signals | null
  logPath: string; tail: string; durationMs: number
}
export type BackgroundOutcome =
  | { status: 'completed'; exitCode: number | null; signal: NodeJS.Signals | null; output: string; durationMs: number }
  | { status: 'backgrounded'; jobId: string; pid: number; logPath: string }
export interface AutoBackgroundInput {
  command: string; cwd: string; workspaceRoot: string; workspaceId: string; socketPath: string
  waitMs?: number; maxTailBytes?: number
  isActive: () => boolean
  onActiveExit: (receipt: BackgroundExitReceipt) => void
  onNoticeFallback?: (receipt: BackgroundExitReceipt, delivered: boolean) => void
}
export type Job = Omit<AutoBackgroundInput, 'isActive' | 'onActiveExit' | 'onNoticeFallback'> & { jobId: string; logPath: string }
const jobs = new Map<string, { child: ChildProcess; root: string; pid: number; logPath: string }>()
export function activeJobs(root: string) {
  return [...jobs].filter(([, j]) => j.root === root).map(([jobId, { pid, logPath }]) => ({ jobId, pid, logPath }))
}
export function stopJob(root: string, id: string) {
  const job = jobs.get(id)
  if (!job || job.root !== root || !job.child.connected) return false
  job.child.send('stop', () => {})
  return true
}
export async function runAutoBackground(input: AutoBackgroundInput): Promise<BackgroundOutcome> {
  const jobId = randomUUID()
  const dir = assertPrivateDir(join(input.workspaceRoot, '.anchor', 'jobs'), 'UNSAFE_DIRECTORY', true)
  const logPath = join(dir, `${jobId}.log`)
  const { isActive, onActiveExit, onNoticeFallback, ...fields } = input
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(ANCHOR_|SY_|HERDR_)/.test(key)) delete env[key]
  const child = fork(new URL('./job.js', import.meta.url), [], { cwd: input.cwd, env, detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', () => { jobs.delete(jobId); reject(new Error(`Receipt process exited early: ${logPath}`)) })
    child.on('message', (msg: { status: string; receipt: BackgroundExitReceipt; pid: number; delivered: boolean; error: string }) => {
      if (msg.status === 'error') return reject(new Error(msg.error))
      if (msg.status === 'backgrounded') {
        jobs.set(jobId, { child, root: input.workspaceRoot, pid: msg.pid, logPath })
        child.unref()
        child.channel?.unref()
        resolve({ status: 'backgrounded', jobId, pid: msg.pid, logPath })
        return
      }
      jobs.delete(jobId)
      const receipt = msg.receipt
      if (msg.status === 'notice') { onNoticeFallback?.(receipt, msg.delivered); return }
      let handled = false
      try {
        if (msg.status === 'completed') {
          resolve({ status: 'completed', exitCode: receipt.exitCode, signal: receipt.signal, output: receipt.tail, durationMs: receipt.durationMs })
          handled = true
        } else if (isActive()) { onActiveExit(receipt); handled = true }
      } catch { /* A disposed UI must not suppress the independent fallback receipt. */ }
      finally { if (child.connected) child.send(handled ? 'handled' : 'notice', () => {}) }
    })
    child.send({ ...fields, jobId, logPath } satisfies Job, error => { if (error) reject(error) })
  })
}
