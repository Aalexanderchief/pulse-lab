// A decorative heartbeat trace that scrolls forever. Not data: the live wave is <Wave />.
const BEAT = (x: number) =>
  `L${x} 45 L${x + 8} 40 L${x + 16} 45 L${x + 26} 45 L${x + 30} 52 L${x + 35} 8 L${x + 40} 78 L${x + 45} 45 L${x + 58} 45 L${x + 70} 36 L${x + 82} 45 L${x + 110} 45`

let path = 'M0 45'
for (let x = 0; x < 1200; x += 120) path += ` ${BEAT(x + 5)} L${x + 120} 45`

export function Heartline({ className = '' }: { className?: string }) {
  return (
    <div className={`heartline ${className}`} aria-hidden="true">
      <svg viewBox="0 0 1200 90" preserveAspectRatio="none">
        <path d={path} />
      </svg>
    </div>
  )
}
