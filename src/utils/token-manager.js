const axios = require('axios')
const { sha256Encrypt, JwtDecode, jitter, generateUUID } = require('./tools')
const { logger } = require('./logger')
const { applyProxyToAxiosConfig, getChatBaseUrl, getAuthBaseUrl } = require('./proxy-helper')
const { buildRequestHeaders, extractUrlOrigin, LEGACY_UA } = require('./header-profile')
const { generateDeterministicFingerprint } = require('./fingerprint')

/**
 * 规范化登录接口响应，兼容 Qwen v2 ({ success, data: { access_token | token, expires_at } })
 * 与旧版/本地测试桩 ({ token })。
 * @param {*} data - 上游响应体
 * @returns {{ ok: boolean, token: string|null, expiresAt: number|null, code: string|null, details: string|null }}
 */
function normalizeSigninResponse(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return {
            ok: false,
            token: null,
            expiresAt: null,
            code: 'INVALID_RESPONSE',
            details: '非 JSON 或空登录响应'
        }
    }

    if (data.success === false) {
        const errObj = (data.data && typeof data.data === 'object' && !Array.isArray(data.data))
            ? data.data
            : data
        return {
            ok: false,
            token: null,
            expiresAt: null,
            code: String(errObj.code || data.code || 'SIGNIN_FAILED'),
            details: String(errObj.details || errObj.message || data.details || data.message || '登录被上游拒绝')
        }
    }

    const payload = (data.data && typeof data.data === 'object' && !Array.isArray(data.data))
        ? data.data
        : data

    const rawToken = typeof payload.access_token === 'string' && payload.access_token.trim()
        ? payload.access_token.trim()
        : (typeof payload.token === 'string' && payload.token.trim() ? payload.token.trim() : null)

    if (!rawToken) {
        return {
            ok: false,
            token: null,
            expiresAt: null,
            code: 'MISSING_TOKEN',
            details: '登录响应缺少有效令牌'
        }
    }

    let expiresAt = null
    const rawExp = payload.expires_at ?? payload.expiresAt
    if (typeof rawExp === 'number' && Number.isFinite(rawExp) && rawExp > 0) {
        expiresAt = rawExp > 1e12 ? Math.floor(rawExp / 1000) : Math.floor(rawExp)
    }

    return {
        ok: true,
        token: rawToken,
        expiresAt,
        code: null,
        details: null
    }
}

/**
 * 构造发往 Qwen 认证服务 /api/v2/auths/signin 的标准浏览器请求头。
 * @param {string} email
 * @param {Object} [account]
 * @returns {Object}
 */
function buildLoginHeaders(email, account) {
    const chatBaseUrl = getChatBaseUrl()
    const authBaseUrl = getAuthBaseUrl()
    let effectiveAccount = account || null

    if ((!effectiveAccount || !effectiveAccount.fingerprint) && typeof email === 'string' && email.trim()) {
        try {
            effectiveAccount = {
                ...(effectiveAccount || {}),
                email: email.trim(),
                fingerprint: generateDeterministicFingerprint(email.trim())
            }
        } catch (_) {
            // 指纹生成异常时退回 buildRequestHeaders 默认浏览器头
        }
    }

    return buildRequestHeaders(effectiveAccount, {
        chatBaseUrl,
        targetBaseUrl: authBaseUrl,
        accept: 'application/json',
        refererPath: '/',
        extra: {
            'x-request-id': generateUUID(),
            'x-request-origin': extractUrlOrigin(chatBaseUrl)
        }
    })
}

/**
 * 令牌管理器
 * 负责令牌的获取、验证、刷新等操作
 */
class TokenManager {
    constructor(options = {}) {
        // Legacy default kept for backward compatibility
        this.defaultHeaders = {
            'User-Agent': LEGACY_UA
        }
        // 可注入时钟，便于离线测试精确控制短 TTL 与过期边界
        this._nowMs = typeof options.nowMs === 'function' ? options.nowMs : () => Date.now()
        // 按账号邮箱合并并发刷新请求，避免短 TTL 或并发触发重复登录
        this._inFlightRefreshes = new Map()
    }

    _nowSeconds() {
        return Math.floor(this._nowMs() / 1000)
    }

