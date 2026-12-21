import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

// All modules, not just the reachable barrel, obey the same cut. Node builtins are opt-in per layer.
const matrix = {
  wire: ['wire'], core: ['wire', 'core'], storage: ['wire', 'core', 'storage'],
  client: ['wire', 'client'], daemon: ['daemon', 'core', 'storage', 'wire'],
}
const builtins = {
  wire: [], core: [], storage: ['sqlite', 'fs', 'path'],
  client: ['http', 'path', 'fs', 'crypto', 'util', 'timers/promises', 'url'],
  daemon: ['fs', 'http', 'crypto', 'net', 'path'],
}
function inspect(root, file, source) {
  const layer = file.split(sep)[0]
  const fail = detail => { throw new Error(`forbidden: ${file} → ${detail}`) }
  if (!Object.hasOwn(matrix, layer)) fail('unclassified module')
  function edge(target) {
    if (['effect/Effect', 'effect/Schema'].includes(target)) return
    if (target === 'node:child_process' && /^client\/start\.(ts|js)$/.test(file)) return
    if (target.startsWith('node:') && builtins[layer].includes(target.slice(5))) return
    if (!target.startsWith('.') || !target.endsWith('.js')) fail(target)
    const path = relative(resolve(root), resolve(root, dirname(file), target))
    if (!matrix[layer].includes(path.split(sep)[0])) fail(target)
  }
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) edge(node.moduleSpecifier.text)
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
]) assert.throws(() => inspect('src', file, source), /forbidden/)
assert.deepEqual(JSON.parse(readFileSync('package.json')).bin, { anchor: 'bin/anchor' })
assert.equal(readFileSync('bin/anchor', 'utf8').trim(), "#!/usr/bin/env node\nimport '../dist/client/cli.js'")
const root = process.argv.includes('--built') ? 'dist' : 'src'
for (const file of readdirSync(root, { recursive: true })) {
  if (/\.[cm]?[jt]sx?$/.test(file)) inspect(root, file, readFileSync(`${root}/${file}`, 'utf8'))
}
console.log(`${root}: dependency boundaries + forbidden probes passed`)
