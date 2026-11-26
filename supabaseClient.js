/**
 * HIROTO AI — Supabase Database & Session Manager
 * Project: fvmbqikdomcjalladwmz
 * Features:
 * - Direct REST / RPC communication with Supabase
 * - Single-Device Session Lock (Strict Device ID Verification)
 * - 1-Token-Per-Prediction Accounting
 * - Resilient Local Fallback Engine
 */

const safeStorage = {
    _memory: {},
    getItem(key) {
        if (typeof localStorage !== "undefined") {
            try { return localStorage.getItem(key); } catch (e) { return null; }
        }
        return this._memory[key] || null;
    },
    setItem(key, val) {
        if (typeof localStorage !== "undefined") {
            try { localStorage.setItem(key, val); } catch (e) {}
        }
        this._memory[key] = String(val);
    },
    removeItem(key) {
        if (typeof localStorage !== "undefined") {
            try { localStorage.removeItem(key); } catch (e) {}
        }
        delete this._memory[key];
    }
};

export const SUPABASE_CONFIG = {
    PROJECT_REF: "fvmbqikdomcjalladwmz",
    API_URL: "https://fvmbqikdomcjalladwmz.supabase.co",
    ANON_KEY: safeStorage.getItem("hiroto_supabase_anon_key") || "sb_publishable_UNWum89AzkwnfNb2BoxdKA_otmSXn5c",
    DEFAULT_TOKENS: 100,
    STORAGE_SESSION_KEY: "hiroto_signals_session",
    STORAGE_DEVICE_KEY: "hiroto_device_id",
    STORAGE_TOKENS_KEY: "hiroto_tokens_balance"
};

class SupabaseService {
    constructor() {
        this.deviceId = this._getOrCreateDeviceId();
        this.session = this.getSession();
        this._rpcSupport = {
            consume: true,
            verifyDevice: true,
            getAuthorized: true,
            recentSettled: true,
            tableRead: true
        };
    }

    _getOrCreateDeviceId() {
        let id = safeStorage.getItem(SUPABASE_CONFIG.STORAGE_DEVICE_KEY);
        if (!id) {
            if (typeof crypto !== "undefined" && crypto.randomUUID) {
                id = `DEV-${crypto.randomUUID()}`;
            } else {
                id = `DEV-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`;
            }
            safeStorage.setItem(SUPABASE_CONFIG.STORAGE_DEVICE_KEY, id);
        }
        return id;
    }

    getSession() {
        try {
            const raw = safeStorage.getItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    getTokenBalance() {
        const session = this.getSession();
        if (session && typeof session.tokens_balance === "number") {
            return session.tokens_balance;
        }
        const cached = safeStorage.getItem(SUPABASE_CONFIG.STORAGE_TOKENS_KEY);
        return cached !== null ? parseInt(cached, 10) : SUPABASE_CONFIG.DEFAULT_TOKENS;
    }

    _setTokenBalance(count) {
        safeStorage.setItem(SUPABASE_CONFIG.STORAGE_TOKENS_KEY, String(count));
        const session = this.getSession();
        if (session) {
            session.tokens_balance = count;
            safeStorage.setItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY, JSON.stringify(session));
        }
    }

    /**
     * Authenticate License Key against Supabase & Enforce Single Device Lock
     * STRICT AUTHENTICATION: Only authorized keys stored in Supabase with tokens > 0 can enter.
     */
    async loginWithKey(licenseKey) {
        const cleanKey = licenseKey ? licenseKey.trim().toUpperCase() : "";
        if (!cleanKey) {
            return { success: false, message: "Please enter a license key." };
        }
        const deviceId = this.deviceId;
        const deviceName = (typeof navigator !== "undefined" && navigator.userAgent && navigator.userAgent.includes("Mobile")) ? "Mobile Device" : "Workstation";

        try {
            const rpcRes = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/auth_license_device`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "apikey": SUPABASE_CONFIG.ANON_KEY,
                    "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`
                },
                body: JSON.stringify({
                    p_license_key: cleanKey,
                    p_device_id: deviceId,
                    p_device_name: deviceName
                })
            });

