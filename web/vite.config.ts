import react from '@vitejs/plugin-react'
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
  plugins: [react(), localApi()],
  server: { host: true },
})
