// Protocol 22 substitute. Never executes the requested agent or calls an installed terminal.
import assert from 'node:assert/strict'
import { createHerdrSurface } from '../dist/surface/herdr.js'
export function terminal() {
  const calls = [], panes = [], agents = [], workspaces = [], tabs = []
  const port = { calls, panes, agents, tabs, workspaces, prompts: [] }
  port.surface = createHerdrSurface({ terminal: 'herdr' }, async args => {
    calls.push(args)
    const [noun, action, name] = args
    const arg = flag => args[args.indexOf(flag) + 1]
    const reply = result => ({ stdout: JSON.stringify({ result }), stderr: '' })
    if (noun === 'api') return reply({ snapshot: { panes, agents, workspaces } })
    if (noun === 'status') return { stdout: JSON.stringify({ running: true, socket: '/tmp/herdr.sock' }) }
    if (action === 'create') {
      assert.ok(args.includes('--no-focus') && !args.includes('--focus'))
      const i = tabs.length + 1
      const workspace = noun === 'workspace' ? { workspace_id: `w${i}`, label: arg('--label') }
        : workspaces.find(w => w.workspace_id === arg('--workspace'))
      if (noun === 'workspace') workspaces.push(workspace)
      const pane = { tab_id: `t${i}`, pane_id: `p${i}`, terminal_id: `tty${i}`, workspace_id: workspace.workspace_id }
      const env = Object.fromEntries(args.flatMap((v,j) => v === '--env' ? [args[j+1].split(/=(.*)/s)] : []))
      panes.push(pane); tabs.push({ pane, env })
      return reply({ workspace, tab: pane, root_pane: pane })
    }
    if (noun === 'agent' && action === 'start') {
      // Herdr 0.9.5 --skill: names have a 32-byte ASCII grammar, unique among live agents.
      assert.match(name, /^[a-z][a-z0-9_-]{0,31}$/)
      assert.ok(!agents.some(a => a.name === name), 'duplicate live name')
      if (port.failStart) throw Error('start failed')
      const host = arg('--kind')
      const t = tabs.find(t => t.pane.pane_id === arg('--pane'))
      t.argv = args.slice(args.indexOf('--') + 1)
      t.pane.agent = host
      agents.push({ ...t.pane, name, agent_status: 'idle', interactive_ready: true })
      if (port.startBlocked) {
        Object.assign(agents.at(-1), { agent_status: 'blocked', interactive_ready: false })
        throw Error('agent_not_ready') // Herdr keeps the name available to the human
      }
      await port.onReady?.(t, host)
      return reply({ type: 'agent_started', agent: agents.at(-1), argv: port.wrongArgv ? [host, 'other'] : [host, ...t.argv] })
    } else if (noun === 'agent' && action === 'prompt') {
      assert.ok(agents.some(a => a.name === name && a.agent_status === 'idle'))
      if (port.blockPrompt) {
        agents.find(a => a.name === name).agent_status = 'blocked'
        const stderr = JSON.stringify({ id: 'req-1', error: { code: 'agent_blocked', message: 'dialog' } })
        throw Object.assign(new Error(stderr), { code: 1, stdout: '', stderr, killed: false, signal: null })
      }
      if (port.onPrompt) return port.onPrompt()
      if (port.failPrompt) throw Error('uncertain prompt')
      port.prompts.push(args[3])
      return reply({ type: 'agent_prompted', agent: agents.find(a => a.name === name) })
    } else if (noun === 'pane' && action === 'report-metadata') {
      if (port.failMetadata) throw Object.assign(new Error('metadata failed'), { code: 1, stdout: '', stderr: '' })
      const a = agents.find(a => a.pane_id === name)
      if (a) a.display_agent = args.includes('--display-agent') ? arg('--display-agent') : null
      return { stdout: '', stderr: '' } // Herdr 0.9.5: both setting and clearing are silent.
    } else if (action === 'close') {
      if (port.failClose) throw Error('release failed')
      for (const list of [panes, agents]) {
        const i = list.findIndex(a => a.tab_id === name)
        if (i !== -1) list.splice(i, 1)
      }
    } else assert.ok(['show','focus','rename'].includes(action), `Unexpected command: ${args}`)
    return reply({ type: 'ok' })
  })
  return port
}
