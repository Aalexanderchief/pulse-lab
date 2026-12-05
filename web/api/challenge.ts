import { json, newChallenge, preflight, readJson } from '../server/core.js'

// GET /api/challenge?siteKey=...&ctx=..., or POST {siteKey, ctx}. Both are optional.
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return preflight()
    try {
      if (request.method === 'POST') {
        const body = await readJson(request)
        return json(newChallenge({ siteKey: body?.siteKey, ctx: body?.ctx }))
      }
      if (request.method === 'GET') {
        const query = new URL(request.url).searchParams
        return json(newChallenge({ siteKey: query.get('siteKey'), ctx: query.get('ctx') }))
      }
      return json({ ok: false, error: 'method-not-allowed' }, 405)
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : 'bad-request' }, 400)
    }
  },
}
