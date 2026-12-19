import { build } from 'esbuild'

await build({
  entryPoints: ['editor/main.ts'],
  outfile: 'editor/main.js',
  bundle: true,
  format: 'iife',
  target: 'es2022',
  sourcemap: false,
  minify: true
})