    /**
     * 获取登录端点（对齐 Qwen Web 0.3.65 auth.qwen.ai/api/v2/auths/signin）
     * @returns {string} 登录端点URL
     */
    get loginEndpoint() {
        return `${getAuthBaseUrl()}/api/v2/auths/signin`
    }

    /**
     * 结构化登录接口：返回经过验证的令牌与过期时间戳（Unix 秒）。
     * 显式禁用重定向（maxRedirects: 0），防止 307/308 将凭证转发到其他服务；
     * 日志仅记录脱敏状态码/错误码，不输出密码、令牌、Cookie 或原始上游 details。
     * @param {string} email - 邮箱
     * @param {string} password - 密码
     * @param {Object} [account] - 账户对象（用于解析账号级代理和指纹；为空时回退到全局 PROXY_URL）
     * @returns {Promise<{ ok: boolean, token: string|null, expiresAt: number|null, code: string|null }>}
     */
    async loginWithMeta(email, password, account) {
        try {
            const headers = buildLoginHeaders(email, account)
            const requestConfig = {
                headers,
                timeout: 10000, // 10秒超时
                maxRedirects: 0
            }

            applyProxyToAxiosConfig(requestConfig, account)

            const response = await axios.post(this.loginEndpoint, {
                email: email,
                password: sha256Encrypt(password)
            }, requestConfig)

            if (response.status >= 300 && response.status < 400) {
                logger.error(`${email} 登录失败 (REDIRECT_${response.status})`, 'AUTH')
                return { ok: false, token: null, expiresAt: null, code: `REDIRECT_${response.status}` }
            }

            const normalized = normalizeSigninResponse(response.data)
            if (normalized.ok && normalized.token) {
                const resolvedExpiresAt = this.resolveTokenExpiry(normalized.token, normalized.expiresAt)
                if (!resolvedExpiresAt) {
                    logger.error(`${email} 登录失败 (INVALID_TOKEN_EXPIRY)`, 'AUTH')
                    return { ok: false, token: null, expiresAt: null, issuedAt: null, code: 'INVALID_TOKEN_EXPIRY' }
                }
                const issuedAt = this._extractIssuedAt(normalized.token) ?? this._nowSeconds()
                // 不记录令牌本身：日志可能落盘或被采集，令牌可直接冒充该账户
                logger.success(`${email} 登录成功`, 'AUTH')
                return { ok: true, token: normalized.token, expiresAt: resolvedExpiresAt, issuedAt, code: null }
            }

            logger.error(`${email} 登录失败 (${normalized.code})`, 'AUTH')
            return { ok: false, token: null, expiresAt: null, issuedAt: null, code: normalized.code }
        } catch (error) {
            if (error.response) {
                const status = error.response.status
                if (status >= 300 && status < 400) {
                    logger.error(`${email} 登录失败 (REDIRECT_${status})`, 'AUTH')
                    return { ok: false, token: null, expiresAt: null, issuedAt: null, code: `REDIRECT_${status}` }
                }
                const parsed = normalizeSigninResponse(error.response.data)
                const codeSuffix = parsed.code && parsed.code !== 'INVALID_RESPONSE' && parsed.code !== 'MISSING_TOKEN'
                    ? `, ${parsed.code}`
                    : ''
                logger.error(`${email} 登录失败 (${status}${codeSuffix})`, 'AUTH')
                return { ok: false, token: null, expiresAt: null, issuedAt: null, code: parsed.code || `HTTP_${status}` }
            } else if (error.request) {
                logger.error(`${email} 登录失败: 网络请求超时或无响应`, 'AUTH')
                return { ok: false, token: null, expiresAt: null, issuedAt: null, code: 'NETWORK_ERROR' }
            } else {
                logger.error(`${email} 登录失败: ${error.code || 'REQUEST_ERROR'}`, 'AUTH')
                return { ok: false, token: null, expiresAt: null, issuedAt: null, code: error.code || 'REQUEST_ERROR' }
            }
        }
    }

