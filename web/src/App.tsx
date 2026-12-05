import { HashRouter, Route, Routes } from 'react-router-dom'
import { Bank } from './screens/Bank'
import { Landing } from './screens/Landing'
import { Phone } from './screens/Phone'
import { Verify } from './screens/Verify'

// Addresses live after the # so the site is plain static files with no server routing rules.
export default function App() {
  return (
    <HashRouter>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/verify" element={<Verify />} />
        <Route path="/phone" element={<Phone />} />
        <Route path="/bank" element={<Bank />} />
      </Routes>
    </HashRouter>
  )
}
