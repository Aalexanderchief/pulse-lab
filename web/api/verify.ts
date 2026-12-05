import { json, readJson, verify } from '../server/core.js'

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ ok: false, error: 'post-only' }, 405)
    const result = verify(await readJson(request))
    return json(result, result.ok ? 200 : 400)
  },
}