    _extractIssuedAt(token) {
        try {
            const decoded = JwtDecode(token)
            if (decoded && typeof decoded.iat === 'number' && Number.isFinite(decoded.iat)) {
                return Math.floor(decoded.iat)
            }
        } catch (_) {
            // 非 JWT 不透明令牌无 iat
        }
        return null
    }

    /**
     * 用户登录获取令牌（保持原有 string|null 返回契约）
     * @param {string} email - 邮箱
     * @param {string} password - 密码
     * @param {Object} [account] - 账户对象（用于解析账号级代理和指纹；为空时回退到全局 PROXY_URL）
     * @returns {Promise<string|null>} 令牌或null
     */
    async login(email, password, account) {
        const result = await this.loginWithMeta(email, password, account)
        return result.ok ? result.token : null
    }

    /**
     * 解析并校验令牌有效截止时间（Unix 秒）。
     * 同时兼容上游 v2 返回的 expires_at 与 JWT 内置 exp；两者均存在时取较早者；
     * 明确提供了已过期的截止时间时立刻判为失效（绝不回退到更晚的 JWT exp 延长有效期）；
     * 无法确定有效未来截止时间时返回 null，绝不虚构过期时间。
     * @param {string} token
     * @param {number|null} [reportedExpiresAt]
     * @returns {number|null}
     */
    resolveTokenExpiry(token, reportedExpiresAt = null) {
        if (!token || typeof token !== 'string') return null
        const now = this._nowSeconds()

        const hasReported = reportedExpiresAt !== undefined && reportedExpiresAt !== null
        let reportedExp = null
        if (hasReported) {
            if (typeof reportedExpiresAt !== 'number' || !Number.isFinite(reportedExpiresAt)) {
                return null
            }
            reportedExp = Math.floor(reportedExpiresAt)
            if (reportedExp <= now) {
                return null // 上游明确返回的截止时间已过期，不得回退 JWT exp 延长
            }
        }

        let jwtExp = null
        try {
            const decoded = JwtDecode(token)
            if (decoded && typeof decoded.exp === 'number' && Number.isFinite(decoded.exp)) {
                if (decoded.exp <= now) {
                    return null // JWT 本身已过期，不能用外部字段延长
                }
                jwtExp = Math.floor(decoded.exp)
            }
        } catch (_) {
            // 非 JWT 不透明令牌：仅在 reportedExp 有效且位于未来时接受
        }

        if (jwtExp !== null && reportedExp !== null) {
            return Math.min(jwtExp, reportedExp)
        }
        if (reportedExp !== null) {
            return reportedExp
        }
        if (jwtExp !== null) {
            return jwtExp
        }
        return null
    }

    /**
     * 验证令牌是否有效。
     * 严格区分「未提供外部截止时间」与「已提供但已过期」：
     * 若外部持久化 expires 已过期，即便 JWT exp 仍在未来也必须判为失效，绝不自动续命。
     * @param {string} token - 令牌
     * @param {number|null} [fallbackExpires] - 已验证的外部过期时间戳（Unix 秒，如 v2 expires_at）
     * @returns {Object|null} 解码后的令牌信息或null
     */
    validateToken(token, fallbackExpires = null) {
        try {
            if (!token) return null
            const now = this._nowSeconds()

            const hasExplicitFallback = fallbackExpires !== undefined && fallbackExpires !== null
            let explicitExp = null
            if (hasExplicitFallback) {
                if (typeof fallbackExpires !== 'number' || !Number.isFinite(fallbackExpires)) {
                    return null
                }
                explicitExp = Math.floor(fallbackExpires)
                if (explicitExp <= now) {
                    return null // 明确的截止时间已过期，不允许回退到更晚的 JWT exp
                }
            }

            let decoded = null
            try {
                decoded = JwtDecode(token)
            } catch (_) {
                decoded = null
            }

            if (decoded && typeof decoded.exp === 'number' && Number.isFinite(decoded.exp)) {
                if (decoded.exp <= now) {
                    return null // JWT 已过期
                }
                const effectiveExp = explicitExp !== null
                    ? Math.min(Math.floor(decoded.exp), explicitExp)
                    : Math.floor(decoded.exp)
                return effectiveExp === decoded.exp ? decoded : { ...decoded, exp: effectiveExp }
            }

            if (explicitExp !== null) {
                return { exp: explicitExp }
            }

            return null
        } catch (error) {
            logger.error('令牌验证失败', 'TOKEN', '', error.message || '')
            return null
        }
    }

