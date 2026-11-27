/**
 * MetricsRow — Tokens / Win Streak / AI Consensus Solid Glass Summary Bar
 */

import { memo } from 'react'
import { ArrowUpRight, Flame, Zap } from 'lucide-react'
import type { PredictionResult } from '@/types'

interface MetricsRowProps {
  tokensBalance: number
  streak: number
  prediction: PredictionResult | null
  onClickTokens?: () => void
}

export const MetricsRow = memo(function MetricsRow({ tokensBalance, streak, prediction, onClickTokens }: MetricsRowProps) {
  const consensus = prediction
    ? `${Math.max(prediction.bigProb || 50, prediction.smallProb || 50)}%`
    : '--'

  return (
    <section className="grid grid-cols-3 gap-2.5 glass-enter glass-enter-2">
      {/* Tokens Left (Interactive Trigger for Key Redemption) */}
      <div
        onClick={onClickTokens}
        onKeyDown={onClickTokens ? (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onClickTokens()
          }
        } : undefined}
        role={onClickTokens ? 'button' : undefined}
        tabIndex={onClickTokens ? 0 : undefined}
        className="metric-box metric-tokens cursor-pointer select-none group active:scale-[0.97]"
        title="Click to Redeem License Key"
      >
        <span className="metric-label group-hover:text-[var(--gold-primary)] transition-colors">
          <span>Tokens Left</span>
          <ArrowUpRight className="w-3 h-3 opacity-75 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 transition-transform" strokeWidth={2.4} />
        </span>
        <span className="font-display text-[20px] sm:text-[22px] font-black leading-none flex items-center justify-center gap-1 metric-value">
          <Zap className="w-3.5 h-3.5 shrink-0 fill-current opacity-90" strokeWidth={2.4} />
          <span>{tokensBalance}</span>
        </span>
      </div>

      {/* Win Streak */}
      <div className="metric-box metric-streak">
        <span className="metric-label">
          Win Streak
        </span>
        <span className="font-display text-[20px] sm:text-[22px] font-black leading-none flex items-center justify-center gap-1 metric-value">
          <span>{streak}</span>
          <Flame className="w-3.5 h-3.5 shrink-0 fill-current opacity-90" strokeWidth={2.4} />
        </span>
      </div>

      {/* AI Consensus */}
      <div className="metric-box metric-consensus">
        <span className="metric-label">
          AI Consensus
        </span>
        <span className="font-display text-[20px] sm:text-[22px] font-black leading-none metric-value">
          {consensus}
        </span>
      </div>
    </section>
  )
})
