/**
 * HistoryTable — Draw history with 3D tactile bevels, strict column proportions,
 * and authentic quantum styling matching demo.html.
 */

import { memo, useMemo, useRef, useEffect } from 'react'
import { cn } from '@/lib/utils'
import { PeriodHelper } from '@/engine/periodHelper'
import type { FilterType, HistoryEntry } from '@/types'

interface HistoryTableProps {
  history: HistoryEntry[]
  activeFilter: FilterType
  onFilterChange: (filter: FilterType) => void
}

function isPassEntry(item: HistoryEntry): boolean {
  const pred = String(item.predicted_type || '').toUpperCase()
  const stake = String(item.stake_units || item.recommendedStake || '').toUpperCase()
  const tier = String(item.tier || '').toUpperCase()
  return pred === 'PASS' || stake === '0U' || tier === 'PASS'
}

function OutcomeBadge({ item, actual }: { item: HistoryEntry; actual: string | null }) {
  const predicted = item.predicted_type
  if (!predicted || !actual) {
    return <span className="outcome-pill PENDING">PENDING</span>
  }
  if (isPassEntry(item)) {
    return <span className="outcome-pill PASS">PASS</span>
  }
  const pred = predicted.toUpperCase()
  if (pred !== 'BIG' && pred !== 'SMALL') {
    return <span className="outcome-pill PENDING">--</span>
  }
  const isWin = pred === actual.toUpperCase()
  return (
    <span className={cn('outcome-pill', isWin ? 'WIN' : 'LOSS')}>
      {isWin ? 'WIN' : 'LOSS'}
    </span>
  )
}

function SignalBadge({ type, isPass }: { type: string | null; isPass?: boolean }) {
  if (!type) return <span className="text-[#64748b] text-[11px] font-mono">--</span>
  const upper = type.toUpperCase()
  const variant = isPass ? 'PASS' : (upper === 'BIG' ? 'BIG' : upper === 'SMALL' ? 'SMALL' : 'PASS')
  return (
    <span className={cn('table-signal-badge', variant)}>
      {isPass && upper !== 'PASS' ? `${upper} · 0U` : upper}
    </span>
  )
}

// Helper: Canonicalize actual type strictly from actual_number (0-4: SMALL, 5-9: BIG)
function getCanonicalType(item: HistoryEntry): 'BIG' | 'SMALL' | '' {
  if (item.actual_number !== null && item.actual_number !== undefined && !isNaN(Number(item.actual_number))) {
    return Number(item.actual_number) >= 5 ? 'BIG' : 'SMALL'
  }
  if (item.actual_result) {
    const u = String(item.actual_result).trim().toUpperCase()
    if (u === 'BIG' || u === 'SMALL') return u
  }
  return ''
}

export const HistoryTable = memo(function HistoryTable({ history, activeFilter, onFilterChange }: HistoryTableProps) {
  // Strictly completed draws only (must have settled number or result)
  const resolvedList = useMemo(() => history.filter(h => {
    const hasNum = h.actual_number !== null && h.actual_number !== undefined
    const hasRes = h.actual_result !== null && h.actual_result !== undefined && String(h.actual_result).toLowerCase() !== 'waiting'
    return hasNum || hasRes
  }), [history])

  const items = useMemo(() => {
    if (activeFilter === 'WINS') {
      return resolvedList.filter(h => {
        if (isPassEntry(h)) return false
        const p = String(h.predicted_type || '').toUpperCase()
        const a = getCanonicalType(h)
        return (p === 'BIG' || p === 'SMALL') && Boolean(a) && p === a
      }).slice(0, 30)
    }
    if (activeFilter === 'LOSSES') {
      return resolvedList.filter(h => {
        if (isPassEntry(h)) return false
        const p = String(h.predicted_type || '').toUpperCase()
        const a = getCanonicalType(h)
        return (p === 'BIG' || p === 'SMALL') && Boolean(a) && p !== a
      }).slice(0, 30)
    }
    return resolvedList.slice(0, 30)
  }, [resolvedList, activeFilter])

  // Track top issue to flash new rows
  const prevTopIssueRef = useRef<string | null>(null)
  const newTopIssue = items[0]?.issue_number ?? null
  const isNewEntry = newTopIssue !== null && newTopIssue !== prevTopIssueRef.current

  useEffect(() => {
    if (newTopIssue !== null) {
      prevTopIssueRef.current = newTopIssue
    }
  }, [newTopIssue])


  const emptyMsg =
    activeFilter === 'ALL'
      ? 'No draw history recorded yet.'
      : `No ${activeFilter.toLowerCase()} recorded in draw history.`

  return (
    <section className="history-card">
      {/* Header & Filter Pills */}
      <div className="history-header">
        <h2 className="history-title">Draw History</h2>
        <div className="filter-segmented-bar">
          <button
            onClick={() => onFilterChange('ALL')}
            className={cn('filter-pill', activeFilter === 'ALL' && 'active')}
          >
            All
          </button>
          <button
            onClick={() => onFilterChange('WINS')}
            className={cn('filter-pill', activeFilter === 'WINS' && 'active')}
          >
            Wins
          </button>
          <button
            onClick={() => onFilterChange('LOSSES')}
            className={cn('filter-pill', activeFilter === 'LOSSES' && 'active')}
          >
            Losses
          </button>
        </div>
      </div>

      {/* No-Scroll Responsive History Table */}
      <div className="history-table-container">
        <table className="history-table">
          <thead>
            <tr>
              <th className="col-period">Period</th>
              <th className="col-signal">Signal</th>
              <th className="col-result">Result</th>
              <th className="col-outcome">Outcome</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-[12px] text-[#64748b]">
                  {emptyMsg}
                </td>
              </tr>
            ) : (
              items.map((item, idx) => {
                const period4 = PeriodHelper.formatLast4(item.issue_number)
                const actualType = getCanonicalType(item)
                const actualNum =
                  item.actual_number !== null && item.actual_number !== undefined
                    ? item.actual_number
                    : '-'
                const predType = item.predicted_type ? String(item.predicted_type).toUpperCase() : null
                const passFlag = isPassEntry(item)
                const isWin = !passFlag && (predType === 'BIG' || predType === 'SMALL') && actualType && predType === actualType

                return (
                  <tr key={item.issue_number || idx} className={cn(isWin && 'row-win', idx === 0 && isNewEntry && 'row-new')}>
                    <td className="col-period">
                      {period4}
                    </td>
                    <td className="col-signal">
                      <SignalBadge type={item.predicted_type} isPass={passFlag} />
                    </td>
                    <td className="col-result">
                      {actualType ? (
                        <div className="result-group">
                          <span
                            className={cn(
                              actualType === 'BIG' ? 'text-[#fb7185]' : 'text-[#38bdf8]'
                            )}
                          >
                            {actualType}
                          </span>
                          <span className="result-num-chip">
                            {actualNum}
                          </span>
                        </div>
                      ) : (
                        <span className="text-[#64748b] text-[11px] font-mono">Waiting...</span>
                      )}
                    </td>
                    <td className="col-outcome">
                      <OutcomeBadge
                        item={item}
                        actual={actualType}
                      />
                    </td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  )
})

