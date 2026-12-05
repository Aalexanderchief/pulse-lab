// Deterministic SHA-256 context hashing for PSD2-style transaction binding (zero-DB).

export const MERIDIAN_SITE_KEY = 'meridian-bank'
export const MERIDIAN_WIRE_RAW = 'meridian-bank|wire|EUR250000|Hartwell'
export const MERIDIAN_WIRE_SUMMARY = 'EUR 250,000.00 → Hartwell Property Holdings'

export const COFFEE_RAW = 'meridian-bank|card|EUR5|Cafe'
export const COFFEE_SUMMARY = 'EUR 5.00 → Corner Espresso Bar'

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function shortHash(hex: string, len = 12): string {
  if (!hex) return 'none'
  return hex.length <= len ? hex : `${hex.slice(0, len)}…`
}
