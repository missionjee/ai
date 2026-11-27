/**
 * Terminal Page — Main prediction dashboard (HIROTO v1)
 */

import { useCallback, useState } from 'react'
import { Smartphone } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTerminal } from '@/hooks/useTerminal'
import { PeriodHelper } from '@/engine/periodHelper'
import { Header } from '@/components/terminal/Header'
import { MetricsRow } from '@/components/terminal/MetricsRow'
import { PredictionHero } from '@/components/terminal/PredictionHero'
import { HistoryTable } from '@/components/terminal/HistoryTable'
import { TokenModal } from '@/components/terminal/TokenModal'
import { Toast } from '@/components/ui/Toast'

export function TerminalPage() {
  const [isTokenModalOpen, setIsTokenModalOpen] = useState(false)
  const {
    state,
    toast,
    soundEnabled,
    deferredPwaPrompt,
    copySignal,
    toggleSound,
    setFilter,
    installPwa,
    manualSync,
    logout,
  } = useTerminal()

  const { prediction, tokensBalance, history, stats, isLiveFeed, isResolving, targetPeriod, activeFilter } = state
  const periodLabel = PeriodHelper.formatLast4(targetPeriod)
  const openTokenModal = useCallback(() => setIsTokenModalOpen(true), [])
  const closeTokenModal = useCallback(() => setIsTokenModalOpen(false), [])

  const glowClass = !tokensBalance || tokensBalance <= 0
    ? 'glow-LOCKED'
    : prediction?.prediction === 'BIG'
    ? 'glow-BIG'
    : prediction?.prediction === 'SMALL'
    ? 'glow-SMALL'
    : ''

  return (
    <div className={cn('min-h-screen relative terminal-viewport', glowClass)}>
      <div className="max-w-[764px] mx-auto px-2.5 sm:px-4 pt-2.5 sm:pt-6 pb-8 sm:pb-12 relative z-10">
        <div className="mother-container">
          {/* Header */}
          <Header
            isLiveFeed={isLiveFeed}
            isResolving={isResolving}
            soundEnabled={soundEnabled}
            deferredPwaPrompt={deferredPwaPrompt}
            onToggleSound={toggleSound}
            onSync={manualSync}
            onLogout={logout}
            onInstallPwa={installPwa}
          />

          {/* Metrics Row (Opens Token Packages & Key Redemption Dialog on Click) */}
          <MetricsRow
            tokensBalance={tokensBalance}
            streak={stats.streak}
            prediction={prediction}
            onClickTokens={openTokenModal}
          />

          {/* Prediction Hero */}
          <PredictionHero
            prediction={prediction}
            tokensBalance={tokensBalance}
            periodLabel={periodLabel}
            onCopy={copySignal}
            onUnlockTokens={openTokenModal}
          />

          {/* Draw History */}
          <HistoryTable
            history={history}
            activeFilter={activeFilter}
            onFilterChange={setFilter}
          />

          {/* Footer */}
          <footer className="system-footer">
            {deferredPwaPrompt && (
              <button
                onClick={installPwa}
                className="btn-pwa-install"
              >
                <Smartphone className="w-4 h-4 shrink-0" strokeWidth={2.2} />
                <span>Install Hiroto AI App (PWA)</span>
              </button>
            )}
            <div className="footer-info">
              <span>HIROTO AI</span>
              <span className="dot">•</span>
              <span>Single Device Locked</span>
              <span className="dot">•</span>
              <span>ENGINE v1</span>
            </div>
          </footer>
        </div>
      </div>

      {/* Inbuilt AI Token Packages & Key Redemption Dialog */}
      <TokenModal
        isOpen={isTokenModalOpen}
        tokensBalance={tokensBalance}
        onClose={closeTokenModal}
        onRedeemed={manualSync}
      />

      {/* Toast */}
      <Toast message={toast} />
    </div>
  )
}
