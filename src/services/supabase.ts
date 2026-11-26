/**
 * HIROTO AI — Supabase Database & Session Manager (TypeScript)
 *
 * Features:
 * - Direct REST / RPC communication with Supabase
 * - Single-Device Session Lock (Strict Device ID Verification)
 * - 1-Token-Per-Prediction Accounting
 * - Resilient Local Fallback Engine
 */

import {
  AdminStats,
  AuthResult,
  AuthorizedPredictionResult,
  GlobalSignal,
  TokenLedgerEntry,
  TokenResult,
  UserProfile,
  UserSession
} from '@/types'
import { SUPABASE_URL, SUPABASE_ANON_KEY } from '@/config/env'

// Safe localStorage wrapper
const safeStorage = {
  _memory: {} as Record<string, string>,
  getItem(key: string): string | null {
    try { return localStorage.getItem(key) } catch { return this._memory[key] || null }
  },
  setItem(key: string, val: string): void {
    try { localStorage.setItem(key, val) } catch { /* noop */ }
    this._memory[key] = val
  },
  removeItem(key: string): void {
    try { localStorage.removeItem(key) } catch { /* noop */ }
    delete this._memory[key]
  }
}

export const SUPABASE_CONFIG = {
  API_URL: SUPABASE_URL || 'https://fvmbqikdomcjalladwmz.supabase.co',
  ANON_KEY: SUPABASE_ANON_KEY || 'sb_publishable_UNWum89AzkwnfNb2BoxdKA_otmSXn5c',
  DEFAULT_TOKENS: 0,
  STORAGE_SESSION_KEY: 'hiroto_signals_session',
  STORAGE_DEVICE_KEY: 'hiroto_device_id',
  STORAGE_TOKENS_KEY: 'hiroto_tokens_balance',
}

class SupabaseService {
  deviceId: string
  private _rpcSupport = {
    consume: true,
    verifyDevice: true,
    getAuthorized: true,
    recentSettled: true,
    tableRead: true,
    tableSettle: true,
  }
  private _settledIssuesCache = new Set<string>()

  constructor() {
    this.deviceId = this._getOrCreateDeviceId()
  }

