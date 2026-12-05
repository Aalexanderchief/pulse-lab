// Copies the face tracker's WebAssembly files into public/, so the app serves them itself
// and works with no internet at the venue. Runs before `dev` and `build`.
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const from = join(root, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm')
const to = join(root, 'public', 'mediapipe', 'wasm')

if (!existsSync(from)) {
  console.error('copy-assets: run `npm install` first (the face tracker package is missing).')
  process.exit(1)
}
mkdirSync(to, { recursive: true })
cpSync(from, to, { recursive: true })
console.log('copy-assets: face tracker files are in public/mediapipe/wasm')