            if (rpcRes.ok) {
                const data = await rpcRes.json();
                if (!data || !data.success) {
                    return {
                        success: false,
                        code: data?.code || "AUTH_FAILED",
                        message: data?.message || "Invalid license key. Please check and retry."
                    };
                }
                const tokenBalance = parseInt(data.tokens_balance, 10);
                if (isNaN(tokenBalance) || tokenBalance <= 0) {
                    return {
                        success: false,
                        code: "KEY_ENDED",
                        message: "This key has ended: 0 tokens remaining. Please recharge."
                    };
                }
                const session = {
                    key: cleanKey,
                    tokens_balance: tokenBalance,
                    deviceId: deviceId,
                    status: data.status || "active",
                    syncedWithCloud: true,
                    loginTime: new Date().toISOString()
                };
                safeStorage.setItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY, JSON.stringify(session));
                this._setTokenBalance(tokenBalance);
                return { success: true, session };
            }

            if (rpcRes.status !== 404) {
                return { success: false, message: `Authentication server responded with error ${rpcRes.status}.` };
            }

            const res = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/user_profiles?license_key=eq.${encodeURIComponent(cleanKey)}`, {
                method: "GET",
                headers: {
                    "apikey": SUPABASE_CONFIG.ANON_KEY,
                    "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`
                }
            });

            if (!res.ok) {
                return { success: false, message: `Authentication server responded with error ${res.status}.` };
            }

            const rows = await res.json();
            if (!Array.isArray(rows) || rows.length === 0) {
                return {
                    success: false,
                    code: "KEY_NOT_FOUND",
                    message: "Invalid license key. Key does not exist in database."
                };
            }

            const user = rows[0];

            // 1. Check if revoked or deleted
            if (user.status === "revoked" || user.status === "deleted") {
                return {
                    success: false,
                    code: "KEY_REVOKED",
                    message: "Access Denied: This license key has been deleted or revoked by administration."
                };
            }

            // 2. Token-Only Validity: A key strictly ends when tokens reach 0
            const tokenBalance = parseInt(user.tokens_balance, 10);
            if (isNaN(tokenBalance) || tokenBalance <= 0 || user.status === "ended") {
                // Update status in Supabase to ended
                fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/user_profiles?license_key=eq.${encodeURIComponent(cleanKey)}`, {
                    method: "PATCH",
                    headers: {
                        "apikey": SUPABASE_CONFIG.ANON_KEY,
                        "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`,
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({ status: "ended", tokens_balance: 0 })
                }).catch(() => {});

                return {
                    success: false,
                    code: "KEY_ENDED",
                    message: "This key has ended: 0 tokens remaining. Please recharge or generate a new key."
                };
            }

            // 3. Strict Single Device Enforcement:
            // Check if key is already locked to a different device
            if (user.active_device_id && user.active_device_id !== deviceId) {
                return {
                    success: false,
                    code: "DEVICE_LOCKED",
                    message: "🔒 ACCESS DENIED: This license key is already locked to another device. Only 1 device is permitted per key. Reset device lock in Key Master to transfer."
                };
            }

            // 4. Bind key to this device (if unbound) and update activity
            await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/user_profiles?license_key=eq.${encodeURIComponent(cleanKey)}`, {
                method: "PATCH",
                headers: {
                    "apikey": SUPABASE_CONFIG.ANON_KEY,
                    "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    active_device_id: deviceId,
                    device_name: deviceName,
                    status: "active",
                    last_login_at: new Date().toISOString(),
                    last_active_at: new Date().toISOString()
                })
            });

            const session = {
                key: cleanKey,
                tokens_balance: tokenBalance,
                deviceId: deviceId,
                status: "active",
                syncedWithCloud: true,
                loginTime: new Date().toISOString()
            };

            safeStorage.setItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY, JSON.stringify(session));
            this._setTokenBalance(tokenBalance);
            return { success: true, session };

        } catch (err) {
            console.error("[Supabase Auth] Network connection error:", err);
            return {
                success: false,
                message: "Authentication server unreachable. Please check your network connection."
            };
        }
    }

    /**
     * Consume 1 Token for a Prediction Round
     * Returns: { success: boolean, remainingTokens: number, error?: string }
     */
    async consumeToken(periodNumber, predictionType) {
        const session = this.getSession();
        if (!session || !session.key) {
            return { success: false, error: "AUTH_REQUIRED" };
        }

        const deviceId = this.deviceId;
        const currentTokens = this.getTokenBalance();

        if (currentTokens <= 0) {
            return {
                success: false,
                error: "INSUFFICIENT_TOKENS",
                remainingTokens: 0,
                message: "Tokens depleted. 1 token is required per prediction."
            };
        }

        const ledgerKey = `hiroto_deducted_${periodNumber}`;
        const alreadyDeductedLocally = !!safeStorage.getItem(ledgerKey);

        // Try Supabase RPC for cloud-synchronized token deduction & device lock
        if (this._rpcSupport.consume) {
            try {
                const res = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/consume_prediction_token`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "apikey": SUPABASE_CONFIG.ANON_KEY,
                        "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`
                    },
                    body: JSON.stringify({
                        p_license_key: session.key,
                        p_device_id: deviceId,
                        p_period: String(periodNumber),
                        p_prediction_type: predictionType
                    })
                });

                if (res.status === 404) {
                    this._rpcSupport.consume = false;
                } else if (res.ok) {
                    const data = await res.json();
                    if (data && data.success) {
                        safeStorage.setItem(ledgerKey, "1");
                        this._setTokenBalance(data.tokens_balance);
                        return { success: true, remainingTokens: data.tokens_balance, deducted: data.deducted };
                    } else if (data && data.error === "DEVICE_MISMATCH") {
                        this.logoutDueToDeviceConflict();
                        return { success: false, error: "DEVICE_MISMATCH" };
                    } else if (data && data.error === "INSUFFICIENT_TOKENS") {
                        this._setTokenBalance(0);
                        return { success: false, error: "INSUFFICIENT_TOKENS", remainingTokens: 0 };
                    } else if (data && (data.error === "KEY_NOT_FOUND" || data.error === "INVALID_KEY" || data.error === "KEY_DELETED")) {
                        this.logout();
                        return { success: false, error: "KEY_DELETED" };
                    }
                }
            } catch (e) {}
        }

        if (alreadyDeductedLocally) {
            return { success: true, remainingTokens: currentTokens, deducted: 0 };
        }

        return {
            success: false,
            error: "RPC_UNAVAILABLE",
            remainingTokens: currentTokens,
            deducted: 0
        };
    }

    /**
     * Real-time Device Lock & Token Verification (SECURITY DEFINER RPC with fallback)
     */
    async verifyDeviceSession() {
        const session = this.getSession();
        if (!session || !session.key) return { valid: false };

        try {
            let needsFallback = !this._rpcSupport.verifyDevice;

            if (this._rpcSupport.verifyDevice) {
                const rpcRes = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/verify_single_device`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "apikey": SUPABASE_CONFIG.ANON_KEY,
                        "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`
                    },
                    body: JSON.stringify({
                        p_license_key: session.key,
                        p_device_id: this.deviceId
                    })
                });

                if (rpcRes.ok) {
                    const data = await rpcRes.json();
                    if (data && data.valid) {
                        if (typeof data.tokens_balance === "number") this._setTokenBalance(data.tokens_balance);
                        return { valid: true };
                    }
                    if (data && data.reason === "DEVICE_MISMATCH") {
                        this.logoutDueToDeviceConflict();
                        return { valid: false, reason: "DEVICE_MISMATCH" };
                    }
                    if (data && (data.reason === "KEY_NOT_FOUND" || data.reason === "INACTIVE")) {
                        this.logout();
                        return { valid: false, reason: data.reason };
                    }
                } else if (rpcRes.status === 404) {
                    this._rpcSupport.verifyDevice = false;
                    needsFallback = true;
                }
            }

            if (needsFallback) {
                const res = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/user_profiles?license_key=eq.${encodeURIComponent(session.key)}&select=active_device_id,tokens_balance,status`, {
                    method: "GET",
                    headers: {
                        "apikey": SUPABASE_CONFIG.ANON_KEY,
                        "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`
                    }
                });

                if (res.ok) {
                    const rows = await res.json();
                    if (!Array.isArray(rows) || rows.length === 0) {
                        this.logout();
                        return { valid: false, reason: "DELETED" };
                    }
                    const row = rows[0];
                    if (row.active_device_id && row.active_device_id !== this.deviceId) {
                        this.logoutDueToDeviceConflict();
                        return { valid: false, reason: "DEVICE_MISMATCH" };
                    }
                    if (row.status === "ended" || row.status === "revoked" || row.status === "deleted" || row.tokens_balance <= 0) {
                        this.logout();
                        return { valid: false, reason: "ENDED" };
                    }
                    if (typeof row.tokens_balance === "number") {
                        this._setTokenBalance(row.tokens_balance);
                    }
                    return { valid: true };
                }
            }
        } catch (e) {
            console.error("Device verification error:", e);
        }

        return { valid: true };
    }

    /**
     * Fetch Central 24/7 Global Signal from Cloud (Single Source of Truth)
     */
    async getGlobalSignal(periodNumber) {
        if (!periodNumber) return null;
        try {
            const res = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/global_signals?issue_number=eq.${encodeURIComponent(periodNumber)}&select=*`, {
                headers: {
                    "apikey": SUPABASE_CONFIG.ANON_KEY,
                    "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`
                }
            });
            if (res.ok) {
                const rows = await res.json();
                if (Array.isArray(rows) && rows.length > 0) {
                    return rows[0];
                }
            }
        } catch (e) {}
        return null;
    }

    /**
     * Fetch recent global signals strictly filtered to lottery periods (paginated beyond 1k cap + RPC fallback)
     */
    async getRecentGlobalSignals(limit = 3000) {
        const headers = {
            "apikey": SUPABASE_CONFIG.ANON_KEY,
            "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`
        };
        const target = Math.max(1, Math.min(5000, limit));
        const pageSize = 1000;
        const collected = [];

        try {
            let blocked = !this._rpcSupport.tableRead;
            if (this._rpcSupport.tableRead) {
                const firstLimit = Math.min(pageSize, target);
                const firstRes = await fetch(
                    `${SUPABASE_CONFIG.API_URL}/rest/v1/global_signals?issue_number=like.20*&order=issue_number.desc&limit=${firstLimit}&offset=0`,
                    { headers }
                );
                if (firstRes.status === 401 || firstRes.status === 403) {
                    this._rpcSupport.tableRead = false;
                    blocked = true;
                } else if (firstRes.ok) {
                    const firstRows = await firstRes.json();
                    if (Array.isArray(firstRows) && firstRows.length > 0) {
                        for (const r of firstRows) {
                            if (r.issue_number && String(r.issue_number).startsWith("20")) collected.push(r);
                        }
                        if (firstRows.length === firstLimit && target > pageSize) {
                            const offsets = [];
                            for (let offset = pageSize; offset < target; offset += pageSize) offsets.push(offset);
                            const pageResults = await Promise.all(
                                offsets.map(async offset => {
                                    const batchLimit = Math.min(pageSize, target - offset);
                                    const res = await fetch(
                                        `${SUPABASE_CONFIG.API_URL}/rest/v1/global_signals?issue_number=like.20*&order=issue_number.desc&limit=${batchLimit}&offset=${offset}`,
                                        { headers }
                                    );
                                    if (!res.ok) return [];
                                    const rows = await res.json();
                                    return Array.isArray(rows) ? rows : [];
                                })
                            );
                            for (const rows of pageResults) {
                                for (const r of rows) {
                                    if (r.issue_number && String(r.issue_number).startsWith("20")) collected.push(r);
                                }
                            }
                        }
                    }
                }
            }
            if (collected.length > 0 && !blocked) return collected;

            // Settled history RPC fallback when direct REST select on global_signals is locked by RLS
            if (this._rpcSupport.recentSettled) {
                const rpcRes = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/get_recent_settled_signals`, {
                    method: "POST",
                    headers: { ...headers, "Content-Type": "application/json" },
                    body: JSON.stringify({ p_limit: Math.min(1000, target) })
                });
                if (rpcRes.status === 404) {
                    this._rpcSupport.recentSettled = false;
                } else if (rpcRes.ok) {
                    const rows = await rpcRes.json();
                    if (Array.isArray(rows)) {
                        return rows.filter(r => r.issue_number && String(r.issue_number).startsWith("20"));
                    }
                }
            }
        } catch (e) {}
        return collected;
    }

    async _triggerWorkerSignal(periodNumber) {
        try {
            const workerController = new AbortController();
            const workerTimeout = setTimeout(() => workerController.abort(), 6000);
            const workerRes = await fetch(`https://hiroto-engine-worker.diveshsah2.workers.dev/signal?period=${encodeURIComponent(periodNumber)}`, {
                signal: workerController.signal,
                cache: "no-store"
            });
            clearTimeout(workerTimeout);
            if (workerRes.ok) {
                const workerJson = await workerRes.json();
                if (workerJson && workerJson.data && workerJson.data.success !== false && workerJson.data.prediction && workerJson.data.period === periodNumber) {
                    const d = workerJson.data;
                    return {
                        issue_number: d.period || periodNumber,
                        predicted_type: d.prediction,
                        confidence: d.confidence || 55,
                        status: d.status || "CLEARED",
                        lucky_digits: d.luckyDigits || d.lucky_digits || [7, 8],
                        stake_units: d.recommendedStake || d.stake_units || (d.tier === "PASS" ? "0U" : (d.isSniper || d.tier === "SNIPER" ? "2U" : "1U")),
                        strategy: d.strategy || (d.tier === "PASS" ? "0U [PASS] Filter Gate" : (d.isSniper || d.tier === "SNIPER" ? "Ultra-Sniper Holographic Stacker" : "ASTRA PRO v6.0 Holographic Stacker")),
                        reason: d.reason || "Edge Ensemble Convergence",
                        big_prob: d.bigProb !== undefined ? d.bigProb : 50,
                        small_prob: d.smallProb !== undefined ? d.smallProb : 50,
                        regime: d.regime || "mixed",
                        pattern: d.pattern || "Standard",
                        is_sniper: !!(d.isSniper || d.is_sniper || d.tier === "SNIPER"),
                        tier: (d.tier === "PASS" || d.recommendedStake === "0U" || d.stake_units === "0U") ? "PASS" : ((d.isSniper || d.is_sniper || d.tier === "SNIPER") ? "SNIPER" : (d.tier || "STANDARD")),
                        engine_version: d.engine_version || "gpt 6 astra",
                        created_at: new Date().toISOString()
                    };
                }
            }
        } catch (e) {}
        return null;
    }

    /**
     * Zero-Leak Secure RPC: Get Authorized Prediction (skips token deduction for SYNCING / 0U PASS)
     */
    async getAuthorizedPrediction(periodNumber) {
        const session = this.getSession();
        if (!session || !session.key) return { success: false, error: "AUTH_REQUIRED" };

        if (this._rpcSupport.getAuthorized) {
            try {
                const callRpc = async () => fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/rpc/get_authorized_prediction`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "apikey": SUPABASE_CONFIG.ANON_KEY,
                        "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`
                    },
                    body: JSON.stringify({
                        p_license_key: session.key,
                        p_device_id: this.deviceId,
                        p_period: String(periodNumber)
                    })
                });

                let rpcRes = await callRpc();
                if (rpcRes.status === 404) {
                    this._rpcSupport.getAuthorized = false;
                } else if (rpcRes.ok) {
                    let data = await rpcRes.json();
                    if (typeof data?.tokens_balance === "number") this._setTokenBalance(data.tokens_balance);

                    if (!data?.success) {
                        if (data?.error === "DEVICE_MISMATCH") {
                            this.logoutDueToDeviceConflict();
                            return { success: false, error: "DEVICE_MISMATCH" };
                        }
                        if (data?.error === "INSUFFICIENT_TOKENS") {
                            this._setTokenBalance(0);
                            return { success: false, error: "INSUFFICIENT_TOKENS", tokensBalance: 0 };
                        }
                    }

                    let workerFallback = null;
                    if (data?.success && (!data.signal || data.status === "SYNCING")) {
                        workerFallback = await this._triggerWorkerSignal(periodNumber);
                        const retryRes = await callRpc();
                        if (retryRes.ok) {
                            data = await retryRes.json();
                            if (typeof data?.tokens_balance === "number") this._setTokenBalance(data.tokens_balance);
                        }
                    }

                    const sig = data?.signal || workerFallback;
                    if (sig && sig.predicted_type) {
                        return {
                            success: true,
                            signal: sig,
                            tokensBalance: typeof data?.tokens_balance === "number" ? data.tokens_balance : this.getTokenBalance()
                        };
                    }
                }
            } catch (e) {}
        }

        // Fallback if RPC not yet pushed: inspect signal BEFORE deducting tokens
        let cloudSignal = await this.getGlobalSignal(periodNumber);
        if (!cloudSignal || !cloudSignal.predicted_type) {
            cloudSignal = await this._triggerWorkerSignal(periodNumber) || await this.getGlobalSignal(periodNumber);
        }

        if (!cloudSignal || !cloudSignal.predicted_type) {
            return { success: false, tokensBalance: this.getTokenBalance() };
        }

        const stake = cloudSignal.stake_units || (cloudSignal.tier === "PASS" ? "0U" : (cloudSignal.is_sniper ? "2U" : "1U"));
        if (stake !== "0U") {
            const tokenResult = await this.consumeToken(periodNumber, cloudSignal.predicted_type);
            if (!tokenResult.success) {
                if (tokenResult.error === "DEVICE_MISMATCH") return { success: false, error: "DEVICE_MISMATCH" };
                if (tokenResult.error === "INSUFFICIENT_TOKENS") return { success: false, error: "INSUFFICIENT_TOKENS", tokensBalance: 0 };
            }
        }

        return {
            success: !!cloudSignal,
            signal: cloudSignal,
            tokensBalance: this.getTokenBalance()
        };
    }

    /**
     * Fetch user's taken predictions history from Supabase token_ledger
     */
    async getUserTakenPredictions(limit = 60) {
        const session = this.getSession();
        if (!session || !session.key) return [];
        try {
            const res = await fetch(`${SUPABASE_CONFIG.API_URL}/rest/v1/token_ledger?license_key=eq.${encodeURIComponent(session.key)}&select=period_number,prediction_type,created_at&order=id.desc&limit=${limit}`, {
                headers: {
                    "apikey": SUPABASE_CONFIG.ANON_KEY,
                    "Authorization": `Bearer ${SUPABASE_CONFIG.ANON_KEY}`
                }
            });
            if (res.ok) {
                const rows = await res.json();
                if (Array.isArray(rows)) return rows;
            }
        } catch (e) {}
        return [];
    }

    /**
     * Force logout when multi-device conflict is detected
     */
    logoutDueToDeviceConflict() {
        safeStorage.removeItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY);
        alert("⚠️ ACCESS TERMINATED: This license key is locked to another device. Multi-device access is prohibited.");
        window.location.replace("/index.html?reason=multi_device");
    }

    /**
     * Manual Logout
     */
    logout() {
        safeStorage.removeItem(SUPABASE_CONFIG.STORAGE_SESSION_KEY);
        window.location.replace("/index.html");
    }
}

export const supabaseClient = new SupabaseService();
