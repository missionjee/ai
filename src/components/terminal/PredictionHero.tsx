/**
 * PredictionHero — Main solid-glass prediction hero card
 */

import { memo, useState } from 'react'
import { Check, Copy, Crosshair, Flame, KeyRound, Lock, PauseCircle, RotateCcw, ShieldCheck, Zap } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useCountdown } from '@/hooks/useCountdown'
import type { PredictionResult } from '@/types'

function CountdownClock({ countdown, isUrgent }: { countdown?: string; isUrgent?: boolean }) {
  const hook = useCountdown()
  const display = countdown ?? hook.formatted
  const urgent = isUrgent ?? hook.isUrgent
  return (
    <div className={cn('countdown-box', urgent && 'urgent')}>
      <span className="countdown-label">DRAW IN</span>
      <span className={cn('countdown-timer', urgent && 'urgent')}>
        {display}
      </span>
    </div>
  )
}

interface PredictionHeroProps {
  prediction: PredictionResult | null
  tokensBalance: number
  periodLabel: string
  countdown?: string
  isUrgent?: boolean
  onCopy: () => void
  onUnlockTokens?: () => void
}

export const PredictionHero = memo(function PredictionHero({
  prediction,
  tokensBalance,
  periodLabel,
  countdown,
  isUrgent,
  onCopy,
  onUnlockTokens,
}: PredictionHeroProps) {
  const [isCopied, setIsCopied] = useState(false)
  const isLocked = tokensBalance <= 0
  const isSyncing = !isLocked && !prediction
  const signalKey = isLocked ? 'LOCKED' : isSyncing ? 'SYNCING' : (prediction?.prediction === 'SMALL' ? 'SMALL' : 'BIG')
  const signalText = isLocked ? 'LOCKED' : isSyncing ? 'SYNCING' : (prediction?.prediction === 'SMALL' ? 'SMALL' : 'BIGGG')

  const signalRange =
    isLocked
      ? '0 TOKENS AVAILABLE • RECHARGE KEY'
      : isSyncing
      ? 'AWAITING CENTRAL SIGNAL...'
      : signalKey === 'BIG'
      ? '5 · 6 · 7 · 8 · 9'
      : '0 · 1 · 2 · 3 · 4'

  const confidence = isLocked ? 0 : (prediction?.confidence || 0)
  const isPass = Boolean(prediction && (prediction.tier === 'PASS' || prediction.recommendedStake === '0U'))
  const isL3 = Boolean(!isPass && (prediction?.tier === 'MAX-COVER-L3' || prediction?.recoveryLevel === 3 || (prediction as any)?.recovery_level === 3))
  const isL2 = Boolean(!isPass && !isL3 && (prediction?.tier === 'RECOVERY-L2' || prediction?.recoveryLevel === 2 || (prediction as any)?.recovery_level === 2))
  const isResetL1 = Boolean(!isPass && !isL3 && !isL2 && prediction?.tier === 'RESET-L1')
  const isSniper = Boolean(!isPass && !isL3 && !isL2 && !isResetL1 && (prediction?.tier === 'SNIPER' || prediction?.isSniper))

  const defaultLuckyBig = [7, 8]
  const defaultLuckySmall = [2, 3]
  let parsedRawDigits: [number, number] | null = null
  let candidateDigits: any = prediction?.luckyDigits || (prediction as any)?.lucky_digits
  if (typeof candidateDigits === 'string') {
    try {
      const p = JSON.parse(candidateDigits.replace(/^{/, '[').replace(/}$/, ']'))
      if (Array.isArray(p)) candidateDigits = p
    } catch {
      const match = candidateDigits.match(/\d+/g)
      if (match && match.length >= 2) candidateDigits = [match[0], match[1]]
    }
  }
  if (Array.isArray(candidateDigits) && candidateDigits.length >= 2 && candidateDigits[0] !== undefined && candidateDigits[1] !== undefined) {
    const d0 = Number(candidateDigits[0])
    const d1 = Number(candidateDigits[1])
    if (!isNaN(d0) && !isNaN(d1) && !(d0 === 0 && d1 === 0)) {
      parsedRawDigits = [d0, d1]
    }
  }

  const resolvedDigits: [number, number] = parsedRawDigits
    ? parsedRawDigits
    : (prediction?.prediction === 'BIG' ? defaultLuckyBig as [number, number] : defaultLuckySmall as [number, number])

  const luckyDigit1 = isLocked ? 'X' : (prediction ? resolvedDigits[0] : '-')
  const luckyDigit2 = isLocked ? 'X' : (prediction ? resolvedDigits[1] : '-')

  const handleCopy = () => {
    onCopy()
    if (prediction) {
      setIsCopied(true)
      setTimeout(() => setIsCopied(false), 2000)
    }
  }

  return (
    <main className="prediction-hero glass-enter glass-enter-3" id="predictionHero">
      {/* Target Period & Countdown Header */}
      <div className="hero-top">
        <div className="period-badge-wrap">
          <span className="period-title">TARGET</span>
          <span className="period-num">{periodLabel}</span>
        </div>
        <CountdownClock countdown={countdown} isUrgent={isUrgent} />
      </div>

      {/* Main Prediction Banner */}
      <div className="hero-main-banner">
        <div key={`${signalKey}-${periodLabel}`} className={cn('signal-banner', signalKey)}>
          <span className="signal-tag">
            {isLocked && (
              <>
                <Lock className="w-3 h-3 shrink-0" strokeWidth={2.5} />
                <span>SIGNAL LOCKED</span>
              </>
            )}
            {!isLocked && isPass && (
              <span className="inline-flex items-center gap-1.5 text-[var(--gold-primary)]">
                <PauseCircle className="w-3 h-3 shrink-0" strokeWidth={2.5} />
                <span>0U [PASS - FILTERED GATE]</span>
              </span>
            )}
            {!isLocked && isL3 && (
              <>
                <Flame className="w-3 h-3 shrink-0" strokeWidth={2.5} />
                <span>v1 L3 [4U MAX COVER]</span>
              </>
            )}
            {!isLocked && isL2 && (
              <>
                <ShieldCheck className="w-3 h-3 shrink-0" strokeWidth={2.5} />
                <span>v1 L2 [2U RECOVERY]</span>
              </>
            )}
            {!isLocked && isResetL1 && (
              <>
                <RotateCcw className="w-3 h-3 shrink-0" strokeWidth={2.5} />
                <span>v1 L1 [1U BASE] (RESET)</span>
              </>
            )}
            {!isLocked && isSniper && (
              <>
                <Crosshair className="w-3 h-3 shrink-0" strokeWidth={2.5} />
                <span>v1 SNIPER [{prediction?.recommendedStake || '2U'}]</span>
              </>
            )}
            {!isLocked && prediction && !isPass && !isL3 && !isL2 && !isResetL1 && !isSniper && (
              <>
                <Zap className="w-3 h-3 shrink-0" strokeWidth={2.5} />
                <span>v1 CORE [{prediction?.recommendedStake || '1U'}]</span>
              </>
            )}
            {!isLocked && !prediction && (
              <>
                <Zap className="w-3 h-3 shrink-0 animate-pulse" strokeWidth={2.5} />
                <span>SYNCING FEED...</span>
              </>
            )}
          </span>
          <span className="signal-text">{signalText}</span>
          <span className="signal-range">{signalRange}</span>
        </div>

        {/* Quick Details & Action */}
        {!isLocked && prediction && (
          <div className="signal-action-wrap">
            {/* Confidence Bar */}
            <div className="confidence-wrap">
              <div className="confidence-header">
                <span>Quantitative Model Confidence</span>
                <div className="flex items-center gap-2 shrink-0">
                  {prediction?.recommendedStake && prediction.status !== 'HOLD' && (
                    <span className={cn(
                      'text-[10px] font-bold px-2 py-0.5 rounded-md border stake-tag',
                      isPass && 'stake-pass'
                    )}>
                      {isPass ? 'ACTION: 0U [PASS]' : `STAKE: ${prediction.recommendedStake}`}
                    </span>
                  )}
                  <strong>{confidence}%</strong>
                </div>
              </div>
              <div className="confidence-track">
                <div
                  className={cn('confidence-fill', isPass && 'pass-mode')}
                  style={{ width: `${Math.min(100, Math.max(0, confidence))}%` }}
                />
              </div>
            </div>

            {/* Target Lucky Digits & Copy Button Row */}
            <div className="action-bar-row">
              <div className="lucky-digits-box">
                <span className="lucky-label">LUCKY DIGITS</span>
                <div className="digits-group">
                  <span className="digit-chip primary">{luckyDigit1}</span>
                  <span className="digit-chip secondary">{luckyDigit2}</span>
                </div>
              </div>

              <button
                onClick={handleCopy}
                className={cn('btn-copy-signal', isCopied && 'copied')}
              >
                {isCopied ? <Check className="w-4 h-4 shrink-0" strokeWidth={2.6} /> : <Copy className="w-3.5 h-3.5 shrink-0" strokeWidth={2.4} />}
                <span>{isCopied ? 'COPIED!' : 'Copy'}</span>
              </button>
            </div>
          </div>
        )}

        {!isLocked && !prediction && (
          <div className="signal-action-wrap">
            <div className="confidence-wrap">
              <div className="confidence-header">
                <span>Synchronizing Central Cloud Signal</span>
                <strong>SYNCING</strong>
              </div>
            </div>
          </div>
        )}

        {/* Action Button When Locked */}
        {isLocked && (
          <div className="signal-action-wrap mt-2">
            <button
              onClick={onUnlockTokens}
              className="w-full btn-copy-signal justify-center py-3 text-[13px] font-black tracking-[0.8px]"
            >
              <KeyRound className="w-4 h-4 shrink-0" strokeWidth={2.4} />
              <span>REDEEM ACCESS KEY</span>
            </button>
          </div>
        )}
      </div>
    </main>
  )
})
