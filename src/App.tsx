import { PositioningTab } from './components/positioning/PositioningTab'
import { IronFlyTab } from './components/ironfly/IronFlyTab'
import './index.css'
import { useState } from 'react'

export default function App() {
  const [page, setPage] = useState<'positioning' | 'ironfly'>('positioning')
  return (
    <>
      <nav className="app-page-nav" aria-label="Dashboard pages">
        <button className={page === 'positioning' ? 'active' : ''} onClick={() => setPage('positioning')}>Positioning</button>
        <button className={page === 'ironfly' ? 'active' : ''} onClick={() => setPage('ironfly')}>Iron Fly</button>
      </nav>
      <div className="positioning-tab" style={{ display: page === 'positioning' ? 'block' : 'none' }}><PositioningTab /></div>
      <div style={{ display: page === 'ironfly' ? 'block' : 'none' }}><IronFlyTab /></div>
    </>
  )
}
