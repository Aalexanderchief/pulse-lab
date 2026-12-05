import { useEffect } from 'react'
import { HashRouter, Route, Routes, useLocation } from 'react-router-dom'
import { Bank } from './screens/Bank'
import { Landing } from './screens/Landing'
import { Phone } from './screens/Phone'
import { Verify } from './screens/Verify'

/** A new screen starts at its top, not wherever the last one was scrolled to. */
function ScrollToTop() {
  const { pathname } = useLocation()
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [pathname])
  return null
}

// Addresses live after the # so the site is plain static files with no server routing rules.
export default function App() {
  return (
    <HashRouter>
      <ScrollToTop />
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/verify" element={<Verify />} />
        <Route path="/phone" element={<Phone />} />
        <Route path="/bank" element={<Bank />} />
        <Route path="*" element={<Landing />} />
      </Routes>
    </HashRouter>
  )
}
