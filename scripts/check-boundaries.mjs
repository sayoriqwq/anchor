import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOT = process.cwd()
const BUILT = process.argv.includes('--built')

// 5-layer unidirectional DAG enforcing Seam 1 (hosts/* -> wire only) & pure core.
const ALLOWED = {
  wire: new Set(['wire']),
  core: new Set(['wire', 'core']),
  storage: new Set(['wire', 'core', 'storage']),
  wake: new Set(['wire', 'core', 'wake']),
  daemon: new Set([
    'wire',
    'core',
    'storage',
    'wake',
    'daemon',
  ]),
  hosts: new Set(['wire', 'hosts']),
}

const FORBIDDEN_HOST_MODULES = new Set([
  'node:sqlite',
  '@effect/sql-sqlite-node',
  'effect/sql',
])

const STATIC_IMPORT_RE = /\b(?:from|import)\s+['"]([^'"]+)['"]/g
const DYNAMIC_IMPORT_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g

function walk(dir, ext) {
  if (!fs.existsSync(dir))
    return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory())
      out.push(...walk(full, ext))
    else if (entry.name.endsWith(ext))
      out.push(full)
  }
  return out
}

function layerOf(relFromSrc) {
  const top = relFromSrc.split(path.sep)[0]
  return top in ALLOWED
    ? top
    : null
}

function resolveImportLayer(fromFile, spec) {
  if (spec.startsWith('@/'))
    return layerOf(spec.slice(2).split('/').join(path.sep))
  if (spec.startsWith('.')) {
    const resolved = path.resolve(path.dirname(fromFile), spec)
    const rel = path.relative(path.join(ROOT, 'src'), resolved)
    if (!rel.startsWith('..'))
      return layerOf(rel)
  }
  return null
}

const errors = []

if (!BUILT) {
  const srcRoot = path.join(ROOT, 'src')
  for (const file of walk(srcRoot, '.ts')) {
    const rel = path.relative(srcRoot, file)
    const fromLayer = layerOf(rel)
    if (!fromLayer) {
      errors.push(`src/${rel}: unknown top-level layer (allowed: ${Object.keys(ALLOWED).join(', ')})`)
      continue
    }
    const content = fs.readFileSync(file, 'utf8')
    const specs = [
      ...[
        ...content.matchAll(STATIC_IMPORT_RE),
      ].map(m => m[1]),
      ...[
        ...content.matchAll(DYNAMIC_IMPORT_RE),
      ].map(m => m[1]),
    ]
    for (const spec of specs) {
      if (!spec)
        continue
      if (fromLayer === 'hosts' && FORBIDDEN_HOST_MODULES.has(spec))
        errors.push(`src/${rel}: hosts/* must not import storage module "${spec}" (Seam 1 violation)`)
      const targetLayer = resolveImportLayer(file, spec)
      if (targetLayer && !ALLOWED[fromLayer].has(targetLayer))
        errors.push(`src/${rel}: forbidden dependency ${fromLayer} -> ${targetLayer} via "${spec}"`)
    }
  }
}
else {
  // Built Seam 1 check: client bundles (cli & pi) must never pull node:sqlite or @effect/sql-sqlite-node.
  const distEntry = path.join(ROOT, 'dist', 'entry')
  const targets = [
    'cli.js',
    path.join('pi', 'index.js'),
  ]
  for (const target of targets) {
    const full = path.join(distEntry, target)
    if (!fs.existsSync(full)) {
      errors.push(`dist/entry/${target}: missing built bundle`)
      continue
    }
    const bundle = fs.readFileSync(full, 'utf8')
    for (const forbidden of FORBIDDEN_HOST_MODULES) {
      if (bundle.includes(`"${forbidden}"`) || bundle.includes(`'${forbidden}'`))
        errors.push(`dist/entry/${target}: built client bundle references forbidden "${forbidden}"`)
    }
  }
}

if (errors.length > 0) {
  for (const line of errors)
    process.stderr.write(`boundary-error: ${line}\n`)
  process.exit(1)
}

process.stdout.write(`boundaries ok (${BUILT ? 'dist' : 'src'})\n`)
