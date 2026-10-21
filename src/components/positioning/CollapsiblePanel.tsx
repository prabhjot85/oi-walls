import { useState, type ReactNode } from 'react'

interface Props {
  title: string
  storageKey: string
  children: ReactNode
}

export function CollapsiblePanel({ title, storageKey, children }: Props) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(`hedgewall:panel:${storageKey}`) === 'collapsed')

  function toggle() {
    setCollapsed((current) => {
      const next = !current
      localStorage.setItem(`hedgewall:panel:${storageKey}`, next ? 'collapsed' : 'expanded')
      return next
    })
  }

  return (
    <div className={`collapsible-panel${collapsed ? ' is-collapsed' : ''}`}>
      <button
        className="panel-collapse-button"
        type="button"
        onClick={toggle}
        aria-expanded={!collapsed}
        aria-label={`${collapsed ? 'Expand' : 'Minimize'} ${title}`}
        title={`${collapsed ? 'Expand' : 'Minimize'} ${title}`}
      >{collapsed ? '＋' : '−'}</button>
      {collapsed
        ? <div className="collapsed-panel-title" onClick={toggle}>{title}</div>
        : children}
    </div>
  )
}
