import { json, newChallenge, preflight, readJson } from '../server/core.js'

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return preflight()
    try {
      if (request.method === 'POST') {
        const body = await readJson(request)
        return json(newChallenge({ siteKey: body?.siteKey, ctx: body?.ctx }))
      }
      if (request.method === 'GET') {
        const url = new URL(request.url)
        return json(
          newChallenge({
            siteKey: url.searchParams.get('siteKey') ?? undefined,
            ctx: url.searchParams.get('ctx') ?? undefined,
          }),
        )
      }
      return json({ ok: false, error: 'method-not-allowed' }, 405)
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : 'bad-request' }, 400)
    }
  },
}
