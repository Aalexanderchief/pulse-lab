// Context hashing: a site binds a check to what is being approved by sending the SHA-256 of it as `ctx`.

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function shortHash(hex: string, len = 12): string {
  if (!hex) return 'none'
  return hex.length <= len ? hex : `${hex.slice(0, len)}…`
}
