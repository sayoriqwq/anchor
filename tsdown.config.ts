import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    'entry/cli': 'src/hosts/cli/index.ts',
    'entry/daemon': 'src/daemon/main.ts',
    'entry/openapi': 'src/wire/openapi.ts',
    'entry/pi/index': 'src/hosts/pi/index.ts',
    'entry/antigravity-bridge': 'src/hosts/antigravity-bridge/main.ts',
  },
  format: 'esm',
  fixedExtension: false,
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  dts: false,
  deps: {
    neverBundle: [
      /^@earendil-works\//,
      'typebox',
    ],
  },
  outputOptions: {
    chunkFileNames: 'entry/[name]-[hash].js',
  },
})