  private _getOrCreateDeviceId(): string {
    let id = safeStorage.getItem(SUPABASE_CONFIG.STORAGE_DEVICE_KEY)
    if (!id) {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        id = `DEV-${crypto.randomUUID()}`
      } else {
        id = `DEV-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`
      }
      safeStorage.setItem(SUPABASE_CONFIG.STORAGE_DEVICE_KEY, id)
    }
    return id
  }

  getSession(): UserSession | null {
    try {
      const raw = safeStorage.getItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY)
      return raw ? (JSON.parse(raw) as UserSession) : null
    } catch { return null }
  }

  getTokenBalance(): number {
    const session = this.getSession()
    if (session && session.key && typeof session.tokens_balance === 'number') {
      return Math.max(0, session.tokens_balance)
    }
    const cached = safeStorage.getItem(SUPABASE_CONFIG.STORAGE_TOKENS_KEY)
    if (session && session.key && cached !== null) {
      return Math.max(0, parseInt(cached, 10))
    }
    return 0
  }

  private _setTokenBalance(count: number): void {
    safeStorage.setItem(SUPABASE_CONFIG.STORAGE_TOKENS_KEY, String(count))
    const session = this.getSession()
    if (session) {
      session.tokens_balance = count
      safeStorage.setItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY, JSON.stringify(session))
    }
  }

  private get _headers() {
    return {
      'apikey': SUPABASE_CONFIG.ANON_KEY,
      'Authorization': `Bearer ${SUPABASE_CONFIG.ANON_KEY}`,
      'Content-Type': 'application/json',
    }
  }

  /**
   * Authenticate License Key against Supabase & Enforce Single Device Lock
   */
  async loginWithKey(licenseKey: string): Promise<AuthResult> {
    const cleanKey = licenseKey.trim().toUpperCase()
    if (!cleanKey) return { success: false, message: 'Please enter a license key.' }

    const deviceName = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mobile') ? 'Mobile Device' : 'Workstation'

    try {
      const res = await fetch(
        `${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/auth_license_device`,
        {
          method: 'POST',
          headers: this._headers,
          body: JSON.stringify({
            p_license_key: cleanKey,
            p_device_id: this.deviceId,
            p_device_name: deviceName
          })
        }
      )

      if (res.status === 404) {
        const tableRes = await fetch(
          `${SUPABASE_CONFIG.API_URL}/rest/v1/user_profiles?license_key=eq.${encodeURIComponent(cleanKey)}`,
          { method: 'GET', headers: this._headers }
        )
        if (!tableRes.ok) {
          return { success: false, message: `Authentication server error ${tableRes.status}.` }
        }
        const rows = await tableRes.json()
        if (!Array.isArray(rows) || rows.length === 0) {
          return { success: false, code: 'KEY_NOT_FOUND', message: 'Invalid license key. Please check and retry.' }
        }
        const user = rows[0]
        if (user.status === 'revoked' || user.status === 'deleted') {
          return { success: false, code: 'KEY_REVOKED', message: 'This license key has been revoked by administration.' }
        }
        if (user.expires_at && new Date(user.expires_at).getTime() < Date.now()) {
          return { success: false, code: 'KEY_EXPIRED', message: 'This license key has expired.' }
        }
        const tokenBalance = parseInt(user.tokens_balance, 10)
        if (isNaN(tokenBalance) || tokenBalance <= 0 || user.status === 'ended') {
          return { success: false, code: 'KEY_ENDED', message: 'This key has ended: 0 tokens remaining. Please recharge.' }
        }
        if (user.active_device_id && user.active_device_id !== this.deviceId) {
          return { success: false, code: 'DEVICE_LOCKED', message: 'This license key is already locked to another device. Ask an administrator to reset the device lock.' }
        }
        await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/user_profiles?license_key=eq.${encodeURIComponent(cleanKey)}`, {
          method: 'PATCH',
          headers: this._headers,
          body: JSON.stringify({
            active_device_id: this.deviceId,
            device_name: deviceName,
            status: 'active',
            last_login_at: new Date().toISOString(),
            last_active_at: new Date().toISOString()
          })
        })
        const session: UserSession = {
          key: cleanKey,
          tokens_balance: tokenBalance,
          deviceId: this.deviceId,
          status: user.status || 'active',
          syncedWithCloud: true,
          loginTime: new Date().toISOString()
        }
        safeStorage.setItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY, JSON.stringify(session))
        this._setTokenBalance(tokenBalance)
        return { success: true, session }
      }

      if (!res.ok) {
        return { success: false, message: `Authentication server error ${res.status}.` }
      }

      const data = await res.json()
      if (!data || !data.success) {
        const code = data?.code || 'AUTH_FAILED'
        const message = data?.message || 'Invalid license key. Please check and retry.'
        return { success: false, code, message }
      }

      const tokenBalance = parseInt(data.tokens_balance, 10)
      if (isNaN(tokenBalance) || tokenBalance <= 0) {
        return { success: false, code: 'KEY_ENDED', message: 'This key has ended: 0 tokens remaining. Please recharge.' }
      }

      const session: UserSession = {
        key: cleanKey,
        tokens_balance: tokenBalance,
        deviceId: this.deviceId,
        status: data.status || 'active',
        syncedWithCloud: true,
        loginTime: new Date().toISOString()
      }

      safeStorage.setItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY, JSON.stringify(session))
      this._setTokenBalance(tokenBalance)
      return { success: true, session }

    } catch (err) {
      console.error('[Supabase Auth] Error:', err)
      return { success: false, message: 'Authentication server unreachable. Check your network connection.' }
    }
  }

  /**
   * Consume 1 Token for a Prediction Round (Atomic Supabase RPC + Cloud Fallback)
   */
  async consumeToken(periodNumber: string, predictionType: string): Promise<TokenResult> {
    const session = this.getSession()
    if (!session?.key) return { success: false, error: 'AUTH_REQUIRED' }

    const currentTokens = this.getTokenBalance()
    if (currentTokens <= 0) {
      return { success: false, error: 'INSUFFICIENT_TOKENS', remainingTokens: 0, message: 'Tokens depleted.' }
    }

    const ledgerKey = `hiroto_deducted_${periodNumber}`
    const alreadyDeductedLocally = !!safeStorage.getItem(ledgerKey)

    if (!this._rpcSupport.consume) {
      return alreadyDeductedLocally
        ? { success: true, remainingTokens: currentTokens, deducted: 0 }
        : { success: false, error: 'RPC_UNAVAILABLE', remainingTokens: currentTokens, deducted: 0 }
    }

    try {
      const res = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/consume_prediction_token`, {
        method: 'POST',
        headers: this._headers,
        body: JSON.stringify({
          p_license_key: session.key,
          p_device_id: this.deviceId,
          p_period: String(periodNumber),
          p_prediction_type: predictionType || 'PRED'
        })
      })

      if (res.status === 404) {
        this._rpcSupport.consume = false
      } else if (res.ok) {
        const data = await res.json()
        if (data?.success) {
          safeStorage.setItem(ledgerKey, '1')
          const newBal = typeof data.tokens_balance === 'number' ? data.tokens_balance : currentTokens - (data.deducted || 0)
          this._setTokenBalance(newBal)
          return { success: true, remainingTokens: newBal, deducted: data.deducted }
        } else if (data?.error === 'DEVICE_MISMATCH') {
          this.logoutDueToDeviceConflict()
          return { success: false, error: 'DEVICE_MISMATCH' }
        } else if (data?.error === 'INSUFFICIENT_TOKENS') {
          this._setTokenBalance(0)
          return { success: false, error: 'INSUFFICIENT_TOKENS', remainingTokens: 0 }
        } else if (['KEY_NOT_FOUND', 'INVALID_KEY', 'KEY_DELETED'].includes(data?.error)) {
          this.logout()
          return { success: false, error: 'KEY_DELETED' }
        }
      }
    } catch { /* RPC unavailable */ }

    if (alreadyDeductedLocally) {
      return { success: true, remainingTokens: currentTokens, deducted: 0 }
    }

    return { success: false, error: 'RPC_UNAVAILABLE', remainingTokens: currentTokens, deducted: 0 }
  }

  /**
   * Real-time Device Lock & Token Verification (via SECURITY DEFINER RPC with fallback)
   */
  async verifyDeviceSession(): Promise<{ valid: boolean; reason?: string }> {
    const session = this.getSession()
    if (!session?.key) return { valid: false }

    try {
      let needsFallback = !this._rpcSupport.verifyDevice

      if (this._rpcSupport.verifyDevice) {
        const rpcRes = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/verify_single_device`, {
          method: 'POST',
          headers: this._headers,
          body: JSON.stringify({
            p_license_key: session.key,
            p_device_id: this.deviceId,
          })
        })

        if (rpcRes.ok) {
          const data = await rpcRes.json()
          if (data?.valid) {
            if (typeof data.tokens_balance === 'number') this._setTokenBalance(data.tokens_balance)
            return { valid: true }
          }
          if (data?.reason === 'DEVICE_MISMATCH') {
            this.logoutDueToDeviceConflict()
            return { valid: false, reason: 'DEVICE_MISMATCH' }
          }
          if (['KEY_NOT_FOUND', 'INACTIVE'].includes(data?.reason)) {
            this.logout()
            return { valid: false, reason: data.reason }
          }
        } else if (rpcRes.status === 404) {
          this._rpcSupport.verifyDevice = false
          needsFallback = true
        }
      }

      // Legacy table fallback if RPC not deployed yet
      if (needsFallback) {
        const res = await fetch(
          `${SUPABASE_CONFIG.API_URL}/rest/v1/user_profiles?license_key=eq.${encodeURIComponent(session.key)}&select=active_device_id,tokens_balance,status`,
          { method: 'GET', headers: this._headers }
        )

        if (res.ok) {
          const rows = await res.json()
          if (!Array.isArray(rows) || rows.length === 0) {
            this.logout()
            return { valid: false, reason: 'DELETED' }
          }
          const row = rows[0]
          if (row.active_device_id && row.active_device_id !== this.deviceId) {
            this.logoutDueToDeviceConflict()
            return { valid: false, reason: 'DEVICE_MISMATCH' }
          }
          if (['ended', 'revoked', 'deleted'].includes(row.status) || row.tokens_balance <= 0) {
            this.logout()
            return { valid: false, reason: 'ENDED' }
          }
          if (typeof row.tokens_balance === 'number') this._setTokenBalance(row.tokens_balance)
          return { valid: true }
        }
      }
    } catch (e) { console.error('Device verification error:', e) }

    return { valid: true }
  }

  /**
   * Fetch Central 24/7 Global Signal from Cloud
   */
  async getGlobalSignal(periodNumber: string): Promise<GlobalSignal | null> {
    if (!periodNumber) return null
    try {
      const res = await fetch(
        `${SUPABASE_CONFIG.API_URL}/rest/v1/global_signals?issue_number=eq.${encodeURIComponent(periodNumber)}&select=*`,
        { headers: this._headers }
      )
      if (res.ok) {
        const rows = await res.json()
        if (Array.isArray(rows) && rows.length > 0) return rows[0] as GlobalSignal
      }
    } catch { /* noop */ }
    return null
  }

  private async _triggerWorkerSignal(periodNumber: string): Promise<GlobalSignal | null> {
    try {
      const workerController = new AbortController()
      const workerTimeout = setTimeout(() => workerController.abort(), 6000)
      const workerRes = await fetch(`https://hiroto-engine-worker.diveshsah2.workers.dev/signal?period=${encodeURIComponent(periodNumber)}`, {
        signal: workerController.signal,
        cache: 'no-store'
      })
      clearTimeout(workerTimeout)
      if (workerRes.ok) {
        const workerJson = await workerRes.json()
        if (workerJson?.data?.success !== false && workerJson?.data?.prediction && workerJson?.data?.period === periodNumber) {
          const d = workerJson.data
          return {
            issue_number: d.period || periodNumber,
            predicted_type: d.prediction,
            confidence: d.confidence || 55,
            status: d.status || 'CLEARED',
            lucky_digits: d.luckyDigits || d.lucky_digits || [7, 8],
            stake_units: d.recommendedStake || d.stake_units || (d.tier === 'PASS' ? '0U' : (d.isSniper || d.tier === 'SNIPER' ? '2U' : '1U')),
            strategy: d.strategy || (d.tier === 'PASS' ? '0U [PASS] Filter Gate' : (d.isSniper || d.tier === 'SNIPER' ? 'Ultra-Sniper Holographic Stacker' : 'ASTRA PRO v6.0 Holographic Stacker')),
            reason: d.reason || 'Edge Ensemble Convergence',
            big_prob: d.bigProb ?? (d.prediction === 'BIG' ? (d.confidence || 55) : (100 - (d.confidence || 55))),
            small_prob: d.smallProb ?? (d.prediction === 'SMALL' ? (d.confidence || 55) : (100 - (d.confidence || 55))),
            regime: d.regime || 'mixed',
            pattern: d.pattern || 'Standard',
            is_sniper: !!(d.isSniper || d.is_sniper || d.tier === 'SNIPER'),
            tier: (d.tier === 'PASS' || d.recommendedStake === '0U' || d.stake_units === '0U') ? 'PASS' : ((d.isSniper || d.is_sniper || d.tier === 'SNIPER') ? 'SNIPER' : (d.tier || 'STANDARD')),
            engine_version: d.engine_version || 'gpt 6 astra',
            created_at: new Date().toISOString()
          }
        }
      }
    } catch { /* Edge worker unreachable */ }
    return null
  }

  /**
   * Zero-Leak Secure RPC: Get Authorized Prediction with Atomic Token Consumption
   * Never deducts tokens when signal is missing (SYNCING) or skipped (0U PASS).
   */
  async getAuthorizedPrediction(periodNumber: string): Promise<AuthorizedPredictionResult> {
    const session = this.getSession()
    if (!session?.key) return { success: false, error: 'AUTH_REQUIRED' }

    const normalizeSignalRow = (raw: any): AuthorizedPredictionResult['signal'] | null => {
      if (!raw || !raw.predicted_type) return null
      const stake = raw.stake_units || (raw.tier === 'PASS' ? '0U' : (raw.is_sniper || raw.tier === 'SNIPER' ? '2U' : '1U'))
      return {
        ...raw,
        stake_units: stake,
        tier: raw.tier || (stake === '0U' ? 'PASS' : (raw.is_sniper ? 'SNIPER' : (stake === '2U' ? 'RECOVERY-L2' : 'STANDARD'))),
        recovery_level: raw.recovery_level || (stake === '2U' && !raw.is_sniper ? 2 : 1)
      }
    }

    // 1. Primary path: atomic Postgres SECURITY DEFINER RPC
    if (this._rpcSupport.getAuthorized) {
      try {
        const callRpc = async () => fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/get_authorized_prediction`, {
          method: 'POST',
          headers: this._headers,
          body: JSON.stringify({
            p_license_key: session.key,
            p_device_id: this.deviceId,
            p_period: String(periodNumber)
          })
        })

        let rpcRes = await callRpc()
        if (rpcRes.status === 404) {
          this._rpcSupport.getAuthorized = false
        } else if (rpcRes.ok) {
          let data = await rpcRes.json()
          if (typeof data?.tokens_balance === 'number') this._setTokenBalance(data.tokens_balance)

          if (!data?.success) {
            if (data?.error === 'DEVICE_MISMATCH') {
              this.logoutDueToDeviceConflict()
              return { success: false, error: 'DEVICE_MISMATCH' }
            }
            if (data?.error === 'INSUFFICIENT_TOKENS') {
              this._setTokenBalance(0)
              return { success: false, error: 'INSUFFICIENT_TOKENS', tokensBalance: 0 }
            }
            if (['INVALID_LICENSE', 'KEY_NOT_FOUND'].includes(data?.error)) {
              this.logout()
              return { success: false, error: 'KEY_DELETED' }
            }
          }

          // If SYNCING, ask Edge Worker to compute & store central signal, then re-read via RPC
          let workerFallbackSignal: GlobalSignal | null = null
          if (data?.success && (!data.signal || data.status === 'SYNCING')) {
            workerFallbackSignal = await this._triggerWorkerSignal(periodNumber)
            const retryRes = await callRpc()
            if (retryRes.ok) {
              data = await retryRes.json()
              if (typeof data?.tokens_balance === 'number') this._setTokenBalance(data.tokens_balance)
            }
          }

          const resolvedSignal = normalizeSignalRow(data?.signal || workerFallbackSignal)
          if (resolvedSignal) {
            return {
              success: resolvedSignal.issue_number === periodNumber,
              signal: resolvedSignal as AuthorizedPredictionResult['signal'],
              tokensBalance: typeof data?.tokens_balance === 'number' ? data.tokens_balance : this.getTokenBalance()
            }
          }
        }
      } catch { /* Fallback to legacy REST path */ }
    }

    // 2. Fallback path: check central signal first before deducting token
    let cloudSignal = await this.getGlobalSignal(periodNumber)
    if (!cloudSignal || !cloudSignal.predicted_type) {
      cloudSignal = await this._triggerWorkerSignal(periodNumber) || await this.getGlobalSignal(periodNumber)
    }

    if (!cloudSignal || !cloudSignal.predicted_type) {
      return { success: false, tokensBalance: this.getTokenBalance() }
    }

    const stake = cloudSignal.stake_units || (cloudSignal.tier === 'PASS' ? '0U' : (cloudSignal.is_sniper ? '2U' : '1U'))
    if (stake !== '0U') {
      const tokenResult = await this.consumeToken(periodNumber, cloudSignal.predicted_type)
      if (!tokenResult.success) {
        if (tokenResult.error === 'DEVICE_MISMATCH') return { success: false, error: 'DEVICE_MISMATCH' }
        if (tokenResult.error === 'INSUFFICIENT_TOKENS') return { success: false, error: 'INSUFFICIENT_TOKENS', tokensBalance: 0 }
      }
    }

    return {
      success: cloudSignal.issue_number === periodNumber,
      signal: normalizeSignalRow(cloudSignal) as AuthorizedPredictionResult['signal'],
      tokensBalance: this.getTokenBalance()
    }
  }

  /**
   * Publish quantum prediction to Supabase global_signals for cross-device parity
   */
  async publishGlobalSignal(signal: {
    issue_number: string
    predicted_type: string
    confidence: number
    status: string
    lucky_digits: [number, number] | number[]
    stake_units?: string
    strategy?: string
    reason?: string
    big_prob?: number
    small_prob?: number
    regime?: string
    pattern?: string
    is_sniper?: boolean
    engine_version?: string
  }): Promise<boolean> {
    try {
      const res = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/global_signals`, {
        method: 'POST',
        headers: {
          ...this._headers,
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify({
          ...signal,
          engine_version: signal.engine_version || 'gpt 6 astra',
          created_at: new Date().toISOString()
        })
      })
      return res.ok || res.status === 201
    } catch {
      return false
    }
  }

  /**
   * Settle past resolved draw outcomes in Supabase global_signals
   */
  async settlePastDrawsInSupabase(draws: Array<{ issue_number: string; actual_number?: number | null; actual_result?: string | null; result_type?: string | null }>): Promise<void> {
    if (!this._rpcSupport.tableSettle || !Array.isArray(draws) || draws.length === 0) return

    const patchPromises: Array<Promise<any>> = []
    for (const draw of draws.slice(0, 8)) {
      const issue = draw.issue_number
      if (!issue || this._settledIssuesCache.has(issue)) continue
      const num = draw.actual_number !== undefined && draw.actual_number !== null && !isNaN(Number(draw.actual_number))
        ? Number(draw.actual_number)
        : null
      const resType = num !== null
        ? (num >= 5 ? 'big' : 'small')
        : (draw.actual_result || draw.result_type ? String(draw.actual_result || draw.result_type).toLowerCase() : null)
      if (!resType) continue

      this._settledIssuesCache.add(issue)
      patchPromises.push(
        fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/global_signals?issue_number=eq.${encodeURIComponent(issue)}`, {
          method: 'PATCH',
          headers: this._headers,
          body: JSON.stringify({
            actual_result: resType,
            actual_number: num
          })
        }).then(res => {
          if (res.status === 401 || res.status === 403) {
            this._rpcSupport.tableSettle = false
          } else if (!res.ok) {
            this._settledIssuesCache.delete(issue)
          }
        }).catch(() => {
          this._settledIssuesCache.delete(issue)
        })
      )
    }

    if (patchPromises.length > 0) {
      if (this._settledIssuesCache.size > 400) {
        const keys = Array.from(this._settledIssuesCache)
        for (let i = 0; i < keys.length - 200; i++) this._settledIssuesCache.delete(keys[i])
      }
      await Promise.allSettled(patchPromises)
    }
  }


  /**
   * Fetch user's taken predictions history from Supabase token_ledger
   */
  async getUserTakenPredictions(limit = 60): Promise<TokenLedgerEntry[]> {
    const session = this.getSession()
    if (!session?.key) return []
    try {
      const res = await fetch(
        `${SUPABASE_CONFIG.API_URL}/rest/v1/token_ledger?license_key=eq.${encodeURIComponent(session.key)}&select=period_number,prediction_type,created_at&order=id.desc&limit=${limit}`,
        { headers: this._headers }
      )
      if (res.ok) {
        const rows = await res.json()
        if (Array.isArray(rows)) return rows as TokenLedgerEntry[]
      }
    } catch { /* noop */ }
    return []
  }

  /**
   * ============================================================================
   * ADMINISTRATIVE CONTROL SUITE (Admin Panel APIs)
   * ============================================================================
   */

  /**
   * Admin mutations require server-side service role credentials; client anon bundles must fail closed.
   */
  async getAllUserProfiles(): Promise<UserProfile[]> {
    return []
  }

  async createUserProfile(_licenseKey: string, _tokens: number = 100): Promise<{ success: boolean; message?: string }> {
    return { success: false, message: 'Admin mutations are disabled in public client bundle.' }
  }

  async creditUserTokens(_licenseKey: string, _amount: number): Promise<{ success: boolean; newBalance?: number; message?: string }> {
    return { success: false, message: 'Admin mutations are disabled in public client bundle.' }
  }

  async resetDeviceLock(_licenseKey: string): Promise<{ success: boolean; message?: string }> {
    return { success: false, message: 'Admin mutations are disabled in public client bundle.' }
  }

  async updateKeyStatus(_licenseKey: string, _status: 'active' | 'suspended' | 'revoked'): Promise<{ success: boolean }> {
    return { success: false }
  }

  async deleteLicenseKey(_licenseKey: string): Promise<{ success: boolean }> {
    return { success: false }
  }

  /**
   * Fetch recent global signals strictly filtered to lottery periods (paginated beyond 1k cap + RPC fallback)
   */
  async getRecentGlobalSignals(limit = 3000): Promise<GlobalSignal[]> {
    const target = Math.max(1, Math.min(5000, limit))
    const pageSize = 1000
    const collected: GlobalSignal[] = []

    try {
      let blocked = !this._rpcSupport.tableRead

      if (this._rpcSupport.tableRead) {
        const firstLimit = Math.min(pageSize, target)
        const firstRes = await fetch(
          `${SUPABASE_CONFIG.API_URL}/rest/v1/global_signals?issue_number=like.20*&order=issue_number.desc&limit=${firstLimit}&offset=0`,
          { headers: this._headers }
        )
        if (firstRes.status === 401 || firstRes.status === 403) {
          this._rpcSupport.tableRead = false
          blocked = true
        } else if (firstRes.ok) {
          const firstRows = await firstRes.json()
          if (Array.isArray(firstRows) && firstRows.length > 0) {
            for (const r of firstRows) {
              if (r.issue_number && String(r.issue_number).startsWith('20')) collected.push(r as GlobalSignal)
            }
            if (firstRows.length === firstLimit && target > pageSize) {
              const pageOffsets: number[] = []
              for (let offset = pageSize; offset < target; offset += pageSize) {
                pageOffsets.push(offset)
              }
              const pageResults = await Promise.all(
                pageOffsets.map(async offset => {
                  const batchLimit = Math.min(pageSize, target - offset)
                  const res = await fetch(
                    `${SUPABASE_CONFIG.API_URL}/rest/v1/global_signals?issue_number=like.20*&order=issue_number.desc&limit=${batchLimit}&offset=${offset}`,
                    { headers: this._headers }
                  )
                  if (!res.ok) return []
                  const rows = await res.json()
                  return Array.isArray(rows) ? rows : []
                })
              )
              for (const rows of pageResults) {
                for (const r of rows) {
                  if (r.issue_number && String(r.issue_number).startsWith('20')) collected.push(r as GlobalSignal)
                }
              }
            }
          }
        }
      }
      if (collected.length > 0 && !blocked) return collected

      if (this._rpcSupport.recentSettled) {
        const rpcRes = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/get_recent_settled_signals`, {
          method: 'POST',
          headers: this._headers,
          body: JSON.stringify({ p_limit: Math.min(1000, target) })
        })
        if (rpcRes.status === 404) {
          this._rpcSupport.recentSettled = false
        } else if (rpcRes.ok) {
          const rows = await rpcRes.json()
          if (Array.isArray(rows)) {
            return rows.filter((r: any) => r.issue_number && String(r.issue_number).startsWith('20')) as GlobalSignal[]
          }
        }
      }
    } catch { /* noop */ }
    return collected
  }

  /**
   * Fetch full recent token ledger entries
   */
  async getRecentTokenLedger(limit = 60): Promise<any[]> {
    try {
      const res = await fetch(
        `${SUPABASE_CONFIG.API_URL}/rest/v1/token_ledger?select=*&order=id.desc&limit=${limit}`,
        { headers: this._headers }
      )
      if (res.ok) {
        const rows = await res.json()
        if (Array.isArray(rows)) return rows
      }
    } catch { /* noop */ }
    return []
  }

  /**
   * Calculate aggregated admin statistics
   */
  async getAdminStats(): Promise<AdminStats> {
    const [profiles, signals] = await Promise.all([
      this.getAllUserProfiles(),
      this.getRecentGlobalSignals(5000)
    ])

    const totalKeys = profiles.length
    const activeKeys = profiles.filter(p => p.status === 'active' && p.tokens_balance > 0).length
    const totalTokensCirculating = profiles.reduce((sum, p) => sum + (Number(p.tokens_balance) || 0), 0)
    const boundDevicesCount = profiles.filter(p => !!p.active_device_id).length

    const settledSignals = signals.filter(s => !!s.actual_result && s.predicted_type !== 'HOLD')
    const winCount = settledSignals.filter(s => s.predicted_type?.toUpperCase() === s.actual_result?.toUpperCase()).length
    const winRate24h = settledSignals.length > 0 ? Math.round((winCount / settledSignals.length) * 100) : 0

    return {
      totalKeys,
      activeKeys,
      totalTokensCirculating,
      boundDevicesCount,
      signals24hCount: signals.length,
      winRate24h
    }
  }

  logoutDueToDeviceConflict(): void {
    safeStorage.removeItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY)
    alert('⚠️ ACCESS TERMINATED: This license key is locked to another device.')
    window.location.replace('/?reason=multi_device')
  }

  logout(): void {
    safeStorage.removeItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY)
    window.location.replace('/')
  }
}

export const supabaseClient = new SupabaseService()
