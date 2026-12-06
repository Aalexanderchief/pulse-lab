import react from '@vitejs/plugin-react'
import { execFile } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { defineConfig, loadEnv, type Plugin } from 'vite'

/**
 * Serves the functions in /api during `npm run dev`, so the team needs no Vercel login to work.
 * On Vercel the same files are deployed as functions and this plugin is not involved.
 */
function localApi(): Plugin {
  const routes = ['challenge', 'verify', 'siteverify']
  return {
    name: 'local-api',
    configureServer(server) {
      Object.assign(process.env, loadEnv('development', process.cwd(), ''))
      server.middlewares.use(async (req, res, next) => {
        const name = req.url?.match(/^\/api\/([a-z]+)/)?.[1]
        if (!name || !routes.includes(name)) return next()
        try {
          const mod = await server.ssrLoadModule(`/api/${name}.ts`)
          const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req)
          const response: Response = await mod.default.fetch(
            new Request(`http://localhost${req.url}`, {
              method: req.method,
              headers: { 'content-type': 'application/json' },
              body,
            }),
          )
          res.statusCode = response.status
          response.headers.forEach((value, key) => res.setHeader(key, value))
          res.end(await response.text())
        } catch (error) {
          res.statusCode = 500
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        }
      })
    },
  }
}

/**
 * Links an Android phone plugged in by USB, so nobody has to run adb by hand: while the dev server runs,
 * it forwards this laptop's port 8765 to the Pulse app on any phone adb sees (again after a replug), and
 * tells the page at /__android whether a phone is there. Without adb it does nothing.
 */
function androidLink(): Plugin {
  const PORT = 'tcp:8765'
  const adb = (args: string[]) =>
    new Promise<string | null>((resolve) => execFile('adb', args, { timeout: 4_000, windowsHide: true }, (error, out) => resolve(error ? null : out)))
  let state = { adb: false, phone: false, forwarded: false }
  let busy = false
  const check = async () => {
    if (busy) return
    busy = true
    try {
      const devices = await adb(['devices'])
      if (devices === null) return void (state = { adb: false, phone: false, forwarded: false })
      const phone = devices.split('\n').some((line) => /\tdevice\s*$/.test(line))
      let forwarded = false
      if (phone) {
        forwarded = (await adb(['forward', '--list']))?.includes(`${PORT} ${PORT}`) ?? false
        if (!forwarded) forwarded = (await adb(['forward', PORT, PORT])) !== null
      }
      state = { adb: true, phone, forwarded }
    } finally {
      busy = false
    }
  }
  return {
    name: 'android-link',
    configureServer(server) {
      if (process.env.VITEST) return // the test runner starts servers of its own
      void check()
      const timer = setInterval(() => void check(), 2_000)
      server.httpServer?.on('close', () => clearInterval(timer))
      server.middlewares.use('/__android', (_req, res) => {
        res.setHeader('content-type', 'application/json')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(state))
      })
    },
  }
}

/**
 * Tells the page at /__serial which USB serial ports this computer has right now (COM5, /dev/ttyUSB0),
 * so the Strong screen can say that a board is plugged in before the browser was ever allowed to
 * open it. It only lists names: the page itself opens the port. Bluetooth's serial ports are left out.
 */
function serialPorts(): Plugin {
  const list = async (): Promise<string[]> => {
    if (process.platform === 'win32') {
      // Every serial port present now is a value under this key, as "\Device\Silabser0    REG_SZ    COM5".
      const out = await new Promise<string>((resolve) =>
        execFile('reg', ['query', 'HKLM\\HARDWARE\\DEVICEMAP\\SERIALCOMM'], { timeout: 4_000, windowsHide: true }, (error, text) => resolve(error ? '' : text)),
      )
      return out
        .split('\n')
        .map((line) => line.match(/^\s*(\S+)\s+REG_SZ\s+(COM\d+)\s*$/))
        .filter((m): m is RegExpMatchArray => !!m && !/bth/i.test(m[1]))
        .map((m) => m[2])
    }
    const names = await readdir('/dev').catch(() => [] as string[])
    return names.filter((n) => /^(ttyUSB|ttyACM|cu\.usb|cu\.SLAB|cu\.wch)/.test(n)).map((n) => `/dev/${n}`)
  }
  let ports: string[] = []
  let busy = false
  const check = async () => {
    if (busy) return
    busy = true
    try {
      ports = await list()
    } finally {
      busy = false
    }
  }
  return {
    name: 'serial-ports',
    configureServer(server) {
      if (process.env.VITEST) return
      void check()
      const timer = setInterval(() => void check(), 2_000)
      server.httpServer?.on('close', () => clearInterval(timer))
      server.middlewares.use('/__serial', (_req, res) => {
        res.setHeader('content-type', 'application/json')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({ ports }))
      })
    },
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => (data += chunk))
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), localApi(), androidLink(), serialPorts()],
  server: { host: true },
})
