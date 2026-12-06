/** How a picture drawn with `object-fit: cover` sits in its box: screen = picture * scale + offset. */
export interface CoverFit {
  scale: number
  dx: number
  dy: number
}

/**
 * The picture is scaled until it fills the box in both directions and centred; what sticks out is
 * cut off. Null while either has no size yet.
 */
export function coverFit(pictureW: number, pictureH: number, boxW: number, boxH: number): CoverFit | null {
  if (!(pictureW > 0 && pictureH > 0 && boxW > 0 && boxH > 0)) return null
  const scale = Math.max(boxW / pictureW, boxH / pictureH)
  return { scale, dx: (boxW - pictureW * scale) / 2, dy: (boxH - pictureH * scale) / 2 }
}
