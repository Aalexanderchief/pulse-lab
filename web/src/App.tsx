import { useEffect } from 'react'
import { HashRouter, Route, Routes, useLocation } from 'react-router-dom'
import { Intro } from './components/Intro'
import { Landing } from './screens/Landing'
import { Phone } from './screens/Phone'
import { PupilLab } from './screens/PupilLab'
import { Verify } from './screens/Verify'

// Addresses live after the # so the site is plain static files with no server routing rules.
export default function App() {
  return (
    <HashRouter>
      {/* #/verify?outro shows the ending on its own. */}
      {!window.location.hash.includes('outro') && <Intro />}
      <TopOnNavigate />
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/verify" element={<Verify />} />
        <Route path="/phone" element={<Phone />} />
        <Route path="/pupil" element={<PupilLab />} />
        <Route path="*" element={<Landing />} />
      </Routes>
    </HashRouter>
  )
}

/** Each screen opens at its top, not where the last one was scrolled to. */
function TopOnNavigate() {
  const { pathname } = useLocation()
  useEffect(() => {
    // A block, not an arrow expression: newer browsers return a Promise from scrollTo,
    // and React would take it for a clean-up function.
    window.scrollTo(0, 0)
  }, [pathname])
  return null
}
