/**
 * Login / Access Gateway Page — Solid Frosted Glassmorphism
 */

import { useState, useCallback, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { Activity, ArrowRight, Lock, ShieldCheck, Smartphone, Zap } from 'lucide-react'
import { supabaseClient } from '@/services/supabase'
import { cn } from '@/lib/utils'

export function LoginPage() {
  const navigate = useNavigate()
  const [keyValue, setKeyValue] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [statusMsg, setStatusMsg] = useState<{ text: string; type: 'info' | 'error' | 'success' } | null>(null)
  const [hasError, setHasError] = useState(false)
  const [existingSession, setExistingSession] = useState<string | null>(null)
  const [deferredPrompt, setDeferredPrompt] = useState<Event | null>(null)

  // Check for existing active session
  useEffect(() => {
    const session = supabaseClient.getSession()
    if (session?.key && session?.tokens_balance > 0) {
      setExistingSession(session.key)
    }
  }, [])

  // Check for multi-device logout reason in query params
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get('reason') === 'multi_device') {
      setStatusMsg({ text: 'Logged out: Account accessed from another device.', type: 'error' })
    }
  }, [])

  // PWA Install prompt listener
  useEffect(() => {
    const handler = (e: Event) => {
      e.preventDefault()
      setDeferredPrompt(e)
    }
    window.addEventListener('beforeinstallprompt', handler)
    return () => window.removeEventListener('beforeinstallprompt', handler)
  }, [])

  const formatKey = useCallback((raw: string): string => {
    const cleaned = raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 12)
    const parts: string[] = []
    for (let i = 0; i < cleaned.length; i += 4) parts.push(cleaned.slice(i, i + 4))
    return parts.join('-')
  }, [])

  const handleKeyInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const formatted = formatKey(e.target.value)
    setKeyValue(formatted)
    setHasError(false)
    setStatusMsg(null)
  }

  const verifyKey = useCallback(async () => {
    const KEY_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/
    if (!KEY_PATTERN.test(keyValue)) {
      setHasError(true)
      setStatusMsg({ text: 'Please enter a valid 12-digit key (XXXX-XXXX-XXXX)', type: 'error' })
      return
    }

    setIsLoading(true)
    setStatusMsg({ text: 'Binding device and verifying tokens in Supabase...', type: 'info' })

    try {
      const result = await supabaseClient.loginWithKey(keyValue)
      if (result.success) {
        setStatusMsg({ text: 'Access Granted! Entering Terminal...', type: 'success' })
        setTimeout(() => {
          navigate('/terminal', { replace: true })
        }, 500)
      } else {
        setHasError(true)
        setStatusMsg({ text: result.message || 'Authentication failed. Please check your key.', type: 'error' })
      }
    } catch {
      setHasError(true)
      setStatusMsg({ text: 'Network error connecting to database.', type: 'error' })
    } finally {
      setIsLoading(false)
    }
  }, [keyValue, navigate])

  const installPwa = useCallback(async () => {
    if (!deferredPrompt) return
    ;(deferredPrompt as BeforeInstallPromptEvent).prompt()
    const { outcome } = await (deferredPrompt as BeforeInstallPromptEvent).userChoice
    if (outcome === 'accepted') setDeferredPrompt(null)
  }, [deferredPrompt])

  const charCount = keyValue.length
  const maxCount = 14

  return (
    <div className="min-h-screen flex items-center justify-center px-4 py-6 relative overflow-x-hidden">
      {/* Login Card Container */}
      <div className="relative z-10 w-full max-w-[420px] glass-enter glass-enter-1">
        <div className="login-glass-card">
          {/* Brand */}
          <div className="text-center mb-6">
            <div className="login-logo-frame">
              <img src="/logo.jpg" alt="HIROTO AI" className="w-full h-full object-cover" />
            </div>
            <h1 className="brand-wordmark text-[22px] justify-center mb-1.5">
              <span className="brand-wordmark-main">HIROTO</span>
              <span className="brand-wordmark-ai">AI</span>
            </h1>
            <p className="text-[11px] text-[var(--gold-primary)] font-extrabold tracking-[0.8px]">
              SIGNAL GATEWAY v1
            </p>
          </div>

          {/* Device Guard Badge */}
          <div className="login-security-pill">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" strokeWidth={2.4} />
            <span>Single-Device Security Active</span>
          </div>

          {/* Key Input */}
          <div className="mb-[18px]">
            <div className="flex justify-between items-center text-[11px] font-extrabold uppercase tracking-[1px] text-[var(--text-secondary)] mb-2">
              <span>License Access Key</span>
              <span className="font-mono text-[var(--gold-primary)]">{charCount} / {maxCount}</span>
            </div>
            <input
              type="text"
              value={keyValue}
              onChange={handleKeyInput}
              onKeyDown={e => {
                if (e.key === 'Enter') verifyKey()
              }}
              placeholder="XXXX-XXXX-XXXX"
              maxLength={14}
              autoComplete="off"
              spellCheck={false}
              className={cn(
                'w-full rounded-[12px] px-4 py-[14px] font-mono text-[17px] font-extrabold tracking-[2px] text-center uppercase outline-none transition-all duration-200 token-modal-input',
                'placeholder:text-[var(--text-muted)] placeholder:text-[13px] placeholder:tracking-[1px] placeholder:normal-case placeholder:font-normal',
                hasError && 'input-error'
              )}
            />
          </div>

          {/* Solid Action Submit Button */}
          <button
            onClick={verifyKey}
            disabled={isLoading}
            className="w-full btn-copy-signal justify-center py-[14px] text-[14px] tracking-[1px] mt-1.5 disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {isLoading ? 'AUTHENTICATING...' : 'AUTHENTICATE KEY'}
          </button>

          {/* Status Message */}
          {statusMsg && (
            <p
              className={cn(
                'mt-3.5 text-[12px] text-center font-bold',
                statusMsg.type === 'error' && 'text-[var(--crimson-signal)]',
                statusMsg.type === 'success' && 'text-[var(--emerald-accent)]',
                statusMsg.type === 'info' && 'text-[var(--gold-primary)]'
              )}
            >
              {statusMsg.text}
            </p>
          )}

          {/* Resume Session */}
          {existingSession && (
            <div className="mt-4 text-center">
              <button
                onClick={() => navigate('/terminal')}
                className="login-resume-btn inline-flex items-center justify-center gap-1.5"
              >
                <span>Resume Active Session</span>
                <ArrowRight className="w-3.5 h-3.5" strokeWidth={2.4} />
              </button>
            </div>
          )}

          {/* Feature Badges */}
          <div className="grid grid-cols-2 gap-2 mt-[22px] pt-[18px] border-t border-[var(--border-edge)]">
            <div className="login-feature-chip">
              <Zap className="w-3.5 h-3.5 text-[var(--gold-primary)] shrink-0" strokeWidth={2.3} />
              <span>1 Token = 1 Round</span>
            </div>
            <div className="login-feature-chip">
              <Lock className="w-3.5 h-3.5 text-[var(--gold-primary)] shrink-0" strokeWidth={2.3} />
              <span>Anti-Multi Device</span>
            </div>
            <div className="login-feature-chip">
              <Activity className="w-3.5 h-3.5 text-[var(--gold-primary)] shrink-0" strokeWidth={2.3} />
              <span>Real-time Sync</span>
            </div>
            <div className="login-feature-chip">
              <Smartphone className="w-3.5 h-3.5 text-[var(--gold-primary)] shrink-0" strokeWidth={2.3} />
              <span>PWA Standalone</span>
            </div>
          </div>

          {/* PWA Install Button */}
          {deferredPrompt && (
            <button
              onClick={installPwa}
              className="w-full mt-4 btn-pwa-install justify-center"
            >
              <Smartphone className="w-4 h-4 shrink-0" strokeWidth={2.2} />
              <span>Install Hiroto AI App (PWA)</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): void
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}