    /**
     * 检查令牌是否即将过期。
     * 当存在有效签发时间（JWT iat 或内存记录的 issuedAt）时，按总有效期的 25% 上限（最低 60 秒）自适应缩放阈值，
     * 防止短期令牌（如 15 分钟 TTL）在固定 24 小时阈值下形成每分钟重复刷新循环；
     * 对无签发时间的长期 JWT 保留原有 thresholdHours 语义。
     * @param {string} token - 令牌
     * @param {number} thresholdHours - 过期阈值（小时）
     * @param {number|null} [fallbackExpires] - 已验证的外部过期时间戳（Unix 秒）
     * @param {number|null} [issuedAt] - 内存记录的令牌签发时间（Unix 秒，用于缺少 iat 的短 TTL 令牌）
     * @returns {boolean} 是否即将过期
     */
    isTokenExpiringSoon(token, thresholdHours = 6, fallbackExpires = null, issuedAt = null) {
        const decoded = this.validateToken(token, fallbackExpires)
        if (!decoded) return true // 无效令牌视为即将过期

        const now = this._nowSeconds()
        const requestedThreshold = Math.max(0, Number(thresholdHours) || 0) * 60 * 60
        let effectiveThreshold = requestedThreshold

        const effectiveIat = (typeof decoded.iat === 'number' && Number.isFinite(decoded.iat))
            ? Math.floor(decoded.iat)
            : (typeof issuedAt === 'number' && Number.isFinite(issuedAt) ? Math.floor(issuedAt) : null)

        if (effectiveIat !== null && decoded.exp > effectiveIat) {
            const totalLifetime = decoded.exp - effectiveIat
            const adaptiveCap = Math.max(60, Math.floor(totalLifetime * 0.25))
            effectiveThreshold = Math.min(requestedThreshold, adaptiveCap)
        }

        return decoded.exp - now < effectiveThreshold
    }

    /**
     * 获取令牌剩余有效时间（秒）
     * @param {string} token - 令牌
     * @param {number|null} [fallbackExpires] - 已验证的外部过期时间戳（Unix 秒）
     * @returns {number} 剩余秒数，-1表示无效令牌
     */
    getTokenRemainingSeconds(token, fallbackExpires = null) {
        const decoded = this.validateToken(token, fallbackExpires)
        if (!decoded) return -1

        const now = this._nowSeconds()
        return Math.max(0, decoded.exp - now)
    }

    /**
     * 格式化剩余有效期（>=1小时显示小时，<1小时显示分钟，<1分钟显示秒）
     * @param {string} token
     * @param {number|null} [fallbackExpires]
     * @returns {string}
     */
    formatTokenRemainingTime(token, fallbackExpires = null) {
        const remainingSeconds = this.getTokenRemainingSeconds(token, fallbackExpires)
        if (remainingSeconds < 0) return '无效'
        if (remainingSeconds >= 3600) {
            return `${Math.round(remainingSeconds / 3600)}小时`
        }
        if (remainingSeconds >= 60) {
            return `${Math.round(remainingSeconds / 60)}分钟`
        }
        return `${remainingSeconds}秒`
    }

    /**
     * 获取令牌剩余有效时间（小时）
     * @param {string} token - 令牌
     * @param {number|null} [fallbackExpires] - 已验证的外部过期时间戳（Unix 秒）
     * @returns {number} 剩余小时数，-1表示无效令牌
     */
    getTokenRemainingHours(token, fallbackExpires = null) {
        const remainingSeconds = this.getTokenRemainingSeconds(token, fallbackExpires)
        if (remainingSeconds < 0) return -1

        return Math.max(0, Math.round(remainingSeconds / 3600))
    }

