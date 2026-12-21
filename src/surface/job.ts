// Local process, not a daemon endpoint. The shell has no Anchor credential and cannot ACK its own receipt.
import { spawn } from 'node:child_process'
import { closeSync, fstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs'
import { call } from '../client/wire.js'
import type { BackgroundExitReceipt, Job } from './background.js'

function send(message: object) {
  if (process.connected) process.send?.(message, () => {})
}
function tail(file: string, max: number) {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const bytes = Buffer.alloc(Math.min(size, max))
    return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, size - bytes.length)).toString()
  } finally { closeSync(fd) }
}
async function run(job: Job) {
  const { command, jobId, logPath, cwd, workspaceRoot, socketPath, workspaceId } = job
  const started = Date.now()
  const fd = openSync(logPath, 'wx', 0o600)
  const shell = spawn('/bin/bash', ['-c', command], { cwd, detached: true, stdio: ['ignore', fd, fd] })
  closeSync(fd)
  let background = false
  const timer = setTimeout(() => { background = true; send({ status: 'backgrounded', pid: shell.pid }) }, job.waitMs ?? 5000)
  const stop = (op: unknown) => {
    if (op === 'stop' && shell.pid && shell.exitCode === null && !shell.signalCode) {
      try { process.kill(-shell.pid, 'SIGTERM') } catch { /* already gone */ }
    }
  }
  process.on('message', stop)
  const receipt = await new Promise<BackgroundExitReceipt>((resolve, reject) => {
    shell.once('error', reject)
    shell.once('close', (exitCode, signal) => resolve({ command, jobId, logPath, exitCode, signal,
      durationMs: Date.now() - started, tail: tail(logPath, job.maxTailBytes ?? 4000) }))
  }).finally(() => { clearTimeout(timer); process.off('message', stop) })
  const handled = process.connected && await new Promise<boolean>(resolve => {
    const finish = (msg?: unknown) => {
      clearTimeout(deadline)
      process.off('disconnect', finish)
      process.off('message', finish)
      resolve(msg === 'handled')
    }
    const deadline = setTimeout(finish, 2500)
    process.once('disconnect', finish)
    process.once('message', finish)
    send({ status: background ? 'exit' : 'completed', receipt })
  })
  if (handled) {
    if (!background) unlinkSync(logPath)
    return
  }
  const notice = { noticeId: `bg:${jobId}`, workspace: workspaceId, kind: 'background-exit',
    summary: `Background job ${jobId} exited (${receipt.exitCode ?? receipt.signal ?? 'unknown'})`, evidence: logPath }
  const request = { workspace: workspaceRoot, opId: `notice-${jobId}`, command: { verb: 'notice.emit', notice } }
  const reply = await call({ socketPath }, request)
  if (reply.state !== 'committed') writeFileSync(`${logPath}.notice.json`, JSON.stringify(request), { flag: 'wx', mode: 0o600 })
  send({ status: 'notice', receipt, delivered: reply.state === 'committed' })
}
process.once('message', (job: Job) => {
  void run(job).catch(error => send({ status: 'error', error: String(error) }))
    .finally(() => { if (process.connected) process.disconnect?.() })
})
