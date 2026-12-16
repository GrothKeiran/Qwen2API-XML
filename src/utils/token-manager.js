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
    constructor() {
        // Legacy default kept for backward compatibility
        this.defaultHeaders = {
            'User-Agent': LEGACY_UA
        }
        // 按账号邮箱合并并发刷新请求，避免短 TTL 或并发触发重复登录
        this._inFlightRefreshes = new Map()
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
                    return { ok: false, token: null, expiresAt: null, code: 'INVALID_TOKEN_EXPIRY' }
                }
                // 不记录令牌本身：日志可能落盘或被采集，令牌可直接冒充该账户
                logger.success(`${email} 登录成功`, 'AUTH')
                return { ok: true, token: normalized.token, expiresAt: resolvedExpiresAt, code: null }
            }

            logger.error(`${email} 登录失败 (${normalized.code})`, 'AUTH')
            return { ok: false, token: null, expiresAt: null, code: normalized.code }
        } catch (error) {
            if (error.response) {
                const status = error.response.status
                if (status >= 300 && status < 400) {
                    logger.error(`${email} 登录失败 (REDIRECT_${status})`, 'AUTH')
                    return { ok: false, token: null, expiresAt: null, code: `REDIRECT_${status}` }
                }
                const parsed = normalizeSigninResponse(error.response.data)
                const codeSuffix = parsed.code && parsed.code !== 'INVALID_RESPONSE' && parsed.code !== 'MISSING_TOKEN'
                    ? `, ${parsed.code}`
                    : ''
                logger.error(`${email} 登录失败 (${status}${codeSuffix})`, 'AUTH')
                return { ok: false, token: null, expiresAt: null, code: parsed.code || `HTTP_${status}` }
            } else if (error.request) {
                logger.error(`${email} 登录失败: 网络请求超时或无响应`, 'AUTH')
                return { ok: false, token: null, expiresAt: null, code: 'NETWORK_ERROR' }
            } else {
                logger.error(`${email} 登录失败: ${error.code || 'REQUEST_ERROR'}`, 'AUTH')
                return { ok: false, token: null, expiresAt: null, code: error.code || 'REQUEST_ERROR' }
            }
        }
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
     * 同时兼容上游 v2 返回的 expires_at 与 JWT 内置 exp；两者均有效时取较早者；
     * 无法确定有效未来截止时间时返回 null，绝不虚构过期时间。
     * @param {string} token
     * @param {number|null} [reportedExpiresAt]
     * @returns {number|null}
     */
    resolveTokenExpiry(token, reportedExpiresAt = null) {
        if (!token || typeof token !== 'string') return null
        const now = Math.floor(Date.now() / 1000)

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
            // 非 JWT 不透明令牌：仅在 reportedExpiresAt 有效且位于未来时接受
        }

        const validReported = typeof reportedExpiresAt === 'number' &&
            Number.isFinite(reportedExpiresAt) &&
            reportedExpiresAt > now
            ? Math.floor(reportedExpiresAt)
            : null

        if (jwtExp !== null && validReported !== null) {
            return Math.min(jwtExp, validReported)
        }
        if (validReported !== null) {
            return validReported
        }
        if (jwtExp !== null) {
            return jwtExp
        }
        return null
    }

    /**
     * 验证令牌是否有效
     * @param {string} token - 令牌
     * @param {number|null} [fallbackExpires] - 已验证的外部过期时间戳（Unix 秒，如 v2 expires_at）
     * @returns {Object|null} 解码后的令牌信息或null
     */
    validateToken(token, fallbackExpires = null) {
        try {
            if (!token) return null
            const now = Math.floor(Date.now() / 1000)

            let decoded = null
            try {
                decoded = JwtDecode(token)
            } catch (_) {
                decoded = null
            }

            const validFallback = typeof fallbackExpires === 'number' &&
                Number.isFinite(fallbackExpires) &&
                fallbackExpires > now
                ? Math.floor(fallbackExpires)
                : null

            if (decoded && typeof decoded.exp === 'number' && Number.isFinite(decoded.exp)) {
                if (decoded.exp <= now) {
                    return null // 令牌已过期
                }
                const effectiveExp = validFallback !== null
                    ? Math.min(Math.floor(decoded.exp), validFallback)
                    : Math.floor(decoded.exp)
                return effectiveExp === decoded.exp ? decoded : { ...decoded, exp: effectiveExp }
            }

            if (validFallback !== null) {
                return { exp: validFallback }
            }

            return null
        } catch (error) {
            logger.error('令牌验证失败', 'TOKEN', '', error.message || '')
            return null
        }
    }

    /**
     * 检查令牌是否即将过期。
     * 对带 iat 的短期令牌（如 15 分钟 / 1 小时 TTL）按总有效期的 25% 上限（最低 60 秒）自适应缩放阈值，
     * 防止在固定 24 小时阈值下刚刷新就被再次判为“即将过期”而形成刷新循环；
     * 对无 iat 的长期 JWT 完全保留原有阈值语义。
     * @param {string} token - 令牌
     * @param {number} thresholdHours - 过期阈值（小时）
     * @param {number|null} [fallbackExpires] - 已验证的外部过期时间戳（Unix 秒）
     * @returns {boolean} 是否即将过期
     */
    isTokenExpiringSoon(token, thresholdHours = 6, fallbackExpires = null) {
        const decoded = this.validateToken(token, fallbackExpires)
        if (!decoded) return true // 无效令牌视为即将过期

        const now = Math.floor(Date.now() / 1000)
        const requestedThreshold = Math.max(0, Number(thresholdHours) || 0) * 60 * 60
        let effectiveThreshold = requestedThreshold

        if (typeof decoded.iat === 'number' && Number.isFinite(decoded.iat) && decoded.exp > decoded.iat) {
            const totalLifetime = decoded.exp - decoded.iat
            const adaptiveCap = Math.max(60, Math.floor(totalLifetime * 0.25))
            effectiveThreshold = Math.min(requestedThreshold, adaptiveCap)
        }

        return decoded.exp - now < effectiveThreshold
    }

    /**
     * 获取令牌剩余有效时间（小时）
     * @param {string} token - 令牌
     * @param {number|null} [fallbackExpires] - 已验证的外部过期时间戳（Unix 秒）
     * @returns {number} 剩余小时数，-1表示无效令牌
     */
    getTokenRemainingHours(token, fallbackExpires = null) {
        const decoded = this.validateToken(token, fallbackExpires)
        if (!decoded) return -1

        const now = Math.floor(Date.now() / 1000)
        const remainingSeconds = decoded.exp - now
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
                    expires: loginResult.expiresAt
                }

                const remainingHours = this.getTokenRemainingHours(loginResult.token, loginResult.expiresAt)
                logger.success(`令牌刷新成功: ${account.email} (有效期: ${remainingHours}小时)`, 'TOKEN')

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
            this.isTokenExpiringSoon(account.token, thresholdHours, account.expires)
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

            const now = Math.floor(Date.now() / 1000)
            if (decoded.exp <= now) {
                stats.expired++
            } else if (this.isTokenExpiringSoon(account.token, 6, account.expires)) {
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