    /**
     * 刷新单个账户的令牌（同一账号并发调用合并为一次上游登录）
     * @param {Object} account - 账户对象 {email, password, token, expires}
     * @returns {Promise<Object|null>} 更新后的账户对象或null
     */
    async refreshToken(account) {
        if (!account || !account.email) return null
        const key = account.email
        if (this._inFlightRefreshes.has(key)) {
            return this._inFlightRefreshes.get(key)
        }

        const task = (async () => {
            try {
                const loginResult = await this.loginWithMeta(account.email, account.password, account)
                if (!loginResult.ok || !loginResult.token || !loginResult.expiresAt) {
                    return null
                }

                const updatedAccount = {
                    ...account,
                    token: loginResult.token,
                    expires: loginResult.expiresAt,
                    _tokenIssuedAt: loginResult.issuedAt
                }

                const remainingLabel = this.formatTokenRemainingTime(loginResult.token, loginResult.expiresAt)
                logger.success(`令牌刷新成功: ${account.email} (有效期: ${remainingLabel})`, 'TOKEN')

                return updatedAccount
            } catch (error) {
                logger.error(`刷新令牌失败 (${account.email}): ${error.message || '未知错误'}`, 'TOKEN')
                return null
            }
        })()

        this._inFlightRefreshes.set(key, task)
        try {
            return await task
        } finally {
            if (this._inFlightRefreshes.get(key) === task) {
                this._inFlightRefreshes.delete(key)
            }
        }
    }

    /**
     * 批量刷新即将过期的令牌
     * @param {Array} accounts - 账户列表
     * @param {number} thresholdHours - 过期阈值（小时）
     * @param {Function} onEachRefresh - 每次刷新成功后的回调函数 (updatedAccount, index, total) => void
     * @returns {Promise<Object>} 刷新结果 {refreshed: Array, failed: Array}
     */
    async batchRefreshTokens(accounts, thresholdHours = 24, onEachRefresh = null) {
        const needsRefresh = accounts.filter(account =>
            this.isTokenExpiringSoon(account.token, thresholdHours, account.expires, account._tokenIssuedAt)
        )

        if (needsRefresh.length === 0) {
            logger.info('没有需要刷新的令牌', 'TOKEN')
            return { refreshed: [], failed: [] }
        }

        logger.info(`发现 ${needsRefresh.length} 个令牌需要刷新`, 'TOKEN')

        const refreshed = []
        const failed = []

        for (let i = 0; i < needsRefresh.length; i++) {
            const account = needsRefresh[i]
            const updatedAccount = await this.refreshToken(account)

            if (updatedAccount) {
                refreshed.push(updatedAccount)

                // 如果提供了回调函数，立即调用
                if (onEachRefresh && typeof onEachRefresh === 'function') {
                    try {
                        await onEachRefresh(updatedAccount, i + 1, needsRefresh.length)
                    } catch (error) {
                        logger.error(`刷新回调函数执行失败 (${account.email})`, 'TOKEN', '', error)
                    }
                }
            } else {
                failed.push(account)
            }

            // 添加延迟避免请求过于频繁 (jitter breaks machine-perfect timing)
            await this._delay(jitter(1000))
        }

        logger.success(`令牌刷新完成: 成功 ${refreshed.length} 个，失败 ${failed.length} 个`, 'TOKEN')
        return { refreshed, failed }
    }

    /**
     * 获取健康的令牌统计信息
     * @param {Array} accounts - 账户列表
     * @returns {Object} 统计信息
     */
    getTokenHealthStats(accounts) {
        const stats = {
            total: accounts.length,
            valid: 0,
            expired: 0,
            expiringSoon: 0,
            invalid: 0
        }

        accounts.forEach(account => {
            if (!account.token) {
                stats.invalid++
                return
            }

            const decoded = this.validateToken(account.token, account.expires)
            if (!decoded) {
                stats.invalid++
                return
            }

            const now = this._nowSeconds()
            if (decoded.exp <= now) {
                stats.expired++
            } else if (this.isTokenExpiringSoon(account.token, 6, account.expires, account._tokenIssuedAt)) {
                stats.expiringSoon++
            } else {
                stats.valid++
            }
        })

        return stats
    }

    /**
     * 延迟函数
     * @param {number} ms - 延迟毫秒数
     * @private
     */
    async _delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms))
    }
}

TokenManager.normalizeSigninResponse = normalizeSigninResponse
TokenManager.buildLoginHeaders = buildLoginHeaders

module.exports = TokenManager
