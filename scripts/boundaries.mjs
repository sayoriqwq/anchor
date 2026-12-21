import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import ts from '@typescript/typescript6'

// All modules, not just the reachable barrel, obey the same cut. Node builtins are opt-in per layer.
const matrix = {
  wire: ['wire'], core: ['wire', 'core'], storage: ['wire', 'core', 'storage'],
  client: ['wire', 'client'], daemon: ['daemon', 'core', 'storage', 'wire'],
  surface: ['surface', 'client', 'wire'],
  pi: ['pi', 'wire'], managed: ['managed', 'wire'],
}
const builtins = {
  wire: [], core: [], storage: ['sqlite', 'fs', 'path'],
  client: ['http', 'path', 'fs', 'os', 'crypto', 'util', 'timers/promises', 'url'],
  daemon: ['fs', 'os', 'http', 'crypto', 'net', 'path'],
  surface: ['fs', 'os', 'path', 'crypto', 'child_process', 'timers/promises', 'util', 'url'],
  pi: ['crypto', 'path', 'fs', 'os'], managed: ['crypto', 'path', 'fs', 'os'],
}
const effectByLayer = {
  wire: ['effect/Schema', 'effect/Data'],
  core: ['effect/Schema', 'effect/Data'],
  storage: ['effect/Schema', 'effect/Data'],
  client: ['effect/Effect', 'effect/Schema', 'effect/Data', 'effect/Scope', 'effect/Fiber', 'effect/FiberHandle',
    'effect/Schedule', 'effect/Exit', 'effect/Option', 'effect/encoding/Sse'],
  daemon: ['effect/Effect', 'effect/Schema', 'effect/Data', 'effect/Scope', 'effect/Semaphore', 'effect/RcMap',
    'effect/Fiber', 'effect/FiberHandle', 'effect/FiberMap', 'effect/PubSub', 'effect/Schedule', 'effect/Stream',
    'effect/Exit', 'effect/Option', 'effect/encoding/Sse'],
  surface: ['effect/Effect', 'effect/Schema', 'effect/Data', 'effect/Scope', 'effect/Option'],
  pi: ['effect/Effect', 'effect/Schema', 'effect/Data', 'effect/Scope', 'effect/Fiber', 'effect/FiberHandle',
    'effect/Schedule', 'effect/Exit', 'effect/Option', 'effect/Deferred'],
  managed: ['effect/Effect', 'effect/Schema', 'effect/Data', 'effect/Scope', 'effect/Option'],
}
function inspect(root, file, source) {
  const layer = file.split(sep)[0]
  const fail = detail => { throw new Error(`forbidden: ${file} → ${detail}`) }
  if (!Object.hasOwn(matrix, layer)) fail('unclassified module')
  function edge(target, typeOnly = false) {
    if (effectByLayer[layer].includes(target)) return
    if (target === '@earendil-works/pi-coding-agent' && typeOnly && ['pi', 'managed', 'surface'].includes(layer)) return
    if (target === 'node:child_process' && /^client\/start\.(ts|js)$/.test(file)) return
    if (target.startsWith('node:') && builtins[layer].includes(target.slice(5))) return
    if (!target.startsWith('.') || !target.endsWith('.js')) fail(target)
    const path = relative(resolve(root), resolve(root, dirname(file), target))
    if (['pi', 'managed'].includes(layer) && /^client\/(wire|tools|message|view)\.js$/.test(path)) return
    if (layer === 'pi' && /^surface\/(config|herdr|overlay|branch|discussion|background)\.js$/.test(path)) return
    if (/^client\/cli\.(ts|js)$/.test(file) && path.startsWith('surface/')) return
    if (layer === 'managed' && path === 'core/transport.js' && typeOnly) return
    if (layer === 'client' && (path === 'client/cli.js' || (path === 'client/start.js' && !/^client\/cli\./.test(file)))) fail(target)
    if (/^daemon\/main\.(ts|js)$/.test(file) && path === 'managed/drivers.js') return
    if (/^managed\/(drivers|interactive)\.(ts|js)$/.test(file) && /^surface\/(herdr|config)\.js$/.test(path)) return
    if (!matrix[layer].includes(path.split(sep)[0])) fail(target)
  }
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
      edge(node.moduleSpecifier.text, ts.isImportDeclaration(node) && node.importClause?.isTypeOnly)
    if (node.kind === ts.SyntaxKind.ImportKeyword && /^(managed\/pi|surface\/branch)\.(ts|js)$/.test(file) &&
        ts.isCallExpression(node.parent) && node.parent.arguments.length === 1 &&
        ts.isStringLiteral(node.parent.arguments[0]) && node.parent.arguments[0].text === '@earendil-works/pi-coding-agent') return
    if (ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node) || node.kind === ts.SyntaxKind.ImportKeyword) fail('dynamic module')
    if (ts.isIdentifier(node) && ['require', 'eval', 'Function', 'getBuiltinModule', 'dlopen'].includes(node.text)) fail(node.text)
    if (ts.isIdentifier(node) && ['core', 'wire'].includes(layer) && ['process', 'fetch', 'globalThis'].includes(node.text)) fail(node.text)
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'binding') fail('process.binding')
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) &&
      ['binding', 'getBuiltinModule', 'dlopen', 'require'].includes(node.argumentExpression.text)) fail('indirect module')
    ts.forEachChild(node, visit)
  }
  visit(tree)
}
for (const [file, source] of [
  ['client/side.ts', `export * from '../storage/sqlite.js'`], ['client/x.ts', `import 'node:sqlite'`],
  ['client/x.ts', `import './barrel.js'; export * from '../core/model.js'`], ['wire/barrel.ts', `import '../daemon/http.js'`],
  ['core/rule.ts', `const x = import('node:fs')`], ['daemon/x.ts', `import 'node:child_process'`],
  ['client/x.ts', `process.getBuiltinModule('node:sqlite')`], ['client/x.ts', `require('node:sqlite')`],
  ['pi/x.ts', `import '../client/start.js'`], ['pi/x.ts', `export * from '../storage/sqlite.js'`],
  ['pi/x.ts', `import '../managed/pi.js'`], ['managed/x.ts', `import '../core/protocol.js'`],
  ['managed/pi.ts', `import('node:child_process')`], ['managed/x.ts', `import 'node:sqlite'`],
  ['core/model.ts', `export * from '../managed/pi.js'`], ['daemon/x.ts', `import '../managed/pi.js'`],
  ['managed/x.ts', `export * from '../core/transport.js'`], ['client/tools.ts', `import './start.js'`],
  ['client/barrel.ts', `export * from './cli.js'`], ['client/barrel.ts', `export * from './start.js'`],
  ['pi/x.ts', `import '@earendil-works/pi-coding-agent'`],
  ['surface/x.ts', `import '../storage/sqlite.js'`], ['surface/x.ts', `import '../core/protocol.js'`],
  ['surface/x.ts', `import '../daemon/workspaces.js'`], ['daemon/x.ts', `import '../surface/herdr.js'`],
  ['core/x.ts', `import '../surface/config.js'`],
]) assert.throws(() => inspect('src', file, source), /forbidden/)
const manifest = JSON.parse(readFileSync('package.json'))
assert.deepEqual(manifest.bin, { anchor: 'bin/anchor' })
assert.deepEqual(manifest.pi, { extensions: ['./dist/pi/index.js'] })
assert.equal(readFileSync('bin/anchor', 'utf8').trim(), "#!/usr/bin/env node\nimport '../dist/client/cli.js'")
const root = process.argv.includes('--built') ? 'dist' : 'src'
for (const file of readdirSync(root, { recursive: true })) {
  if (/\.[cm]?[jt]sx?$/.test(file)) inspect(root, file, readFileSync(`${root}/${file}`, 'utf8'))
}
console.log(`${root}: dependency boundaries + forbidden probes passed`)
