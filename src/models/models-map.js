const axios = require('axios')
const accountManager = require('../utils/account.js')
const { getSsxmodForAccount } = require('../utils/ssxmod-manager')
const { applyProxyToAxiosConfig, getChatBaseUrl } = require('../utils/proxy-helper')
const { generateUUID } = require('../utils/tools.js')
const { buildRequestHeaders } = require('../utils/header-profile')
const { logger } = require('../utils/logger')
const config = require('../config/index.js')

let cacheGeneration = 0
const caches = {
    guest: { models: null, at: 0 },
    auth: { models: null, at: 0 }
}
const inFlight = {
    guest: null,
    auth: null
}

/**
 * 规范化模型列表响应，兼容 Qwen v2 ({ success: true, data: { data: [...] } })
 * 与旧版 /api/models ({ data: [...] })。
 * 先检查 success:false，避免把上游业务拒绝误判为旧接口不兼容而触发降级。
 * @param {*} body
 * @returns {{ ok: boolean, models: Array|null, reason: string|null, code?: string, message?: string }}
 */
const normalizeModelsResponse = (body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, models: null, reason: 'incompatible_shape' }
    }
    if (body.success === false) {
        const errObj = (body.data && typeof body.data === 'object' && !Array.isArray(body.data))
            ? body.data
            : body
        return {
            ok: false,
            models: null,
            reason: 'upstream_rejected',
            code: String(errObj.code || body.code || 'UPSTREAM_ERROR'),
            message: String(errObj.details || errObj.message || body.details || body.message || 'Upstream rejected model list request')
        }
    }
    if (Array.isArray(body.data?.data)) {
        return { ok: true, models: body.data.data, reason: null }
    }
    if (Array.isArray(body.data)) {
        return { ok: true, models: body.data, reason: null }
    }
    return { ok: false, models: null, reason: 'incompatible_shape' }
}

const isLegacyFallbackStatus = (status) => status === 404 || status === 405

// 缓存是否已过期（modelsCacheTtl = 0 表示永不过期）
const isCacheExpired = (cachedAt) => {
    return config.modelsCacheTtl > 0 && Date.now() - cachedAt > config.modelsCacheTtl * 1000
}

/**
 * 立即失效模型列表缓存并推进代次，防止飞行中的旧请求覆盖后续认证态缓存。
 */
const invalidateModelsCache = () => {
    cacheGeneration += 1
    caches.guest = { models: null, at: 0 }
    caches.auth = { models: null, at: 0 }
    inFlight.guest = null
    inFlight.auth = null
}

// 账号增删改或令牌更新时自动失效模型缓存，避免访客列表卡死或退化后泄露已登录专属模型
if (typeof accountManager.onAuthStateChange === 'function') {
    accountManager.onAuthStateChange(() => {
        invalidateModelsCache()
    })
}

const hasAuthenticatedAccount = () => {
    if (typeof accountManager.hasAvailableAccount === 'function') {
        return Boolean(accountManager.hasAvailableAccount())
    }
    return Array.isArray(accountManager.accountTokens) && accountManager.accountTokens.some(acc => Boolean(acc?.token))
}

const buildModelsRequestConfig = (chatBaseUrl, account) => {
    const ssxmod = getSsxmodForAccount(account)
    const headers = buildRequestHeaders(account, {
        chatBaseUrl,
        token: account?.token,
        ssxmodItna: ssxmod.ssxmod_itna,
        ssxmodItna2: ssxmod.ssxmod_itna2,
        accept: 'application/json',
        extra: {
            'x-request-id': generateUUID()
        }
    })

    const requestConfig = { headers }
    applyProxyToAxiosConfig(requestConfig, account)
    return requestConfig
}

const fetchModelsFromUpstream = async (chatBaseUrl, account) => {
    const v2Url = `${chatBaseUrl}/api/v2/models/`
    const legacyUrl = `${chatBaseUrl}/api/models`

    try {
        const response = await axios.get(v2Url, buildModelsRequestConfig(chatBaseUrl, account))
        const parsed = normalizeModelsResponse(response?.data)
        if (parsed.ok) {
            return parsed.models
        }
        if (parsed.reason === 'upstream_rejected') {
            const err = new Error(parsed.message || `获取模型列表被上游拒绝 (${parsed.code})`)
            err.code = parsed.code
            throw err
        }
        // incompatible_shape -> 回退至旧版 /api/models
    } catch (error) {
        if (!isLegacyFallbackStatus(error?.response?.status)) {
            throw error
        }
    }

    const legacyResponse = await axios.get(legacyUrl, buildModelsRequestConfig(chatBaseUrl, account))
    const legacyParsed = normalizeModelsResponse(legacyResponse?.data)
    if (legacyParsed.ok) {
        return legacyParsed.models
    }
    if (legacyParsed.reason === 'upstream_rejected') {
        const err = new Error(legacyParsed.message || `获取模型列表被上游拒绝 (${legacyParsed.code})`)
        err.code = legacyParsed.code
        throw err
    }
    throw new Error('模型列表响应格式不兼容')
}

const getLatestModels = async (force = false) => {
    const wantAuth = hasAuthenticatedAccount()
    const bucket = wantAuth ? 'auth' : 'guest'
    const bucketCache = caches[bucket]

    // 如果当前认证态有缓存、未过期且不强制刷新，直接返回（不触发 getAccount 推进轮询）
    if (bucketCache.models && !force && !isCacheExpired(bucketCache.at)) {
        return bucketCache.models
    }

    // 同认证态、同代次的进行中请求直接复用，避免并发雪崩
    const existingInFlight = inFlight[bucket]
    if (!force && existingInFlight && existingInFlight.generation === cacheGeneration) {
        return existingInFlight.promise
    }

    const chatBaseUrl = getChatBaseUrl()
    const requestGeneration = cacheGeneration
    // 真正发包前只选一次账号，确保 token 与 proxy 归属同一账号
    const account = wantAuth ? accountManager.getAccount() : null
    const effectiveBucket = account?.token ? 'auth' : 'guest'

    const promise = fetchModelsFromUpstream(chatBaseUrl, account).then(models => {
        if (requestGeneration === cacheGeneration) {
            caches[effectiveBucket] = {
                models,
                at: Date.now()
            }
        }
        return models
    }).catch(error => {
        logger.error(`获取模型列表失败: ${error.message}`, 'MODEL')
        // 刷新失败时仅回退到同一认证态的旧缓存，不重置时间戳避免永久延长错误状态
        const fallbackCache = caches[effectiveBucket]
        if (fallbackCache && fallbackCache.models) {
            return fallbackCache.models
        }
        return []
    }).finally(() => {
        if (inFlight[effectiveBucket]?.promise === promise) {
            inFlight[effectiveBucket] = null
        }
    })

    inFlight[effectiveBucket] = { promise, generation: requestGeneration }
    return promise
}

/**
 * 根据聊天类型获取默认模型
 * @param {string} chatType - 聊天类型
 * @returns {Promise<string|null>} 默认模型 ID
 */
const getDefaultModelByChatType = async (chatType) => {
    const models = await getLatestModels()

    const matchedModel = models.find(model => model?.info?.meta?.chat_type?.includes(chatType))
    return matchedModel?.id || null
}

module.exports = {
    getLatestModels,
    getDefaultModelByChatType,
    invalidateModelsCache,
    normalizeModelsResponse
}
