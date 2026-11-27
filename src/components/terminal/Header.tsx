/**
 * Header Component — Solid Glassmorphism top bar with Hiroto v1 branding & status indicator
 */

import { memo, useState, useEffect } from 'react'
import { Moon, Sun } from 'lucide-react'

interface HeaderProps {
  isLiveFeed: boolean
  isResolving: boolean
  soundEnabled?: boolean
  deferredPwaPrompt?: Event | null
  onToggleSound?: () => void
  onSync?: () => void
  onLogout?: () => void
  onInstallPwa?: () => void
}

export const Header = memo(function Header({
  isLiveFeed,
  isResolving,
}: HeaderProps) {
  const isGreen = !isResolving && isLiveFeed
  const statusLabel = isGreen ? 'LIVE' : 'SYNCING'

  const [isWhiteTheme, setIsWhiteTheme] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('hiroto_theme') === 'white'
    }
    return false
  })

  useEffect(() => {
    const themeMeta = document.querySelector('meta[name="theme-color"]')
    if (isWhiteTheme) {
      document.documentElement.classList.add('theme-white')
      document.documentElement.setAttribute('data-theme', 'white')
      document.body.classList.add('theme-white')
      localStorage.setItem('hiroto_theme', 'white')
      if (themeMeta) themeMeta.setAttribute('content', '#eaf0f8')
    } else {
      document.documentElement.classList.remove('theme-white')
      document.documentElement.setAttribute('data-theme', 'dark')
      document.body.classList.remove('theme-white')
      localStorage.setItem('hiroto_theme', 'dark')
      if (themeMeta) themeMeta.setAttribute('content', '#060911')
    }
  }, [isWhiteTheme])

  const toggleTheme = () => {
    setIsWhiteTheme(prev => !prev)
  }

  return (
    <header className="top-header glass-enter glass-enter-1">
      {/* Brand Area */}
      <div className="flex items-center gap-3.5">
        <div className="brand-logo-wrap">
          <img src="/logo.jpg" alt="HIROTO AI" className="w-full h-full object-cover" />
        </div>
        <div className="flex flex-col gap-1.5">
          <h1 className="brand-wordmark text-[20px] sm:text-[22px]">
            <span className="brand-wordmark-main">HIROTO</span>
            <span className="brand-wordmark-ai">AI</span>
          </h1>
          <div className="flex items-center">
            <span className="font-mono text-[9px] font-semibold px-1.5 py-0.5 rounded tracking-wider version-badge">
              ENGINE v1
            </span>
          </div>
        </div>
      </div>

      {/* Header Controls */}
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={toggleTheme}
          className="theme-toggle-btn"
          title={isWhiteTheme ? 'Switch to Obsidian Glass Theme' : 'Switch to Frosted Light Theme'}
          aria-label="Toggle Theme"
        >
          {isWhiteTheme ? <Moon className="w-4 h-4" strokeWidth={2.2} /> : <Sun className="w-4 h-4" strokeWidth={2.2} />}
        </button>
        <div className={`status-pill ${isGreen ? '' : 'syncing'}`}>
          <span className="pulse-dot" />
          <span>{statusLabel}</span>
        </div>
      </div>
    </header>
  )
})
