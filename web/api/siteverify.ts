import { json, preflight, readJson, siteVerify } from '../server/core.js'

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return preflight()
    if (request.method !== 'POST') return json({ success: false, error: 'post-only' }, 405)
    const body = await readJson(request)
    const result = siteVerify({
      token: body?.token,
      expectedSiteKey: body?.expectedSiteKey,
      expectedCtx: body?.expectedCtx,
      siteSecret: body?.siteSecret,
    })
    return json(result)
  },
}
