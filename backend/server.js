const MasterPrice = require('./models/MasterPrice');
const Provider = require('./models/Provider');
const ProviderAPILog = require('./models/ProviderAPILog');
const UniversalAPIHandler = require('./services/UniversalAPIHandler');
const ClientType = require('./models/ClientType');
const RolePriceMapping = require('./models/RolePriceMapping');
const MtnVerification = require('./models/MtnVerification');
const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const util = require('util');
const crypto = require('crypto');

// Load models
const User = require('./models/User');
const Order = require('./models/Order');
const Transaction = require('./models/Transaction');
const ReferralPrice = require('./models/ReferralPrice');
const StoreSettings = require('./models/StoreSettings');
const Commission = require('./models/Commission');
const Withdrawal = require('./models/Withdrawal');
const BasePrice = require('./models/BasePrice');
const PaymentGateway = require('./models/PaymentGateway');
const PaymentTransaction = require('./models/PaymentTransaction');
const ReferralLink = require('./models/ReferralLink');
const PaymentService = require('./services/PaymentService');
const { startOrderStatusUpdater } = require('./order-status-updater');
dotenv.config();

function formatLogArgs(args) {
    return util.format(...args);
}

console.log = (...args) => {
    process.stdout.write(formatLogArgs(args) + '\n');
};
console.warn = (...args) => {
    process.stderr.write(formatLogArgs(args) + '\n');
};
console.error = (...args) => {
    process.stderr.write(formatLogArgs(args) + '\n');
};

const app = express();
app.use(cors({
    origin: (origin, callback) => {
        // Allow requests with no origin (mobile apps, Postman, server-to-server)
        if (!origin) return callback(null, true);

        const allowedOrigins = [
            'https://youngster-frontend-production.up.railway.app',
            'https://youngster-frontend.vercel.app',
            'https://youngster-backend.onrender.com',
            'https://xpresportal.app',
            'https://jdyoungsterent.com',
            'https://www.jdyoungsterent.com',
            'https://youngsterentgh.pythonanywhere.com',
        ];

        const isAllowed =
            allowedOrigins.includes(origin) ||
            origin.includes('localhost') ||
            origin.includes('127.0.0.1') ||
            origin.includes('trycloudflare.com') ||
            origin.includes('railway.app') ||
            origin.includes('vercel.app') ||
            /^http:\/\/172\.\d+\.\d+\.\d+(:\d+)?$/.test(origin) ||
            /^http:\/\/192\.168\.\d+\.\d+(:\d+)?$/.test(origin);

        if (isAllowed) {
            return callback(null, true);
        }

        console.log('❌ CORS blocked:', origin);
        return callback(new Error('CORS not allowed'));
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cache-Control', 'Pragma'],
    credentials: true
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Request logger middleware
app.use((req, res, next) => {
    console.log(`📨 [REQUEST] ${req.method} ${req.path} from ${req.get('origin') || 'unknown'}`);
    next();
});

const JWT_SECRET = process.env.JWT_SECRET || 'your_secret_key';

// DataMart fallback configuration and short-lived proof that a beneficiary
// passed DataMart's non-charging verification endpoint. The API key remains in
// the existing admin-managed Provider configuration, never in browser code.
function normalizeGhanaLocalPhone(phoneNumber = '') {
    const digits = String(phoneNumber || '').replace(/\D/g, '');
    if (digits.startsWith('233') && digits.length === 12) return `0${digits.slice(3)}`;
    if (digits.length === 9) return `0${digits}`;
    return digits;
}

function getDataMartFallbackConfig(provider, requiredConfigName = null) {
    const configs = [
        ...(Array.isArray(provider?.apiConfigs) ? provider.apiConfigs : []),
        provider?.apiConfig
    ].filter(Boolean);

    return configs.find(config => {
        if (config.enabled !== true || config.forUnverifiedNumbers !== true) return false;
        if (!/datamart/i.test(String(config.name || ''))) return false;
        if (requiredConfigName && String(config.name || '').trim() !== requiredConfigName) return false;
        if (!String(config.authHeaderValue || config.apiKey || '').trim()) return false;

        try {
            return new URL(String(config.baseUrl || '')).hostname.toLowerCase() === 'api.datamartgh.shop';
        } catch (_) {
            return false;
        }
    }) || null;
}

// XpresPortal is the next MTN fallback after DataMart. It is deliberately
// selected only for a per-order verification token, never as the normal route.
// The existing networkKey field stores the XpresPortal offerSlug for this host;
// this avoids a Provider schema migration while preserving existing configs.
function getXpresPortalMTNFallbackConfig(provider, requiredConfigName = null) {
    const configs = [
        ...(Array.isArray(provider?.apiConfigs) ? provider.apiConfigs : []),
        provider?.apiConfig
    ].filter(Boolean);

    return configs.find(config => {
        if (config.enabled !== true || config.forUnverifiedNumbers !== true) return false;
        if (requiredConfigName && String(config.name || '').trim() !== requiredConfigName) return false;
        if (!String(config.authHeaderValue || config.apiKey || '').trim()) return false;
        if (!String(config.networkKey || '').trim()) return false; // XpresPortal offerSlug

        try {
            return new URL(String(config.baseUrl || '')).hostname.toLowerCase() === 'api.xpresportal.app';
        } catch (_) {
            return false;
        }
    }) || null;
}

// DataHub is the fourth MTN verification/order route after Mamsco, DataMart,
// and XpresPortal. Reuse the existing networkKey field for YELLO or MTN_XPRESS.
function getDataHubMTNFallbackConfig(provider, requiredConfigName = null) {
    const configs = [
        ...(Array.isArray(provider?.apiConfigs) ? provider.apiConfigs : []),
        provider?.apiConfig
    ].filter(Boolean);

    return configs.find(config => {
        if (config.enabled !== true || config.forUnverifiedNumbers !== true) return false;
        if (requiredConfigName && String(config.name || '').trim() !== requiredConfigName) return false;
        if (!String(config.authHeaderValue || config.apiKey || '').trim()) return false;
        const networkKey = String(config.networkKey || '').trim().toUpperCase();
        if (!['YELLO', 'MTN_XPRESS'].includes(networkKey)) return false;

        try {
            const parsed = new URL(String(config.baseUrl || ''));
            return parsed.hostname.toLowerCase() === 'user.datahubgh.com' &&
                parsed.pathname.replace(/\/$/, '').toLowerCase() === '/api/external';
        } catch (_) {
            return false;
        }
    }) || null;
}

// Interpret only explicit eligibility flags when DataHub supplies them. The
// supplied DataHub example treats an HTTP-successful verify-number response as
// a successful verification, so that remains the documented fallback signal.
function getDataHubMTNEligibility(body) {
    const containers = [
        body, body?.data, body?.result, body?.verification, body?.beneficiary,
        body?.data?.result, body?.data?.verification, body?.data?.beneficiary
    ].filter(value => value && typeof value === 'object');
    const fields = [
        'eligible', 'isEligible', 'is_eligible', 'verified', 'isVerified',
        'is_verified', 'isBeneficiary', 'is_beneficiary', 'onBeneficiaryList',
        'on_beneficiary_list', 'isOnBeneficiaryList', 'is_on_beneficiary_list',
        'isOnList', 'onList', 'approved', 'isApproved', 'is_approved',
        'beneficiaryApproved', 'beneficiary_approved', 'allowed', 'servable',
        'canPurchase', 'can_purchase'
    ];
    for (const container of containers) {
        for (const field of fields) {
            if (typeof container[field] === 'boolean') return container[field];
        }
    }
    return null;
}

// ─── Auto-capture helper ───────────────────────────────────────────────────────
// Fire-and-forget: saves a per-number record to MtnVerification.
// Never throws — always called with .catch(() => {}) to avoid crashing callers.
async function captureNumberRecord({
    phoneNumber, status, network = 'MTN',
    verifiedBy = null, rejectedBy = null, rejectionCode = null,
    source = 'auto_verify', orderId = null, packageName = null,
    amount = null, userId = null, storeSlug = null,
    username = '', clientType = null, note = ''
}) {
    try {
        await MtnVerification.create({
            phoneNumber: normalizeGhanaLocalPhone(phoneNumber),
            status, network, verifiedBy, rejectedBy, rejectionCode,
            source, orderId, packageName, amount,
            userId, storeSlug, username, clientType, note,
            capturedAt: new Date()
        });
    } catch (err) {
        // Duplicate key or other non-critical error — log and swallow
        if (err?.code !== 11000) {
            console.warn('[NumberCapture] Failed to save record:', err.message);
        }
    }
}

async function checkDataHubMTN(phoneNumber, isPortedNumber, config) {
    const apiKey = String(config?.authHeaderValue || config?.apiKey || '').trim();
    const baseUrl = UniversalAPIHandler.cleanBaseUrl(String(config?.baseUrl || ''));
    const endpoint = '/purchases/verify-number';
    const requestUrl = `${baseUrl}${endpoint}`;

    const controller = new AbortController();
    const startedAt = Date.now();
    const timeoutMs = 15000;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    console.log('[DataHub Verification] Request started:', {
        host: (() => {
            try { return new URL(requestUrl).host; } catch (_) { return 'invalid-url'; }
        })(),
        path: endpoint,
        timeoutMs,
        networkKey: String(config?.networkKey || 'YELLO').trim().toUpperCase()
    });

    try {
        // Route through Vercel proxy — Render's IP is blocked by DataHub directly
        const proxyUrl = `${process.env.VERCEL_BACKEND_URL || 'https://youngster-backend.vercel.app'}/api/proxy-datahub`;
        const proxySecret = process.env.PROXY_SECRET || '';

        const response = await fetch(proxyUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                ...(proxySecret ? { 'X-Proxy-Secret': proxySecret } : {})
            },
            body: JSON.stringify({
                phoneNumber,
                isPortedNumber: isPortedNumber === true,
                apiKey,
                baseUrl,
                networkKey: String(config?.networkKey || 'YELLO').trim().toUpperCase()
            }),
            signal: controller.signal
        });

        const responseText = await response.text();
        let body;
        try {
            body = JSON.parse(responseText);
        } catch (_) {
            console.error('[DataHub Verification] Invalid response:', {
                status: response.status,
                contentType: response.headers.get('content-type'),
                responseLength: responseText.length,
                durationMs: Date.now() - startedAt
            });
            return {
                ok: false,
                temporary: response.status >= 500 || response.status === 429 || response.ok,
                status: response.status,
                code: 'DATAHUB_INVALID_RESPONSE',
                message: 'DataHub returned an invalid verification response.'
            };
        }

        console.log('[DataHub Verification] HTTP response:', {
            status: response.status,
            ok: response.ok,
            contentType: response.headers.get('content-type'),
            responseLength: responseText.length,
            durationMs: Date.now() - startedAt
        });

        const eligibility = getDataHubMTNEligibility(body);
        const message = String(
            body?.message ||
            body?.error?.message ||
            body?.error ||
            body?.data?.message ||
            ''
        ).trim();

        const explicitRejectionMessage =
            /phone number not verified|not added to our beneficiary list|not on (?:the )?beneficiary list|not eligible|unverified/i
                .test(message);

        const rejectionData = body?.['Not on beneficiary list']?.data || body?.data;
        const documentedRejection =
            (response.status === 400 || response.status === 422) &&
            body?.success === false &&
            rejectionData?.verified === false &&
            rejectionData?.verificationEnabled === true &&
            explicitRejectionMessage;

        if (documentedRejection) {
            return {
                ok: true,
                servable: false,
                status: response.status,
                body,
                config,
                message,
                code: 'DATAHUB_NOT_ELIGIBLE'
            };
        }

        // Authentication/configuration failures are never treated as an
        // unverified number and must not be hidden by a later fallback.
        if (response.status === 401 || response.status === 403) {
            return {
                ok: false,
                temporary: false,
                status: response.status,
                body,
                config,
                code: response.status === 401 ? 'DATAHUB_AUTH_ERROR' : 'DATAHUB_ACCESS_DENIED',
                message: 'DataHub could not authorize the verification request. Please check its API configuration.'
            };
        }

        // Accept the documented positive flags when present. Also preserve the
        // earlier working behavior: a successful HTTP response without an
        // explicit failure is a positive verification response.
        if (eligibility !== null && response.ok && body?.success !== false) {
            return {
                ok: true,
                servable: eligibility,
                status: response.status,
                body,
                config,
                message: message || (eligibility
                    ? 'DataHub verified this number.'
                    : 'DataHub did not verify this number.')
            };
        }

        if (response.ok && body?.success !== false) {
            return {
                ok: true,
                servable: true,
                status: response.status,
                body,
                config,
                message: message || 'DataHub verified this number.'
            };
        }

        // A 400/422 is a definitive negative only when the provider explicitly
        // identifies a beneficiary/verification rejection. Other 4xx responses
        // remain errors, not proof that the number is unverified.
        if ((response.status === 400 || response.status === 422) &&
            body?.success === false && explicitRejectionMessage) {
            return {
                ok: true,
                servable: false,
                status: response.status,
                body,
                config,
                message,
                code: 'DATAHUB_NOT_ELIGIBLE'
            };
        }

        const temporary = response.status >= 500 || response.status === 429;
        return {
            ok: false,
            temporary,
            status: response.status,
            body,
            config,
            code: body?.code || body?.error?.code ||
                (temporary ? 'DATAHUB_UNAVAILABLE' : 'DATAHUB_VERIFY_FAILED'),
            message: message || `DataHub verification could not be completed (HTTP ${response.status}).`
        };
    } catch (error) {
        const timedOut = error?.name === 'AbortError';
        console.error('[DataHub Verification] Connection error:', {
            name: error?.name || null,
            code: error?.code || error?.cause?.code || null,
            message: error?.message || 'Unknown error',
            timedOut,
            durationMs: Date.now() - startedAt
        });

        return {
            ok: false,
            temporary: true,
            status: 503,
            code: timedOut ? 'DATAHUB_TIMEOUT' : 'DATAHUB_UNAVAILABLE',
            message: timedOut
                ? 'DataHub verification timed out. Please try again.'
                : 'DataHub verification is temporarily unavailable. Please try again.'
        };
    } finally {
        clearTimeout(timeoutId);
        console.log('[DataHub Verification] Request completed:', {
            phoneSuffix: String(phoneNumber || '').slice(-4),
            durationMs: Date.now() - startedAt
        });
    }
}


// Determine whether a configuration is reserved for DataMart/fallback traffic.
// The primary MTN configuration must never silently resolve to the fallback API.
function isFallbackOnlyMTNConfig(config) {
    if (!config) return true;
    if (config.forUnverifiedNumbers === true) return true;
    if (/datamart|xpresportal|datahub/i.test(String(config.name || ''))) return true;
    try {
        const hostname = new URL(String(config.baseUrl || '')).hostname.toLowerCase();
        return hostname === 'api.datamartgh.shop' ||
            hostname === 'api.xpresportal.app' ||
            hostname === 'user.datahubgh.com';
    } catch (_) {
        return false;
    }
}

function getMTNPrimaryApiConfig(provider) {
    if (!provider) return null;
    // The admin Provider API Config form stores its selected primary in apiConfig.
    const candidates = [
        provider.apiConfig,
        ...(Array.isArray(provider.apiConfigs) ? provider.apiConfigs : [])
    ].filter(Boolean);
    return candidates.find(config => config.enabled === true && !isFallbackOnlyMTNConfig(config)) || null;
}

// Shared Mamsco precheck for the Django verification and order-proxy flows.
// A service/network failure is not treated as an unverified-number result.
async function checkMamscoMTN(phoneNumber) {
    let timeoutId;
    try {
        const controller = new AbortController();
        timeoutId = setTimeout(() => controller.abort(), 5000);
        const response = await fetch('https://mamscoenterprise.com/api/orders/mtn/precheck', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ phoneNumbers: [phoneNumber] }),
            signal: controller.signal
        });

        let data;
        try {
            data = await response.json();
        } catch (_) {
            const rawText = await response.text().catch(() => '');
            console.warn('[Mamsco MTN Check] JSON parse failed:', {
                phoneSuffix: normalizeGhanaLocalPhone(phoneNumber).slice(-4),
                status: response.status,
                contentType: response.headers.get('content-type'),
                rawSample: rawText.slice(0, 200)
            });
            return {
                ok: false,
                status: 502,
                code: 'MAMSCO_INVALID_RESPONSE',
                message: 'MTN verification service returned an invalid response.'
            };
        }

        if (!response.ok) {
            const unavailable = response.status >= 500 || response.status === 429;
            return {
                ok: false,
                status: unavailable ? 503 : 502,
                code: 'MAMSCO_PRECHECK_UNAVAILABLE',
                message: 'MTN verification service is temporarily unavailable. Please try again.'
            };
        }

        const verification = Array.isArray(data?.results) ? data.results[0] : null;
        if (!verification || typeof verification.valid !== 'boolean' || typeof verification.known !== 'boolean') {
            console.warn('[Mamsco MTN Check] Unexpected response structure:', {
                phoneSuffix: normalizeGhanaLocalPhone(phoneNumber).slice(-4),
                responseKeys: Object.keys(data || {}),
                resultsIsArray: Array.isArray(data?.results),
                resultsLength: Array.isArray(data?.results) ? data.results.length : null,
                firstResultKeys: data?.results?.[0] ? Object.keys(data.results[0]) : null,
                rawSample: JSON.stringify(data).slice(0, 300)
            });
            return {
                ok: false,
                status: 502,
                code: 'MAMSCO_INVALID_RESPONSE',
                message: 'MTN verification service did not return usable verification flags.'
            };
        }

        return {
            ok: true,
            data,
            verification,
            verified: verification.valid === true && verification.known === true
        };
    } catch (error) {
        const timedOut = error?.name === 'AbortError';
        console.error('[Mamsco MTN Check] Request failed:', {
            phoneSuffix: normalizeGhanaLocalPhone(phoneNumber).slice(-4),
            timedOut,
            message: error?.message || 'Unknown error'
        });
        return {
            ok: false,
            status: 503,
            code: 'MAMSCO_PRECHECK_UNAVAILABLE',
            message: timedOut
                ? 'MTN verification took too long. Please try again.'
                : 'MTN verification service is temporarily unavailable. Please try again.'
        };
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
}

// Shared DataMart verification protection. The vendor API key is global across
// customers, so a per-browser button lock is not enough. Keep a rolling 60-second
// call window in MongoDB (shared across Vercel instances) and cache resolved results
// briefly per API key + config + phone. We never cache errors/timeouts/429s.
const DATAMART_VERIFY_WINDOW_MS = 60_000;
const DATAMART_VERIFY_MAX_CALLS = 10;
const DATAMART_VERIFY_CACHE_TTL_MS = 60_000;
let _dataMartCacheIndexPromise = null;

function makeDataMartCacheKey(config, apiKey, phoneNumber) {
    const identity = [
        String(config?.name || ''),
        String(config?.baseUrl || ''),
        String(apiKey || ''),
        normalizeGhanaLocalPhone(phoneNumber)
    ].join('|');
    return crypto.createHash('sha256').update(identity).digest('hex');
}

async function readDataMartVerificationCache(config, apiKey, phoneNumber) {
    try {
        const collection = mongoose.connection.collection('datamartverificationcache');
        if (!_dataMartCacheIndexPromise) {
            _dataMartCacheIndexPromise = collection.createIndex(
                { expiresAt: 1 }, { expireAfterSeconds: 0 }
            ).catch((err) => {
                console.warn('[DataMart Cache] TTL index could not be ensured:', err.message);
            });
        }
        await _dataMartCacheIndexPromise;
        return await collection.findOne({
            _id: makeDataMartCacheKey(config, apiKey, phoneNumber),
            expiresAt: { $gt: new Date() }
        });
    } catch (err) {
        // Cache failure should not incorrectly classify a number. Continue to the
        // shared rate guard; never bypass the global quota guard if it fails.
        console.warn('[DataMart Cache] Read failed:', err.message);
        return null;
    }
}

async function writeDataMartVerificationCache(config, apiKey, phoneNumber, result) {
    try {
        const collection = mongoose.connection.collection('datamartverificationcache');
        if (!_dataMartCacheIndexPromise) {
            _dataMartCacheIndexPromise = collection.createIndex(
                { expiresAt: 1 }, { expireAfterSeconds: 0 }
            ).catch((err) => {
                console.warn('[DataMart Cache] TTL index could not be ensured:', err.message);
            });
        }
        await _dataMartCacheIndexPromise;
        await collection.updateOne(
            { _id: makeDataMartCacheKey(config, apiKey, phoneNumber) },
            { $set: {
                servable: result.servable === true,
                network: result.network || 'MTN',
                recommendation: result.recommendation || null,
                message: result.message || '',
                expiresAt: new Date(Date.now() + DATAMART_VERIFY_CACHE_TTL_MS),
                updatedAt: new Date()
            } },
            { upsert: true }
        );
    } catch (err) {
        // A successful vendor response is still usable if writing the cache fails.
        console.warn('[DataMart Cache] Write failed:', err.message);
    }
}

async function reserveDataMartVerificationSlot(apiKey) {
    const apiKeyHash = crypto.createHash('sha256').update(String(apiKey || '')).digest('hex');
    const now = Date.now();
    const cutoff = now - DATAMART_VERIFY_WINDOW_MS;
    const collection = mongoose.connection.collection('datamartverificationratelimits');

    // Atomic update pipeline makes this a rolling-window limiter shared by all
    // backend instances. A raw API key is never stored in MongoDB.
    const updateResult = await collection.findOneAndUpdate(
        { _id: apiKeyHash },
        [
            { $set: {
                recentCalls: {
                    $filter: {
                        input: { $ifNull: ['$recentCalls', []] },
                        as: 'callTime',
                        cond: { $gt: ['$$callTime', cutoff] }
                    }
                }
            } },
            { $set: { allowed: { $lt: [{ $size: '$recentCalls' }, DATAMART_VERIFY_MAX_CALLS] } } },
            { $set: {
                recentCalls: {
                    $cond: [
                        '$allowed',
                        { $concatArrays: ['$recentCalls', [now]] },
                        '$recentCalls'
                    ]
                },
                updatedAt: new Date(now)
            } }
        ],
        { upsert: true, returnDocument: 'after' }
    );

    const doc = updateResult?.value || updateResult;
    if (doc?.allowed === true) return { allowed: true };

    const calls = (Array.isArray(doc?.recentCalls) ? doc.recentCalls : [])
        .filter((value) => Number.isFinite(Number(value)) && Number(value) > cutoff)
        .map(Number);
    const oldest = calls.length ? Math.min(...calls) : now;
    return {
        allowed: false,
        retryAfter: Math.max(1, Math.ceil((oldest + DATAMART_VERIFY_WINDOW_MS - now) / 1000))
    };
}

// Non-charging DataMart verification shared by the Django proxy endpoints.
// A successful response with servable:false is a valid verification result,
// not an upstream service error.
async function checkDataMartMTN(phoneNumber) {
    let timeoutId;
    try {
        const mtnProvider = await Provider.findOne({ name: new RegExp('^MTN$', 'i') });
        const config = getDataMartFallbackConfig(mtnProvider);
        if (!config) {
            return {
                ok: false,
                status: 503,
                config: null,
                body: {
                    success: false,
                    code: 'DATAMART_NOT_CONFIGURED',
                    message: 'The DataMart MTN fallback is not configured or enabled in the provider API settings.'
                }
            };
        }

        const baseUrl = UniversalAPIHandler.cleanBaseUrl(String(config.baseUrl || ''));
        const apiKey = String(config.authHeaderValue || config.apiKey || '').trim();

        const cachedVerification = await readDataMartVerificationCache(config, apiKey, phoneNumber);
        if (cachedVerification) {
            return {
                ok: true,
                config,
                servable: cachedVerification.servable === true,
                network: cachedVerification.network || 'MTN',
                recommendation: cachedVerification.recommendation || null,
                message: cachedVerification.message || (cachedVerification.servable
                    ? 'DataMart can serve this number.'
                    : 'DataMart cannot serve this number yet.'),
                cached: true
            };
        }

        let slot;
        try {
            slot = await reserveDataMartVerificationSlot(apiKey);
        } catch (rateStoreError) {
            console.error('[DataMart Rate Guard] Could not check the shared rate window:', rateStoreError.message);
            return {
                ok: false,
                status: 503,
                config,
                body: {
                    success: false,
                    code: 'VERIFY_UNAVAILABLE',
                    message: 'The MTN verification service is temporarily busy. Please wait and try again.'
                }
            };
        }
        if (!slot.allowed) {
            console.warn('[DataMart Rate Guard] Rate limit reached — call blocked', {
                phoneSuffix: normalizeGhanaLocalPhone(phoneNumber).slice(-4),
                retryAfter: slot.retryAfter
            });
            return {
                ok: false,
                status: 429,
                config,
                body: {
                    success: false,
                    code: 'RATE_LIMIT_EXCEEDED',
                    retryAfter: slot.retryAfter,
                    message: `The MTN number-check limit has been reached. Please wait ${slot.retryAfter} second(s) and try again.`
                }
            };
        }

        const controller = new AbortController();
        const startedAt = Date.now();
        const timeoutMs = 3000;
        timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        console.log('[DataMart Verification] Request started:', {
            host: (() => {
                try { return new URL(`${baseUrl}/verify-number`).host; } catch (_) { return 'invalid-url'; }
            })(),
            path: '/verify-number',
            timeoutMs
        });

        let response;
        let data;
        try {
            // Route through Vercel proxy — Render's IP is blocked by DataMart directly
            const proxyUrl = `${process.env.VERCEL_BACKEND_URL || 'https://youngster-backend.vercel.app'}/api/proxy-datamart`;
            const proxySecret = process.env.PROXY_SECRET || '';

            response = await fetch(proxyUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    ...(proxySecret ? { 'X-Proxy-Secret': proxySecret } : {})
                },
                body: JSON.stringify({ phoneNumber, apiKey, baseUrl }),
                signal: controller.signal
            });
            try {
                data = await response.json();
            } catch (_) {
                return {
                    ok: false,
                    status: 502,
                    config,
                    body: {
                        success: false,
                        code: 'DATAMART_INVALID_RESPONSE',
                        message: 'DataMart returned an invalid verification response.'
                    }
                };
            }
        } catch (error) {
            const timedOut = error?.name === 'AbortError';
        
            console.error('[DataMart Verification] Connection error:', {
                name: error?.name,
                code: error?.code || null,
                message: error?.message || null,
                timedOut,
                durationMs: typeof startedAt === 'number' ? Date.now() - startedAt : null
            });
        
            return {
                ok: false,
                status: 503,
                config,
                body: {
                    success: false,
                    code: timedOut ? 'DATAMART_TIMEOUT' : 'VERIFY_UNAVAILABLE',
                    message: timedOut
                        ? 'DataMart verification took too long. Please try again.'
                        : 'DataMart verification is temporarily unavailable. Please try again.'
                }
            };
        }

        if (response.status === 429 || data?.code === 'RATE_LIMIT_EXCEEDED') {
            return {
                ok: false,
                status: 429,
                config,
                body: {
                    success: false,
                    code: 'RATE_LIMIT_EXCEEDED',
                    retryAfter: data?.retryAfter || null,
                    message: 'DataMart verification is temporarily rate-limited. Please wait and try again.'
                }
            };
        }

        if (!response.ok || data?.status !== 'success' || typeof data?.data?.servable !== 'boolean') {
            const authFailure = response.status === 401 || response.status === 403 ||
                data?.code === 'UNAUTHORIZED' || data?.code === 'FORBIDDEN';
            const unavailable = response.status >= 500 || response.status === 429 || data?.code === 'VERIFY_UNAVAILABLE';
            return {
                ok: false,
                status: authFailure ? (response.status === 403 || data?.code === 'FORBIDDEN' ? 403 : 401) : (unavailable ? 503 : 502),
                config,
                body: {
                    success: false,
                    code: data?.code || (unavailable ? 'VERIFY_UNAVAILABLE' : 'DATAMART_VERIFICATION_FAILED'),
                    message: data?.message || 'DataMart could not verify this number. Please try again.'
                }
            };
        }

        const returnedPhone = data.data.phoneNumber
            ? normalizeGhanaLocalPhone(data.data.phoneNumber)
            : phoneNumber;
        if (returnedPhone !== phoneNumber) {
            return {
                ok: false,
                status: 502,
                config,
                body: {
                    success: false,
                    code: 'DATAMART_PHONE_MISMATCH',
                    message: 'DataMart returned a result for a different number.'
                }
            };
        }

        const servable = data.data.servable === true;
        const resolvedResult = {
            servable,
            network: data.data.network || 'MTN',
            recommendation: data.data.recommendation || null,
            message: data.data.message || (servable
                ? 'DataMart can serve this number.'
                : 'DataMart cannot serve this number yet.')
        };
        await writeDataMartVerificationCache(config, apiKey, phoneNumber, resolvedResult);
        return {
            ok: true,
            config,
            servable,
            network: resolvedResult.network,
            recommendation: resolvedResult.recommendation,
            message: resolvedResult.message,
            cached: data.data.cached === true
        };
    } catch (error) {
        console.error('[DataMart MTN Check] Request failed:', {
            phoneSuffix: normalizeGhanaLocalPhone(phoneNumber).slice(-4),
            message: error?.message || 'Unknown error'
        });
        return {
            ok: false,
            status: 503,
            config: null,
            body: {
                success: false,
                code: 'VERIFY_UNAVAILABLE',
                message: 'DataMart verification is temporarily unavailable. Please try again.'
            }
        };
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
}

function createDataMartRouteToken(phoneNumber, configName, routeProvider = 'DataMart') {
    const payload = {
        phone: normalizeGhanaLocalPhone(phoneNumber),
        configName: String(configName || ''),
        routeProvider: ['DataMart', 'XpresPortal', 'DataHub'].includes(routeProvider) ? routeProvider : 'DataMart',
        expiresAt: Date.now() + (5 * 60 * 1000)
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = crypto.createHmac('sha256', JWT_SECRET).update(encodedPayload).digest('base64url');
    return `${encodedPayload}.${signature}`;
}

function verifyDataMartRouteToken(token, phoneNumber) {
    try {
        const parts = String(token || '').split('.');
        if (parts.length !== 2 || !parts[0] || !parts[1]) return null;

        const expected = crypto.createHmac('sha256', JWT_SECRET).update(parts[0]).digest('base64url');
        const actualBuffer = Buffer.from(parts[1]);
        const expectedBuffer = Buffer.from(expected);
        if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) {
            return null;
        }

        const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
        if (!payload.configName || !Number.isFinite(payload.expiresAt) || payload.expiresAt <= Date.now()) return null;
        if (payload.phone !== normalizeGhanaLocalPhone(phoneNumber)) return null;
        // Tokens created before these updates have no routeProvider and remain
        // valid as DataMart tokens. New fallback routes are explicitly distinguished.
        payload.routeProvider = payload.routeProvider || 'DataMart';
        if (!['DataMart', 'XpresPortal', 'DataHub'].includes(payload.routeProvider)) return null;
        return payload;
    } catch (_) {
        return null;
    }
}

// Signed proof of the actual Mamsco result. This lets the backend enforce the
// agreed rule (verified only when valid === true AND known === true), even if a
// stale or buggy browser mistakenly asks for DataMart fallback on a verified line.
function createMamscoVerificationToken(phoneNumber, valid, known) {
    const payload = {
        purpose: 'mamsco-mtn-precheck',
        phone: normalizeGhanaLocalPhone(phoneNumber),
        valid: valid === true,
        known: known === true,
        expiresAt: Date.now() + (5 * 60 * 1000)
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = crypto.createHmac('sha256', JWT_SECRET).update(encodedPayload).digest('base64url');
    return `${encodedPayload}.${signature}`;
}

function verifyMamscoVerificationToken(token, phoneNumber) {
    try {
        const parts = String(token || '').split('.');
        if (parts.length !== 2 || !parts[0] || !parts[1]) return null;

        const expected = crypto.createHmac('sha256', JWT_SECRET).update(parts[0]).digest('base64url');
        const actualBuffer = Buffer.from(parts[1]);
        const expectedBuffer = Buffer.from(expected);
        if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) return null;

        const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
        if (payload.purpose !== 'mamsco-mtn-precheck' || !Number.isFinite(payload.expiresAt) || payload.expiresAt <= Date.now()) return null;
        if (payload.phone !== normalizeGhanaLocalPhone(phoneNumber)) return null;
        if (typeof payload.valid !== 'boolean' || typeof payload.known !== 'boolean') return null;
        return payload;
    } catch (_) {
        return null;
    }
}

// ─── Slug helper ──────────────────────────────────────────────────────────────
// Converts a store name into a clean URL slug, e.g. "J.D Youngster Enterprise" → "jd-youngster-enterprise"
function slugify(name = '') {
    return name
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')   // strip non-alphanumeric (except spaces & hyphens)
        .trim()
        .replace(/\s+/g, '-')            // spaces → hyphens
        .replace(/-+/g, '-');            // collapse repeated hyphens
}

function deriveCapacity(packageName = '') {
    const match = String(packageName).match(/(\d+(?:\.\d+)?)/);
    if (!match) return undefined;

    const value = Number(match[1]);
    return Number.isFinite(value) ? value : undefined;
}

function firstDefined(...values) {
    return values.find(value => value !== undefined && value !== null && value !== '');
}

function normalizeProviderOrderStatus(status = '') {
    const rawStatus = String(status).toLowerCase().trim();
    const statusMap = {
        delivered: 'Completed',
        resolved: 'Completed',
        success: 'Completed',
        successful: 'Completed',
        completed: 'Completed',
        complete: 'Completed',
        cancelled: 'Failed',
        canceled: 'Failed',
        rejected: 'Failed',
        failed: 'Failed',
        refunded: 'Cancelled/Refunded',
        pending: 'Processing',
        processing: 'Processing'
    };

    return statusMap[rawStatus] || null;
}

function resolvePaymentPackageName(paymentTransaction) {
    return paymentTransaction.packageName ||
        paymentTransaction.metadata?.packageName ||
        paymentTransaction.metadata?.bundle_size ||
        paymentTransaction.bundle ||
        '';
}

// Build transaction descriptions from the actual data-bundle provider and
// package size, not PaymentTransaction.provider (which may be the MoMo network).
function buildBundlePurchaseDescription(paymentTransaction = {}, order = null, prefix = '') {
    const metadata = paymentTransaction.metadata || {};
    const provider = metadata.orderProvider || metadata.packageProvider ||
        order?.providerName || order?.package || paymentTransaction.orderProvider ||
        paymentTransaction.packageProvider || paymentTransaction.provider || 'Bundle';
    const packageName = resolvePaymentPackageName(paymentTransaction) ||
        order?.packageName || order?.bundle_size || order?.bundleSize || order?.bundle || '';
    const beneficiary = metadata.beneficiary || paymentTransaction.phoneNumber ||
        order?.beneficiary || order?.phoneNumber || '';
    const itemLabel = [provider, packageName].filter(Boolean).join(' ').trim() || 'Bundle';
    return `${prefix}${itemLabel} Bundle Purchase - ${beneficiary}`.trim();
}

// Repair descriptions at read time for existing transactions that are linked to
// an Order/PaymentTransaction. This is display-only and does not rewrite records.
async function enrichTransactionDescriptions(transactions = []) {
    if (!transactions.length) return transactions;
    const orderIds = [...new Set(transactions.map(t => t.orderId).filter(Boolean).map(String))];
    const orders = orderIds.length
        ? await Order.find({ _id: { $in: orderIds } }, {
            _id: 1, transactionId: 1, providerName: 1, package: 1, packageName: 1,
            bundle_size: 1, bundleSize: 1, bundle: 1, beneficiary: 1, phoneNumber: 1
        }).lean()
        : [];
    const orderById = new Map(orders.map(o => [String(o._id), o]));
    const paymentIds = [...new Set(orders.map(o => o.transactionId).filter(Boolean))];
    const paymentAttempts = paymentIds.length
        ? await PaymentTransaction.find({ transactionId: { $in: paymentIds } }, {
            transactionId: 1, provider: 1, packageName: 1, bundle: 1, phoneNumber: 1, metadata: 1
        }).lean()
        : [];
    const paymentById = new Map(paymentAttempts.map(p => [p.transactionId, p]));

    return transactions.map(transaction => {
        const order = transaction.orderId ? orderById.get(String(transaction.orderId)) : null;
        const payment = order?.transactionId ? paymentById.get(order.transactionId) : null;
        if (!order && !payment) return transaction;
        const prefix = /^\s*FAILED:\s*/i.test(transaction.description || '') ? 'FAILED: '
            : /^\s*PENDING:\s*/i.test(transaction.description || '') ? 'PENDING: ' : '';
        const description = buildBundlePurchaseDescription(payment || {}, order, prefix);
        const hasPackage = Boolean(resolvePaymentPackageName(payment || {}) || order?.packageName || order?.bundle_size || order?.bundleSize || order?.bundle);
        // Avoid replacing the stored description with a guess when the original
        // package size is unavailable.
        if (hasPackage) return { ...transaction, description };
        return transaction;
    });
}

function normalizeText(value = '') {
    return String(value).trim().toLowerCase();
}

async function resolveStoreOwnerUserIds(storeSlug) {
    if (!storeSlug) return [];
    const storeSettings = await StoreSettings.find({ storeSlug }).lean();
    return Array.from(new Set(storeSettings.map(s => s.userId?.toString()).filter(Boolean)));
}

async function findStoreSettingsByStoreSlug(storeSlug) {
    if (!storeSlug) return null;
    return await StoreSettings.findOne({ storeSlug }).sort({ updatedAt: -1, _id: -1 }).lean();
}

async function resolvePaymentUserId(paymentData) {
    const storeSlug = paymentData.storeSlug || paymentData.metadata?.storeSlug;
    if (storeSlug) {
        // Search both current storeSlug AND previousSlugs so old referral links still work
        const storeSettingsList = await StoreSettings.find({
            $or: [{ storeSlug }, { previousSlugs: storeSlug }]
        }).sort({ updatedAt: -1, _id: -1 }).lean();

        if (storeSettingsList.length) {
            if (paymentData.userId) {
                const matched = storeSettingsList.find(s => s.userId?.toString() === String(paymentData.userId));
                if (matched?.userId) return matched.userId;
            }

            if (storeSettingsList.length > 1 && paymentData.provider && paymentData.packageName) {
                for (const storeSettings of storeSettingsList) {
                    if (!storeSettings?.userId) continue;
                    const referralPrice = await ReferralPrice.findOne({
                        userId: storeSettings.userId,
                        provider: exactTextPattern(paymentData.provider),
                        packageName: { $in: buildPackageNamePatterns(paymentData.packageName) },
                        ...(paymentData.clientType ? { clientType: exactTextPattern(paymentData.clientType) } : {})
                    }).lean();
                    if (referralPrice) {
                        console.log('[Payment] resolved store owner from referral price candidate', {
                            storeSlug,
                            candidateUserId: storeSettings.userId.toString(),
                            provider: paymentData.provider,
                            packageName: paymentData.packageName,
                            clientType: paymentData.clientType || '(none)'
                        });
                        return storeSettings.userId;
                    }
                }
            }

            return storeSettingsList[0].userId;
        }

        const user = await User.findOne({ storeSlug }).lean();
        if (user?._id) return user._id;
    }

    if (paymentData.userId) return paymentData.userId;
    return null;
}

function escapeRegex(value = '') {
    // Properly escape all regex special characters
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function exactTextPattern(value = '') {
    try {
        return new RegExp(`^${escapeRegex(String(value).trim())}$`, 'i');
    } catch (_) {
        // Fallback to a literal string comparison pattern if regex fails
        return new RegExp(`^${String(value).trim().replace(/[^a-zA-Z0-9\s]/g, '.')}$`, 'i');
    }
}

function normalizePackageName(value = '') {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/gigabytes?/g, 'gb')
        .replace(/megabytes?/g, 'mb');
}

function buildPackageNamePatterns(packageName = '') {
    const label = String(packageName || '').trim();
    if (!label) return [exactTextPattern('')];

    const normalized = normalizePackageName(label);
    const patterns = [exactTextPattern(label)];
    if (normalized !== label.toLowerCase()) {
        patterns.push(exactTextPattern(normalized));
    }

    // Build whitespace-optional pattern — must escape regex special chars FIRST,
    // then replace escaped-space sequences with \s*. The + in "1GB + FREE DATA BONUS"
    // is a regex quantifier and must be escaped before building the pattern.
    try {
        const escapedNormalized = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const whitespaceOptional = escapedNormalized.replace(/\\ /g, '\\s*').replace(/\s+/g, '\\s*');
        patterns.push(new RegExp(`^${whitespaceOptional}$`, 'i'));
    } catch (_) {
        // If regex construction fails (unusual chars), skip the whitespace-optional pattern
    }

    const numericMatch = normalized.match(/^(\d+(?:\.\d+)?)(?:\s*(?:gb|g|mb))?$/);
    if (numericMatch) {
        patterns.push(new RegExp(`^\\s*${numericMatch[1]}\\s*(?:gb|g|mb)?\\s*$`, 'i'));
    }

    // Also match by leading numeric part for descriptive names like "1GB + FREE DATA BONUS"
    // so commission lookup finds "1GB" in BasePrice/ReferralPrice
    const leadingNumeric = normalized.match(/^(\d+(?:\.\d+)?)\s*(?:gb|g|mb)?/);
    if (leadingNumeric && !numericMatch) {
        // Only add this fallback when the full name has extra text beyond the size
        patterns.push(new RegExp(`^\\s*${leadingNumeric[1]}\\s*(?:gb|g|mb)?\\s*$`, 'i'));
        patterns.push(new RegExp(`^\\s*${leadingNumeric[1]}\\s*(?:gb|g|mb)?\\s*(?:\\+|\\-|\\s).*$`, 'i'));
    }

    return patterns;
}

function buildClientTypeVariants(value = '') {
    const text = String(value || '').trim();
    if (!text) return [];

    const normalized = normalizeText(text);
    const variants = [text];
    if (normalized.endsWith('s')) {
        const singular = normalized.replace(/s$/, '');
        if (singular && singular !== normalized) variants.push(singular);
    } else {
        variants.push(`${normalized}s`);
    }

    const deduped = [];
    for (const variant of variants) {
        const trimmed = String(variant || '').trim();
        if (trimmed && !deduped.some(v => v.toLowerCase() === trimmed.toLowerCase())) {
            deduped.push(trimmed);
        }
    }
    return deduped;
}

async function resolveOriginalPackagePrice({ userId, provider, packageName, clientType }) {
    const providerName = String(provider || '').trim();
    const packageLabel = String(packageName || '').trim();
    const clientTypeName = String(clientType || '').trim();
    if (!providerName || !packageLabel) return null;

    const referralQuery = {
        userId,
        provider: exactTextPattern(providerName),
        packageName: { $in: buildPackageNamePatterns(packageLabel) }
    };
    if (clientTypeName) referralQuery.clientType = exactTextPattern(clientTypeName);

    const referralPrice = await ReferralPrice.findOne(referralQuery).lean();
    const referralOriginalPrice = Number(referralPrice?.originalPrice);

    console.log('[Commission] resolveOriginalPackagePrice start', {
        userId,
        providerName,
        packageLabel,
        clientTypeName,
        normalizedUserRole: String((await User.findById(userId).select('role').lean())?.role || '').trim(),
        referralQuery: {
            userId,
            provider: providerName,
            packageName: packageLabel,
            clientType: clientTypeName || '(none)'
        },
        referralFound: !!referralPrice,
        referralOriginalPrice: referralOriginalPrice || null
    });

    // Always prefer the live BasePrice selected by the user's role mapping.
    // ReferralPrice.originalPrice is a snapshot and can become stale after an
    // administrator edits Base Prices, so it must only be a fallback.
    const user = await User.findById(userId).select('role').lean();
    const normalizedUserRole = String(user?.role || '').trim();
    const mapping = normalizedUserRole
        ? await RolePriceMapping.findOne({ role: exactTextPattern(normalizedUserRole) }).lean()
        : null;

    const clientTypeCandidates = [];
    const addClientTypeCandidate = (value) => {
        const trimmed = String(value || '').trim();
        if (!trimmed) return;
        if (!clientTypeCandidates.some(ct => ct.toLowerCase() === trimmed.toLowerCase())) {
            clientTypeCandidates.push(trimmed);
        }
    };

    if (mapping?.basePriceClientType) {
        addClientTypeCandidate(mapping.basePriceClientType);
        buildClientTypeVariants(mapping.basePriceClientType).forEach(addClientTypeCandidate);
    }

    if (normalizedUserRole) {
        addClientTypeCandidate(normalizedUserRole);
        buildClientTypeVariants(normalizedUserRole).forEach(addClientTypeCandidate);
    }

    if (clientTypeName) {
        addClientTypeCandidate(clientTypeName);
        buildClientTypeVariants(clientTypeName).forEach(addClientTypeCandidate);
    }

    for (const clientTypeCandidate of clientTypeCandidates) {
        const basePrice = await BasePrice.findOne({
            provider: exactTextPattern(providerName),
            packageName: { $in: buildPackageNamePatterns(packageLabel) },
            clientType: exactTextPattern(clientTypeCandidate)
        }).lean();
        const basePriceValue = Number(basePrice?.price);
        if (Number.isFinite(basePriceValue) && basePriceValue > 0) return basePriceValue;
    }

    // Compatibility fallback for records without a matching BasePrice row.
    if (Number.isFinite(referralOriginalPrice) && referralOriginalPrice > 0) {
        return referralOriginalPrice;
    }

    const masterQuery = {
        provider: exactTextPattern(providerName),
        packageName: { $in: buildPackageNamePatterns(packageLabel) }
    };
    if (clientTypeName) masterQuery.clientType = exactTextPattern(clientTypeName);
    const masterPrice = await MasterPrice.findOne(masterQuery).lean();
    const masterOriginalPrice = Number(masterPrice?.originalPrice);
    return Number.isFinite(masterOriginalPrice) && masterOriginalPrice > 0 ? masterOriginalPrice : null;
}

async function recordOrderCommission({ userId, order, paymentTransaction, transactionRecord, gatewayName }) {
    const transactionStatus = normalizeText(transactionRecord?.status || paymentTransaction?.status);
    if (!['completed', 'success'].includes(transactionStatus)) return null;

    const clientPaid = Number(paymentTransaction?.amount ?? order?.amount ?? transactionRecord?.amount ?? 0);
    if (!Number.isFinite(clientPaid) || clientPaid <= 0) return null;

    const provider = paymentTransaction?.metadata?.orderProvider
        || paymentTransaction?.metadata?.packageProvider
        || paymentTransaction?.provider
        || order?.providerName || order?.package;
    const packageName = resolvePaymentPackageName(paymentTransaction || {}) || order?.packageName || order?.bundleSize || order?.bundle_size;
    const clientType = paymentTransaction?.clientType || paymentTransaction?.metadata?.clientType || order?.clientType;

    const storeSlug = paymentTransaction?.storeSlug || order?.storeSlug || null;
    const storeOwnerUserId = storeSlug ? await resolvePaymentUserId({ storeSlug }) : null;

    let lookupUserId = userId;
    let originalPrice = await resolveOriginalPackagePrice({ userId: lookupUserId, provider, packageName, clientType });

    if ((!Number.isFinite(originalPrice) || originalPrice <= 0) && storeOwnerUserId && storeOwnerUserId.toString() !== String(userId)) {
        console.log('[Commission] fallback to store owner userId', {
            originalPrice,
            userId: userId?.toString(),
            storeOwnerUserId: storeOwnerUserId.toString(),
            storeSlug
        });
        lookupUserId = storeOwnerUserId;
        originalPrice = await resolveOriginalPackagePrice({ userId: lookupUserId, provider, packageName, clientType });
    }

    if ((!Number.isFinite(originalPrice) || originalPrice <= 0) && storeSlug) {
        const alternateOwnerIds = (await resolveStoreOwnerUserIds(storeSlug))
            .filter(id => id && String(id) !== String(lookupUserId));
        if (alternateOwnerIds.length) {
            console.log('[Commission] trying alternate store owner ids for original price lookup', {
                storeSlug,
                lookupUserId: lookupUserId?.toString(),
                alternateOwnerIds
            });
            for (const alternateOwnerId of alternateOwnerIds) {
                const candidateOriginalPrice = await resolveOriginalPackagePrice({
                    userId: alternateOwnerId,
                    provider,
                    packageName,
                    clientType
                });
                if (Number.isFinite(candidateOriginalPrice) && candidateOriginalPrice > 0) {
                    console.log('[Commission] resolved original price via alternate owner', {
                        alternateOwnerId,
                        storeSlug,
                        provider,
                        packageName,
                        clientType,
                        candidateOriginalPrice
                    });
                    lookupUserId = alternateOwnerId;
                    originalPrice = candidateOriginalPrice;
                    break;
                }
            }
        }
    }

    const commissionUserId = lookupUserId;
    const originalPriceValue = Number(originalPrice);

    console.log('[Commission] Resolved original price', {
        userId: userId?.toString(),
        commissionUserId: commissionUserId?.toString() || null,
        lookupUserId: lookupUserId?.toString() || null,
        storeSlug,
        provider,
        packageName,
        clientType,
        clientPaid,
        originalPrice,
        originalPriceValue
    });

    if (!Number.isFinite(originalPriceValue) || originalPriceValue <= 0) {
        console.warn('[Commission] Original price not found or invalid; commission not recorded', {
            userId: userId?.toString(),
            orderId: order?._id?.toString(),
            provider,
            packageName,
            clientType,
            clientPaid,
            originalPrice,
            originalPriceValue
        });
        return null;
    }

    const commissionAmount = Number((clientPaid - originalPriceValue).toFixed(2));
    if (commissionAmount <= 0) {
        console.log('[Commission] No positive commission to record', {
            orderId: order?._id?.toString(),
            clientPaid,
            originalPrice: originalPriceValue
        });
        return null;
    }

    const existing = await Commission.findOne({ source: 'order', sourceId: order._id });
    if (existing) {
        // Idempotency guard: never credit the same order twice. Backfill snapshot
        // fields only when this existing record is missing them; do not change amount/balance.
        const snapshot = {
            orderId: order._id,
            paymentTransactionId: paymentTransaction?.transactionId || transactionRecord?.transactionId || order?.transactionId || undefined,
            gatewayTransactionId: paymentTransaction?.gatewayTransactionId || undefined,
            storeSlug: storeSlug || undefined,
            clientType: clientType || undefined,
            provider: provider || undefined,
            packageName: packageName || undefined,
            sellingPrice: clientPaid,
            originalPriceUsed: originalPriceValue,
            expectedAmount: commissionAmount,
            creditedAmount: Number(existing.amount || 0),
            pricingUserId: commissionUserId,
            gatewayName: gatewayName || paymentTransaction?.paymentGateway || undefined,
            auditStatus: Math.abs(Number(existing.amount || 0) - commissionAmount) < 0.01 ? 'matched' : 'needs-investigation'
        };
        let changed = false;
        for (const [key, value] of Object.entries(snapshot)) {
            if (value !== undefined && (existing[key] === undefined || existing[key] === null || existing[key] === '')) {
                existing[key] = value;
                changed = true;
            }
        }
        if (changed) await existing.save();
        return existing;
    }

    let commission;
    try {
        commission = await Commission.create({
        userId: commissionUserId,
        amount: commissionAmount,
        source: 'order',
        sourceId: order._id,
        orderId: order._id,
        idempotencyKey: `order:${order._id.toString()}`,
        paymentTransactionId: paymentTransaction?.transactionId || transactionRecord?.transactionId || order?.transactionId,
        gatewayTransactionId: paymentTransaction?.gatewayTransactionId,
        storeSlug,
        clientType,
        provider,
        packageName,
        sellingPrice: clientPaid,
        originalPriceUsed: originalPriceValue,
        expectedAmount: commissionAmount,
        creditedAmount: commissionAmount,
        pricingUserId: commissionUserId,
        gatewayName: gatewayName || paymentTransaction?.paymentGateway,
        calculationVersion: 'selling-minus-original-v1',
        auditStatus: 'matched',
        description: `${provider} ${packageName} commission via ${gatewayName || paymentTransaction?.paymentGateway || 'payment'}`
        });
    } catch (createError) {
        // A concurrent callback may have won the unique idempotency key.
        if (createError?.code === 11000) {
            const racedRecord = await Commission.findOne({ $or: [
                { source: 'order', sourceId: order._id },
                { idempotencyKey: `order:${order._id.toString()}` }
            ] });
            if (racedRecord) return racedRecord;
        }
        throw createError;
    }

    // Balance update occurs only after a new ledger record is created.
    await User.findByIdAndUpdate(commissionUserId, {
        $inc: {
            availableBalance: commissionAmount,
            totalEarned: commissionAmount
        }
    });

    console.log('[Commission] Recorded order commission', {
        userId: userId?.toString(),
        orderId: order._id.toString(),
        commissionId: commission._id.toString(),
        clientPaid,
        originalPrice: originalPriceValue,
        clientType,
        commissionAmount
    });

    return commission;
}

async function createPaidOrderRecords(paymentTransaction, gatewayName = paymentTransaction.paymentGateway, _retriedAfterClaim = false) {
    if (!paymentTransaction) return null;

    // This function is the fulfilment path: never create a Processing order
    // or submit to a provider unless the gateway status is confirmed success.
    if (paymentTransaction.status !== 'success') {
        return ensurePaymentAttemptRecords(paymentTransaction);
    }

    const txId = paymentTransaction.transactionId || paymentTransaction._id?.toString();
    console.log('[PaidOrder] createPaidOrderRecords called', {
        txId,
        orderId: paymentTransaction.orderId?.toString() || null,
        status: paymentTransaction.status,
    });

    // Claim before checking either orderId or transactionId. This serializes
    // repairs of existing orders too, preventing duplicate Transaction rows.
    const claimed = await PaymentTransaction.findOneAndUpdate(
        {
            transactionId: paymentTransaction.transactionId,
            $or: [
                { orderCreating: { $exists: false } },
                { orderCreating: false }
            ]
        },
        { $set: { orderCreating: true } },
        { new: false }
    );

    if (!claimed) {
        await new Promise(resolve => setTimeout(resolve, 900));
        const latest = await PaymentTransaction.findOne({
            transactionId: paymentTransaction.transactionId
        });
        const created = latest?.orderId
            ? await Order.findById(latest.orderId)
            : await Order.findOne({ transactionId: paymentTransaction.transactionId });

        if (latest?.status === 'success' && !_retriedAfterClaim) {
            return createPaidOrderRecords(latest, gatewayName, true);
        }
        return created?._id || null;
    }

    try {
    // ── Duplicate guard ───────────────────────────────────────────────────────
    // Skip if orderId is already a real ObjectId (order was fully created).
    if (paymentTransaction.orderId && paymentTransaction.orderId !== 'CREATING') {
        const existingOrder = await Order.findById(paymentTransaction.orderId);
        console.log('[PaidOrder] orderId guard —', existingOrder ? 'order found' : 'order NOT found', {
            orderId: paymentTransaction.orderId?.toString()
        });
        if (existingOrder) {
            // A pending placeholder becomes eligible for fulfilment only after
            // the PaymentTransaction is definitively successful.
            const wasPendingPlaceholder = existingOrder.status === 'Pending';
            const manualFulfilmentRequired = Boolean(
                paymentTransaction.manualReconciliationRequired ||
                existingOrder.manualFulfilmentRequired
            );
            if (manualFulfilmentRequired && !existingOrder.manualFulfilmentRequired) {
                existingOrder.manualFulfilmentRequired = true;
                await existingOrder.save();
            }
            if (paymentTransaction.status === 'success' &&
                !manualFulfilmentRequired &&
                existingOrder.status !== 'Processing' &&
                existingOrder.status !== 'Completed') {
                existingOrder.status = 'Processing';
                await existingOrder.save();
            }

            // Ensure a Transaction record exists for this order — if it was missed
            // on the first run (e.g. due to a race or error), create it now.
            let existingTx = await Transaction.findOne({ orderId: existingOrder._id });
            if (!existingTx) {
                const fallbackUserId = paymentTransaction.userId || existingOrder.userId;
                const fallbackStoreSlug = paymentTransaction.storeSlug
                    || paymentTransaction.metadata?.storeSlug
                    || existingOrder.storeSlug || null;
                const fallbackBeneficiary = paymentTransaction.metadata?.beneficiary
                    || paymentTransaction.phoneNumber;
                try {
                    await Transaction.create({
                        userId: fallbackUserId,
                        storeSlug: fallbackStoreSlug,
                        beneficiary_phone: paymentTransaction.phoneNumber,
                        description: buildBundlePurchaseDescription(paymentTransaction, existingOrder),
                        balance_before: 0,
                        amount: paymentTransaction.totalAmount || paymentTransaction.amount,
                        method: 'Mobile Money',
                        status: manualFulfilmentRequired ? 'Pending' : 'Completed',
                        orderId: existingOrder._id,
                        guestSessionId: paymentTransaction.metadata?.guestSessionId || null,
                        created: new Date(),
                    });
                    console.log('[PaidOrder] Late Transaction record created for existing order', {
                        orderId: existingOrder._id.toString()
                    });
                } catch (txErr) {
                    console.error('[PaidOrder] Failed to create late Transaction record:', txErr.message);
                }
            } else if (existingTx && existingTx.status !== 'Completed' && !manualFulfilmentRequired) {
                existingTx.status = 'Completed';
                await existingTx.save();
            }

            // Auto-award giveaway codes for referral orders and loyal customers
            autoAwardGiveaway(existingOrder, paymentTransaction).catch(() => {});

            // If the order was created but never submitted to the provider, do it now.
            if (wasPendingPlaceholder && !manualFulfilmentRequired && !existingOrder.providerReference && existingOrder.status === 'Processing') {
                const resolvedBeneficiaryEx = paymentTransaction.metadata?.beneficiary || paymentTransaction.phoneNumber;
                const resolvedPackageNameEx = resolvePaymentPackageName(paymentTransaction);
                const resolvedProviderEx = paymentTransaction.metadata?.orderProvider
                    || paymentTransaction.metadata?.packageProvider
                    || paymentTransaction.provider;
                console.log('[PaidOrder] Order exists but not yet submitted to provider — submitting now', {
                    orderId: existingOrder._id.toString(),
                    resolvedProvider: resolvedProviderEx,
                    isUnverified: Boolean(paymentTransaction.isUnverified || paymentTransaction.metadata?.isUnverified)
                });
                submitPaidOrderOnce(existingOrder, paymentTransaction, {
                    phoneNumber: resolvedBeneficiaryEx,
                    packageName: resolvedPackageNameEx,
                    capacity: deriveCapacity(resolvedPackageNameEx),
                    price: paymentTransaction.amount,
                    provider: resolvedProviderEx,
                    network: resolvedProviderEx,
                    reference: existingOrder._id.toString(),
                    orderId: existingOrder._id,
                    isUnverified: Boolean(paymentTransaction.isUnverified || paymentTransaction.metadata?.isUnverified),
                }).catch(err => console.error('[PaidOrder] Late provider submission failed:', err.message));
            }

            // Patch isUnverified onto the existing order if it's missing
            // (covers orders created before the field was added to the schema).
            const txIsUnverified = Boolean(paymentTransaction.isUnverified || paymentTransaction.metadata?.isUnverified);
            if (txIsUnverified && !existingOrder.isUnverified) {
                await Order.updateOne({ _id: existingOrder._id }, { $set: { isUnverified: true } });
                console.log('[PaidOrder] Patched isUnverified=true on existing order', { orderId: existingOrder._id.toString() });
            }

            const existingCommission = await Commission.findOne({ source: 'order', sourceId: existingOrder._id });
            if (!existingCommission) {
                const txRecord = await Transaction.findOne({ orderId: existingOrder._id, status: 'Completed' });
                await recordOrderCommission({
                    userId: paymentTransaction.userId || existingOrder.userId,
                    order: existingOrder,
                    paymentTransaction,
                    transactionRecord: txRecord,
                    gatewayName
                });
            }
            return existingOrder._id;
        }
    }

    // Check by transactionId — catches the race where orderId isn't stamped yet.
    // Skip if orderId is the 'CREATING' sentinel — that means we're mid-creation.
    let existingByTxn = await Order.findOne({ transactionId: paymentTransaction.transactionId });
    if (!existingByTxn) {
        existingByTxn = await Order.findOne({
            report: { $regex: paymentTransaction.transactionId }
        });
    }
    if (existingByTxn) {
        console.log('[PaidOrder] Order already exists for transactionId — checking for missing Transaction record', {
            transactionId: paymentTransaction.transactionId,
            existingOrderId: existingByTxn._id
        });

        const wasPendingPlaceholder = existingByTxn.status === 'Pending';
        const manualFulfilmentRequired = Boolean(
            paymentTransaction.manualReconciliationRequired ||
            existingByTxn.manualFulfilmentRequired
        );
        if (manualFulfilmentRequired && !existingByTxn.manualFulfilmentRequired) {
            existingByTxn.manualFulfilmentRequired = true;
            await existingByTxn.save();
        }
        if (paymentTransaction.status === 'success' &&
            !manualFulfilmentRequired &&
            existingByTxn.status !== 'Processing' &&
            existingByTxn.status !== 'Completed') {
            existingByTxn.status = 'Processing';
            await existingByTxn.save();
        }

        // Create Transaction record if it was never saved (PaymentService auto-create
        // only creates the Order, not the Transaction).
        const existingTx = await Transaction.findOne({ orderId: existingByTxn._id });
        if (!existingTx) {
            const fallbackUserId = paymentTransaction.userId || existingByTxn.userId;
            const fallbackStoreSlug = paymentTransaction.storeSlug
                || paymentTransaction.metadata?.storeSlug
                || existingByTxn.storeSlug || null;
            const fallbackBeneficiary = paymentTransaction.metadata?.beneficiary
                || paymentTransaction.phoneNumber;
            try {
                await Transaction.create({
                    userId: fallbackUserId,
                    storeSlug: fallbackStoreSlug,
                    beneficiary_phone: paymentTransaction.phoneNumber,
                    description: buildBundlePurchaseDescription(paymentTransaction, existingByTxn),
                    balance_before: 0,
                    amount: paymentTransaction.totalAmount || paymentTransaction.amount,
                    method: 'Mobile Money',
                    status: manualFulfilmentRequired ? 'Pending' : 'Completed',
                    orderId: existingByTxn._id,
                    guestSessionId: paymentTransaction.metadata?.guestSessionId || null,
                    created: new Date(),
                });
                console.log('[PaidOrder] Transaction record created for existing order', {
                    orderId: existingByTxn._id.toString(),
                    storeSlug: fallbackStoreSlug,
                    userId: fallbackUserId?.toString()
                });
            } catch (txErr) {
                console.error('[PaidOrder] Failed to create Transaction record:', txErr.message);
            }
        } else if (existingTx && existingTx.status !== 'Completed' && !manualFulfilmentRequired) {
            existingTx.status = 'Completed';
            await existingTx.save();
        }

        // Submit to provider if not yet done
        if (wasPendingPlaceholder && !manualFulfilmentRequired && !existingByTxn.providerReference && existingByTxn.status === 'Processing') {
            const resolvedBeneficiaryEx = paymentTransaction.metadata?.beneficiary || paymentTransaction.phoneNumber;
            const resolvedPackageNameEx = resolvePaymentPackageName(paymentTransaction);
            const resolvedProviderEx = paymentTransaction.metadata?.orderProvider
                || paymentTransaction.metadata?.packageProvider
                || paymentTransaction.provider;
            console.log('[PaidOrder] Submitting existing order to provider', {
                orderId: existingByTxn._id.toString(), resolvedProviderEx
            });
            submitPaidOrderOnce(existingByTxn, paymentTransaction, {
                phoneNumber: resolvedBeneficiaryEx,
                packageName: resolvedPackageNameEx,
                capacity: deriveCapacity(resolvedPackageNameEx),
                price: paymentTransaction.amount,
                provider: resolvedProviderEx,
                network: resolvedProviderEx,
                reference: existingByTxn._id.toString(),
                orderId: existingByTxn._id,
                isUnverified: Boolean(paymentTransaction.isUnverified || paymentTransaction.metadata?.isUnverified),
            }).catch(err => console.error('[PaidOrder] Provider submission failed:', err.message));
        }

        paymentTransaction.orderId = existingByTxn._id;
        await paymentTransaction.save();
        return existingByTxn._id;
    }

    const userId = await resolvePaymentUserId(paymentTransaction);
    const storeSlugFallback = paymentTransaction.storeSlug || paymentTransaction.metadata?.storeSlug || null;

    if (!userId) {
        // If we have a storeSlug we can still create the order — it will be
        // visible to the dealer via the storeSlug query on GET /api/orders.
        // Only give up completely if there's no storeSlug either.
        if (!storeSlugFallback) {
            console.warn('[PaidOrder] Could not resolve user/store for paid transaction — no storeSlug either, giving up', {
                transactionId: paymentTransaction.transactionId,
            });
            return null;
        }
        console.warn('[PaidOrder] userId null but storeSlug present — order will be saved under storeSlug', {
            transactionId: paymentTransaction.transactionId,
            storeSlug: storeSlugFallback
        });
    }

    const user = userId ? await User.findById(userId) : null;
    // If userId resolved but user is not found, still proceed with storeSlug if available
    if (userId && !user && !storeSlugFallback) return null;

    const balanceBefore = user?.balance || 0;
    const resolvedPackageName = resolvePaymentPackageName(paymentTransaction);
    const storeSlug = paymentTransaction.storeSlug || paymentTransaction.metadata?.storeSlug || null;
    const clientType = paymentTransaction.clientType || paymentTransaction.metadata?.clientType || 'Customers';
    const resolvedBeneficiary = paymentTransaction.metadata?.beneficiary || paymentTransaction.phoneNumber;
    const guestSessionId = paymentTransaction.metadata?.guestSessionId || null;
    // Use the actual package provider (e.g. "MTN", "AT Ishare") not the payment network
    const resolvedProvider = paymentTransaction.metadata?.orderProvider
        || paymentTransaction.metadata?.packageProvider
        || paymentTransaction.provider;

    // For MTN AFA and Special Posting, embed the customer details in the report
    // so they're visible in the order table.
    const isAFA            = /mtn.?afa/i.test(resolvedProvider || '');
    const isSpecialPosting = /special.?posting/i.test(resolvedProvider || '');
    const extra = paymentTransaction.metadata?.extra || {};

    const orderReport = isAFA && extra.fullname
        ? [
            `Name: ${extra.fullname}`,
            `Phone: ${resolvedBeneficiary}`,
            `Ghana Card: ${extra.ghanaCard || '—'}`,
            `DOB: ${extra.dob || '—'}`,
            `Location: ${extra.location || '—'}`,
            `Region: ${extra.region || '—'}`,
          ].join(' | ')
        : isSpecialPosting && extra.fullname
        ? [
            `Name: ${extra.fullname}`,
            `Phone: ${resolvedBeneficiary}`,
            `NSS Number: ${extra.nssNumber || '—'}`,
            `Place of Posting: ${extra.placeOfPosting || '—'}`,
            `District: ${extra.district || '—'}`,
            `Region: ${extra.region || '—'}`,
          ].join(' | ')
        : `Payment via ${gatewayName} - Transaction: ${paymentTransaction.transactionId}`;

    const order = new Order({
        userId,
        storeSlug,
        clientType,
        guestSessionId,
        beneficiary: resolvedBeneficiary,
        phoneNumber: resolvedBeneficiary,
        package: resolvedProvider,
        providerName: resolvedProvider,
        packageName: resolvedPackageName,
        bundleSize: resolvedPackageName,
        bundle_size: resolvedPackageName,
        amount: paymentTransaction.amount,
        price: paymentTransaction.amount,
        balanceBefore,
        balanceAfter: balanceBefore,
        status: paymentTransaction.manualReconciliationRequired ? 'Pending' : 'Processing',
        transactionId: paymentTransaction.transactionId,
        report: orderReport,
        isUnverified: Boolean(paymentTransaction.isUnverified || paymentTransaction.metadata?.isUnverified),
        manualFulfilmentRequired: Boolean(paymentTransaction.manualReconciliationRequired),
    });
    await order.save();

    submitPaidOrderOnce(order, paymentTransaction, {
        phoneNumber: resolvedBeneficiary,
        packageName: resolvedPackageName,
        capacity: deriveCapacity(resolvedPackageName),
        price: paymentTransaction.amount,
        provider: resolvedProvider,
        network: resolvedProvider,
        reference: order._id.toString(),
        orderId: order._id,
        isUnverified: Boolean(paymentTransaction.isUnverified || paymentTransaction.metadata?.isUnverified),
    }).catch(err => console.error('Provider submission failed:', err.message));

    const txRecord = new Transaction({
        userId,
        storeSlug,
        beneficiary_phone: paymentTransaction.phoneNumber,
        description: buildBundlePurchaseDescription(paymentTransaction, order),
        balance_before: balanceBefore,
        amount: paymentTransaction.totalAmount || paymentTransaction.amount,
        method: 'Mobile Money',
        status: paymentTransaction.manualReconciliationRequired ? 'Pending' : 'Completed',
        orderId: order._id,
        guestSessionId: paymentTransaction.metadata?.guestSessionId || null,
        created: new Date()
    });
    try {
        await txRecord.save();
        console.log('[PaidOrder] Transaction record saved', {
            transactionRecordId: txRecord._id.toString(),
            status: txRecord.status,
            storeSlug,
            userId: userId?.toString()
        });
    } catch (txErr) {
        console.error('[PaidOrder] Failed to save Transaction record:', txErr.message, {
            storeSlug, userId: userId?.toString(), orderId: order._id.toString()
        });
    }

    await recordOrderCommission({
        userId,
        order,
        paymentTransaction,
        transactionRecord: txRecord,
        gatewayName
    });

    paymentTransaction.userId = userId;
    paymentTransaction.storeSlug = storeSlug;
    paymentTransaction.clientType = clientType;
    paymentTransaction.orderId = order._id;
    await paymentTransaction.save();

    console.log('[PaidOrder] Order and Transaction records created', {
        transactionId: paymentTransaction.transactionId,
        orderId: order._id.toString(),
        transactionRecordId: txRecord._id.toString(),
        paymentPhoneNumber: paymentTransaction.phoneNumber,
        beneficiaryPhoneNumber: resolvedBeneficiary
    });

    return order._id;
    } finally {
        await PaymentTransaction.updateOne(
            { transactionId: paymentTransaction.transactionId },
            { $set: { orderCreating: false } }
        ).catch(err => console.error('[PaidOrder] Could not release creation lock:', err.message));
    }
}


// Ensure every payment attempt has visible Order + Transaction records without
// treating an unconfirmed payment as paid. Successful payments are delegated to
// createPaidOrderRecords(), the single paid-order creation path.
async function ensurePaymentAttemptRecords(paymentTransaction) {
    if (!paymentTransaction?.transactionId) return null;

    const txn = await PaymentTransaction.findOne({
        transactionId: paymentTransaction.transactionId
    });
    if (!txn) return null;

    if (txn.status === 'success') {
        return createPaidOrderRecords(txn, txn.paymentGateway);
    }

    const isFailed = ['failed', 'cancelled'].includes(
        String(txn.status || '').toLowerCase()
    );
    const orderStatus = txn.status === 'cancelled'
        ? 'Cancelled/Refunded'
        : isFailed ? 'Failed' : 'Pending';
    const transactionStatus = isFailed ? 'Failed' : 'Pending';

    let order = null;
    if (txn.orderId && mongoose.Types.ObjectId.isValid(String(txn.orderId))) {
        order = await Order.findById(txn.orderId);
    }
    if (!order) {
        order = await Order.findOne({ transactionId: txn.transactionId });
    }
    if (!order) {
        // Legacy webhook orders may only contain the local payment reference
        // in the report field; reuse them rather than creating duplicates.
        order = await Order.findOne({ report: { $regex: txn.transactionId } });
    }

    // A previously completed/processing record must never be downgraded by a
    // delayed "pending" response. Only definitive failure can update a pending
    // placeholder to Failed.
    if (order) {
        if (txn.manualReconciliationRequired && !order.manualFulfilmentRequired) {
            order.manualFulfilmentRequired = true;
            await order.save();
        }
        if (txn.status !== 'success') {
            if (isFailed && ['Pending', 'Processing'].includes(order.status)) {
                order.status = orderStatus;
                await order.save();
            }
        }

        let transaction = await Transaction.findOne({ orderId: order._id });
        if (!transaction) {
            transaction = await Transaction.create({
                userId: txn.userId || order.userId || null,
                storeSlug: txn.storeSlug || txn.metadata?.storeSlug || order.storeSlug || null,
                clientType: txn.clientType || txn.metadata?.clientType || order.clientType || '',
                beneficiary_phone: txn.phoneNumber || order.phoneNumber || '',
                description: buildBundlePurchaseDescription(txn, order, isFailed ? 'FAILED: ' : ''),
                balance_before: 0,
                amount: txn.totalAmount || txn.amount || order.amount || 0,
                method: 'Mobile Money',
                status: transactionStatus,
                orderId: order._id,
                guestSessionId: txn.metadata?.guestSessionId || order.guestSessionId || null,
                created: txn.initiatedAt || new Date()
            });
        } else if (isFailed && transaction.status === 'Pending') {
            transaction.status = 'Failed';
            await transaction.save();
        }

        if (!txn.orderId || String(txn.orderId) !== String(order._id)) {
            txn.orderId = order._id;
            await txn.save();
        }
        return order._id;
    }

    // Use the same atomic mutex as paid-order creation so polling, webhooks and
    // the scheduled reconciler cannot create two placeholders concurrently.
    const claim = await PaymentTransaction.findOneAndUpdate(
        {
            transactionId: txn.transactionId,
            $or: [
                { orderCreating: { $exists: false } },
                { orderCreating: false }
            ]
        },
        { $set: { orderCreating: true } },
        { new: false }
    );

    if (!claim) {
        await new Promise(resolve => setTimeout(resolve, 900));
        const latest = await PaymentTransaction.findOne({ transactionId: txn.transactionId });
        if (latest?.status === 'success') {
            return createPaidOrderRecords(latest, latest.paymentGateway);
        }
        const racedOrder = latest?.orderId
            ? await Order.findById(latest.orderId)
            : await Order.findOne({ transactionId: txn.transactionId });
        return racedOrder?._id || null;
    }

    try {
        // Recheck after acquiring the lock.
        const latest = await PaymentTransaction.findOne({ transactionId: txn.transactionId });
        if (!latest) return null;
        if (latest.status === 'success') {
            // Release the placeholder lock before entering the paid-order path.
            await PaymentTransaction.updateOne(
                { transactionId: latest.transactionId },
                { $set: { orderCreating: false } }
            );
            return await createPaidOrderRecords(latest, latest.paymentGateway);
        }

        const existing = await Order.findOne({ transactionId: latest.transactionId });
        if (existing) {
            latest.orderId = existing._id;
            await latest.save();
            return existing._id;
        }

        const userId = latest.userId || await resolvePaymentUserId(latest);
        const storeSlug = latest.storeSlug || latest.metadata?.storeSlug || null;
        const resolvedPackageName = resolvePaymentPackageName(latest);
        const resolvedProvider = latest.metadata?.orderProvider
            || latest.metadata?.packageProvider
            || latest.provider;
        const beneficiary = latest.metadata?.beneficiary || latest.phoneNumber || '';
        const guestSessionId = latest.metadata?.guestSessionId || null;
        const failed = ['failed', 'cancelled'].includes(String(latest.status || '').toLowerCase());

        const order = await Order.create({
            userId: userId || null,
            storeSlug,
            clientType: latest.clientType || latest.metadata?.clientType || 'Customers',
            guestSessionId,
            beneficiary,
            phoneNumber: beneficiary,
            package: resolvedProvider,
            providerName: resolvedProvider,
            packageName: resolvedPackageName,
            bundleSize: resolvedPackageName,
            bundle_size: resolvedPackageName,
            amount: latest.amount,
            price: latest.amount,
            balanceBefore: 0,
            balanceAfter: 0,
            status: latest.status === 'cancelled' ? 'Cancelled/Refunded' : failed ? 'Failed' : 'Pending',
            transactionId: latest.transactionId,
            report: `Payment ${failed ? latest.status : 'awaiting confirmation'} via ${latest.paymentGateway || 'payment gateway'} - Reference: ${latest.transactionId}`,
            isUnverified: Boolean(latest.isUnverified || latest.metadata?.isUnverified),
            manualFulfilmentRequired: Boolean(latest.manualReconciliationRequired)
        });

        await Transaction.create({
            userId: userId || null,
            storeSlug,
            clientType: latest.clientType || latest.metadata?.clientType || 'Customers',
            beneficiary_phone: latest.phoneNumber || beneficiary,
            description: buildBundlePurchaseDescription(latest, null, failed ? 'FAILED: ' : 'PENDING: '),
            balance_before: 0,
            amount: latest.totalAmount || latest.amount || 0,
            method: 'Mobile Money',
            status: failed ? 'Failed' : 'Pending',
            orderId: order._id,
            guestSessionId,
            created: latest.initiatedAt || new Date()
        });

        latest.userId = userId || latest.userId;
        latest.storeSlug = storeSlug;
        latest.clientType = latest.clientType || latest.metadata?.clientType || 'Customers';
        latest.orderId = order._id;
        await latest.save();

        console.log('[PaymentRecords] Pending/failed records ensured', {
            transactionId: latest.transactionId,
            orderId: order._id.toString(),
            paymentStatus: latest.status,
            orderStatus: order.status
        });
        return order._id;
    } finally {
        await PaymentTransaction.updateOne(
            { transactionId: txn.transactionId },
            { $set: { orderCreating: false } }
        ).catch(err => console.error('[PaymentRecords] Could not release creation lock:', err.message));
    }
}

async function submitPaidOrderOnce(order, paymentTransaction, orderData) {
    if (!order?._id ||
        paymentTransaction?.status !== 'success' ||
        paymentTransaction?.manualReconciliationRequired ||
        order.manualFulfilmentRequired ||
        order.status !== 'Processing') {
        return { success: false, skipped: true, message: 'Payment is not confirmed or order is not eligible for fulfilment.' };
    }

    const claimedOrder = await Order.findOneAndUpdate(
        {
            _id: order._id,
            providerSubmissionStarted: { $ne: true },
            $or: [
                { providerReference: null },
                { providerReference: '' },
                { providerReference: { $exists: false } }
            ]
        },
        { $set: { providerSubmissionStarted: true } },
        { new: true }
    );

    if (!claimedOrder) {
        console.log('[ProviderSubmit] Duplicate submission prevented', {
            orderId: String(order._id)
        });
        return { success: true, skipped: true, message: 'Submission already started or order already routed.' };
    }

    // Keep the claim even if the provider call returns an error: an ambiguous
    // provider timeout must not cause automatic duplicate fulfilment. An admin
    // can inspect and deliberately retry after reconciliation.
    const persistedRouteName = paymentTransaction?.metadata?.orderApiConfig;
    const routedOrderData = persistedRouteName
        ? { ...orderData, orderApiConfig: persistedRouteName }
        : orderData;

    return submitOrderToProvider(claimedOrder, routedOrderData);
}

function shouldFallbackToWhatsApp(resultOrError) {
    const message = String(resultOrError?.message || resultOrError?.error || resultOrError || '').toLowerCase();
    return [
        'api not configured',
        'provider api not configured',
        'not configured',
        'no active api',
        'api disabled'
    ].some(text => message.includes(text));
}

async function submitOrderToProvider(order, orderData) {
    // Defense in depth: payment-backed orders cannot reach Universal API or
    // WhatsApp unless the gateway confirms success and the order is Processing.
    if (order?.transactionId) {
        const paymentAttempt = await PaymentTransaction.findOne({
            transactionId: order.transactionId
        }).select('status manualReconciliationRequired').lean();

        if (paymentAttempt &&
            (paymentAttempt.status !== 'success' ||
             order.status !== 'Processing' ||
             paymentAttempt.manualReconciliationRequired ||
             order.manualFulfilmentRequired)) {
            console.warn('[ProviderSubmit] Blocked payment-backed order before confirmation', {
                orderId: String(order._id),
                transactionId: order.transactionId,
                paymentStatus: paymentAttempt.status,
                orderStatus: order.status
            });
            return {
                success: false,
                skipped: true,
                message: 'Payment is not confirmed; automated fulfilment is blocked.'
            };
        }
    }

    const providerName = orderData.provider || orderData.network || order.providerName || order.package;
    let result;

    try {
        console.log('[ProviderSubmit] Starting provider submission', {
            orderId: order?._id?.toString(),
            providerName,
            phoneNumber: orderData.phoneNumber,
            packageName: orderData.packageName,
            price: orderData.price,
            isUnverified: orderData.isUnverified || false,
        });

        const provider = await Provider.findOne({ name: providerName });
        // A verified DataMart fallback is an explicit per-order API route;
        // do not let generic WhatsApp/capacity rules redirect this paid order.
        let routing = orderData.orderApiConfig
            ? 'api'
            : (provider?.orderRouting?.handler || 'auto');

        // Block orders if the provider has been disabled by the admin
        if (provider?.disabled) {
            return {
                success: false,
                message: `${providerName} is currently unavailable. Please try again later or contact support.`,
                actionRequired: 'PROVIDER_DISABLED'
            };
        }

        // Unverified numbers (failed beneficiary check) — skip all automated
        // routing and leave the order as pending for manual fulfilment.
        if (orderData.isUnverified) {
            console.log(`[ProviderSubmit] Number is unverified — skipping API/WhatsApp routing, order left pending for manual fulfilment`);
            // Auto-capture unverified number with full order context
            captureNumberRecord({
                phoneNumber: orderData.phoneNumber,
                status: 'unverified',
                network: /mtn/i.test(String(providerName || '')) ? 'MTN' : providerName,
                source: 'auto_order',
                orderId: order?._id || null,
                packageName: orderData.packageName || null,
                amount: orderData.price || null,
                userId: order?.userId || null,
                storeSlug: order?.storeSlug || null,
                clientType: order?.clientType || null,
                note: 'Auto-captured: unverified order pending manual fulfilment'
            }).catch(() => {});
            return { success: true, message: 'Order created. Unverified number — requires manual fulfilment.', automated: false };
        }

        // Evaluate capacity-based routing rules if mode is 'auto'
        if (routing === 'auto' && provider?.orderRouting) {
            const capacity = parseFloat(orderData.capacity);
            if (!isNaN(capacity)) {
                const { whatsappMinGb, whatsappMaxGb, apiMinGb, apiMaxGb } = provider.orderRouting;

                const hasWhatsappRules = whatsappMinGb != null || whatsappMaxGb != null;
                const matchesWhatsapp = hasWhatsappRules &&
                    (whatsappMinGb != null ? capacity >= whatsappMinGb : true) &&
                    (whatsappMaxGb != null ? capacity <= whatsappMaxGb : true);

                const hasApiRules = apiMinGb != null || apiMaxGb != null;
                const matchesApi = hasApiRules &&
                    (apiMinGb != null ? capacity >= apiMinGb : true) &&
                    (apiMaxGb != null ? capacity <= apiMaxGb : true);

                if (matchesWhatsapp && !matchesApi) {
                    routing = 'whatsapp';
                } else if (matchesApi && !matchesWhatsapp) {
                    routing = 'api';
                }
            }
        }

        let usedAutomation = 'api';

        if (routing === 'whatsapp') {
            console.log(`[ProviderSubmit] Explicitly routed to WhatsApp for ${providerName} (Capacity: ${orderData.capacity}GB)`);
            const { notifyMtnOrder } = require('./services/WhatsAppNotifier');
            result = await notifyMtnOrder(providerName, orderData);
            usedAutomation = 'whatsapp';
        } else {
            // Try API first
            try {
                result = await UniversalAPIHandler.processOrder(providerName, orderData);
                if (routing === 'auto' && !result?.success && shouldFallbackToWhatsApp(result)) {
                    console.log(`[ProviderSubmit] API unavailable for ${providerName}, falling back to WhatsApp Notifier`, {
                        orderId: order?._id?.toString(),
                        reason: result?.message || result?.error || 'Unknown API failure'
                    });
                    const { notifyMtnOrder } = require('./services/WhatsAppNotifier');
                    result = await notifyMtnOrder(providerName, orderData);
                    usedAutomation = 'whatsapp';
                }
            } catch (err) {
                // Fallback to WhatsApp if API is not configured or specifically auto-fallback
                if (routing === 'auto' && shouldFallbackToWhatsApp(err)) {
                    console.log(`[ProviderSubmit] API not configured for ${providerName}, falling back to WhatsApp Notifier`, {
                        orderId: order?._id?.toString(),
                        reason: err.message
                    });
                    const { notifyMtnOrder } = require('./services/WhatsAppNotifier');
                    result = await notifyMtnOrder(providerName, orderData);
                    usedAutomation = 'whatsapp';
                } else {
                    throw err; // throw actual API errors
                }
            }
        }

        console.log(`[ProviderSubmit] Completed via ${usedAutomation}`);
    } catch (err) {
        console.error('[ProviderSubmit] Provider submission crashed', {
            orderId: order?._id?.toString(),
            providerName,
            error: err.message
        });

        result = {
            success: false,
            message: err.message || 'Provider submission failed',
            error: err.toString()
        };
    }

    if (result?.success) {
        order.providerReference = result.apiReference || null;
        order.providerOrderId =
            result.data?.orderId ||
            result.orderId ||
            null;
        order.lastStatusUpdate = new Date();
        order.status = result.orderStatus === 'completed' ? 'Completed' : order.status;
        await order.save();

        console.log('Provider details saved:', {
            providerReference: order.providerReference,
            providerOrderId: order.providerOrderId
        });

        // Auto-capture every successfully submitted order — builds the general all-networks database
        captureNumberRecord({
            phoneNumber: orderData.phoneNumber,
            status: 'verified',
            network: /mtn/i.test(String(providerName || '')) ? 'MTN'
                : /telecel|voda/i.test(String(providerName || '')) ? 'Telecel'
                : /at |airteltigo|ishare|bigtime/i.test(String(providerName || '')) ? 'AT'
                : providerName,
            verifiedBy: 'order_success',
            source: 'auto_order',
            orderId: order?._id || null,
            packageName: orderData.packageName || null,
            amount: orderData.price || null,
            userId: order?.userId || null,
            storeSlug: order?.storeSlug || null,
            clientType: order?.clientType || null,
        }).catch(() => {});
    } else if (result?.message) {
        const providerMessage = result.actionRequired === 'TOP_UP_IGET_WALLET'
            ? `Action required: ${result.message}`
            : `Provider submission failed: ${result.message}`;
        // Store provider errors in a dedicated field — never overwrite the
        // submission details in order.report (used to display customer data).
        order.providerError = providerMessage;
        if (result.actionRequired === 'TOP_UP_IGET_WALLET') {
            order.status = 'Processing';
        }
        order.lastStatusUpdate = new Date();
        await order.save();
    }

    console.log('[ProviderSubmit] Finished provider submission', {
        orderId: order?._id?.toString(),
        providerName,
        success: Boolean(result?.success),
        message: result?.message,
        providerReference: order.providerReference || null
    });

    return result;
}

// Disable Mongoose command buffering globally — on Vercel, if a DB operation
// fires before the connection is ready it should fail immediately with a clear
// error rather than buffering silently and timing out.
mongoose.set('bufferCommands', false);
// On Vercel each function invocation may be a cold start — we must await
// the connection before ANY mongoose operation runs.
// bufferCommands: false means mongoose will throw immediately if not connected
// instead of silently queuing — this surfaces the real error faster.
let _mongoPromise = null;

async function connectMongo() {
    // Already connected — reuse the existing connection
    if (mongoose.connection.readyState === 1) return;
    // Connection in progress — wait for it
    if (_mongoPromise) return _mongoPromise;

    _mongoPromise = (async () => {
        try {
            await mongoose.connect(process.env.MONGO_URI, {
                serverSelectionTimeoutMS: 10000,
                socketTimeoutMS:          45000,
                maxPoolSize:              10,
                bufferCommands:           false,
            });
            console.log('MongoDB Connected');
        } catch (err) {
            _mongoPromise = null; // reset so next request retries
            console.error('MongoDB connection error:', err.message);
            throw err;
        }
    })();

    return _mongoPromise;
}

// Attempt connection immediately on module load (warms up the connection)
connectMongo().catch(() => {});

// Middleware: ensure DB is connected before every request
app.use(async (req, res, next) => {
    try {
        await connectMongo();
        next();
    } catch (err) {
        console.error('[DB] Connection failed for request:', req.path, err.message);
        return res.status(503).json({ message: 'Database unavailable. Please try again in a moment.' });
    }
});

// ==================== MIDDLEWARE ====================
const auth = (req, res, next) => {
    const token = req.header('Authorization')?.replace('Bearer ', '');
    if (!token) return res.status(401).json({ message: 'No token, authorization denied' });
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        req.user = decoded;
        next();
    } catch (err) {
        res.status(401).json({ message: 'Token is not valid' });
    }
};

const admin = (req, res, next) => {
    if (req.user.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
    }
    next();
};

// ==================== HEALTH CHECK ====================
app.get('/', (req, res) => {
    res.json({ status: 'ok', message: 'Youngster Backend API is running', timestamp: new Date().toISOString() });
});

// ==================== TEST ENDPOINT ====================
app.get('/api/test', (req, res) => {
    console.log('✅ [SERVER] Test endpoint called - backend is reachable!');
    res.json({ message: 'Backend is reachable', timestamp: new Date().toISOString() });
});

// ==================== CHECK SERVER IP ====================
app.get('/api/check-ip', async (req, res) => {
    try {
        const http = require('http');

        console.log('\n' + '='.repeat(80));
        console.log('🌐 CHECKING SERVER IP');

        // Get local IP
        const os = require('os');
        const interfaces = os.networkInterfaces();
        let localIP = 'unknown';

        for (const name of Object.keys(interfaces)) {
            for (const iface of interfaces[name]) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    localIP = iface.address;
                }
            }
        }

        console.log('Local IP:', localIP);
        console.log('Request origin IP:', req.get('x-forwarded-for') || req.connection.remoteAddress);
        console.log('='.repeat(80) + '\n');

        res.json({
            localIP: localIP,
            remoteIP: req.get('x-forwarded-for') || req.connection.remoteAddress,
            message: 'Check Korba dashboard - whitelist this IP in API/Website Creds > Whitelisted IPs'
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== MANUAL PAYMENT VERIFICATION (for testing) ====================
app.post('/api/manual-mark-success/:transactionId', async (req, res) => {
    try {
        const { transactionId } = req.params;
        console.log('\n' + '='.repeat(80));
        console.log('🟢 MANUAL PAYMENT SUCCESS - ' + new Date().toISOString());
        console.log('TransactionId:', transactionId);

        const transaction = await PaymentTransaction.findOne({ transactionId });
        if (!transaction) {
            return res.status(404).json({ message: 'Transaction not found' });
        }

        transaction.status = 'success';
        transaction.completedAt = new Date();
        await transaction.save();

        // Create Order and Transaction records (same logic as webhook)
        try {
            if (transaction.userId) {
                // Use createPaidOrderRecords to avoid duplicate orders
                await createPaidOrderRecords(transaction, transaction.paymentGateway);
            }
        } catch (recordErr) {
            console.error('⚠️ Could not create Order/Transaction records:', recordErr.message);
        }

        console.log('✅ Transaction marked as SUCCESS');
        console.log('='.repeat(80) + '\n');

        res.json({ success: true, message: 'Payment marked as successful', transaction });
    } catch (err) {
        console.error('❌ Manual success error:', err.message);
        res.status(500).json({ message: err.message });
    }
});

// ==================== AUTH ROUTES ====================
app.post('/api/signup', async (req, res) => {
    try {
        const { username, fullname, businessName, email, phone, password } = req.body;
        const existing = await User.findOne({ $or: [{ email }, { username }] });
        if (existing) return res.status(400).json({ message: 'User already exists' });
        const user = new User({ username, fullname, businessName, email, phone, password });
        await user.save();
        const token = jwt.sign({ id: user._id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
        res.status(201).json({ token, user: { id: user._id, username, email, role: user.role } });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const user = await User.findOne({ email });
        if (!user) return res.status(400).json({ message: 'Invalid credentials' });
        const isMatch = await user.matchPassword(password);
        if (!isMatch) return res.status(400).json({ message: 'Invalid credentials' });
        const token = jwt.sign({ id: user._id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
        res.json({ token, user: { id: user._id, username: user.username, email, role: user.role } });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/me', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('-password');
        if (!user) return res.status(404).json({ message: 'User not found' });
        res.json(user);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== ORDERS ====================
app.get('/api/orders', async (req, res) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        let userId = null;
        if (token) {
            try {
                const decoded = jwt.verify(token, JWT_SECRET);
                userId = decoded.id || decoded._id;
            } catch { }
        }

        let query = {};
        if (userId) {
            const allStoreSettings = await StoreSettings.find({ userId }).lean();
            const storeSlugs = allStoreSettings.map(s => s.storeSlug).filter(Boolean);
            query = storeSlugs.length
                ? { $or: [{ userId }, { storeSlug: { $in: storeSlugs } }] }
                : { userId };
        } else if (req.query.storeSlug) {
            query = { storeSlug: req.query.storeSlug };
        }

        // Hide only historical Pending/Failed records associated with the old
        // reconciliation backlog. Genuine new orders in any status remain visible.
        const orders = await Order.find(query).sort({ created: -1 }).lean();
        const { current, historical } = await splitOrdersAtReconciliationCutoff(orders);
        const visibleHistorical = historical.filter(order => !isPendingOrFailedStatus(order.status));
        const visibleOrders = [...current, ...visibleHistorical]
            .sort((a, b) => new Date(b.created || 0).getTime() - new Date(a.created || 0).getTime());
        res.json(visibleOrders);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/orders', async (req, res) => {
    try {
        const {
            storeSlug,
            clientType,
            referralToken,
            providerName,
            packageName,
            phoneNumber,
            price,
            capacity,
            ...rest
        } = req.body;

        let trustedStoreSlug = storeSlug || null;
        let trustedClientType = storeSlug ? 'Customers' : (clientType || undefined);
        let trustedReferralUserId = null;
        let trustedReferralLinkId = null;
        if (referralToken) {
            const resolvedReferral = await resolveReferralToken(referralToken);
            if (!resolvedReferral) return res.status(403).json({ message: 'Invalid referral link. Please reopen the store link.' });
            if (storeSlug && resolvedReferral.store.storeSlug !== storeSlug && !(resolvedReferral.store.previousSlugs || []).includes(storeSlug)) {
                return res.status(403).json({ message: 'Referral link does not match this store.' });
            }
            trustedStoreSlug = resolvedReferral.store.storeSlug;
            trustedClientType = resolvedReferral.link.clientType;
            trustedReferralUserId = resolvedReferral.link.userId;
            trustedReferralLinkId = resolvedReferral.link._id;
        }

        const resolvedProviderName = providerName || req.body.provider || req.body.package || rest.provider || rest.package;
        const resolvedPackageName = packageName || req.body.bundle_size || req.body.bundleSize || rest.bundle_size || rest.bundleSize || rest.packageName || '';
        const resolvedPhoneNumber = phoneNumber || req.body.beneficiary || rest.beneficiary;
        const resolvedPrice = price ?? req.body.amount ?? rest.amount;
        const resolvedCapacity = capacity ?? req.body.apiCapacity ?? deriveCapacity(resolvedPackageName);

        // Resolve userId: prefer storeSlug lookup, fall back to auth token
        let userId = null;
        if (trustedStoreSlug) {
            const storeSettings = trustedReferralUserId ? { userId: trustedReferralUserId } : await findStoreSettingsByStoreSlug(trustedStoreSlug);
            if (storeSettings) userId = storeSettings.userId;
        }
        if (!userId) {
            const token = req.header('Authorization')?.replace('Bearer ', '');
            if (token) {
                try {
                    const decoded = jwt.verify(token, JWT_SECRET);
                    userId = decoded.id || decoded._id;
                } catch (_) { }
            }
        }

        if (trustedStoreSlug && userId && resolvedPrice !== undefined && resolvedPrice !== null) {
            const priceCheck = await validateReferralPrice({
                userId,
                clientType: trustedClientType || 'Customers',
                provider: resolvedProviderName,
                packageName: resolvedPackageName,
                amount: resolvedPrice
            });
            if (!priceCheck.ok) {
                return res.status(400).json({ message: priceCheck.reason, expectedAmount: priceCheck.expectedAmount || null });
            }
        }

        // Create order object
        const order = new Order({
            providerName: resolvedProviderName,
            packageName: resolvedPackageName,
            phoneNumber: resolvedPhoneNumber,
            price: resolvedPrice,
            storeSlug: trustedStoreSlug || null,
            clientType: trustedClientType,
            userId,
            bundleSize: req.body.bundleSize || resolvedPackageName,
            bundle_size: req.body.bundle_size || resolvedPackageName,
            amount: req.body.amount ?? resolvedPrice,
            beneficiary: req.body.beneficiary || resolvedPhoneNumber,
            package: req.body.package || resolvedProviderName,
            ...rest
        });
        await order.save();

        const providerPayload = {
            phoneNumber: resolvedPhoneNumber,
            packageName: resolvedPackageName,
            capacity: resolvedCapacity,
            price: resolvedPrice,
            provider: resolvedProviderName,
            network: resolvedProviderName,
            reference: order._id.toString(),
            orderId: order._id,
            isUnverified: Boolean(req.body.isUnverified),
        };

        await submitOrderToProvider(order, providerPayload);

        return res.status(201).json({
            ...order.toObject(),
            providerReference: order.providerReference || null,
            message: 'Order created and submitted to provider API'
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== TRANSACTIONS ====================
app.get('/api/transactions', async (req, res) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        let userId = null;
        if (token) {
            try {
                const decoded = jwt.verify(token, JWT_SECRET);
                userId = decoded.id || decoded._id;
            } catch { }
        }

        let query = {};
        if (userId) {
            // Fetch transactions for this dealer — direct (userId) and storefront-placed (storeSlug).
            // Also look up all storeSlug values associated with this dealer's StoreSettings
            // so transactions saved with storeSlug but a different userId still appear.
            const allStoreSettings = await StoreSettings.find({ userId }).lean();
            const storeSlugs = allStoreSettings.map(s => s.storeSlug).filter(Boolean);
            if (storeSlugs.length) {
                query = { $or: [{ userId }, { storeSlug: { $in: storeSlugs } }] };
            } else {
                query = { userId };
            }
        } else if (req.query.storeSlug) {
            query = { storeSlug: req.query.storeSlug };
        }

        const orderTransactionFilter = {
            $or: [
                { orderId: { $exists: true, $ne: null } },
                { description: /Bundle Purchase/i }
            ]
        };
        const orderTransactionQuery = {
            $and: [
                ...(Object.keys(query).length ? [query] : []),
                orderTransactionFilter
            ]
        };

        const allTransactions = await Transaction.find(orderTransactionQuery).sort({ created: -1 }).limit(300).lean();
        const { current, historical } = await splitTransactionsAtReconciliationCutoff(allTransactions);
        const visibleHistorical = historical.filter(txn => !isPendingOrFailedStatus(txn.status));
        const transactions = [...current, ...visibleHistorical]
            .sort((a, b) => new Date(b.created || 0).getTime() - new Date(a.created || 0).getTime())
            .slice(0, 200);
        const enrichedTransactions = await enrichTransactionDescriptions(transactions);
        console.log('[Transactions] Returning order transaction records', {
            userId: userId || null,
            storeSlug: req.query.storeSlug || null,
            count: enrichedTransactions.length
        });
        res.json(enrichedTransactions);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/transactions', async (req, res) => {
    try {
        const { storeSlug, clientType, ...rest } = req.body;

        // Resolve userId: prefer storeSlug lookup, fall back to auth token
        let userId = null;
        if (storeSlug) {
            const storeSettings = await findStoreSettingsByStoreSlug(storeSlug);
            if (storeSettings) userId = storeSettings.userId;
        }
        if (!userId) {
            const token = req.header('Authorization')?.replace('Bearer ', '');
            if (token) {
                try {
                    const decoded = jwt.verify(token, JWT_SECRET);
                    userId = decoded.id || decoded._id;
                } catch (_) { }
            }
        }
        // Allow guest transactions — userId may be null
        const transaction = new Transaction({ ...rest, storeSlug: storeSlug || null, clientType, userId });
        await transaction.save();
        res.status(201).json(transaction);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== GUEST ORDERS & TRANSACTIONS (public — no auth) ====================
// Returns records for a specific guest session only.
// Guests are identified by a guestSessionId generated in localStorage on their
// first storefront visit. Both the ID and the storeSlug are required so a guest
// from one store can never see records from another store.

app.get('/api/guest/orders', async (req, res) => {
    try {
        const { guestSessionId, store } = req.query;
        if (!guestSessionId || !store) {
            return res.status(400).json({ error: 'guestSessionId and store are required' });
        }
        // Only return orders for this guest session; historical attempts are
        // filtered by original payment initiation time where available.
        const orders = await Order.find({
            guestSessionId: { $eq: guestSessionId, $ne: null, $exists: true },
            storeSlug: store
        }).sort({ created: -1 }).limit(200).lean();

        const { current } = await splitOrdersAtReconciliationCutoff(orders);
        res.json(current.slice(0, 50));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/guest/transactions', async (req, res) => {
    try {
        const { guestSessionId, store } = req.query;
        if (!guestSessionId || !store) {
            return res.status(400).json({ error: 'guestSessionId and store are required' });
        }
        // Same guard — never return records where guestSessionId is null.
        const txns = await Transaction.find({
            guestSessionId: { $eq: guestSessionId, $ne: null, $exists: true },
            storeSlug: store
        }).sort({ created: -1 }).limit(200).lean();
        const { current, historical } = await splitTransactionsAtReconciliationCutoff(txns);
        const visibleHistorical = historical.filter(txn => !isPendingOrFailedStatus(txn.status));
        const visibleTxns = [...current, ...visibleHistorical]
            .sort((a, b) => new Date(b.created || 0).getTime() - new Date(a.created || 0).getTime());
        res.json(visibleTxns.slice(0, 50));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ==================== REFERRAL PRICES ====================
app.get('/api/referral-prices', auth, async (req, res) => {
    try {
        const prices = await ReferralPrice.find({ userId: req.user.id });
        res.json(prices);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/referral-prices/bulk', auth, async (req, res) => {
    try {
        const { prices } = req.body;
        if (!Array.isArray(prices)) return res.status(400).json({ message: 'prices must be an array' });

        // Delete all existing prices for this user first, then insert the new set.
        // We use a transaction-like approach: delete only AFTER validating all entries.
        for (const p of prices) {
            if (!p.provider || !p.packageName || !p.clientType) {
                return res.status(400).json({ message: `Invalid entry: provider, packageName and clientType required` });
            }
            if (typeof p.price !== 'number' || p.price <= 0) {
                return res.status(400).json({ message: `Invalid price for ${p.packageName}: must be a positive number` });
            }
        }

        await ReferralPrice.deleteMany({ userId: req.user.id });

        let inserted = [];
        if (prices.length > 0) {
            const newPrices = prices.map(p => ({ ...p, userId: req.user.id }));
            inserted = await ReferralPrice.insertMany(newPrices, { ordered: false });

            // Sync provider names into the Provider collection
            const providerNames = [...new Set(newPrices.map(p => p.provider).filter(Boolean))];
            for (const name of providerNames) {
                await Provider.findOneAndUpdate(
                    { name },
                    { $setOnInsert: { name } },
                    { upsert: true }
                );
            }
        }

        res.json(inserted);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== DEBUG: STOREFRONT PRICES TEST ====================
// GET /api/debug/storefront-prices?store=<slug>&clientType=<type>&provider=<name>
// Returns exactly what storefront-prices.js would receive, plus diagnosis info.
// Remove or protect this endpoint after debugging is done.
app.get('/api/debug/storefront-prices', auth, admin, async (req, res) => {
    try {
        const { store, clientType, provider } = req.query;
        const storeSettings = await findStoreSettingsByStoreSlug(store);
        if (!storeSettings) return res.json({ error: 'Store not found', store });

        const query = { userId: storeSettings.userId };
        if (clientType) query.clientType = clientType;
        const referralPrices = await ReferralPrice.find(query).lean();
        const filtered = referralPrices.filter(p => p.price > 0);

        const basePriceQuery = clientType ? { clientType } : {};
        const allBasePrices = await BasePrice.find(basePriceQuery).lean();

        const matchingReferral = provider
            ? filtered.filter(p => (p.provider || '').toLowerCase().trim() === (provider || '').toLowerCase().trim())
            : filtered;

        const matchingBase = provider
            ? allBasePrices.filter(p => (p.provider || '').toLowerCase().trim() === (provider || '').toLowerCase().trim())
            : allBasePrices;

        // Also show what a fuzzy match would return (for debugging name mismatches)
        const providerNorm = (provider || '').toLowerCase().trim().replace(/s$/, ''); // strip trailing s
        const fuzzyReferral = provider
            ? filtered.filter(p => (p.provider || '').toLowerCase().trim().replace(/s$/, '').includes(providerNorm) || providerNorm.includes((p.provider || '').toLowerCase().trim().replace(/s$/, '')))
            : [];

        res.json({
            diagnosis: {
                store,
                clientType: clientType || '(not provided)',
                provider: provider || '(not provided)',
                storeFound: true,
                userId: storeSettings.userId,
                totalReferralPrices: filtered.length,
                referralPricesForProvider: matchingReferral.length,
                fuzzyMatchCount: fuzzyReferral.length,
                totalBasePrices: allBasePrices.length,
                basePricesForProvider: matchingBase.length,
                allProviderNamesInReferral: [...new Set(filtered.map(p => p.provider))],
                allProviderNamesInBase: [...new Set(allBasePrices.map(p => p.provider))],
            },
            referralPricesForProvider: matchingReferral,
            fuzzyMatches: fuzzyReferral.map(p => ({ provider: p.provider, packageName: p.packageName, price: p.price })),
            basePricesForProvider: matchingBase.map(p => ({ provider: p.provider, packageName: p.packageName, price: p.price, hasDisplayConfig: !!p.displayConfig })),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ==================== PUBLIC STOREFRONT PRICES ====================
// Called by storefront-prices.js on bundle pages (mtn.html, telecel.html, etc.)
// No auth required — customers are not logged in.
// GET /api/storefront-prices?store=<slug>&clientType=<type>
app.get('/api/storefront-prices', async (req, res) => {
    try {
        const { store, ref } = req.query;
        if (!store) return res.status(400).json({ message: 'store param is required' });

        let storeSettings = null;
        let clientType = 'Customers';
        if (ref) {
            const resolved = await resolveReferralToken(ref);
            if (!resolved || (resolved.store.storeSlug !== store && !(resolved.store.previousSlugs || []).includes(store))) {
                return res.status(403).json({ message: 'Invalid or mismatched referral link' });
            }
            storeSettings = resolved.store;
            clientType = resolved.link.clientType;
        } else {
            // Without a valid opaque referral token, public storefronts can only use
            // the customer price category; a clientType query parameter is never trusted.
            storeSettings = await findStoreSettingsByStoreSlug(store);
        }
        if (!storeSettings) return res.status(404).json({ message: 'Store not found' });
        const query = { userId: storeSettings.userId, clientType: exactTextPattern(clientType) };
        const prices = await ReferralPrice.find(query).lean();
        const filtered = prices.filter(p => p.price > 0);

        // If no referral prices set for a provider, fall back to BasePrice
        // so newly-added providers show up on the storefront immediately.
        const referralProviders = new Set(filtered.map(p => p.provider));
        const basePriceQuery = clientType
            ? { clientType }
            : {};
        const allBasePrices = await BasePrice.find(basePriceQuery).lean();
        const basePriceProvidersNotInReferral = [
            ...new Set(allBasePrices.map(p => p.provider).filter(p => p && !referralProviders.has(p)))
        ];
        if (basePriceProvidersNotInReferral.length) {
            const fallbackPrices = allBasePrices
                .filter(p => basePriceProvidersNotInReferral.includes(p.provider) && p.price > 0)
                .map(bp => ({
                    provider:    bp.provider,
                    packageName: bp.packageName,
                    clientType:  bp.clientType,
                    price:       bp.price,
                    userId:      storeSettings.userId,
                    _isFallback: true,
                }));
            filtered.push(...fallbackPrices);
        }

        // Attach displayConfig from BasePrice so generic-package.html can apply
        // provider customisations (header colour, page title, section, etc.)
        // Uses case-insensitive matching so minor name differences don't break lookup.
        if (filtered.length) {
            const providerNames = [...new Set(filtered.map(p => p.provider).filter(Boolean))];
            const basePriceRows = await BasePrice.find(
                {},
                { provider: 1, displayConfig: 1 }
            ).lean();

            // Build case-insensitive map: normalised provider name → displayConfig
            const dcMap = {};
            basePriceRows.forEach(row => {
                if (row.provider && row.displayConfig) {
                    const key = row.provider.toLowerCase().trim();
                    if (!dcMap[key]) dcMap[key] = row.displayConfig;
                }
            });

            filtered.forEach(p => {
                if (p.provider) {
                    const key = p.provider.toLowerCase().trim();
                    if (dcMap[key]) {
                        p.displayConfig = dcMap[key];
                    }
                }
            });
        }

        res.json(filtered);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== OPAQUE REFERRAL IDENTIFIERS ====================
async function resolveReferralToken(token) {
    const clean = String(token || '').trim();
    if (!clean || clean.length > 128) return null;
    const link = await ReferralLink.findOne({ token: clean, active: true }).lean();
    if (!link) return null;
    const [store, user] = await Promise.all([
        StoreSettings.findOne({ userId: link.userId }).sort({ updatedAt: -1, _id: -1 }).lean(),
        User.findById(link.userId).select('permittedClientTypes').lean()
    ]);
    if (!store || !user || !(user.permittedClientTypes || []).some(type => String(type).toLowerCase() === String(link.clientType).toLowerCase())) return null;
    return { link, store };
}

function referralPublicBase(req) {
    const configured = String(process.env.PUBLIC_SITE_URL || 'https://jdyoungsterent.com').replace(/\/$/, '');
    return configured;
}

async function validateReferralPrice({ userId, clientType, provider, packageName, amount }) {
    const norm = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const rows = await ReferralPrice.find({ userId, clientType: exactTextPattern(clientType) }).lean();
    const p = norm(provider), b = norm(packageName);
    let match = rows.find(row => norm(row.provider) === p && norm(row.packageName) === b && Number(row.price) > 0);
    // The storefront intentionally falls back to BasePrice when the dealer has no
    // ReferralPrice rows for a provider. Validate against that same visible fallback.
    if (!match) {
        const baseRows = await BasePrice.find({ clientType: exactTextPattern(clientType) }).lean();
        match = baseRows.find(row => norm(row.provider) === p && norm(row.packageName) === b && Number(row.price) > 0);
    }
    if (!match) return { ok: false, reason: 'No exact package price is configured for this referral type.' };
    if (Math.abs(Number(amount) - Number(match.price)) > 0.01) {
        return { ok: false, reason: 'The submitted amount does not match the price for this referral link.', expectedAmount: Number(match.price) };
    }
    return { ok: true, price: Number(match.price) };
}

// ==================== PERMITTED CLIENT TYPES ====================
// Returns the list of client types the current user is permitted to show referral links for.
// These are set by the admin via PUT /api/admin/users/:id/permitted-types.
// The referral links page calls this to know which link sections to render.
// Response: { permittedClientTypes: ["Super-Agents", "Agents", "Customers"] }
app.get('/api/my-permitted-client-types', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('permittedClientTypes');
        if (!user) return res.status(404).json({ message: 'User not found' });

        // Look up the store name so the referral link uses it instead of a raw user ID
        const storeSettings = await StoreSettings.findOne({ userId: req.user.id }).select('storeName storeSlug useShortLink');
        const storeName    = storeSettings?.storeName || '';
        const storeSlug    = storeSettings?.storeSlug || slugify(storeName) || String(req.user.id);
        const useShortLink = storeSettings?.useShortLink === true;

        res.json({
            permittedClientTypes: user.permittedClientTypes || [],
            storeSlug,
            storeName,
            useShortLink        // true = dealer has short link enabled by admin
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/referral-links/generate', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('permittedClientTypes');
        if (!user) return res.status(404).json({ message: 'User not found' });
        const store = await StoreSettings.findOne({ userId: req.user.id }).sort({ updatedAt: -1, _id: -1 }).lean();
        if (!store) return res.status(404).json({ message: 'Store settings not found' });
        const storeSlug = store.storeSlug || slugify(store.storeName || '') || String(req.user.id);
        const permitted = Array.isArray(user.permittedClientTypes) ? user.permittedClientTypes : [];
        const links = {};
        for (const clientType of permitted) {
            let link = await ReferralLink.findOne({ userId: req.user.id, clientType, active: true });
            if (!link) {
                link = await ReferralLink.create({
                    userId: req.user.id, storeSlug, clientType,
                    token: crypto.randomBytes(24).toString('hex'), active: true
                });
            } else if (link.storeSlug !== storeSlug) {
                link.storeSlug = storeSlug;
                await link.save();
            }
            links[clientType] = `${referralPublicBase(req)}/referral/${encodeURIComponent(storeSlug)}?ref=${encodeURIComponent(link.token)}`;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json({ storeSlug, links });
    } catch (err) {
        console.error('[ReferralLinks] generate failed', err.message);
        res.status(500).json({ message: 'Could not generate referral links' });
    }
});

app.get('/api/referral-metrics', auth, async (req, res) => {
    try {
        const storeSettings = await StoreSettings.findOne({ userId: req.user.id }).select('storeSlug');
        const storeSlug = storeSettings?.storeSlug;
        if (!storeSlug) return res.status(404).json({ message: 'Store slug not found' });

        const now = new Date();
        const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

        // Fetch all orders for this store that have a guestSessionId.
        // Each unique guestSessionId = one unique customer/device that visited
        // this dealer's referral link and placed at least one order.
        const orders = await Order.find({
            storeSlug,
            guestSessionId: { $ne: null, $exists: true }
        }).select('guestSessionId beneficiary phoneNumber transactionId created').lean();

        // Also pull payment phone numbers from PaymentTransaction records
        // so we can show who actually paid (not just who received the bundle).
        const transactionIds = orders.map(o => o.transactionId).filter(Boolean);
        const paymentTxns = await PaymentTransaction.find({
            transactionId: { $in: transactionIds }
        }).select('transactionId phoneNumber').lean();
        const paymentPhoneMap = new Map(paymentTxns.map(t => [t.transactionId, t.phoneNumber]));

        // Build a map: guestSessionId → { lastOrder, orderCount, paymentPhone, beneficiaryPhone }
        const sessionMap = new Map();
        for (const order of orders) {
            const sid = order.guestSessionId;
            if (!sid) continue;
            const paymentPhone = order.transactionId ? paymentPhoneMap.get(order.transactionId) : null;
            const beneficiary  = order.beneficiary || order.phoneNumber || null;
            const existing = sessionMap.get(sid) || {
                guestSessionId:  sid,
                orderCount:      0,
                lastOrder:       null,
                paymentPhone:    paymentPhone || beneficiary || 'Unknown',
                beneficiaryPhone: beneficiary || 'Unknown',
            };
            existing.orderCount += 1;
            // Track the most recent payment phone in case it changes across orders
            if (paymentPhone) existing.paymentPhone = paymentPhone;
            if (beneficiary)  existing.beneficiaryPhone = beneficiary;
            const created = order.created ? new Date(order.created) : null;
            if (created && (!existing.lastOrder || created > existing.lastOrder)) {
                existing.lastOrder = created;
            }
            sessionMap.set(sid, existing);
        }

        const active   = [];
        const inactive = [];

        sessionMap.forEach(item => {
            if (item.lastOrder && item.lastOrder >= thirtyDaysAgo) {
                active.push(item);
            } else {
                inactive.push(item);
            }
        });

        // Sort by most recent order
        const sortByRecent = (a, b) => (b.lastOrder || 0) - (a.lastOrder || 0);

        const formatItem = item => {
            // Show payment phone (person who paid) and beneficiary (recipient)
            // They may be the same person or different — show both clearly.
            const sameNumber = item.paymentPhone === item.beneficiaryPhone;
            const label = sameNumber
                ? item.paymentPhone
                : `${item.paymentPhone} → ${item.beneficiaryPhone}`;
            return {
                id:               item.guestSessionId,
                label,
                paymentPhone:     item.paymentPhone,
                beneficiaryPhone: item.beneficiaryPhone,
                lastOrder:        item.lastOrder,
                orderCount:       item.orderCount,
            };
        };

        res.json({
            totalReferrals:      sessionMap.size,
            activeReferrals:     active.length,
            inactiveReferrals:   inactive.length,
            activeReferralsList:   active.sort(sortByRecent).map(formatItem),
            inactiveReferralsList: inactive.sort(sortByRecent).map(formatItem),
        });
    } catch (err) {
        console.error('[ReferralMetrics] Error', err);
        res.status(500).json({ message: err.message });
    }
});

// ==================== ROLE-BASED ORIGINAL PRICES ====================
// Returns the correct "Original Price" for the calling user based on their role.
// The admin configures which BasePrice clientType column maps to each role
// via the /api/admin/role-price-mapping endpoints below.
// Response: [{ provider, packageName, originalPrice }]
app.get('/api/my-original-prices', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('role');
        if (!user) return res.status(404).json({ message: 'User not found' });

        const userRole = String(user.role || '').trim();
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');

        // Match role names case-insensitively so harmless capitalization
        // differences cannot make the endpoint fall back to stale MasterPrice data.
        const mapping = await RolePriceMapping.findOne({ role: exactTextPattern(userRole) });

        if (!mapping) {
            // No mapping set — fall back to MasterPrice originalPrice if available,
            // otherwise return empty so the UI can show a sensible fallback.
            const masterPrices = await MasterPrice.find().sort({ provider: 1, packageName: 1 });
            const result = masterPrices.map(mp => ({
                provider: mp.provider,
                packageName: mp.packageName,
                originalPrice: mp.originalPrice
            }));
            return res.json(result);
        }

        const clientTypeColumn = String(mapping.basePriceClientType || '').trim();

        // Pull current BasePrice rows for the mapped column (case-insensitive).
        const basePrices = await BasePrice.find({ clientType: exactTextPattern(clientTypeColumn) })
            .sort({ provider: 1, packageName: 1 });

        const result = basePrices.map(bp => ({
            provider: bp.provider,
            packageName: bp.packageName,
            originalPrice: bp.price
        }));

        res.json(result);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== BASE PRICES ====================
app.get('/api/base-prices', auth, async (req, res) => {
    try {
        const prices = await BasePrice.find().sort({ provider: 1, packageName: 1, clientType: 1 });
        res.json(prices);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/admin/base-prices/bulk', auth, admin, async (req, res) => {
    try {
        const { prices } = req.body;
        if (!Array.isArray(prices) || prices.length === 0) {
            return res.status(400).json({ message: 'prices must be a non-empty array' });
        }
        // Validate all entries before touching the DB — prevents partial wipes
        for (const p of prices) {
            if (!p.provider || !p.packageName || !p.clientType) {
                return res.status(400).json({ message: `Invalid entry — provider, packageName and clientType are all required. Got: ${JSON.stringify(p)}` });
            }
            if (typeof p.price !== 'number' || !Number.isFinite(p.price) || p.price < 0) {
                return res.status(400).json({ message: `Invalid price for ${p.packageName}: must be a non-negative number` });
            }
        }
        // Use bulkWrite upsert — NEVER deleteMany first. This means a failed save
        // leaves existing data intact instead of wiping everything.
        const ops = prices.map(p => ({
            updateOne: {
                filter: { provider: p.provider, packageName: p.packageName, clientType: p.clientType },
                update: { $set: { price: p.price, displayConfig: p.displayConfig || {} } },
                upsert: true
            }
        }));
        await BasePrice.bulkWrite(ops, { ordered: false });
        res.json({ message: 'Base prices saved successfully', updated: prices.length });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ── Admin: recover base prices from ReferralPrice.originalPrice ───────────────
// When BasePrice data is lost, this reconstructs it from the originalPrice field
// stored on each agent's ReferralPrice records. It groups by provider+packageName+clientType
// and uses the most common originalPrice value across all agents for each package.
app.post('/api/admin/base-prices/recover-from-referral', auth, admin, async (req, res) => {
    try {
        const allReferralPrices = await ReferralPrice.find(
            { originalPrice: { $exists: true, $gt: 0 } },
            { provider: 1, packageName: 1, clientType: 1, originalPrice: 1 }
        ).lean();

        if (!allReferralPrices.length) {
            return res.status(404).json({ message: 'No referral price records with originalPrice found.' });
        }

        // Group by provider+packageName+clientType, collect all originalPrice values
        const groups = {};
        for (const rp of allReferralPrices) {
            if (!rp.provider || !rp.packageName || !rp.clientType) continue;
            const key = `${rp.provider}|||${rp.packageName}|||${rp.clientType}`;
            if (!groups[key]) groups[key] = { provider: rp.provider, packageName: rp.packageName, clientType: rp.clientType, prices: [] };
            groups[key].prices.push(rp.originalPrice);
        }

        // For each group pick the most frequently occurring price (mode)
        // — guards against one agent having an outdated value
        const toRestore = Object.values(groups).map(g => {
            const freq = {};
            g.prices.forEach(p => { freq[p] = (freq[p] || 0) + 1; });
            const price = Number(Object.entries(freq).sort((a, b) => b[1] - a[1])[0][0]);
            return { provider: g.provider, packageName: g.packageName, clientType: g.clientType, price };
        }).filter(r => r.price > 0);

        if (!toRestore.length) {
            return res.status(404).json({ message: 'No valid prices found to recover.' });
        }

        // Upsert — only fills in missing records, never overwrites existing ones
        const ops = toRestore.map(r => ({
            updateOne: {
                filter: { provider: r.provider, packageName: r.packageName, clientType: r.clientType },
                update: { $setOnInsert: { price: r.price } },
                upsert: true
            }
        }));
        const result = await BasePrice.bulkWrite(ops, { ordered: false });

        console.log(`[BasePriceRecovery] Restored: upserted=${result.upsertedCount}, matched=${result.matchedCount}`);
        return res.json({
            success: true,
            recovered: result.upsertedCount,
            alreadyExisted: result.matchedCount,
            total: toRestore.length,
            message: `Recovery complete: ${result.upsertedCount} prices restored, ${result.matchedCount} already existed.`
        });
    } catch (err) {
        console.error('[BasePriceRecovery] error:', err.message);
        return res.status(500).json({ message: err.message });
    }
});

// GET display config for a single provider (including sentinel rows)
app.get('/api/admin/base-prices/display-config-get', auth, admin, async (req, res) => {
    try {
        const { provider } = req.query;
        if (!provider) return res.status(400).json({ message: 'provider is required' });
        const row = await BasePrice.findOne(
            { provider: new RegExp(`^${provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
            { displayConfig: 1 }
        ).lean();
        res.json({ displayConfig: row?.displayConfig || null });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// POST: sync all existing ReferralPrice provider names into Provider collection
// Call this once to fix existing name mismatches — safe to call multiple times.
app.post('/api/admin/sync-provider-names', auth, admin, async (req, res) => {
    try {
        const referralPrices = await ReferralPrice.find({}, { provider: 1 }).lean();
        const names = [...new Set(referralPrices.map(p => p.provider).filter(Boolean))];
        let synced = 0;
        for (const name of names) {
            const result = await Provider.findOneAndUpdate(
                { name },
                { $setOnInsert: { name } },
                { upsert: true, new: false }
            );
            if (!result) synced++;
        }
        res.json({ message: `Synced ${synced} new provider(s) from ReferralPrice`, total: names.length, names });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/admin/base-prices/display-config', auth, admin, async (req, res) => {
    try {
        const { provider, displayConfig } = req.body;
        if (!provider) {
            return res.status(400).json({ message: 'Provider name is required' });
        }

        // Update all existing BasePrice rows for this provider
        const result = await BasePrice.updateMany(
            { provider },
            { $set: { displayConfig } }
        );

        // If no BasePrice rows exist for this provider (e.g. AT Ishare, Results_checkers
        // that only have ReferralPrice entries), create a sentinel row so displayConfig
        // has a home and will be returned by GET /api/storefront-prices.
        if (result.matchedCount === 0) {
            await BasePrice.findOneAndUpdate(
                { provider, packageName: '__config__' },
                { $set: { provider, packageName: '__config__', clientType: 'config', price: 0, displayConfig } },
                { upsert: true }
            );
        }

        res.json({ message: 'Display configuration saved successfully' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== DASHBOARD STATIC FILES ====================
// Frontend is served by a separate Railway service — only redirect here.
const DASHBOARD_DIR = process.env.DASHBOARD_DIR || path.join(__dirname, '../Dashboard');
const ADMIN_DIR = process.env.ADMIN_DIR || path.join(__dirname, '../Admin');

// Only mount static middleware if the directory actually exists (local dev only)
const fs_sync = require('fs');
if (fs_sync.existsSync(DASHBOARD_DIR)) {
    app.use('/Dashboard', express.static(DASHBOARD_DIR, { index: false, redirect: false }));
}
if (fs_sync.existsSync(ADMIN_DIR)) {
    app.use('/Admin', express.static(ADMIN_DIR, { index: false, redirect: false }));
}

const FRONTEND_BASE = process.env.FRONTEND_URL || 'https://youngster-frontend.vercel.app';

app.get('/referral/:slug', async (req, res) => {
    const { slug } = req.params;
    const token = String(req.query.ref || '');
    try {
        let store = await StoreSettings.findOne({ $or: [{ storeSlug: slug }, { previousSlugs: slug }] }).lean();
        let resolvedToken = null;
        if (token) {
            resolvedToken = await resolveReferralToken(token);
            if (!resolvedToken || (resolvedToken.store.storeSlug !== slug && !(resolvedToken.store.previousSlugs || []).includes(slug))) {
                return res.status(404).send('Referral link not found');
            }
            store = resolvedToken.store;
        }
        if (!store) return res.status(404).send('Store not found');
        const storeName = store.storeName || 'Youngster Data Shop';
        const storeDesc = store.storeDescription || 'Get your data bundles here.';
        const storeLogo = store.storeLogo || '';
        const params = new URLSearchParams({ store: store.storeSlug || slug });
        if (token) params.set('ref', token);
        const redirectUrl = `${FRONTEND_BASE}/Dashboard/dashboard2.html?${params.toString()}`;
        const esc = value => String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const canonical = `${referralPublicBase(req)}/referral/${encodeURIComponent(slug)}${token ? `?ref=${encodeURIComponent(token)}` : ''}`;
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${esc(storeName)}</title>
<meta property="og:title" content="${esc(storeName)}"><meta property="og:description" content="${esc(storeDesc)}">
<meta property="og:type" content="website"><meta property="og:url" content="${esc(canonical)}">
${storeLogo ? `<meta property="og:image" content="${esc(storeLogo)}">` : ''}
<meta name="twitter:card" content="summary"><meta name="twitter:title" content="${esc(storeName)}">
<meta http-equiv="refresh" content="0;url=${esc(redirectUrl)}"><script>window.location.replace(${JSON.stringify(redirectUrl)});</script>
</head><body><p>Redirecting to ${esc(storeName)}...</p></body></html>`);
    } catch (err) {
        console.error('[ReferralPreview] failed', err.message);
        return res.status(500).send('Could not load referral link');
    }
});


// Redirect old ?store= URLs to clean /referral/ URLs
app.get('/Dashboard/dashboard2', (req, res) => {
    const store = req.query.store;
    if (store) res.redirect(302, '/referral/' + encodeURIComponent(store));
    else res.redirect(302, `${FRONTEND_BASE}/Dashboard/dashboard2.html`);
});

// ==================== PUBLIC STOREFRONT ROUTE ====================
// Called by the referral landing page to load a dealer's store branding.
// No auth required — this is a public endpoint visited by the dealer's customers.
// GET /api/storefront/:slug  →  { storeName, storeDescription, storeLogo, whatsappGroupLink, whatsappNumber }
app.get('/api/storefront/:slug', async (req, res) => {
    try {
        // Set headers to force the browser to get fresh data from the database every single time
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');

        const slug = (req.params.slug || '').toLowerCase();
        const store = await StoreSettings.findOne({
            $or: [{ storeSlug: slug }, { previousSlugs: slug }]
        });

        if (!store) {
            return res.status(404).json({ message: 'Store not found' });
        }
        res.json(store);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


app.get('/api/sync-my-slug', auth, async (req, res) => {
    try {
        const settings = await StoreSettings.findOne({ userId: req.user.id });
        if (!settings) return res.status(404).json({ message: 'Store not found' });
        settings.storeSlug = slugify(settings.storeName);
        await settings.save();
        res.json({ message: 'Slug synced', storeSlug: settings.storeSlug });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});



app.get('/api/store-settings', auth, async (req, res) => {
    try {
        let settings = await StoreSettings.findOne({ userId: req.user.id });
        if (!settings) {
            const user = await User.findById(req.user.id);
            settings = new StoreSettings({
                userId: req.user.id,
                storeName: user.businessName || 'Youngster Data Shop',
                storeDescription: user.storeDescription || 'Your trusted partner for data services',
                storeLogo: user.storeLogo || '',
                whatsappGroupLink: user.whatsappGroupLink || '',
                whatsappNumber: user.whatsappNumber || ''
            });
            await settings.save();
        }
        res.json(settings);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.put('/api/store-settings', auth, async (req, res) => {
    try {
        const { storeName, storeDescription, storeLogo, whatsappGroupLink, whatsappNumber, djangoSellerId } = req.body;
        let settings = await StoreSettings.findOne({ userId: req.user.id });
        if (!settings) settings = new StoreSettings({ userId: req.user.id });
        if (storeName !== undefined) {
            const newSlug = slugify(storeName);
            if (settings.storeSlug && settings.storeSlug !== newSlug) {
                if (!settings.previousSlugs) settings.previousSlugs = [];
                if (!settings.previousSlugs.includes(settings.storeSlug)) {
                    settings.previousSlugs.push(settings.storeSlug);
                }
            }
            settings.storeName = storeName;
            settings.storeSlug = newSlug;
        }
        if (storeDescription !== undefined) settings.storeDescription = storeDescription;
        if (storeLogo !== undefined) settings.storeLogo = storeLogo;
        if (whatsappGroupLink !== undefined) settings.whatsappGroupLink = whatsappGroupLink;
        if (whatsappNumber !== undefined) settings.whatsappNumber = whatsappNumber;
        if (djangoSellerId !== undefined) settings.djangoSellerId = djangoSellerId ? Number(djangoSellerId) : null;
        settings.updatedAt = Date.now();
        await settings.save();
        await User.findByIdAndUpdate(req.user.id, { storeDescription, whatsappGroupLink, whatsappNumber, storeLogo });
        res.json(settings);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ── Public: resolve Django seller ID for a store slug ─────────────────────────
// Called by the new site's dashboard to route shop clicks to the right storefront.
// ── Public: resolve Django seller ID for a store slug ─────────────────────────
app.get('/api/storefront-settings/django-seller-id', async (req, res) => {
    try {
        const { storeSlug } = req.query;
        if (!storeSlug) return res.json({ djangoSellerId: null });
        const settings = await StoreSettings.findOne({
            $or: [{ storeSlug }, { previousSlugs: storeSlug }]
        }).lean();
        if (!settings || !settings.djangoSellerId) return res.json({ djangoSellerId: null });
        res.json({
            djangoSellerId: settings.djangoSellerId,
            sellerName: settings.storeName || null
        });
    } catch (err) {
        res.status(500).json({ djangoSellerId: null });
    }
});

// ── Admin: auto-link Django sellers to new site stores by phone/email match ───
app.post('/api/admin/auto-link-django-sellers', auth, admin, async (req, res) => {
    try {
        const djangoBase = 'https://youngsterentgh.pythonanywhere.com';
        const secret = process.env.SELLER_SYNC_SECRET || '';
        const url = `${djangoBase}/api/sellers/?secret=${encodeURIComponent(secret)}`;

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);
        let response;
        try {
            response = await fetch(url, { signal: controller.signal });
        } finally {
            clearTimeout(timeoutId);
        }
        if (!response.ok) {
            const body = await response.text().catch(() => '');
            return res.status(502).json({ message: `Could not fetch sellers from Django site. Status: ${response.status}. Body: ${body.slice(0, 200)}` });
        }
        const { sellers } = await response.json();
        if (!sellers?.length) return res.json({ linked: 0, message: 'No sellers returned from Django.' });

        const allStoreSettings = await StoreSettings.find().populate('userId', 'phone email').lean();
        let linked = 0;
        const results = [];

        for (const djangoSeller of sellers) {
            const djangoPhone = String(djangoSeller.phone || '').replace(/\D/g, '').replace(/^233/, '0');
            const djangoEmail = String(djangoSeller.email || '').toLowerCase().trim();
            const match = allStoreSettings.find(s => {
                const userPhone = String(s.userId?.phone || '').replace(/\D/g, '').replace(/^233/, '0');
                const userEmail = String(s.userId?.email || '').toLowerCase().trim();
                return (djangoPhone && djangoPhone === userPhone) || (djangoEmail && djangoEmail === userEmail);
            });
            if (match && match.djangoSellerId !== djangoSeller.id) {
                await StoreSettings.updateOne({ _id: match._id }, { djangoSellerId: djangoSeller.id });
                linked++;
                results.push({ storeSlug: match.storeSlug, storeName: match.storeName, djangoSellerId: djangoSeller.id, djangoSellerName: djangoSeller.name });
            }
        }
        res.json({ linked, message: `Linked ${linked} store(s) to Django seller accounts.`, results });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== BALANCE & WITHDRAWALS ====================
app.get('/api/balance', auth, async (req, res) => {    try {
        const userId = new (require('mongoose').Types.ObjectId)(req.user.id);

        // Compute live balance = total commissions earned minus total approved withdrawals.
        // We do NOT also subtract via $inc because the withdrawal approval already did that.
        // Use Commission sum as the total earned, and rely on stored availableBalance
        // (which is kept accurate by $inc on withdrawal approval/rejection) as the balance.
        // Only recalculate from scratch if the stored value looks wrong (negative or missing).
        const [commResult, pendingWithdrawals, user] = await Promise.all([
            Commission.aggregate([
                { $match: { userId, status: 'available' } },
                { $group: { _id: null, total: { $sum: '$amount' } } }
            ]),
            Withdrawal.find({ userId: req.user.id, status: 'pending' }),
            User.findById(req.user.id).select('availableBalance totalEarned')
        ]);

        const totalCommissions = commResult[0]?.total || 0;
        const storedBalance    = user?.availableBalance || 0;
        const pendingAmount    = pendingWithdrawals.reduce((s, w) => s + w.amount, 0);

        // Only sync totalEarned — don't touch availableBalance which is managed by $inc
        await User.findByIdAndUpdate(req.user.id, { totalEarned: totalCommissions });

        res.json({
            availableBalance: parseFloat(storedBalance.toFixed(2)),
            pendingWithdrawals: pendingAmount,
            totalEarned: totalCommissions
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/withdrawals', auth, async (req, res) => {
    try {
        const { amount, provider, phoneNumber, accountName } = req.body;

        if (amount < 30)   return res.status(400).json({ message: 'Minimum withdrawal is GHS 30' });
        if (amount > 5000) return res.status(400).json({ message: 'Maximum withdrawal is GHS 5,000' });

        // Use the stored availableBalance — it's kept accurate by $inc on approval/rejection
        const user = await User.findById(req.user.id).select('availableBalance');
        const storedBalance = user?.availableBalance || 0;

        if (amount > storedBalance) {
            return res.status(400).json({
                message: `Insufficient balance. Your available balance is GHS ${storedBalance.toFixed(2)}.`
            });
        }

        const existing = await Withdrawal.findOne({ userId: req.user.id, status: 'pending' });
        if (existing) return res.status(400).json({ message: 'You already have a pending withdrawal request' });

        const withdrawal = new Withdrawal({ userId: req.user.id, amount, provider, phoneNumber, accountName });
        await withdrawal.save();
        res.status(201).json({ message: 'Withdrawal request submitted successfully', withdrawalId: withdrawal._id });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/withdrawals', auth, async (req, res) => {
    try {
        const withdrawals = await Withdrawal.find({ userId: req.user.id }).sort({ createdAt: -1 });
        res.json(withdrawals);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== ADMIN ROUTES ====================
app.get('/api/admin/users', auth, admin, async (req, res) => {
    try {
        const users = await User.find().select('-password').sort({ createdAt: -1 });
        res.json(users);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ── Admin: diagnose users whose availableBalance is lower than their commission total ──
// Shows users where manual credits may have been wiped by the balance recalculation bug.
app.get('/api/admin/balance-audit', auth, admin, async (req, res) => {
    try {
        const users = await User.find({ role: { $ne: 'admin' } })
            .select('_id username email availableBalance totalEarned')
            .lean();

        const results = await Promise.all(users.map(async (user) => {
            const userId = new (require('mongoose').Types.ObjectId)(user._id);

            const [commResult, withdrawResult] = await Promise.all([
                Commission.aggregate([
                    { $match: { userId, status: 'available' } },
                    { $group: { _id: null, total: { $sum: '$amount' } } }
                ]),
                Withdrawal.aggregate([
                    { $match: { userId, status: { $in: ['approved', 'paid', 'completed'] } } },
                    { $group: { _id: null, total: { $sum: '$amount' } } }
                ])
            ]);

            const systemCommissions = parseFloat((commResult[0]?.total || 0).toFixed(2));
            const totalWithdrawn    = parseFloat((withdrawResult[0]?.total || 0).toFixed(2));
            const systemBalance     = parseFloat(Math.max(0, systemCommissions - totalWithdrawn).toFixed(2));
            const storedBalance     = parseFloat((user.availableBalance || 0).toFixed(2));
            const gap               = parseFloat((storedBalance - systemBalance).toFixed(2));

            return {
                userId:           user._id,
                username:         user.username,
                email:            user.email,
                storedBalance,
                systemCommissions,
                totalWithdrawn,
                systemBalance,
                manualCredit:     gap > 0 ? gap : 0,
                deficit:          gap < 0 ? Math.abs(gap) : 0,
                status:           gap > 0.01 ? 'manual_credit' : gap < -0.01 ? 'shortfall' : 'ok'
            };
        }));

        // Only return users that need attention
        const affected = results.filter(r => r.status !== 'ok');
        res.json({ total: results.length, affected: affected.length, users: affected });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


// ── Commissions: private, read-only history for the signed-in agent ──
app.get('/api/commissions/my', auth, async (req, res) => {
    try {
        const userId = req.user.id || req.user._id;
        const records = await Commission.find({ userId })
            .sort({ createdAt: -1 })
            .limit(Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 250))
            .lean();
        res.json({ total: records.length, commissions: records });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ── Admin: searchable commission ledger. Historical fields remain null when unavailable. ──

app.get('/api/admin/commissions', auth, admin, async (req, res) => {
    try {
        const limit = Math.min(
            Math.max(parseInt(req.query.limit, 10) || 250, 1),
            1000
        );

        const filter = {};

        if (req.query.status && req.query.status !== 'all') {
            filter.status = req.query.status;
        }

        if (req.query.userId) filter.userId = req.query.userId;

        if (req.query.source && req.query.source !== 'all') {
            filter.source = req.query.source;
        }

        let records = await Commission.find(filter)
            .populate('userId', 'username email')
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean();

        const search = String(req.query.search || '')
            .trim()
            .toLowerCase();

        if (search) {
            records = records.filter((r) => {
                const values = [
                    r.userId?.username,
                    r.userId?.email,
                    r.storeSlug,
                    r.clientType,
                    r.provider,
                    r.packageName,
                    r.paymentTransactionId,
                    r.gatewayTransactionId,
                    r.orderId?.toString(),
                    r.sourceId?.toString(),
                    r.description,
                    r.status
                ];

                return values.some(v =>
                    String(v ?? '').toLowerCase().includes(search)
                );
            });
        }

        // Keep commission totals based on commission records.
        const summary = records.reduce((acc, r) => {
            const amount = Number(r.amount || 0);

            acc.totalRecorded += amount;

            if (r.status === 'available') {
                acc.available += amount;
            }

            if (r.status === 'pending') {
                acc.pending += amount;
            }

            if (r.auditStatus === 'needs-investigation') {
                acc.needsInvestigation += 1;
            }

            return acc;
        }, {
            totalRecorded: 0,
            available: 0,
            pending: 0,
            withdrawn: 0,
            needsInvestigation: 0
        });

        // Withdrawn is based on actual approved withdrawal requests.
        // Do not limit this query to the commission ledger's current page.
        const approvedWithdrawals = await Withdrawal.find({
            status: { $regex: /^approved$/i }
        }).select('amount').lean();

        summary.withdrawn = approvedWithdrawals.reduce((total, withdrawal) => {
            const amount = Number(withdrawal.amount || 0);

            return total + (
                Number.isFinite(amount) && amount > 0 ? amount : 0
            );
        }, 0);

        Object.keys(summary)
            .filter(k => k !== 'needsInvestigation')
            .forEach(k => {
                summary[k] = Number(summary[k].toFixed(2));
            });

        res.json({
            total: records.length,
            limit,
            summary,
            commissions: records
        });
    } catch (err) {
        console.error('Admin commission ledger error:', err);

        res.status(500).json({
            message: err.message
        });
    }
});


// ── Admin: compare confirmed payments with commission ledger; this endpoint never credits balances. ──
app.get('/api/admin/commission-audit', auth, admin, async (req, res) => {
    try {
        const paymentRows = await PaymentTransaction.find({ status: 'success' })
            .sort({ initiatedAt: -1 }).limit(500).lean();
        const transactionRows = await Transaction.find({ status: 'Completed', orderId: { $exists: true, $ne: null } })
            .sort({ created: -1 }).limit(500).lean();

        const orderIds = [...new Set([
            ...paymentRows.map(p => p.orderId?.toString()).filter(Boolean),
            ...transactionRows.map(t => t.orderId?.toString()).filter(Boolean)
        ])];
        const transactionIds = [...new Set(paymentRows.map(p => p.transactionId).filter(Boolean))];
        const orderOr = [];
        if (orderIds.length) orderOr.push({ _id: { $in: orderIds } });
        if (transactionIds.length) orderOr.push({ transactionId: { $in: transactionIds } });
        const orders = orderOr.length ? await Order.find({ $or: orderOr }).lean() : [];
        const orderById = new Map(orders.map(o => [o._id.toString(), o]));
        const orderByTransactionId = new Map(orders.filter(o => o.transactionId).map(o => [String(o.transactionId), o]));

        const byPaymentOrder = new Map();
        for (const payment of paymentRows) {
            const order = (payment.orderId && orderById.get(payment.orderId.toString()))
                || (payment.transactionId && orderByTransactionId.get(String(payment.transactionId)))
                || null;
            const key = order?._id?.toString() || payment.orderId?.toString() || payment.transactionId;
            if (key && !byPaymentOrder.has(key)) byPaymentOrder.set(key, { payment, order });
        }
        for (const tx of transactionRows) {
            const order = (tx.orderId && orderById.get(tx.orderId.toString())) || null;
            const key = order?._id?.toString() || tx.orderId?.toString();
            if (key && !byPaymentOrder.has(key)) byPaymentOrder.set(key, { payment: null, order, transaction: tx });
        }

        const auditOrderIds = [...new Set([...byPaymentOrder.values()]
            .map(row => (row.order?._id || row.payment?.orderId || row.transaction?.orderId)?.toString())
            .filter(Boolean))];
        const allOrderCommissions = auditOrderIds.length
            ? await Commission.find({ source: 'order', sourceId: { $in: auditOrderIds } })
                .populate('userId', 'username email').lean()
            : [];
        const commissionsByOrder = new Map();
        for (const commission of allOrderCommissions) {
            const key = commission.sourceId?.toString();
            if (!commissionsByOrder.has(key)) commissionsByOrder.set(key, []);
            commissionsByOrder.get(key).push(commission);
        }

        const findings = [];
        for (const [key, row] of byPaymentOrder.entries()) {
            const { payment, order, transaction } = row;
            const orderId = order?._id || payment?.orderId || transaction?.orderId || null;
            const existing = orderId ? (commissionsByOrder.get(orderId.toString()) || []) : [];
            const sellingPrice = Number(payment?.amount ?? order?.amount ?? transaction?.amount ?? 0);
            const userId = order?.userId || payment?.userId || transaction?.userId || null;
            const storeSlug = payment?.storeSlug || order?.storeSlug || transaction?.storeSlug || null;
            const clientType = payment?.clientType || payment?.metadata?.clientType || order?.clientType || transaction?.clientType || null;
            const provider = payment?.metadata?.orderProvider || payment?.metadata?.packageProvider || payment?.provider || order?.providerName || order?.package || null;
            const packageName = resolvePaymentPackageName(payment || {}) || order?.packageName || order?.bundleSize || order?.bundle_size || null;

            let originalPrice = null;
            if (userId && provider && packageName && clientType) {
                const candidate = await resolveOriginalPackagePrice({ userId, provider, packageName, clientType });
                if (Number.isFinite(Number(candidate)) && Number(candidate) > 0) originalPrice = Number(candidate);
            }
            const expectedAmount = originalPrice !== null && Number.isFinite(sellingPrice)
                ? Number(Math.max(0, sellingPrice - originalPrice).toFixed(2)) : null;
            let status = 'matched';
            if (!orderId || !order) status = 'missing_order';
            else if (!existing.length) status = expectedAmount === null ? 'missing_original_price' : (expectedAmount > 0 ? 'missing_record' : 'zero_commission_expected');
            else if (existing.length > 1) status = 'duplicate_records';
            else if (existing[0].originalPriceUsed == null && originalPrice === null) status = 'historical_details_unavailable';
            else if (expectedAmount === null) status = 'missing_original_price';
            else if (Math.abs(Number(existing[0].amount || 0) - expectedAmount) >= 0.01) status = 'amount_mismatch';

            findings.push({
                key,
                orderId: orderId?.toString() || null,
                paymentTransactionId: payment?.transactionId || order?.transactionId || transaction?.transactionId || null,
                gatewayTransactionId: payment?.gatewayTransactionId || null,
                username: existing[0]?.userId?.username || null,
                userId: (existing[0]?.userId?._id || userId)?.toString?.() || null,
                storeSlug,
                provider,
                packageName,
                clientType,
                sellingPrice: Number.isFinite(sellingPrice) && sellingPrice > 0 ? sellingPrice : null,
                originalPriceUsed: existing[0]?.originalPriceUsed ?? null,
                currentOriginalPrice: originalPrice,
                expectedCommission: expectedAmount,
                recordedCommission: existing.length === 1 ? Number(existing[0].amount || 0) : existing.length ? existing.reduce((sum, c) => sum + Number(c.amount || 0), 0) : null,
                commissionStatus: existing[0]?.status || null,
                auditStatus: status,
                note: originalPrice !== null && existing[0]?.originalPriceUsed == null
                    ? 'Historical record has no saved original-price snapshot; expected amount uses the current mapped price and requires review.'
                    : (!existing.length && expectedAmount > 0
                        ? 'No commission record found. Review payment and attribution before any manual credit.'
                        : 'Audit only; no balance or commission record was changed.')
            });
        }

        const counts = findings.reduce((acc, item) => {
            acc[item.auditStatus] = (acc[item.auditStatus] || 0) + 1;
            return acc;
        }, {});
        res.json({
            scanned: findings.length,
            counts,
            findings: findings.sort((a, b) => {
                const priority = ['missing_record', 'amount_mismatch', 'duplicate_records', 'missing_original_price', 'missing_order'];
                return (priority.indexOf(a.auditStatus) < 0 ? 99 : priority.indexOf(a.auditStatus))
                    - (priority.indexOf(b.auditStatus) < 0 ? 99 : priority.indexOf(b.auditStatus));
            }),
            safety: 'Read-only audit. No historical commission is automatically created or credited.'
        });
    } catch (err) {
        console.error('[CommissionAudit] failed', err);
        res.status(500).json({ message: err.message });
    }
});

// ── Admin: manually set a user's availableBalance (for restoring wiped credits) ──
app.post('/api/admin/balance-repair/:userId', auth, admin, async (req, res) => {
    try {
        const { newBalance, reason } = req.body;
        if (newBalance === undefined || isNaN(parseFloat(newBalance))) {
            return res.status(400).json({ message: 'newBalance is required' });
        }
        const balance = parseFloat(parseFloat(newBalance).toFixed(2));
        const user = await User.findByIdAndUpdate(
            req.params.userId,
            { availableBalance: balance },
            { new: true }
        ).select('username email availableBalance');
        if (!user) return res.status(404).json({ message: 'User not found' });
        console.log(`[BalanceRepair] ${user.username} balance set to ${balance} by admin. Reason: ${reason || 'manual repair'}`);
        res.json({ success: true, user });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.put('/api/admin/users/:id', auth, admin, async (req, res) => {
    try {
        const { role, availableBalance, storeName } = req.body;
        const user = await User.findByIdAndUpdate(req.params.id,
            { role, availableBalance, storeName },
            { new: true }
        ).select('-password');
        res.json(user);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.delete('/api/admin/users/:id', auth, admin, async (req, res) => {
    try {
        await User.findByIdAndDelete(req.params.id);
        res.json({ message: 'User deleted' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Test order creation endpoint — admin only, for testing bundle display
app.post('/api/admin/test-order', auth, admin, async (req, res) => {
    try {
        const { phoneNumber, provider, bundle_size, bundle, amount, status } = req.body;
        const bundleVal = bundle_size || bundle;
        if (!phoneNumber || !provider || !bundleVal) {
            return res.status(400).json({ message: 'phoneNumber, provider and bundle_size are required' });
        }
        const order = new Order({
            userId: req.user.id,
            beneficiary: phoneNumber,
            package: provider,
            bundle_size: bundleVal,
            amount: parseFloat(amount) || 5.00,
            status: (() => {
                const normalizedStatus = String(status || 'processing').toLowerCase();
            
                if (normalizedStatus === 'processing') return 'Processing';
                if (normalizedStatus === 'pending') return 'Pending';
                if (normalizedStatus === 'completed') return 'Completed';
                if (normalizedStatus === 'failed') return 'Failed';
            
                return 'Processing';
            })(),            
            storeSlug: null,
            clientType: 'Test',
            created: new Date()
        });
        await order.save();
        res.status(201).json({ success: true, order });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/orders', auth, admin, async (req, res) => {
    try {
        const orders = await Order.find().populate('userId', 'username email').sort({ created: -1 });

        // Backfill isUnverified from linked PaymentTransaction for orders
        // that were created before the field was added to the Order schema.
        const transactionIds = orders
            .filter(o => !o.isUnverified && o.transactionId)
            .map(o => o.transactionId);

        let unverifiedTxSet = new Set();
        if (transactionIds.length > 0) {
            const txDocs = await PaymentTransaction.find(
                { transactionId: { $in: transactionIds }, isUnverified: true },
                { transactionId: 1 }
            );
            unverifiedTxSet = new Set(txDocs.map(t => t.transactionId));
        }

        const enriched = orders.map(o => {
            const obj = o.toObject();
            if (!obj.isUnverified && unverifiedTxSet.has(obj.transactionId)) {
                obj.isUnverified = true;
            }
            return obj;
        });

        // Hide only historical Pending/Failed records associated with the old
        // reconciliation backlog. Keep new incoming orders visible in every status.
        const { current, historical } = await splitOrdersAtReconciliationCutoff(enriched);
        const visibleHistorical = historical.filter(order => !isPendingOrFailedStatus(order.status));
        const visibleOrders = [...current, ...visibleHistorical]
            .sort((a, b) => new Date(b.created || 0).getTime() - new Date(a.created || 0).getTime());
        res.json(visibleOrders);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/orders/:id', auth, admin, async (req, res) => {
    try {
        const order = await Order.findById(req.params.id).populate('userId', 'username email');
        if (!order) return res.status(404).json({ message: 'Order not found' });
        res.json(order);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.put('/api/admin/orders/:id', auth, admin, async (req, res) => {
    try {
        const { status, report } = req.body;
        const order = await Order.findByIdAndUpdate(req.params.id,
            { status, report, completed: (status === 'Completed' || status === 'completed') ? new Date() : undefined },
            { new: true }
        );
        res.json(order);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/transactions', auth, admin, async (req, res) => {
    try {
        const allTransactions = await Transaction.find().populate('userId', 'username email').sort({ created: -1 }).limit(1000).lean();
        const { current, historical } = await splitTransactionsAtReconciliationCutoff(allTransactions);
        const visibleHistorical = historical.filter(txn => !isPendingOrFailedStatus(txn.status));
        const visibleTransactions = [...current, ...visibleHistorical]
            .sort((a, b) => new Date(b.created || 0).getTime() - new Date(a.created || 0).getTime());
        res.json(await enrichTransactionDescriptions(visibleTransactions));
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/transactions/:id', auth, admin, async (req, res) => {
    try {
        const txn = await Transaction.findById(req.params.id).populate('userId', 'username email');
        if (!txn) return res.status(404).json({ message: 'Transaction not found' });
        res.json(txn);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.put('/api/admin/transactions/:id', auth, admin, async (req, res) => {
    try {
        const { status, description, amount } = req.body;
        const updates = {};
        if (status !== undefined) updates.status = status;
        if (description !== undefined) updates.description = description;
        if (amount !== undefined) updates.amount = amount;
        const transaction = await Transaction.findByIdAndUpdate(req.params.id, updates, { new: true });
        res.json(transaction);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/referral-prices', auth, admin, async (req, res) => {
    try {
        // Admin view must show the CURRENT BasePrice selected by each user's
        // role mapping. ReferralPrice.originalPrice is only a saved snapshot
        // and becomes stale when an admin edits Base Prices.
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');

        const prices = await ReferralPrice.find().populate('userId', 'username businessName role').lean();
        const mappings = await RolePriceMapping.find().lean();
        const mappingByRole = new Map(mappings.map(mapping => [
            String(mapping.role || '').trim().toLowerCase(),
            String(mapping.basePriceClientType || '').trim()
        ]));

        const enrichedPrices = await Promise.all(prices.map(async price => {
            const role = String(price.userId?.role || '').trim();
            const mappedClientType = mappingByRole.get(role.toLowerCase());
            if (!mappedClientType || !price.provider || !price.packageName) return price;

            const basePrice = await BasePrice.findOne({
                provider: exactTextPattern(price.provider),
                packageName: { $in: buildPackageNamePatterns(price.packageName) },
                clientType: exactTextPattern(mappedClientType)
            }).lean();

            // Keep the legacy snapshot only when there is no matching BasePrice
            // row; never overwrite the stored referral record as a side effect.
            if (basePrice && Number.isFinite(Number(basePrice.price))) {
                return { ...price, originalPrice: Number(basePrice.price), originalPriceSource: 'base-price', mappedBasePriceClientType: mappedClientType };
            }
            return { ...price, originalPriceSource: 'stored-fallback', mappedBasePriceClientType: mappedClientType };
        }));

        res.json(enrichedPrices);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.put('/api/admin/referral-prices/:id', auth, admin, async (req, res) => {
    try {
        const { price } = req.body;
        const updated = await ReferralPrice.findByIdAndUpdate(req.params.id, { price }, { new: true });
        res.json(updated);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/withdrawals', auth, admin, async (req, res) => {
    try {
        const withdrawals = await Withdrawal.find().populate('userId', 'username email businessName').sort({ createdAt: -1 });
        res.json(withdrawals);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.put('/api/admin/withdrawals/:id', auth, admin, async (req, res) => {
    try {
        const { status, adminNotes } = req.body;
        const withdrawal = await Withdrawal.findById(req.params.id);
        if (!withdrawal) return res.status(404).json({ message: 'Not found' });

        const previousStatus = withdrawal.status;
        withdrawal.status = status;
        withdrawal.adminNotes = adminNotes;
        withdrawal.processedAt = new Date();
        await withdrawal.save();

        // Deduct balance when approved (money earmarked for payout)
        if (previousStatus !== 'approved' && status === 'approved') {
            await User.findByIdAndUpdate(withdrawal.userId, { $inc: { availableBalance: -withdrawal.amount } });
        }
        // Refund ONLY if rejected after approval (payout cancelled) — NOT on completed
        if (previousStatus === 'approved' && status === 'rejected') {
            await User.findByIdAndUpdate(withdrawal.userId, { $inc: { availableBalance: withdrawal.amount } });
        }
        // Mark Commission records as withdrawn when payout is completed
        if (status === 'completed' && previousStatus !== 'completed') {
            await Commission.updateMany(
                { userId: withdrawal.userId, status: 'available' },
                { $set: { status: 'withdrawn', withdrawnAt: new Date() } }
            );
        }

        res.json(withdrawal);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/store-settings', auth, admin, async (req, res) => {
    try {
        const settings = await StoreSettings.find().populate('userId', 'username businessName');
        res.json(settings);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.put('/api/admin/store-settings/:id', auth, admin, async (req, res) => {
    try {
        const { storeName, storeDescription, whatsappNumber, whatsappGroupLink, useShortLink } = req.body;
        const update = { storeName, storeDescription, whatsappNumber, whatsappGroupLink };
        if (useShortLink !== undefined) update.useShortLink = Boolean(useShortLink);
        if (req.body.djangoSellerId !== undefined) update.djangoSellerId = req.body.djangoSellerId ? Number(req.body.djangoSellerId) : null;
        const settings = await StoreSettings.findByIdAndUpdate(req.params.id, update, { new: true });
        res.json(settings);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get administrative overview performance metrics and recent transaction flows
// Full gateway transactions list for audit trail tab
app.get('/api/admin/gateway-transactions', auth, admin, async (req, res) => {
    try {
        const logs = await PaymentTransaction.find()
            .sort({ initiatedAt: -1 })
            .limit(100)
            .select('transactionId amount totalAmount provider phoneNumber status initiatedAt metadata description');
        res.json(logs);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/stats', auth, admin, async (req, res) => {
    try {
        const totalUsers = await User.countDocuments();
        const totalOrders = await Order.countDocuments();

        // Completed fulfillment volume, plus paid transaction revenue.
        const volumeAggr = await Order.aggregate([
            { $match: { status: { $regex: /^completed$/i } } },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]);
        const totalVolume = volumeAggr.length > 0 ? volumeAggr[0].total : 0;
        const revenueAggr = await Transaction.aggregate([
            { $match: { status: { $in: ['complete', 'completed', 'success', 'Completed'] } } },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]);
        const totalRevenue = revenueAggr.length > 0 ? revenueAggr[0].total : 0;
        const commissionAggr = await Commission.aggregate([
            { $match: { status: { $in: ['available', 'withdrawn'] } } },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]);
        const totalCommission = commissionAggr.length > 0 ? commissionAggr[0].total : 0;
        const pendingWithdrawals = await Withdrawal.countDocuments({ status: 'pending' });

        // Pull the last 5 transaction records along with their metadata structures intact
        const recentGatewayTransactions = await PaymentTransaction.find()
            .sort({ initiatedAt: -1 })
            .limit(5)
            .select('transactionId amount totalAmount provider phoneNumber status initiatedAt metadata description');

        res.json({
            totalUsers,
            totalOrders,
            totalVolume,
            totalRevenue,
            totalCommission,
            pendingWithdrawals,
            recentGatewayTransactions
        });
    } catch (err) {
        console.error('❌ [ADMIN STATS ERROR]:', err);
        res.status(500).json({ message: err.message });
    }
});

// ==================== CLIENT TYPES ====================
app.get('/api/client-types', auth, async (req, res) => {
    const types = await ClientType.find().sort({ name: 1 });
    res.json(types.map(t => t.name));
});

app.post('/api/admin/client-types', auth, admin, async (req, res) => {
    const { name } = req.body;
    if (!name) return res.status(400).json({ message: 'Name required' });
    const existing = await ClientType.findOne({ name });
    if (existing) return res.status(400).json({ message: 'Already exists' });
    await ClientType.create({ name });
    res.json({ message: 'Client type added', name });
});

app.put('/api/admin/client-types/:oldName', auth, admin, async (req, res) => {
    try {
        const { oldName } = req.params;
        const { newName } = req.body;
        if (!newName) return res.status(400).json({ message: 'New name required' });

        await ClientType.updateOne({ name: oldName }, { $set: { name: newName } });
        const priceResult = await BasePrice.updateMany(
            { clientType: oldName },
            { $set: { clientType: newName } }
        );
        const userResult = await User.updateMany(
            { permittedClientTypes: oldName },
            { $set: { "permittedClientTypes.$": newName } }
        );
        // Also update any role-price mappings that referenced this clientType
        await RolePriceMapping.updateMany(
            { basePriceClientType: oldName },
            { $set: { basePriceClientType: newName } }
        );
        res.json({ message: `Updated ${priceResult.modifiedCount} price records and ${userResult.modifiedCount} user permissions`, newName });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.delete('/api/admin/client-types/:name', auth, admin, async (req, res) => {
    try {
        const { name } = req.params;
        const deleteResult = await BasePrice.deleteMany({ clientType: name });
        const userResult = await User.updateMany(
            { permittedClientTypes: name },
            { $pull: { permittedClientTypes: name } }
        );
        await ClientType.deleteOne({ name });
        // Remove any role-price mappings that pointed to this column
        await RolePriceMapping.deleteMany({ basePriceClientType: name });
        res.json({ message: `Deleted ${deleteResult.deletedCount} price records and removed from ${userResult.modifiedCount} user permissions` });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== ROLE PRICE MAPPING ====================
// GET all current mappings: which BasePrice column each role reads as "Original Price"
app.get('/api/admin/role-price-mapping', auth, admin, async (req, res) => {
    try {
        const mappings = await RolePriceMapping.find().sort({ role: 1 });
        res.json(mappings);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// PUT (upsert) a mapping for a specific role
// Body: { role: "Dealers", basePriceClientType: "Dealers" }
app.put('/api/admin/role-price-mapping', auth, admin, async (req, res) => {
    try {
        const { role, basePriceClientType } = req.body;
        if (!role || !basePriceClientType) {
            return res.status(400).json({ message: 'role and basePriceClientType are required' });
        }
        const mapping = await RolePriceMapping.findOneAndUpdate(
            { role },
            { role, basePriceClientType, updatedAt: new Date() },
            { upsert: true, new: true }
        );
        res.json(mapping);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// DELETE a mapping (role will fall back to MasterPrice)
app.delete('/api/admin/role-price-mapping/:role', auth, admin, async (req, res) => {
    try {
        await RolePriceMapping.deleteOne({ role: req.params.role });
        res.json({ message: 'Mapping removed' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== PUBLIC STOREFRONT PROVIDERS ====================
// No auth required — returns providers + their storefrontSection for guest dashboards.
// GET /api/storefront-providers?store=<slug>
// In-memory cache so repeated requests don't hit MongoDB on every page load.
let _storefrontProvidersCache = null;
let _storefrontProvidersCacheTime = 0;
const STOREFRONT_PROVIDERS_CACHE_TTL = 30 * 1000; // 30 seconds

app.get('/api/storefront-providers', async (req, res) => {
    // Serve from cache if fresh
    if (_storefrontProvidersCache && Date.now() - _storefrontProvidersCacheTime < STOREFRONT_PROVIDERS_CACHE_TTL) {
        res.set('Cache-Control', 'public, max-age=30');
        return res.json(_storefrontProvidersCache);
    }

    try {
        // Ensure all known providers exist in DB (creates them if missing)
        const hardcoded = ['MTN', 'MTN EXPRESS', 'Telecel', 'AT Ishare', 'AT Bigtime', 'MTN AFA'];
        for (const name of hardcoded) {
            const exists = await Provider.findOne({ name });
            if (!exists) await Provider.create({ name, disabled: false });
        }

        const providers = await Provider.find({ disabled: { $ne: true } }).sort({ order: 1 }).lean();

        // Attach storefrontSection from BasePrice displayConfig for each provider
        const basePriceRows = await BasePrice.find(
            {},
            { provider: 1, 'displayConfig.storefrontSection': 1, 'displayConfig.logoUrl': 1 }
        ).lean();

        const sectionMap = {};
        basePriceRows.forEach(row => {
            if (row.provider && row.displayConfig?.storefrontSection && !sectionMap[row.provider]) {
                sectionMap[row.provider] = row.displayConfig.storefrontSection;
            }
        });

        const result = providers.map(p => ({
            name:             p.name,
            logoUrl:          p.logoUrl || '',
            order:            p.order,
            storefrontSection: sectionMap[p.name] || 'data_bundle',
        }));

        // Store in cache
        _storefrontProvidersCache = result;
        _storefrontProvidersCacheTime = Date.now();

        res.set('Cache-Control', 'public, max-age=30');
        res.json(result);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// One-time cleanup: keep only the first apiConfig entry for a provider
// POST /api/admin/providers/:name/keep-primary-config
app.post('/api/admin/providers/:name/keep-primary-config', auth, admin, async (req, res) => {
    try {
        const provider = await Provider.findOne({ name: req.params.name });
        if (!provider) return res.status(404).json({ message: 'Provider not found' });
        const configs = Array.isArray(provider.apiConfigs) ? provider.apiConfigs : [];
        if (configs.length <= 1) {
            return res.json({ message: 'Already has 1 or fewer configs — nothing to clean up', count: configs.length });
        }
        const removed = configs.length - 1;
        provider.apiConfigs = [configs[0]]; // keep only index 0
        provider.markModified('apiConfigs');
        await provider.save();
        res.json({ message: `Removed ${removed} extra config(s). Only the primary (index 0) config remains.`, remaining: provider.apiConfigs });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== PROVIDERS ====================
app.get('/api/providers', auth, async (req, res) => {
    try {
        let providers = await Provider.find().sort({ order: 1 });
        if (providers.length === 0) {
            const distinct = await BasePrice.distinct('provider');
            for (let name of distinct) {
                const existing = await Provider.findOne({ name });
                if (!existing) await Provider.create({ name });
            }
            providers = await Provider.find().sort({ order: 1 });
        }
        res.json(providers);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/admin/providers', auth, admin, async (req, res) => {
    try {
        const { name, logoUrl, order } = req.body;
        let provider = await Provider.findOne({ name });
        if (provider) {
            if (logoUrl !== undefined) provider.logoUrl = logoUrl;
            if (order !== undefined) provider.order = order;
            provider.updatedAt = new Date();
            await provider.save();
        } else {
            provider = new Provider({ name, logoUrl, order });
            await provider.save();
        }
        res.json(provider);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.delete('/api/admin/providers/:name', auth, admin, async (req, res) => {
    try {
        const { name } = req.params;
        await Provider.deleteOne({ name });
        await BasePrice.deleteMany({ provider: name });
        res.json({ message: 'Provider deleted' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Toggle provider disabled/enabled
app.put('/api/admin/providers/:name/toggle', auth, admin, async (req, res) => {
    try {
        const provider = await Provider.findOne({ name: req.params.name });
        if (!provider) return res.status(404).json({ message: 'Provider not found' });
        provider.disabled = !provider.disabled;
        provider.updatedAt = new Date();
        await provider.save();
        // Bust the in-memory cache so the next storefront request reflects the change
        _storefrontProvidersCache = null;
        _storefrontProvidersCacheTime = 0;
        res.json({
            message: `Provider "${provider.name}" ${provider.disabled ? 'disabled' : 'enabled'} successfully`,
            disabled: provider.disabled,
            name: provider.name
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== WHATSAPP QR CODE PAGE ====================
// Open this URL on your phone browser to scan the WhatsApp QR code.
// On Railway: https://<your-app>.up.railway.app/api/whatsapp/qr
// The page auto-refreshes every 5 s so it tracks rotating QR codes.
app.get('/api/whatsapp/qr', (req, res) => {
    const { getLatestQr } = require('./services/WhatsAppNotifier');
    const { dataUrl, capturedAt } = getLatestQr();

    const age = capturedAt
        ? Math.round((Date.now() - capturedAt.getTime()) / 1000)
        : null;

    // Build the public URL so the page can display it for easy copy
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host || '';
    const publicUrl = `${proto}://${host}/api/whatsapp/qr`;

    const imgHtml = dataUrl
        ? `<img src="${dataUrl}" alt="WhatsApp QR Code" style="width:300px;height:300px;display:block;margin:0 auto 16px;" />`
        : `<p style="text-align:center;color:#888;font-size:18px;margin-bottom:16px;">⏳ Waiting for QR code…<br><small>Make sure a WhatsApp order has been triggered so the browser launches.</small></p>`;

    const statusLine = capturedAt
        ? `<p style="text-align:center;color:#555;font-size:13px;">QR captured ${age}s ago — refreshing every 5 s</p>`
        : `<p style="text-align:center;color:#555;font-size:13px;">Refreshing every 5 s…</p>`;

    res.setHeader('Content-Type', 'text/html');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>WhatsApp QR Code</title>
  <meta http-equiv="refresh" content="5" />
  <style>
    body { font-family: sans-serif; background: #f0f0f0; display: flex;
           align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #fff; border-radius: 16px; padding: 32px 24px;
            box-shadow: 0 4px 24px rgba(0,0,0,.12); max-width: 380px; width: 100%; }
    h2 { text-align: center; color: #128C7E; margin: 0 0 24px; }
    .url-box { background:#f6f6f6; border-radius:8px; padding:8px 12px;
               font-size:12px; word-break:break-all; color:#444; margin-bottom:16px; text-align:center; }
  </style>
</head>
<body>
  <div class="card">
    <h2>📱 Scan with WhatsApp</h2>
    ${imgHtml}
    ${statusLine}
    ${dataUrl ? '<p style="text-align:center;color:#128C7E;font-size:14px;">WhatsApp → Linked Devices → Link a Device → Scan this QR</p>' : ''}
    <div class="url-box">🔗 ${publicUrl}</div>
  </div>
</body>
</html>`);
});


app.post('/api/admin/whatsapp/reset-session', auth, admin, async (req, res) => {
    try {
        const { clearSession } = require('./services/WhatsAppNotifier');
        await clearSession();
        res.json({ message: 'WhatsApp session cleared. A fresh QR code will appear on the next WhatsApp order.' });
    } catch (err) {
        console.error('[WhatsApp] Reset session error:', err.message);
        res.status(500).json({ message: 'Failed to reset session: ' + err.message });
    }
});
// Get provider API configuration
app.get('/api/admin/provider-api-config/:providerName', auth, admin, async (req, res) => {
    try {
        const provider = await Provider.findOne({ name: req.params.providerName });
        if (!provider) return res.status(404).json({ message: 'Provider not found' });
        res.json({
            providerName: provider.name,
            apiConfig: provider.apiConfig || {},
            apiConfigs: provider.apiConfigs || [],   // multi-config array
            orderRouting: provider.orderRouting || {},
            packageMapping: provider.packageMapping || []
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Update provider API configuration
app.put('/api/admin/provider-api-config/:providerName', auth, admin, async (req, res) => {
    try {
        const { apiConfig, orderRouting, packageMapping } = req.body;
        let provider = await Provider.findOne({ name: req.params.providerName });
        if (!provider) return res.status(404).json({ message: 'Provider not found' });

        if (apiConfig) {
            provider.apiConfig = {
                ...provider.apiConfig,
                ...apiConfig
            };
        
            // MTN's admin UI stores the primary Mamsco config in `apiConfig`
            // and fallback/additional configs in `apiConfigs[]`. Do not copy the
            // primary form into apiConfigs[0], because that slot may be the saved
            // DataMart fallback and must retain its own credentials/settings.
            // Preserve the legacy synchronization behavior for other providers.
            const isMtnProvider = /^MTN$/i.test(String(provider.name || '').trim());
            if (!isMtnProvider && Array.isArray(provider.apiConfigs) && provider.apiConfigs.length > 0) {
                provider.apiConfigs[0] = {
                    ...provider.apiConfigs[0].toObject(),
                    ...apiConfig
                };

                provider.markModified('apiConfigs');
            }
        }
        if (orderRouting) {
            const toNullableNumber = value => {
                if (value === undefined || value === null || value === '') return null;
                const numberValue = Number(value);
                return Number.isFinite(numberValue) ? numberValue : null;
            };

            provider.set('orderRouting', {
                ...(provider.orderRouting || {}),
                handler: orderRouting.handler || '',
                whatsappMinGb: toNullableNumber(orderRouting.whatsappMinGb),
                whatsappMaxGb: toNullableNumber(orderRouting.whatsappMaxGb),
                apiMinGb: toNullableNumber(orderRouting.apiMinGb),
                apiMaxGb: toNullableNumber(orderRouting.apiMaxGb)
            });
            provider.markModified('orderRouting');
        }
        if (packageMapping) {
            provider.packageMapping = packageMapping;
        }

        provider.updatedAt = new Date();
        await provider.save();

        res.json({
            message: 'Provider API configuration updated',
            provider: {
                name: provider.name,
                apiConfig: provider.apiConfig,
                orderRouting: provider.orderRouting,
                packageMapping: provider.packageMapping
            }
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== PROVIDER API CONFIGS ARRAY (multi-config) ====================
// These endpoints manage the `apiConfigs` array on a provider, enabling multiple
// API configurations per provider (e.g. DataHub for verified numbers, iGet for unverified).

// POST — add a new config entry to the array
app.post('/api/admin/provider-api-configs/:providerName', auth, admin, async (req, res) => {
    try {
        const provider = await Provider.findOne({ name: req.params.providerName });
        if (!provider) return res.status(404).json({ message: 'Provider not found' });

        const newConfig = req.body.apiConfig || req.body;
        if (!provider.apiConfigs) provider.apiConfigs = [];
        provider.apiConfigs.push(newConfig);
        provider.markModified('apiConfigs');
        provider.updatedAt = new Date();
        await provider.save();

        const added = provider.apiConfigs[provider.apiConfigs.length - 1];
        res.status(201).json({
            message: 'API configuration added',
            index: provider.apiConfigs.length - 1,
            config: added,
            apiConfigs: provider.apiConfigs
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// PUT — update a specific config entry in the array by index
app.put('/api/admin/provider-api-configs/:providerName/:index', auth, admin, async (req, res) => {
    try {
        const provider = await Provider.findOne({ name: req.params.providerName });
        if (!provider) return res.status(404).json({ message: 'Provider not found' });

        const idx = parseInt(req.params.index, 10);
        if (isNaN(idx) || idx < 0 || idx >= (provider.apiConfigs || []).length) {
            return res.status(400).json({ message: `Invalid index ${idx}` });
        }

        const update = req.body.apiConfig || req.body;
        // Merge update into the existing entry
        provider.apiConfigs[idx] = { ...provider.apiConfigs[idx].toObject(), ...update };
        provider.markModified('apiConfigs');
        provider.updatedAt = new Date();
        await provider.save();

        res.json({
            message: 'API configuration updated',
            index: idx,
            config: provider.apiConfigs[idx],
            apiConfigs: provider.apiConfigs
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// DELETE — remove a specific config entry from the array by index
app.delete('/api/admin/provider-api-configs/:providerName/:index', auth, admin, async (req, res) => {
    try {
        const provider = await Provider.findOne({ name: req.params.providerName });
        if (!provider) return res.status(404).json({ message: 'Provider not found' });

        const idx = parseInt(req.params.index, 10);
        if (isNaN(idx) || idx < 0 || idx >= (provider.apiConfigs || []).length) {
            return res.status(400).json({ message: `Invalid index ${idx}` });
        }

        provider.apiConfigs.splice(idx, 1);
        provider.markModified('apiConfigs');
        provider.updatedAt = new Date();
        await provider.save();

        res.json({
            message: 'API configuration deleted',
            apiConfigs: provider.apiConfigs
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Process order through universal API handler
app.post('/api/admin/process-order', auth, admin, async (req, res) => {
    try {
        const { providerName, phoneNumber, packageName, price, network, reference } = req.body;

        if (!providerName || !phoneNumber || !packageName) {
            return res.status(400).json({ message: 'Missing required fields' });
        }

        const orderData = {
            phoneNumber,
            packageName,
            price,
            network: network || providerName,
            provider: providerName,
            reference: reference || `REF-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`
        };

        const result = await UniversalAPIHandler.processOrder(providerName, orderData);
        res.json(result);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Check order status from external API
app.get('/api/admin/check-order-status/:providerName/:reference', auth, async (req, res) => {
    try {
        const result = await UniversalAPIHandler.checkOrderStatus(req.params.providerName, req.params.reference);
        res.json(result);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get provider balance from external API
app.get('/api/admin/provider-balance/:providerName', auth, admin, async (req, res) => {
    try {
        const configIndex = req.query.configIndex !== undefined
            ? req.query.configIndex
            : null;
        const result = await UniversalAPIHandler.getBalance(req.params.providerName, configIndex);
        res.json(result);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get API interaction logs
app.get('/api/admin/provider-api-logs/:providerName', auth, admin, async (req, res) => {
    try {
        const provider = await Provider.findOne({ name: req.params.providerName });
        if (!provider) return res.status(404).json({ message: 'Provider not found' });

        const logs = await ProviderAPILog.find({ providerId: provider._id })
            .sort({ requestTime: -1 })
            .limit(50);

        res.json(logs);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== SINGLE ENTITY GETTERS ====================
app.get('/api/admin/users/:id', auth, admin, async (req, res) => {
    try {
        const user = await User.findById(req.params.id).select('-password');
        if (!user) return res.status(404).json({ message: 'User not found' });
        res.json(user);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/store-settings/:id', auth, admin, async (req, res) => {
    try {
        const setting = await StoreSettings.findById(req.params.id).populate('userId', 'username');
        if (!setting) return res.status(404).json({ message: 'Store setting not found' });
        res.json(setting);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/users/:id/permitted-types', auth, admin, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ message: 'User not found' });
        res.json({ permittedClientTypes: user.permittedClientTypes || [] });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.put('/api/admin/users/:id/permitted-types', auth, admin, async (req, res) => {
    try {
        const { permittedClientTypes } = req.body;
        const user = await User.findByIdAndUpdate(
            req.params.id,
            { permittedClientTypes },
            { new: true }
        );
        res.json({ permittedClientTypes: user.permittedClientTypes });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== PACKAGES ====================
app.get('/api/packages', auth, async (req, res) => {
    try {
        const { provider } = req.query;
        const filter = provider ? { provider } : {};
        const packages = await BasePrice.distinct('packageName', filter);
        res.json(packages);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== MASTER PRICES ====================
app.get('/api/master-prices', auth, async (req, res) => {
    try {
        const { clientType } = req.query;
        const filter = clientType ? { clientType } : {};
        const prices = await MasterPrice.find(filter).sort({ provider: 1, packageName: 1, clientType: 1 });
        res.json(prices);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/admin/master-prices', auth, admin, async (req, res) => {
    try {
        const { provider, packageName, clientType, originalPrice } = req.body;
        if (!provider || !packageName || !clientType || originalPrice === undefined) {
            return res.status(400).json({ message: 'All fields required' });
        }
        let price = await MasterPrice.findOne({ provider, packageName, clientType });
        if (price) {
            price.originalPrice = originalPrice;
            price.updatedAt = new Date();
            await price.save();
        } else {
            price = new MasterPrice({ provider, packageName, clientType, originalPrice });
            await price.save();
        }
        res.json(price);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.delete('/api/admin/master-prices/:id', auth, admin, async (req, res) => {
    try {
        await MasterPrice.findByIdAndDelete(req.params.id);
        res.json({ message: 'Master price deleted' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ==================== PAYMENT GATEWAY ENDPOINTS ====================

// Get all payment gateways
// Public endpoint — returns only enabled gateways with non-sensitive fields (for checkout page)
app.get('/api/payment-gateways', async (req, res) => {
    try {
        const gateways = await PaymentGateway.find({ enabled: true })
            .select('name type paymentMethods transactionFee transactionFeePercent minAmount maxAmount networkMapping isTestMode')
            .sort({ createdAt: -1 });
        res.json(gateways);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.get('/api/admin/payment-gateways', auth, admin, async (req, res) => {
    try {
        const gateways = await PaymentGateway.find().sort({ createdAt: -1 });
        res.json(gateways);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Create a new payment gateway
app.post('/api/admin/payment-gateways', auth, admin, async (req, res) => {
    try {
        const { name, type } = req.body;
        if (!name) return res.status(400).json({ message: 'Gateway name is required' });
        const existing = await PaymentGateway.findOne({ name });
        if (existing) return res.status(400).json({ message: `Gateway "${name}" already exists` });
        const gateway = new PaymentGateway({ name, type: type || 'collections' });
        await gateway.save();
        res.status(201).json(gateway);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Delete a payment gateway
app.delete('/api/admin/payment-gateways/:gatewayName', auth, admin, async (req, res) => {
    try {
        const result = await PaymentGateway.findOneAndDelete({ name: req.params.gatewayName });
        if (!result) return res.status(404).json({ message: 'Gateway not found' });
        res.json({ message: `Gateway "${req.params.gatewayName}" deleted` });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Rename a payment gateway
app.put('/api/admin/payment-gateways/:gatewayName/rename', auth, admin, async (req, res) => {
    try {
        const { newName } = req.body;
        if (!newName) return res.status(400).json({ message: 'New gateway name is required' });

        const existing = await PaymentGateway.findOne({ name: newName });
        if (existing) return res.status(400).json({ message: `Gateway "${newName}" already exists` });

        const gateway = await PaymentGateway.findOneAndUpdate(
            { name: req.params.gatewayName },
            { name: newName.trim(), updatedAt: new Date() },
            { new: true }
        );

        if (!gateway) return res.status(404).json({ message: 'Gateway not found' });
        res.json({ message: 'Gateway renamed successfully', gateway });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get payment gateway configuration
app.get('/api/admin/payment-gateway-config/:gatewayName', auth, admin, async (req, res) => {
    try {
        const gateway = await PaymentGateway.findOne({ name: req.params.gatewayName });
        if (!gateway) return res.status(404).json({ message: 'Payment gateway not found' });

        // Don't send secret keys to client
        const config = gateway.toObject();
        delete config.secretKey;
        delete config.testSecretKey;

        res.json(config);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Update payment gateway configuration
app.put('/api/admin/payment-gateway-config/:gatewayName', auth, admin, async (req, res) => {
    try {
        const {
            type, enabled, apiBaseUrl, clientKey, secretKey,
            collectEndpoint, checkoutEndpoint, statusEndpoint,
            callbackUrl, redirectUrl, paymentMethods, transactionFee,
            transactionFeePercent, minAmount, maxAmount, networkMapping,
            isTestMode, testClientKey, testSecretKey, authMethod, additionalHeaders,
            // Moolre-specific fields
            apiUser, pubKey, vasKey, apiKey, accountNumber, posLink
        } = req.body;

        let gateway = await PaymentGateway.findOne({ name: req.params.gatewayName });

        if (!gateway) {
            gateway = new PaymentGateway({ name: req.params.gatewayName });
        }

        // Update configuration
        if (type) gateway.type = type;
        if (enabled !== undefined) gateway.enabled = enabled;
        if (apiBaseUrl) gateway.apiBaseUrl = apiBaseUrl;
        if (clientKey) gateway.clientKey = clientKey;
        if (secretKey) gateway.secretKey = secretKey;
        if (collectEndpoint) gateway.collectEndpoint = collectEndpoint;
        if (checkoutEndpoint) gateway.checkoutEndpoint = checkoutEndpoint;
        if (statusEndpoint) gateway.statusEndpoint = statusEndpoint;
        if (callbackUrl) gateway.callbackUrl = callbackUrl;
        if (redirectUrl) gateway.redirectUrl = redirectUrl;
        if (paymentMethods) gateway.paymentMethods = paymentMethods;
        if (transactionFee !== undefined) gateway.transactionFee = transactionFee;
        if (transactionFeePercent !== undefined) gateway.transactionFeePercent = transactionFeePercent;
        if (minAmount) gateway.minAmount = minAmount;
        if (maxAmount) gateway.maxAmount = maxAmount;
        if (networkMapping) gateway.networkMapping = networkMapping;
        if (isTestMode !== undefined) gateway.isTestMode = isTestMode;
        if (testClientKey) gateway.testClientKey = testClientKey;
        if (testSecretKey) gateway.testSecretKey = testSecretKey;
        if (authMethod) gateway.authMethod = authMethod;
        if (additionalHeaders) gateway.additionalHeaders = additionalHeaders;
        // Moolre-specific credential fields
        if (apiUser) gateway.apiUser = apiUser;
        if (pubKey) gateway.pubKey = pubKey;
        if (vasKey) gateway.vasKey = vasKey;
        if (apiKey) gateway.apiKey = apiKey;
        if (accountNumber) gateway.accountNumber = accountNumber;
        if (posLink) gateway.posLink = posLink;

        gateway.updatedAt = new Date();
        await gateway.save();

        // Send back config without secrets
        const responseConfig = gateway.toObject();
        delete responseConfig.secretKey;
        delete responseConfig.testSecretKey;

        res.json({
            message: 'Payment gateway configuration updated',
            gateway: responseConfig
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Initiate a payment
app.post('/api/payment/initiate', async (req, res) => {
    try {
        const {
            gatewayName,
            phoneNumber,
            amount,
            provider,
            orderProvider,
            productProvider,
            paymentNetwork,
            paymentProvider,
            description,
            packageName,
            bundle_size,
            storeSlug,
            clientType,
            referralToken,
            guestSessionId,
            beneficiary,
            recipientPhoneNumber
        } = req.body;

        const resolvedPaymentNetwork = paymentNetwork || paymentProvider || provider;
        const resolvedOrderProvider = orderProvider || productProvider || req.body.providerName || req.body.package || provider;
        const resolvedBeneficiary = beneficiary || recipientPhoneNumber || '';
        let trustedStoreSlug = storeSlug || null;
        let trustedClientType = clientType || 'Customers';
        let trustedReferralLinkId = null;
        let trustedReferralUserId = null;
        if (storeSlug || referralToken) {
            if (referralToken) {
                const resolvedReferral = await resolveReferralToken(referralToken);
                if (!resolvedReferral) return res.status(403).json({ message: 'Invalid referral link. Please reopen the store link.' });
                if (storeSlug && resolvedReferral.store.storeSlug !== storeSlug && !(resolvedReferral.store.previousSlugs || []).includes(storeSlug)) {
                    return res.status(403).json({ message: 'Referral link does not match this store.' });
                }
                trustedStoreSlug = resolvedReferral.store.storeSlug;
                trustedClientType = resolvedReferral.link.clientType;
                trustedReferralLinkId = resolvedReferral.link._id;
                trustedReferralUserId = resolvedReferral.link.userId;
            } else {
                // No opaque referral context: never allow the browser to select a
                // privileged category. Treat the visit as a customer and still verify
                // the submitted amount against the customer's configured price.
                trustedClientType = 'Customers';
                const customerStore = await StoreSettings.findOne({ $or: [{ storeSlug }, { previousSlugs: storeSlug }] }).lean();
                if (!customerStore) return res.status(404).json({ message: 'Store not found' });
                trustedReferralUserId = customerStore.userId;
            }
        }

        if (!gatewayName || !phoneNumber || !amount || !resolvedPaymentNetwork || !resolvedOrderProvider) {
            return res.status(400).json({ message: 'Missing required fields' });
        }

        console.log('[PaymentRoute] Initiating payment', {
            gatewayName,
            paymentPhoneNumber: phoneNumber,
            paymentNetwork: resolvedPaymentNetwork,
            orderProvider: resolvedOrderProvider,
            beneficiary: resolvedBeneficiary,
            amount,
            storeSlug: storeSlug || null,
            clientType: clientType || null
        });

        const userId = trustedReferralUserId || await resolvePaymentUserId({
            userId: req.user?.id || req.body.userId || null,
            storeSlug: trustedStoreSlug,
            metadata: { storeSlug: trustedStoreSlug }
        });
        const resolvedPackageName = bundle_size || packageName || '';
        if (trustedStoreSlug && trustedReferralUserId) {
            const priceCheck = await validateReferralPrice({
                userId: trustedReferralUserId,
                clientType: trustedClientType,
                provider: resolvedOrderProvider,
                packageName: resolvedPackageName,
                amount
            });
            if (!priceCheck.ok) {
                return res.status(400).json({ message: priceCheck.reason, expectedAmount: priceCheck.expectedAmount || null });
            }
        }
        let trustedOrderApiConfig = null;
        if (req.body.orderApiConfigToken) {
            const routeProof = verifyDataMartRouteToken(
                req.body.orderApiConfigToken,
                resolvedBeneficiary
            );
            if (!routeProof) {
                return res.status(400).json({
                    success: false,
                    code: 'MTN_VERIFICATION_EXPIRED',
                    message: 'The number verification has expired. Please check the number again.'
                });
            }

            if (!/^MTN$/i.test(String(resolvedOrderProvider || '').trim())) {
                return res.status(400).json({
                    success: false,
                    message: 'MTN fallback routing is only enabled for standard MTN orders.'
                });
            }

            const mtnProvider = await Provider.findOne({ name: new RegExp('^MTN$', 'i') });
            const fallbackConfig = routeProof.routeProvider === 'XpresPortal'
                ? getXpresPortalMTNFallbackConfig(mtnProvider, routeProof.configName)
                : routeProof.routeProvider === 'DataHub'
                    ? getDataHubMTNFallbackConfig(mtnProvider, routeProof.configName)
                    : getDataMartFallbackConfig(mtnProvider, routeProof.configName);
            if (!fallbackConfig) {
                const routeCode = routeProof.routeProvider === 'XpresPortal'
                    ? 'XPRESSPORTAL_CONFIG_CHANGED'
                    : routeProof.routeProvider === 'DataHub'
                        ? 'DATAHUB_CONFIG_CHANGED'
                        : 'DATAMART_CONFIG_CHANGED';
                return res.status(409).json({
                    success: false,
                    code: routeCode,
                    message: 'The verified MTN fallback configuration is no longer enabled or has changed. Please check the number again.'
                });
            }
            trustedOrderApiConfig = fallbackConfig.name;
        }

        const result = await PaymentService.initiatePayment(gatewayName, {
            phoneNumber,
            amount,
            provider: resolvedPaymentNetwork,   // MoMo network for Moolre channel (MTN/Telecel/AirtelTigo)
            orderProvider: resolvedOrderProvider, // data bundle provider (Telecel/AT Ishare/etc.)
            paymentNetwork: resolvedPaymentNetwork,
            description,
            packageName: resolvedPackageName,
            bundle_size: resolvedPackageName,
            userId,
            storeSlug: trustedStoreSlug,
            clientType: trustedClientType,
            guestSessionId: guestSessionId || null,
            beneficiary: resolvedBeneficiary,
            isUnverified: Boolean(req.body.isUnverified),
            orderApiConfig: trustedOrderApiConfig,
            metadata: {
                userId,
                packageName: resolvedPackageName,
                bundle_size: resolvedPackageName,
                storeSlug: trustedStoreSlug,
                clientType: trustedClientType,
                referralLinkId: trustedReferralLinkId,
                guestSessionId: guestSessionId || null,
                paymentNetwork: resolvedPaymentNetwork,
                orderProvider: resolvedOrderProvider,
                beneficiary: resolvedBeneficiary,
                isUnverified: Boolean(req.body.isUnverified),
                orderApiConfig: trustedOrderApiConfig,
                extra: req.body.extra || {},  // AFA registration details
            }
        });

        console.log('[PaymentRoute] Payment initiation result', {
            success: Boolean(result?.success),
            transactionId: result?.transactionId || null,
            requiresOtp: Boolean(result?.requiresOtp),
            message: result?.message || null
        });

        // Create visible Pending (or definitively Failed) Order/Transaction rows
        // for every saved payment attempt. This never submits an order to a provider.
        if (result?.transactionId) {
            const paymentAttempt = await PaymentTransaction.findOne({
                transactionId: result.transactionId
            });
            if (paymentAttempt) {
                await ensurePaymentAttemptRecords(paymentAttempt);
            }
        }

        res.json(result);
    } catch (err) {
        console.error('[PaymentRoute] Payment initiation failed', err.message);
        res.status(500).json({ message: err.message });
    }
});
// Shared MTN fallback selection for the Django endpoints.
// The same order is used by the new-site flow: Mamsco is checked separately,
// followed by DataMart, XpresPortal, and finally DataHub. A provider-service
// failure is never converted into a number-rejection result.
async function resolveDjangoMTNFallback(phoneNumber, isPortedNumber, mtnProvider) {
    const dataMart = await checkDataMartMTN(phoneNumber);
    console.log('[MTN FALLBACK DIAGNOSTIC] DataMart result:', {
        ok: dataMart?.ok,
        status: dataMart?.status || null,
        servable: dataMart?.servable,
        code: dataMart?.body?.code || dataMart?.code || null,
        message: dataMart?.body?.message || dataMart?.message || null,
        configured: !!dataMart?.config
    });
    if (dataMart.ok && dataMart.servable === true) {
        return {
            ok: true,
            servable: true,
            provider: 'DataMart',
            config: dataMart.config,
            message: dataMart.message || 'DataMart can serve this number.',
            recommendation: dataMart.recommendation || null,
            details: { dataMart: { servable: true, recommendation: dataMart.recommendation || null, cached: dataMart.cached === true } }
        };
    }

    const dataMartTemporaryFailure = !dataMart.ok &&
        (Number(dataMart.status) >= 500 || Number(dataMart.status) === 429);
    const dataMartDefinitiveNegative = dataMart.ok && dataMart.servable === false;
    if (!dataMartTemporaryFailure && !dataMartDefinitiveNegative) {
        return {
            ok: false,
            status: dataMart.status || 503,
            code: dataMart.body?.code || 'DATAMART_VERIFY_FAILED',
            message: dataMart.body?.message || 'DataMart verification could not be completed. Please try again.',
            details: { dataMart: dataMart.body || null }
        };
    }

    let xpresState = { configured: false, ok: false, servable: false, temporary: false };
    const xpresConfig = getXpresPortalMTNFallbackConfig(mtnProvider);
    console.log('[MTN FALLBACK DIAGNOSTIC] XpresPortal config:', {
        configured: !!xpresConfig,
        name: xpresConfig?.name || null
    });
    if (xpresConfig) {
        xpresState.configured = true;
        const xpresApiKey = String(xpresConfig.authHeaderValue || xpresConfig.apiKey || '').trim();
        const offerSlug = String(xpresConfig.networkKey || '').trim();
        const xpresBaseUrl = UniversalAPIHandler.cleanBaseUrl(String(xpresConfig.baseUrl || ''));
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 4000);
        let xpresResponse = null;
        let xpresBody = null;
        try {
            xpresResponse = await fetch(`${xpresBaseUrl}/beneficiary-check`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'x-api-key': xpresApiKey
                },
                body: JSON.stringify({ phones: [phoneNumber], offerSlug }),
                signal: controller.signal
            });
            const responseText = await xpresResponse.text();
            console.log('[XpresPortal Diagnostic] HTTP response:', {
                status: xpresResponse.status,
                ok: xpresResponse.ok,
                contentType: xpresResponse.headers.get('content-type'),
                responseLength: responseText.length
            });

            xpresBody = JSON.parse(responseText);

            const xpresResults = xpresBody?.data?.results;

            console.log('[XpresPortal Diagnostic] Parsed response:', {
                topLevelKeys: Object.keys(xpresBody || {}),
                success: xpresBody?.success,
                dataKeys: Object.keys(xpresBody?.data || {}),
                resultsIsArray: Array.isArray(xpresResults),
                resultsCount: Array.isArray(xpresResults) ? xpresResults.length : 0,
                firstResultKeys: xpresResults?.[0]
                    ? Object.keys(xpresResults[0])
                    : [],
                eligibleType: typeof xpresResults?.[0]?.eligible,
                eligible: typeof xpresResults?.[0]?.eligible === 'boolean'
                    ? xpresResults[0].eligible
                    : null,
                returnedPhoneSuffix: String(xpresResults?.[0]?.phone || '').slice(-4)
            });

            
            try {
                xpresBody = JSON.parse(responseText);
            } catch (_) {
                xpresState = {
                    ...xpresState,
                    temporary: true,
                    code: 'XPRESSPORTAL_INVALID_RESPONSE'
                };
            }
        } catch (error) {
            console.error('[XpresPortal Diagnostic] Request error:', {
                name: error?.name,
                message: error?.message,
                code: error?.code || null
            });
            xpresState = {
                ...xpresState,
                temporary: true,
                code: error?.name === 'AbortError' ? 'XPRESSPORTAL_TIMEOUT' : 'XPRESSPORTAL_UNAVAILABLE'
            };
        } finally {
            clearTimeout(timeoutId);
        }

        if (xpresResponse && xpresBody) {
            if (xpresResponse.ok && xpresBody?.success === true) {
                const results = xpresBody?.data?.results;
                const match = Array.isArray(results) ? results.find(item =>
                    normalizeGhanaLocalPhone(item?.phone) === phoneNumber
                ) : null;
                if (!match || typeof match.eligible !== 'boolean') {
                    xpresState = { ...xpresState, temporary: true, code: 'XPRESSPORTAL_RESULT_MISSING' };
                } else {
                    xpresState = {
                        ...xpresState,
                        ok: true,
                        servable: match.eligible === true,
                        config: xpresConfig,
                        code: match.code || null,
                        message: match.reason || null
                    };
                    if (xpresState.servable) {
                        return {
                            ok: true,
                            servable: true,
                            provider: 'XpresPortal',
                            config: xpresConfig,
                            message: match.reason || 'XpresPortal verified this number.',
                            recommendation: match.code || null,
                            details: { xpresPortal: { eligible: true, code: match.code || null } }
                        };
                    }
                }
            } else if (xpresResponse.status === 401 || xpresResponse.status === 403 ||
                (xpresResponse.status >= 400 && xpresResponse.status < 500 && xpresResponse.status !== 429)) {
                return {
                    ok: false,
                    status: 503,
                    code: xpresBody?.error?.code || xpresBody?.code || 'XPRESSPORTAL_VERIFY_FAILED',
                    message: 'XpresPortal could not complete the MTN check. Please wait and try again.',
                    details: { xpresPortal: { httpStatus: xpresResponse.status } }
                };
            } else {
                xpresState = {
                    ...xpresState,
                    temporary: true,
                    code: xpresBody?.error?.code || xpresBody?.code || 'XPRESSPORTAL_UNAVAILABLE'
                };
            }
        }
    }

    console.log('[XpresPortal Diagnostic] Final verification state:', {
        configured: xpresState.configured,
        ok: xpresState.ok,
        servable: xpresState.servable,
        temporary: xpresState.temporary,
        code: xpresState.code || null,
        message: xpresState.message || null
    });
    // DataHub is the fourth provider. It follows a definite XpresPortal
    // rejection or a temporary XpresPortal failure, just as in the new-site flow.
    const dataHubConfig = getDataHubMTNFallbackConfig(mtnProvider);
    console.log('[MTN FALLBACK DIAGNOSTIC] DataHub config:', {
        configured: !!dataHubConfig,
        name: dataHubConfig?.name || null,
        networkKey: dataHubConfig?.networkKey || null,
        baseUrl: dataHubConfig?.baseUrl || null,
        enabled: dataHubConfig?.enabled ?? null,
        forUnverifiedNumbers: dataHubConfig?.forUnverifiedNumbers ?? null
    });
    if (dataHubConfig) {
        const dataHub = await checkDataHubMTN(phoneNumber, isPortedNumber, dataHubConfig);
        if (dataHub.ok && dataHub.servable === true) {
            return {
                ok: true,
                servable: true,
                provider: 'DataHub',
                config: dataHubConfig,
                message: dataHub.message || 'DataHub verified this number.',
                recommendation: null,
                details: { dataHub: { verified: true, networkKey: dataHubConfig.networkKey || 'YELLO' } }
            };
        }
        if (dataHub.ok && dataHub.servable === false) {
            // DataHub gave a definitive rejection — trust it regardless of whether
            // DataMart or XpresPortal had a temporary failure. DataHub is the final
            // arbiter; a timeout upstream does not make its negative result unreliable.
            return {
                ok: true,
                servable: false,
                provider: 'DataHub',
                config: dataHubConfig,
                code: dataHub.body?.code || 'DATAHUB_NOT_ELIGIBLE',
                message: dataHub.message || 'This MTN number is not eligible on DataHub.',
                details: {
                    dataHub: { verified: false },
                    dataMart: { temporary: dataMartTemporaryFailure },
                    xpresPortal: { temporary: xpresState.temporary }
                }
            };
        }
        return {
            ok: false,
            status: 503,
            code: dataHub.code || 'DATAHUB_VERIFY_FAILED',
            message: 'The final MTN backup verification service could not complete the check. Please wait and try again.',
            details: { dataHub: { httpStatus: dataHub.status || 503 } }
        };
    }

    // If XpresPortal gave a definite negative and DataHub is not configured,
    // retain that definitive rejection. A vendor outage remains a retryable error.
    if (xpresState.ok && xpresState.servable === false) {
        // XpresPortal gave a definitive rejection — trust it even if DataMart
        // timed out. DataHub is not configured so XpresPortal is the final word.
        return {
            ok: true,
            servable: false,
            provider: 'XpresPortal',
            config: xpresConfig,
            code: xpresState.code || 'XPRESSPORTAL_NOT_ELIGIBLE',
            message: xpresState.message || 'This MTN number is not eligible for data right now.',
            details: {
                xpresPortal: { eligible: false, code: xpresState.code || null },
                dataMart: { temporary: dataMartTemporaryFailure }
            }
        };
    }

    return {
        ok: false,
        status: 503,
        code: xpresState.code || 'MTN_FALLBACKS_UNAVAILABLE',
        message: 'The MTN backup verification services are temporarily unavailable. Please wait and try again.',
        details: { xpresPortal: { configured: xpresState.configured, temporary: xpresState.temporary } }
    };
}

// Verify a beneficiary for the Django site using the same four-provider flow
// as the new site: Mamsco -> DataMart -> XpresPortal -> DataHub.
// Keep the existing response fields and signed orderApiConfigToken contract so
// Django can forward the selected fallback route to the order proxy.
app.post('/api/payment/verify-beneficiary', async (req, res) => {
    try {
        const { phone, is_ported_number, isPortedNumber } = req.body;
        const rawPorted = is_ported_number !== undefined ? is_ported_number
            : (isPortedNumber !== undefined ? isPortedNumber : true);
        const resolvedIsPorted = rawPorted === true || String(rawPorted).toLowerCase() === 'true';

        const phoneNumber = normalizeGhanaLocalPhone(phone);
        if (!/^\d{10}$/.test(phoneNumber)) {
            return res.status(400).json({ success: false, verified: false, code: 'INVALID_PHONE_NUMBER', message: 'A valid Ghana phone number is required.' });
        }

        const mamsco = await checkMamscoMTN(phoneNumber);
        if (!mamsco.ok) {
            console.warn('[VerifyBeneficiary] Mamsco check unavailable/invalid', {
                phoneSuffix: phoneNumber.slice(-4),
                code: mamsco.code
            });
            // MAMSCO_INVALID_RESPONSE means Mamsco returned unexpected data —
            // fall through to the fallback chain instead of hard-stopping.
            // Only hard-stop on genuine network/service unavailability.
            if (mamsco.code !== 'MAMSCO_INVALID_RESPONSE') {
                return res.status(mamsco.status).json({
                    success: false,
                    verified: false,
                    code: mamsco.code,
                    message: mamsco.message
                });
            }
            // Fall through to fallback chain with empty mamscoFlags
        }

        const mamscoFlags = {
            valid: mamsco.verification?.valid ?? null,
            known: mamsco.verification?.known ?? null
        };
        console.log('[VerifyBeneficiary] Mamsco result', {
            phoneSuffix: phoneNumber.slice(-4),
            ...mamscoFlags,
            verified: mamsco.verified ?? false
        });

        if (mamsco.ok && mamsco.verified) {
            console.log('[VerifyBeneficiary] Accepted through Mamsco', { phoneSuffix: phoneNumber.slice(-4) });
            // Auto-capture verified number
            captureNumberRecord({
                phoneNumber, status: 'verified', network: 'MTN',
                verifiedBy: 'Mamsco', source: 'auto_verify'
            }).catch(() => {});
            return res.json({
                ...mamsco.data,
                success: true,
                verified: true,
                servable: true,
                verifiedBy: 'Mamsco',
                routeProvider: 'Mamsco',
                mamsco: mamscoFlags
            });
        }

        const mtnProvider = await Provider.findOne({ name: new RegExp('^MTN$', 'i') });
        if (!mtnProvider) {
            return res.status(503).json({
                success: false,
                verified: false,
                code: 'MTN_PROVIDER_NOT_CONFIGURED',
                message: 'MTN provider configuration is unavailable. Please try again.',
                mamsco: mamscoFlags
            });
        }

        const fallback = await resolveDjangoMTNFallback(phoneNumber, resolvedIsPorted, mtnProvider);
        if (!fallback.ok) {
            console.warn('[VerifyBeneficiary] MTN fallback verification failed', {
                phoneSuffix: phoneNumber.slice(-4),
                mamsco: mamscoFlags,
                code: fallback.code
            });
            return res.status(fallback.status || 503).json({
                success: false,
                verified: false,
                code: fallback.code,
                message: fallback.message,
                mamsco: mamscoFlags,
                ...(fallback.details || {})
            });
        }

        if (!fallback.servable) {
            console.log('[VerifyBeneficiary] Rejected by final available MTN fallback', {
                phoneSuffix: phoneNumber.slice(-4),
                verifiedBy: fallback.provider
            });
            // Auto-capture unverified number
            captureNumberRecord({
                phoneNumber, status: 'unverified', network: 'MTN',
                rejectedBy: fallback.provider,
                rejectionCode: fallback.code || null,
                source: 'auto_verify'
            }).catch(() => {});
            return res.status(422).json({
                success: false,
                verified: false,
                servable: false,
                verifiedBy: fallback.provider,
                routeProvider: fallback.provider,
                code: fallback.code || `${String(fallback.provider || 'MTN').toUpperCase()}_NOT_SERVABLE`,
                message: fallback.message || 'This MTN number could not be verified.',
                mamsco: mamscoFlags,
                ...(fallback.details || {})
            });
        }

        const routeToken = createDataMartRouteToken(phoneNumber, fallback.config.name, fallback.provider);
        console.log('[VerifyBeneficiary] Accepted through MTN fallback', {
            phoneSuffix: phoneNumber.slice(-4),
            verifiedBy: fallback.provider,
            configName: fallback.config.name
        });
        // Auto-capture verified number
        captureNumberRecord({
            phoneNumber, status: 'verified', network: 'MTN',
            verifiedBy: fallback.provider, source: 'auto_verify'
        }).catch(() => {});
        return res.json({
            success: true,
            verified: true,
            servable: true,
            verifiedBy: fallback.provider,
            routeProvider: fallback.provider,
            phoneNumber,
            orderApiConfig: fallback.config.name,
            orderApiConfigToken: routeToken,
            network: 'MTN',
            recommendation: fallback.recommendation || null,
            message: fallback.message,
            mamsco: mamscoFlags,
            ...(fallback.details || {})
        });
    } catch (err) {
        console.error('[VerifyBeneficiary] Verification request failed:', {
            message: err?.message || 'Unknown error'
        });
        return res.status(500).json({
            success: false,
            verified: false,
            code: 'VERIFICATION_SERVICE_ERROR',
            message: 'Verification service unavailable. Please try again.'
        });
    }
});

// ── Django MTN Order Proxy ─────────────────────────────────────────────────────
// PythonAnywhere calls this endpoint to place standard MTN orders. It honours
// a recent signed fallback route returned by Verify Beneficiary. If Django does
// not forward that token, the proxy independently repeats the complete check.
// POST /api/proxy/datahub-order
// Body: { phone, volume, reference?, orderApiConfigToken? }

app.post('/api/proxy/datahub-order', async (req, res) => {
    try {
        const { phone, volume } = req.body;
        const phoneNumber = normalizeGhanaLocalPhone(phone);

        if (!phone || !volume) {
            return res.status(400).json({
                success: false,
                message: 'phone and volume are required',
                orderSubmitted: false
            });
        }

        if (!/^\d{10}$/.test(phoneNumber)) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_PHONE_NUMBER',
                message: 'A valid Ghana phone number is required.',
                orderSubmitted: false
            });
        }

        const capacityGB =
            parseFloat(String(volume).match(/^(\d+(?:\.\d+)?)/)?.[1]) / 1000;

        if (!Number.isFinite(capacityGB) || capacityGB <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid MTN volume',
                orderSubmitted: false
            });
        }

        const mtnProvider = await Provider.findOne({
            name: new RegExp('^MTN$', 'i')
        });

        if (!mtnProvider) {
            return res.status(503).json({
                success: false,
                code: 'MTN_PROVIDER_NOT_CONFIGURED',
                message: 'MTN provider configuration is unavailable.',
                orderSubmitted: false
            });
        }

        let selectedProvider;
        let selectedConfigName;
        let routeReason;
        let mamscoFlags = null;

        const suppliedRouteToken =
            req.body.orderApiConfigToken || req.body.datamartRouteToken;

        if (suppliedRouteToken) {
            const routeProof = verifyDataMartRouteToken(
                suppliedRouteToken,
                phoneNumber
            );

            if (!routeProof) {
                return res.status(400).json({
                    success: false,
                    code: 'MTN_VERIFICATION_EXPIRED',
                    message: 'The MTN number verification has expired. Please check the number again.',
                    orderSubmitted: false
                });
            }

            const configByRoute =
                routeProof.routeProvider === 'XpresPortal'
                    ? getXpresPortalMTNFallbackConfig(
                        mtnProvider,
                        routeProof.configName
                    )
                    : routeProof.routeProvider === 'DataHub'
                        ? getDataHubMTNFallbackConfig(
                            mtnProvider,
                            routeProof.configName
                        )
                        : routeProof.routeProvider === 'DataMart'
                            ? getDataMartFallbackConfig(
                                mtnProvider,
                                routeProof.configName
                            )
                            : null;

            if (!configByRoute) {
                const configCode =
                    routeProof.routeProvider === 'XpresPortal'
                        ? 'XPRESSPORTAL_CONFIG_CHANGED'
                        : routeProof.routeProvider === 'DataHub'
                            ? 'DATAHUB_CONFIG_CHANGED'
                            : 'DATAMART_CONFIG_CHANGED';

                return res.status(409).json({
                    success: false,
                    code: configCode,
                    message: 'The verified MTN fallback configuration is no longer enabled or has changed. Please check the number again.',
                    orderSubmitted: false
                });
            }

            selectedProvider = routeProof.routeProvider;
            selectedConfigName = configByRoute.name;
            routeReason =
                `signed ${routeProof.routeProvider} verification from Verify Beneficiary`;

        } else {
            // No fallback token: only Mamsco verification is allowed here.
            const mamsco = await checkMamscoMTN(phoneNumber);

            if (!mamsco.ok) {
                return res.status(mamsco.status || 503).json({
                    success: false,
                    code: mamsco.code,
                    message: mamsco.message,
                    orderSubmitted: false
                });
            }

            mamscoFlags = {
                valid: mamsco.verification.valid,
                known: mamsco.verification.known
            };

            if (!mamsco.verified) {
                return res.status(428).json({
                    success: false,
                    code: 'MTN_VERIFICATION_TOKEN_REQUIRED',
                    message: 'This number was not verified by the primary MTN provider. Please verify it again before placing the order.',
                    verified: false,
                    orderSubmitted: false,
                    mamsco: mamscoFlags
                });
            }

            const primaryConfig = getMTNPrimaryApiConfig(mtnProvider);

            if (!primaryConfig) {
                return res.status(503).json({
                    success: false,
                    code: 'MTN_PRIMARY_CONFIG_UNAVAILABLE',
                    message: 'The primary MTN provider is not configured. No order was submitted.',
                    orderSubmitted: false
                });
            }

            selectedProvider = 'Mamsco';
            selectedConfigName = primaryConfig.name || null;
            routeReason = 'Mamsco valid and known flags both true';
        }

        const orderData = {
            phoneNumber,
            capacity: capacityGB,
            packageName: `${capacityGB}GB`,
            network: 'MTN',
            provider: 'MTN',
            reference: req.body.reference || `DJANGO-${Date.now()}`,
            ...(selectedConfigName
                ? { orderApiConfig: selectedConfigName }
                : {})
        };

        console.log('[MTN Django Proxy] Route selected', {
            phoneSuffix: phoneNumber.slice(-4),
            selectedProvider,
            selectedConfigName: selectedConfigName || '(primary default)',
            routeReason,
            mamsco: mamscoFlags
        });

        const result = await UniversalAPIHandler.processOrder(
            'MTN',
            orderData
        );

        console.log('[MTN Django Proxy] UniversalAPIHandler result:', {
            success: result?.success,
            message: result?.message,
            apiReference: result?.apiReference || null,
            selectedProvider,
            selectedConfigName: selectedConfigName || null
        });

        return res.status(result?.success ? 200 : 502).json({
            success: result?.success === true,
            selectedProvider,
            selectedConfigName: selectedConfigName || null,
            routeReason,
            orderSubmitted: result?.success === true,
            ...result
        });

    } catch (err) {
        console.error('[MTN Django Proxy] Error:', {
            message: err?.message || 'Unknown error'
        });

        return res.status(500).json({
            success: false,
            code: 'MTN_ORDER_PROXY_ERROR',
            message: err.message || 'MTN order service unavailable',
            orderSubmitted: false
        });
    }
});


// ── AT Ishare Order Proxy ────────────────────────────────────────────────────
// PythonAnywhere/Django calls Vercel, which forwards the AT Ishare order
// through UniversalAPIHandler to SPFastIT.
// POST /api/proxy/at-ishare-order
// Body: { phone, volume, reference (optional) }
app.post('/api/proxy/at-ishare-order', async (req, res) => {
    try {
        const { phone, volume } = req.body;

        if (!phone || !volume) {
            return res.status(400).json({
                success: false,
                message: 'phone and volume are required'
            });
        }

        // Convert Django's volume format (e.g. 1000) to GB (1)
        const capacityGB = parseFloat(
            String(volume).match(/^(\d+(?:\.\d+)?)/)?.[1]
        ) / 1000;

        if (!Number.isFinite(capacityGB) || capacityGB <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid AT Ishare volume'
            });
        }

        const orderData = {
            phoneNumber: phone,
            capacity: capacityGB,
            packageName: `${capacityGB}GB`,
            network: 'AT Ishare',
            provider: 'AT Ishare',
            reference: req.body.reference || `DJANGO-AT-${Date.now()}`
        };

        const result = await UniversalAPIHandler.processOrder(
            'AT Ishare',
            orderData
        );

        console.log(
            '[AT Ishare Django Proxy] UniversalAPIHandler result:',
            result
        );

        return res.status(200).json({
            success: true,
            ...result
        });

    } catch (err) {
        console.error('[AT Ishare Django Proxy] Error:', err);

        return res.status(500).json({
            success: false,
            message: err.message || 'AT Ishare order service unavailable'
        });
    }
});

// ── Telecel Order Proxy ──────────────────────────────────────────────────────
// PythonAnywhere/Django calls Vercel, which forwards the Telecel order
// through UniversalAPIHandler to iGet.
// POST /api/proxy/telecel-order
// Body: { phone, volume, reference (optional) }
app.post('/api/proxy/telecel-order', async (req, res) => {
    try {
        const { phone, volume } = req.body;

        if (!phone || !volume) {
            return res.status(400).json({
                success: false,
                message: 'phone and volume are required'
            });
        }

        // Convert Django's volume format (e.g. 1000) to GB (1)
        const capacityGB = parseFloat(
            String(volume).match(/^(\d+(?:\.\d+)?)/)?.[1]
        ) / 1000;

        if (!Number.isFinite(capacityGB) || capacityGB <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid Telecel volume'
            });
        }

        const orderData = {
            phoneNumber: phone,
            capacity: capacityGB,
            packageName: `${capacityGB}GB`,
            network: 'Telecel',
            provider: 'Telecel',
            bundleType: 'Telecel-5959',
            reference: req.body.reference || `DJANGO-TC-${Date.now()}`
        };

        const result = await UniversalAPIHandler.processOrder(
            'Telecel',
            orderData
        );

        console.log(
            '[Telecel Django Proxy] UniversalAPIHandler result:',
            result
        );

        return res.status(200).json({
            success: true,
            ...result
        });

    } catch (err) {
        console.error('[Telecel Django Proxy] Error:', err);

        return res.status(500).json({
            success: false,
            message: err.message || 'Telecel order service unavailable'
        });
    }
});

// Re-calls the initiate endpoint (no otpcode) which makes Moolre fire a new SMS.
app.post('/api/payment/resend-otp', async (req, res) => {
    try {
        const { transactionId } = req.body;
        if (!transactionId) {
            return res.status(400).json({ success: false, message: 'transactionId is required' });
        }

        const transaction = await PaymentTransaction.findOne({ transactionId });
        if (!transaction) {
            return res.status(404).json({ success: false, message: 'Transaction not found' });
        }

        // Only allow resend while the transaction is still in-flight
        if (transaction.status === 'success' || transaction.status === 'failed') {
            return res.status(400).json({
                success: false,
                message: `Cannot resend OTP — transaction is already ${transaction.status}`
            });
        }

        const gateway = await PaymentGateway.findOne({
            name: transaction.paymentGateway,
            enabled: true
        });
        if (!gateway) {
            return res.status(404).json({ success: false, message: 'Payment gateway not found' });
        }

        // Re-initiate without otpcode — Moolre will send a fresh OTP SMS
        const result = await PaymentService.processMoolreCollection(
            gateway,
            {
                phoneNumber: transaction.phoneNumber,
                provider: transaction.provider,
                description: transaction.description,
            },
            transactionId,
            transaction.totalAmount
        );

        if (!result.success) {
            return res.status(400).json({ success: false, message: result.message || 'Resend failed' });
        }

        console.log('🔁 OTP resent for transaction:', transactionId);
        res.json({ success: true, message: 'A new OTP has been sent to your phone.' });

    } catch (err) {
        console.error('❌ Resend OTP error:', err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ── Internal: trigger Moolre USSD push (step 3) after OTP verification ──────
// Called by PaymentService.verifyOtp as a fire-and-forget self-call so the
// long-running Moolre request doesn't block the OTP verify response.
// Vercel runs this as a separate function invocation — no timeout from the OTP call.
app.post('/api/payment/trigger-ussd', async (req, res) => {
    const { transactionId, _internal } = req.body || {};
    if (!transactionId) return res.status(400).json({ error: 'transactionId required' });

    // Respond immediately — Moolre call happens after response is sent
    res.json({ ok: true });

    try {
        const transaction = await PaymentTransaction.findOne({ transactionId });
        if (!transaction) return;

        const gateway = await PaymentGateway.findOne({ name: transaction.paymentGateway, enabled: true });
        if (!gateway) return;

        const CHANNEL_MAP = { 'MTN': '13', 'MTN EXPRESS': '13', 'TELECEL': '6', 'AT': '7', 'AT ISHARE': '7', 'AT BIGTIME': '7', 'AIRTELTIGO': '7' };
        const channelCode   = CHANNEL_MAP[(transaction.provider || '').toUpperCase().trim()] || '13';
        const accountnumber = gateway.accountNumber || gateway.apiKey || '';
        const baseUrl       = (gateway.apiBaseUrl || 'https://api.moolre.com').replace(/\/+$/, '');

        const body = {
            type:          1,
            channel:       channelCode,
            currency:      'GHS',
            payer:         transaction.phoneNumber,
            amount:        parseFloat(transaction.totalAmount.toFixed(2)),
            externalref:   transactionId,
            reference:     transaction.description || `${transaction.provider} Bundle`,
            accountnumber: accountnumber,
        };

        const headers = PaymentService.getMoolreHeaders(gateway);
        const payResponse = await fetch(`${baseUrl}/open/transact/payment`, {
            method: 'POST', headers, body: JSON.stringify(body)
        });

        const payRaw  = await payResponse.text();
        let payData;
        try { payData = JSON.parse(payRaw); } catch { return; }

        if (payData.code === 'TP13' || String(payData.status ?? '') === '1') {
            const gatewayRef = payData.data?.transactionid || payData.data?.id || '';
            if (gatewayRef) {
                await PaymentTransaction.updateOne({ transactionId }, { $set: { gatewayTransactionId: gatewayRef } });
            }
        }
    } catch (err) {
        console.error('[trigger-ussd] Error:', err.message);
    }
});

// Verify OTP for Moolre payment (called when Moolre returns TP14 on initiation)
// Responds immediately then triggers the actual Moolre OTP verification + USSD push
// as a separate self-call to avoid Vercel's 10-second function timeout.
app.post('/api/payment/verify-otp', async (req, res) => {
    try {
        const { transactionId, otpCode } = req.body;
        if (!transactionId || !otpCode) {
            return res.status(400).json({ success: false, message: 'transactionId and otpCode are required' });
        }

        // Check transaction exists first (fast DB lookup)
        const transaction = await PaymentTransaction.findOne({ transactionId });
        if (!transaction) {
            return res.status(404).json({ success: false, message: 'Transaction not found' });
        }

        // Respond immediately — the actual Moolre calls happen in a separate invocation
        res.json({ success: true, transactionId, message: 'OTP received. A payment prompt will be sent to your phone.' });

        // Fire the actual OTP verification as a separate Vercel function invocation
        const backendUrl = process.env.BACKEND_URL || 'https://youngster-backend.onrender.com';
        fetch(`${backendUrl}/api/payment/process-otp-internal`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ transactionId, otpCode }),
        }).catch(() => {});

    } catch (err) {
        if (!res.headersSent) {
            res.status(400).json({ success: false, message: err.message });
        }
    }
});

// Internal: performs the actual Moolre OTP verification + USSD push
// Called as a fire-and-forget self-call from /api/payment/verify-otp
app.post('/api/payment/process-otp-internal', async (req, res) => {
    const { transactionId, otpCode } = req.body || {};
    if (!transactionId || !otpCode) {
        return res.json({ ok: false, error: 'missing params' });
    }

    try {
        // Run verifyOtp BEFORE responding — on Vercel, code after res.json() is killed.
        await PaymentService.verifyOtp(transactionId, String(otpCode).trim());
        res.json({ ok: true });
    } catch (err) {
        console.error('❌ Internal OTP processing error:', err.message);
        // An OTP/API error is not proof that payment failed. Keep the payment
        // processing and store the diagnostic so polling/reconciliation can retry.
        await PaymentTransaction.updateOne(
            { transactionId },
            {
                $set: {
                    errorMessage: err.message,
                    manualReconciliationRequired: true
                }
            }
        ).catch(() => {});
        res.json({ ok: false, error: err.message });
    }
});

// Check payment status
app.get('/api/payment/status/:transactionId', async (req, res) => {
    try {
        const txId = req.params.transactionId;
        console.log('\n' + '='.repeat(80));
        console.log('🔴 PAYMENT STATUS CHECK - ' + new Date().toISOString());
        console.log('TransactionId:', txId);

        const result = await PaymentService.checkPaymentStatus(txId);

        // If the status check itself is inconclusive (network/API error or no
        // trustworthy gateway result), preserve this order for manual review.
        // A later success must not silently route this order to a provider.
        const liveTx = await PaymentTransaction.findOne({ transactionId: txId });
        const definitiveStatuses = ['success', 'failed', 'cancelled'];
        const statusCheckInconclusive = Boolean(
            liveTx &&
            !definitiveStatuses.includes(String(liveTx.status || '').toLowerCase()) &&
            (result?.success === false || result?.status === 'unknown' || result?.status === 'inconclusive')
        );
        if (statusCheckInconclusive && !liveTx.manualReconciliationRequired) {
            liveTx.manualReconciliationRequired = true;
            liveTx.errorMessage = result?.message || result?.error || liveTx.errorMessage;
            await liveTx.save();
        }

        // Synchronize all outcomes through one idempotent record-creation path.
        // Pending/inconclusive outcomes create/update Pending records only;
        // success uses createPaidOrderRecords; definitive failures become Failed.
        if (liveTx) {
            await ensurePaymentAttemptRecords(liveTx);
        }

        console.log('📍 Result from checkPaymentStatus:', JSON.stringify(result, null, 2));
        console.log('='.repeat(80) + '\n');

        res.json(result);
    } catch (err) {
        console.error('❌ Status endpoint error:', err.message);
        res.status(500).json({ message: err.message });
    }
});

// Shared webhook handler logic for both GET and POST
const handleWebhookCallback = async (req, res) => {
    try {
        // Log incoming webhook
        const method = req.method;
        console.log('\n' + '='.repeat(80));
        console.log(`🔔 WEBHOOK RECEIVED [${method}] - ` + new Date().toISOString());
        console.log('Gateway:', req.params.gatewayName);
        console.log('Query params:', JSON.stringify(req.query, null, 2));
        console.log('Body:', JSON.stringify(req.body, null, 2));
        console.log('Headers:', JSON.stringify(req.headers, null, 2));
        console.log('='.repeat(80) + '\n');

        // Extract callback data from request (supports both GET and POST)
        const callbackData = {
            transaction_id: req.query.transaction_id || req.body.transaction_id || req.query.externalref || req.body.externalref,
            externalref: req.query.externalref || req.body.externalref || req.query.transaction_id || req.body.transaction_id,
            transactionid: req.query.transactionid || req.body.transactionid || req.query.korba_trans_id || req.body.korba_trans_id,
            txstatus: req.query.txstatus || req.body.txstatus,
            status: req.query.status || req.body.status,
            message: req.query.message || req.body.message,
            korba_trans_id: req.query.korba_trans_id || req.body.korba_trans_id
        };

        console.log('Extracted callback data:', JSON.stringify(callbackData, null, 2));

        // Update payment transaction status
        const paymentResult = await PaymentService.handlePaymentCallback(callbackData);

        // Helper to get the best package name from a PaymentTransaction record
        const resolvePackageName = (pt) =>
            pt.packageName ||
            pt.metadata?.packageName ||
            pt.metadata?.bundle_size ||
            pt.bundle_size || '';
        const isSuccess = ['SUCCESS', 'Success', 'success'].includes(callbackData.status) || Number(callbackData.txstatus) === 1;
        const isFailed = ['FAILED', 'Failed', 'failed', 'FAILURE', 'failure'].includes(callbackData.status) || Number(callbackData.txstatus) === 2;

        if (paymentResult.success || isFailed) {
            try {
                const paymentRef = callbackData.externalref
                    || callbackData.transaction_id
                    || callbackData.transactionid;

                const paymentTransaction = paymentRef
                    ? await PaymentTransaction.findOne({ transactionId: paymentRef })
                    : null;

                if (paymentTransaction) {
                    // Webhook, status polling and cron all use the same idempotent
                    // record synchronization. Never create/submit an order directly here.
                    await ensurePaymentAttemptRecords(paymentTransaction);
                } else {
                    console.warn('[Webhook] No local payment attempt found for callback', {
                        paymentRef,
                        gateway: req.params.gatewayName
                    });
                }
            } catch (orderErr) {
                console.error('[Webhook] Failed to synchronize payment records:', orderErr);
                // Keep webhook acknowledgement resilient; cron/manual reconciliation retries.
            }
        }

        // Respond with OK for gateway
        res.json({ success: true, message: 'Callback received' });
    } catch (err) {
        console.error('Webhook error:', err);
        res.status(500).json({ message: err.message });
    }
};

app.get('/api/webhook/payment/:gatewayName', handleWebhookCallback);
app.post('/api/webhook/payment/:gatewayName', handleWebhookCallback);

// Get payment logs for a gateway

// Get payment logs for a gateway
app.get('/api/admin/payment-logs/:gatewayName', auth, admin, async (req, res) => {
    try {
        const logs = await PaymentTransaction.find({ paymentGateway: req.params.gatewayName })
            .sort({ initiatedAt: -1 })
            .limit(50);

        res.json(logs);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get all payment transactions for a user
app.get('/api/user/payment-history', auth, async (req, res) => {
    try {
        const transactions = await PaymentTransaction.find({ userId: req.user.id })
            .sort({ initiatedAt: -1 })
            .limit(20);

        res.json(transactions);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get user's orders
app.get('/api/user/orders', auth, async (req, res) => {
    try {
        const allStoreSettings = await StoreSettings.find({ userId: req.user.id }).lean();
        const storeSlugs = allStoreSettings.map(s => s.storeSlug).filter(Boolean);
        const query = storeSlugs.length
            ? { $or: [{ userId: req.user.id }, { storeSlug: { $in: storeSlugs } }] }
            : { userId: req.user.id };

        const orders = await Order.find(query).sort({ created: -1 }).lean();
        const { current, historical } = await splitOrdersAtReconciliationCutoff(orders);
        const visibleHistorical = historical.filter(order => !isPendingOrFailedStatus(order.status));
        const visibleOrders = [...current, ...visibleHistorical]
            .sort((a, b) => new Date(b.created || 0).getTime() - new Date(a.created || 0).getTime());
        res.json(visibleOrders);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get user's transactions
app.get('/api/user/transactions', auth, async (req, res) => {
    try {
        const allStoreSettings = await StoreSettings.find({ userId: req.user.id }).lean();
        const storeSlugs = allStoreSettings.map(s => s.storeSlug).filter(Boolean);
        const query = storeSlugs.length
            ? { $or: [{ userId: req.user.id }, { storeSlug: { $in: storeSlugs } }] }
            : { userId: req.user.id };

        const allTransactions = await Transaction.find(query)
            .sort({ created: -1 })
            .limit(200)
            .lean();
        const { current, historical } = await splitTransactionsAtReconciliationCutoff(allTransactions);
        const visibleHistorical = historical.filter(txn => !isPendingOrFailedStatus(txn.status));
        const visibleTransactions = [...current, ...visibleHistorical]
            .sort((a, b) => new Date(b.created || 0).getTime() - new Date(a.created || 0).getTime());

        res.json(await enrichTransactionDescriptions(visibleTransactions.slice(0, 50)));
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get single order details
app.get('/api/user/orders/:orderId', auth, async (req, res) => {
    try {
        const order = await Order.findById(req.params.orderId);
        if (!order) return res.status(404).json({ message: 'Order not found' });

        // Verify ownership
        if (order.userId.toString() !== req.user.id) {
            return res.status(403).json({ message: 'Unauthorized' });
        }

        res.json(order);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get single transaction details
app.get('/api/user/transactions/:transactionId', auth, async (req, res) => {
    try {
        const transaction = await Transaction.findById(req.params.transactionId);
        if (!transaction) return res.status(404).json({ message: 'Transaction not found' });

        // Verify ownership
        if (transaction.userId.toString() !== req.user.id) {
            return res.status(403).json({ message: 'Unauthorized' });
        }

        res.json(transaction);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

async function handleXpresPortalWebhook(req, res) {
    try {
        const body = { ...(req.query || {}), ...(req.body || {}) };
        console.log('XPRES WEBHOOK:', body);

        const data = body.data || {};
        const orderPayload = body.order || data.order || {};

        const reference = firstDefined(
            body.reference,
            body.ref,
            body.identifier,
            data.reference,
            data.ref,
            data.identifier,
            orderPayload.reference,
            orderPayload.ref,
            orderPayload.identifier
        );
        const orderId = firstDefined(
            body.orderId,
            body.order_id,
            body.id,
            data.orderId,
            data.order_id,
            data.id,
            orderPayload.orderId,
            orderPayload.order_id,
            orderPayload.id
        );
        const rawStatus = firstDefined(
            body.status,
            body.orderStatus,
            body.order_status,
            data.status,
            data.orderStatus,
            data.order_status,
            orderPayload.status
        );
        const normalizedStatus = normalizeProviderOrderStatus(rawStatus);

        const lookup = [];
        if (reference) {
            lookup.push({ providerReference: reference });
            if (mongoose.Types.ObjectId.isValid(reference)) {
                lookup.push({ _id: reference });
            }
        }
        if (orderId) {
            lookup.push({ providerOrderId: orderId });
            if (mongoose.Types.ObjectId.isValid(orderId)) {
                lookup.push({ _id: orderId });
            }
        }

        if (lookup.length === 0) {
            console.warn('XPRES WEBHOOK missing order identifiers:', body);
            return res.status(200).json({
                received: true,
                matched: false,
                message: 'No reference or order id supplied'
            });
        }

        if (!normalizedStatus) {
            console.warn('XPRES WEBHOOK unknown status:', rawStatus);
            return res.status(200).json({
                received: true,
                matched: false,
                message: `Unknown status: ${rawStatus || 'not supplied'}`
            });
        }

        const order = await Order.findOneAndUpdate(
            {
                $or: lookup
            },
            {
                status: normalizedStatus,
                providerReference: reference || undefined,
                providerOrderId: orderId || undefined,
                completed: normalizedStatus === 'Completed' ? new Date() : undefined,
                lastStatusUpdate: new Date()
            },
            { new: true }
        );

        if (order) {
            await ProviderAPILog.findOneAndUpdate(
                { orderId: order._id },
                {
                    status: normalizedStatus === 'Completed' ? 'success' : normalizedStatus === 'Failed' ? 'failed' : 'processing',
                    responseData: body,
                    apiReference: reference || order.providerReference,
                    responseTime: new Date()
                },
                { sort: { requestTime: -1 } }
            );
        }

        console.log('Updated XpresPortal order:', {
            orderId: order?._id,
            reference,
            providerOrderId: orderId,
            status: normalizedStatus
        });

        res.status(200).json({
            received: true,
            matched: Boolean(order),
            orderId: order?._id || null,
            status: normalizedStatus
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({
            error: err.message
        });
    }
}

app.post('/api/webhooks/xpresportal', handleXpresPortalWebhook);
app.get('/api/webhooks/xpresportal', handleXpresPortalWebhook);

// ==================== PAYMENT RECONCILIATION ====================
// One idempotent reconciliation path for successful, failed, and inconclusive
// attempts. Pending/processing attempts older than 10 minutes are flagged for
// manual fulfilment so a late status response cannot trigger duplicate routing.
const PAYMENT_RECONCILIATION_GRACE_MS = 10 * 60 * 1000;

// Clean-start boundary for the new payment reconciliation workflow.
// Ghana uses UTC+00:00, so midnight on 17 October 2026 is represented by Z.
const DEFAULT_PAYMENT_RECONCILIATION_START_AT = '2026-10-17T00:00:00.000Z';

function getPaymentReconciliationCutoff() {
    const configured = process.env.PAYMENT_RECONCILIATION_START_AT || DEFAULT_PAYMENT_RECONCILIATION_START_AT;
    const parsed = new Date(configured);
    return Number.isNaN(parsed.getTime())
        ? new Date(DEFAULT_PAYMENT_RECONCILIATION_START_AT)
        : parsed;
}

function isPendingOrFailedStatus(status) {
    const normalized = String(status || '').trim().toLowerCase();
    return normalized === 'pending' || normalized === 'failed';
}

// Classify normal Transaction records using the original linked payment attempt
// time, not the time a reconciliation pass happened to create a placeholder.
async function splitTransactionsAtReconciliationCutoff(transactions) {
    const cutoff = getPaymentReconciliationCutoff();
    const orderIds = [...new Set(transactions.map(txn => txn.orderId).filter(Boolean).map(String))];
    const orders = orderIds.length
        ? await Order.find({ _id: { $in: orderIds } }, { _id: 1, transactionId: 1, created: 1 }).lean()
        : [];
    const orderById = new Map(orders.map(order => [String(order._id), order]));
    const paymentTransactionIds = [...new Set(orders.map(order => order.transactionId).filter(Boolean))];
    const paymentAttempts = paymentTransactionIds.length
        ? await PaymentTransaction.find({ transactionId: { $in: paymentTransactionIds } }, { transactionId: 1, initiatedAt: 1 }).lean()
        : [];
    const attemptById = new Map(paymentAttempts.map(attempt => [attempt.transactionId, attempt]));
    const current = [];
    const historical = [];

    for (const transaction of transactions) {
        const linkedOrder = transaction.orderId ? orderById.get(String(transaction.orderId)) : null;
        const linkedAttempt = linkedOrder?.transactionId ? attemptById.get(linkedOrder.transactionId) : null;
        // If a payment attempt is linked but its initiation time is missing,
        // conservatively treat it as historical/uncertain instead of exposing it
        // as a new record solely because reconciliation touched it recently.
        const effectiveDate = linkedAttempt
            ? linkedAttempt.initiatedAt
            : (linkedOrder?.created || transaction.created || transaction.createdAt);
        const isCurrent = effectiveDate && new Date(effectiveDate).getTime() >= cutoff.getTime();
        (isCurrent ? current : historical).push(transaction);
    }

    return { current, historical, cutoff };
}

// Classify orders using the original payment initiation time when available.
// This prevents a historical payment attempt reconciled today from appearing
// as a new order just because its Order record was created today.
async function splitOrdersAtReconciliationCutoff(orders) {
    const cutoff = getPaymentReconciliationCutoff();
    const transactionIds = [...new Set(
        orders.map(order => order.transactionId).filter(Boolean)
    )];

    let paymentAttemptByTransactionId = new Map();
    if (transactionIds.length) {
        const paymentAttempts = await PaymentTransaction.find(
            { transactionId: { $in: transactionIds } },
            { transactionId: 1, initiatedAt: 1 }
        ).lean();

        paymentAttemptByTransactionId = new Map(
            paymentAttempts.map(txn => [txn.transactionId, txn])
        );
    }

    const current = [];
    const historical = [];

    for (const order of orders) {
        const linkedAttempt = order.transactionId
            ? paymentAttemptByTransactionId.get(order.transactionId)
            : null;

        // If a linked payment attempt exists but has no initiation timestamp,
        // classify it as historical/uncertain rather than assuming it is new.
        const effectiveDate = linkedAttempt
            ? linkedAttempt.initiatedAt
            : order.created;
        const isCurrent = effectiveDate && new Date(effectiveDate).getTime() >= cutoff.getTime();

        (isCurrent ? current : historical).push(order);
    }

    return { current, historical, cutoff };
}

function paymentReconciliationQuery(now = new Date()) {
    const staleBefore = new Date(now.getTime() - PAYMENT_RECONCILIATION_GRACE_MS);
    return {
        initiatedAt: { $gte: getPaymentReconciliationCutoff() },
        $or: [
            {
                status: { $in: ['success', 'failed', 'cancelled'] },
                $or: [
                    { orderId: null },
                    { orderId: { $exists: false } }
                ]
            },
            {
                status: { $in: ['pending', 'processing', 'otp_verified'] },
                initiatedAt: { $lte: staleBefore },
                $or: [
                    { lastRetryAt: null },
                    { lastRetryAt: { $exists: false } },
                    { lastRetryAt: { $lte: staleBefore } }
                ]
            }
        ]
    };
}

// GET is a dry run only; it never creates records or changes payment status.
app.get('/api/admin/reconcile-payments', auth, admin, async (req, res) => {
    try {
        const attempts = await PaymentTransaction.find(paymentReconciliationQuery())
            .sort({ initiatedAt: 1 })
            .limit(100)
            .lean();

        res.json({
            message: `Found ${attempts.length} payment attempt(s) needing reconciliation or record repair.`,
            count: attempts.length,
            transactions: attempts.map(t => ({
                transactionId: t.transactionId,
                status: t.status,
                amount: t.amount,
                totalAmount: t.totalAmount,
                provider: t.provider,
                phoneNumber: t.phoneNumber,
                storeSlug: t.storeSlug || t.metadata?.storeSlug,
                orderId: t.orderId || null,
                manualReconciliationRequired: Boolean(t.manualReconciliationRequired),
                initiatedAt: t.initiatedAt,
                completedAt: t.completedAt,
                lastRetryAt: t.lastRetryAt
            }))
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.post('/api/admin/reconcile-payments', auth, admin, async (req, res) => {
    try {
        const attempts = await PaymentTransaction.find(paymentReconciliationQuery())
            .sort({ initiatedAt: 1 })
            .limit(100);

        let fixed = 0;
        let pending = 0;
        let failed = 0;
        let skipped = 0;
        const results = [];

        for (const txn of attempts) {
            try {
                // An explicit admin reconciliation marks an old ambiguous payment
                // for manual fulfilment. It must never be auto-routed on late success.
                if (['pending', 'processing', 'otp_verified'].includes(txn.status)) {
                    txn.manualReconciliationRequired = true;
                    txn.lastRetryAt = new Date();
                    txn.retryCount = Number(txn.retryCount || 0) + 1;
                    await txn.save();

                    // Query the gateway once. Inconclusive results remain pending.
                    await PaymentService.checkPaymentStatus(txn.transactionId).catch(err => {
                        console.warn('[ManualReconcile] Gateway check inconclusive:', err.message);
                    });
                }

                const refreshed = await PaymentTransaction.findOne({
                    transactionId: txn.transactionId
                });

                if (!refreshed) {
                    skipped++;
                    results.push({ transactionId: txn.transactionId, status: 'skipped', reason: 'Payment record disappeared' });
                    continue;
                }

                // Preserve manual-fulfilment marker on the corresponding order.
                if (refreshed.orderId && refreshed.manualReconciliationRequired) {
                    await Order.updateOne(
                        { _id: refreshed.orderId },
                        { $set: { manualFulfilmentRequired: true } }
                    );
                }

                const orderId = await ensurePaymentAttemptRecords(refreshed);
                if (!orderId) {
                    skipped++;
                    results.push({ transactionId: txn.transactionId, status: 'skipped', reason: 'Could not create or locate order record' });
                    continue;
                }

                if (refreshed.status === 'success') {
                    fixed++;
                    results.push({
                        transactionId: txn.transactionId,
                        status: 'payment_confirmed_manual_fulfilment',
                        orderId: String(orderId)
                    });
                } else if (['failed', 'cancelled'].includes(refreshed.status)) {
                    failed++;
                    results.push({
                        transactionId: txn.transactionId,
                        status: 'failed_recorded',
                        orderId: String(orderId)
                    });
                } else {
                    pending++;
                    results.push({
                        transactionId: txn.transactionId,
                        status: 'still_pending',
                        orderId: String(orderId)
                    });
                }
            } catch (err) {
                results.push({
                    transactionId: txn.transactionId,
                    status: 'error',
                    reason: err.message
                });
            }
        }

        res.json({
            message: `Reconciliation complete. Confirmed for manual fulfilment: ${fixed}; pending: ${pending}; failed: ${failed}; skipped: ${skipped}.`,
            fixed,
            pending,
            failed,
            skipped,
            results
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Called by Vercel Cron every 10 minutes. This is the sole scheduled payment
// ── Cron proxy: trigger Django Jobs Arena auto-import ─────────────────────────
// Called by Render's built-in cron scheduler (set up in render.yaml or dashboard).
// Render → this endpoint → Django /jobs-arena/auto-import/
// This avoids PythonAnywhere free-plan restrictions on outbound scheduled tasks.
// Set up in Render dashboard: Cron Job → GET /api/cron/import-jobs every 6 hours.
app.get('/api/cron/import-jobs', async (req, res) => {
    const secret = process.env.CRON_SECRET;
    const authHeader = req.headers['authorization'];
    if (!secret || authHeader !== `Bearer ${secret}`) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    try {
        // Fetch from external sources here on Render (PythonAnywhere blocks outbound requests)
        const listings = await fetchExternalJobListings();
        console.log(`[JobsCron] Fetched ${listings.length} listings from external sources`);

        if (listings.length === 0) {
            return res.json({ success: true, status: 200, result: { success: true, imported: 0, skipped: 0, errors: [], message: 'No listings fetched from external sources.' } });
        }

        // Push listings to Django to save into the database
        const djangoBase = 'https://youngsterentgh.pythonanywhere.com';
        const sellerSecret = process.env.SELLER_SYNC_SECRET || '';
        const url = `${djangoBase}/jobs-arena/push-import/?secret=${encodeURIComponent(sellerSecret)}`;

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 30000);
        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ listings }),
                signal: controller.signal
            });
        } finally {
            clearTimeout(timeoutId);
        }

        const text = await response.text();
        let data;
        try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }

        console.log('[JobsCron] Import result:', data);
        return res.json({ success: response.ok, status: response.status, result: data });
    } catch (err) {
        const timedOut = err?.name === 'AbortError';
        console.error('[JobsCron] Import failed:', err.message);
        return res.status(503).json({ success: false, error: timedOut ? 'Django push timed out' : err.message });
    }
});

// ── External job fetch helpers (run on Render, not PythonAnywhere) ────────────
function stripHtml(html) {
    return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

async function fetchExternalJobListings() {
    const listings = [];

    // Helper: extract RSS field supporting both CDATA and plain text
    function rssField(item, tag) {
        // Try CDATA first
        const cdata = item.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`, 'i'));
        if (cdata) return cdata[1].trim();
        // Try plain text (strip inner tags)
        const plain = item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
        if (plain) return plain[1].replace(/<[^>]+>/g, '').trim();
        return '';
    }

    function parseItems(xml) {
        return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map(m => m[1]);
    }

    // ── Ghana Jobs RSS feeds ──────────────────────────────────────────────────
    const jobFeeds = [
        ['https://jobwebghana.com/feed/', 'jobwebghana'],
        ['https://www.ghanacurrentjobs.com/feed/', 'ghanacurrentjobs'],
    ];
    for (const [feedUrl, sourceKey] of jobFeeds) {
        try {
            const res = await fetch(feedUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': 'application/rss+xml, application/xml, text/xml, */*'
                },
                signal: AbortSignal.timeout(20000)
            });
            if (!res.ok) { console.warn(`[JobsCron] ${sourceKey} HTTP ${res.status}`); continue; }
            const xml = await res.text();
            const items = parseItems(xml);
            let added = 0;
            for (const item of items.slice(0, 20)) {
                const title = stripHtml(rssField(item, 'title'));
                const link = rssField(item, 'link') || rssField(item, 'guid');
                const desc = stripHtml(rssField(item, 'description')).slice(0, 500);
                const guid = rssField(item, 'guid') || link;
                if (title && link) {
                    listings.push({
                        external_id: `${sourceKey}_${guid.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 80)}`,
                        title, description: desc || 'Job opportunity. Click to apply.',
                        location: 'Ghana', poster_name: sourceKey.replace(/_/g, ' '),
                        url: link, source: sourceKey, listing_type: 'job',
                        externalUrl: link
                    });
                    added++;
                }
            }
            console.log(`[JobsCron] ${sourceKey}: ${added} listings parsed (${items.length} items in feed)`);
        } catch (e) { console.error(`[JobsCron] ${sourceKey} error:`, e.message); }
    }

    // ── Scholarship RSS feeds ─────────────────────────────────────────────────
    const scholarshipFeeds = [
        ['https://opportunitiesforafricans.com/category/scholarships/ghana/feed/', 'opportunitiesforafricans'],
        ['https://opportunitydesk.org/feed/', 'opportunitydesk'],
        ['https://www.scholars4dev.com/feed/', 'scholars4dev'],
        ['https://www.scholarshipregion.com/feed/', 'scholarshipregion'],
        ['https://www.afterschoolafrica.com/feed/', 'afterschoolafrica'],
    ];
    for (const [feedUrl, sourceKey] of scholarshipFeeds) {
        try {
            const res = await fetch(feedUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': 'application/rss+xml, application/xml, text/xml, */*'
                },
                signal: AbortSignal.timeout(20000)
            });
            if (!res.ok) { console.warn(`[JobsCron] ${sourceKey} HTTP ${res.status}`); continue; }
            const xml = await res.text();
            const items = parseItems(xml);
            let added = 0;
            for (const item of items.slice(0, 15)) {
                const title = stripHtml(rssField(item, 'title'));
                const link = rssField(item, 'link') || rssField(item, 'guid');
                const desc = stripHtml(rssField(item, 'description')).slice(0, 500);
                const guid = rssField(item, 'guid') || link;
                if (title && link) {
                    // Auto-detect listing type from title/description keywords
                    const combined = (title + ' ' + desc).toLowerCase();
                    const scholarshipKeywords = ['scholarship', 'fellowship', 'bursary', 'grant', 'study abroad', 'fully funded', 'masters', 'phd', 'undergraduate award', 'postgraduate'];
                    const isScholarship = scholarshipKeywords.some(kw => combined.includes(kw));
                    const listingType = isScholarship ? 'scholarship' : 'job';
                    listings.push({
                        external_id: `${sourceKey}_${guid.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 80)}`,
                        title,
                        description: desc || (isScholarship ? 'Scholarship opportunity. Click to apply.' : 'Job opportunity. Click to apply.'),
                        location: 'Ghana / International', poster_name: sourceKey.replace(/_/g, ' '),
                        url: link, source: sourceKey, listing_type: listingType,
                        externalUrl: link
                    });
                    added++;
                }
            }
            console.log(`[JobsCron] ${sourceKey}: ${added} listings parsed (${items.length} items in feed)`);
        } catch (e) { console.error(`[JobsCron] ${sourceKey} error:`, e.message); }
    }

    return listings;
}

// reconciler; it also ensures ordinary Order/Transaction records exist for
// inconclusive attempts. It never marks an inconclusive payment as failed.
app.get('/api/cron/update-order-status', async (req, res) => {
    const secret = process.env.CRON_SECRET;
    const authHeader = req.headers['authorization'];
    // Fail closed: never expose reconciliation publicly if the secret is missing.
    if (!secret || authHeader !== `Bearer ${secret}`) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
        const { checkPendingOrders } = require('./order-status-updater');
        await checkPendingOrders();

        const attempts = await PaymentTransaction.find(paymentReconciliationQuery())
            .sort({ initiatedAt: 1 })
            .limit(5);

        let reconciled = 0;
        let pending = 0;
        let failed = 0;
        const errors = [];

        for (const txn of attempts) {
            try {
                let current = txn;

                if (['pending', 'processing', 'otp_verified'].includes(current.status)) {
                    // Old inconclusive attempts require human review if payment
                    // later succeeds. Mark before polling to close the race.
                    current.manualReconciliationRequired = true;
                    current.lastRetryAt = new Date();
                    current.retryCount = Number(current.retryCount || 0) + 1;
                    await current.save();

                    await PaymentService.checkPaymentStatus(current.transactionId);
                    current = await PaymentTransaction.findOne({
                        transactionId: current.transactionId
                    });
                }

                if (!current) continue;

                if (current.manualReconciliationRequired && current.orderId) {
                    await Order.updateOne(
                        { _id: current.orderId },
                        { $set: { manualFulfilmentRequired: true } }
                    );
                }

                const orderId = await ensurePaymentAttemptRecords(current);
                if (orderId) {
                    if (current.status === 'success') reconciled++;
                    else if (['failed', 'cancelled'].includes(current.status)) failed++;
                    else pending++;
                }
            } catch (err) {
                errors.push({
                    transactionId: txn.transactionId,
                    message: err.message
                });
                console.error('[Cron] Payment reconciliation failed:', txn.transactionId, err.message);
            }
        }

        // Repair successful payments that already point to an order but are
        // missing the ordinary Transaction record or commission ledger entry.
        // Mark these as manual fulfilment before repair so a repair cannot
        // accidentally resubmit an older order to the provider.
        const linkedSuccesses = await PaymentTransaction.find({
            status: 'success',
            orderId: { $exists: true, $ne: null }
        }).sort({ completedAt: -1, initiatedAt: -1 }).limit(10);

        for (const txn of linkedSuccesses) {
            try {
                const order = await Order.findById(txn.orderId);
                if (!order) continue;

                const ordinaryTransaction = await Transaction.findOne({ orderId: order._id });
                const commission = (txn.userId || order.userId)
                    ? await Commission.findOne({ source: 'order', sourceId: order._id })
                    : true;

                if (!ordinaryTransaction || !commission) {
                    txn.manualReconciliationRequired = true;
                    await txn.save();
                    order.manualFulfilmentRequired = true;
                    await order.save();

                    await ensurePaymentAttemptRecords(txn);
                    reconciled++;
                }
            } catch (err) {
                errors.push({
                    transactionId: txn.transactionId,
                    message: `Linked-record repair failed: ${err.message}`
                });
            }
        }

        res.json({
            success: true,
            message: 'Order status check and payment reconciliation completed',
            reconciled,
            pending,
            failed,
            errors,
            timestamp: new Date().toISOString()
        });
    } catch (err) {
        console.error('[Cron] Error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================
// MTN FALLBACK VERIFICATION (NON-CHARGING)
// POST /api/orders/mtn/verify-datamart (legacy URL retained for compatibility)
// Mamsco is checked first by the caller. This endpoint checks DataMart next,
// then XpresPortal beneficiary-check when DataMart is negative/unavailable.
// A successful fallback returns a short-lived phone-bound token selecting the
// same provider configuration that must fulfil the paid order.
// ============================================================
app.post('/api/orders/mtn/verify-datamart', async (req, res) => {
    try {
        const phoneNumber = normalizeGhanaLocalPhone(req.body?.phoneNumber);
        if (!/^\d{10}$/.test(phoneNumber)) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_PHONE_NUMBER',
                message: 'A valid 10-digit MTN number is required.'
            });
        }

        // Only permit fallback checks when the signed Mamsco proof confirms that
        // Mamsco did not verify BOTH flags. Never trust browser-supplied booleans.
        const mamscoProof = verifyMamscoVerificationToken(
            req.body?.mamscoVerificationToken,
            phoneNumber
        );
        if (!mamscoProof) {
            return res.status(403).json({
                success: false,
                code: 'MAMSCO_VERIFICATION_PROOF_REQUIRED',
                message: 'Please check this number again before using the fallback verifiers.'
            });
        }
        if (mamscoProof.valid === true && mamscoProof.known === true) {
            return res.json({
                success: true,
                servable: true,
                mamscoVerified: true,
                verifiedBy: 'Mamsco',
                routeProvider: 'Mamsco',
                phoneNumber,
                network: 'MTN',
                recommendation: 'mamsco_verified',
                message: 'Mamsco verified this number. Continue using the primary MTN route.'
            });
        }

        const mtnProvider = await Provider.findOne({ name: new RegExp('^MTN$', 'i') });
        const dataMart = await checkDataMartMTN(phoneNumber);

        // DataMart remains the first fallback. A DataMart positive result wins and
        // receives a signed DataMart-bound order token.
        if (dataMart.ok && dataMart.servable === true) {
            const result = {
                success: true,
                servable: true,
                verifiedBy: 'DataMart',
                routeProvider: 'DataMart',
                phoneNumber,
                network: dataMart.network || 'MTN',
                recommendation: dataMart.recommendation || null,
                message: dataMart.message || 'DataMart can serve this number.',
                cached: dataMart.cached === true,
                orderApiConfig: dataMart.config.name,
                orderApiConfigToken: createDataMartRouteToken(phoneNumber, dataMart.config.name, 'DataMart')
            };
            console.log('[MTN Fallback Verify] DataMart verified number', {
                phoneSuffix: phoneNumber.slice(-4),
                routeConfig: result.orderApiConfig,
                cached: result.cached
            });
            captureNumberRecord({ phoneNumber, status: 'verified', network: 'MTN', verifiedBy: 'DataMart', source: 'auto_verify' }).catch(() => {});
            return res.json(result);
        }

        // Try XpresPortal only after a definite DataMart negative result or a
        // temporary DataMart service failure (5xx/429). Authentication/permission
        // errors from DataMart are not silently reclassified as a number result.
        const dataMartTemporaryFailure = !dataMart.ok &&
            (Number(dataMart.status) >= 500 || Number(dataMart.status) === 429);
        const dataMartDefinitiveNegative = dataMart.ok && dataMart.servable === false;
        if (!dataMartTemporaryFailure && !dataMartDefinitiveNegative) {
            return res.status(dataMart.status || 503).json({
                ...(dataMart.body || {}),
                success: false,
                code: dataMart.body?.code || 'DATAMART_VERIFY_FAILED',
                message: dataMart.body?.message || 'DataMart verification could not be completed. Please try again.'
            });
        }

        let xpresState = { skipped: true, ok: false, servable: false };
        const xpresConfig = getXpresPortalMTNFallbackConfig(mtnProvider);

        // XpresPortal is the third route. A positive result wins. A definitive
        // negative or temporary service outage proceeds to the fourth route.
        if (xpresConfig) {
            const xpresApiKey = String(xpresConfig.authHeaderValue || xpresConfig.apiKey || '').trim();
            const offerSlug = String(xpresConfig.networkKey || '').trim();
            const xpresBaseUrl = UniversalAPIHandler.cleanBaseUrl(String(xpresConfig.baseUrl || ''));
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 4000);
            let xpresResponse;
            let xpresBody;
            try {
                xpresResponse = await fetch(`${xpresBaseUrl}/beneficiary-check`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json',
                        'x-api-key': xpresApiKey
                    },
                    body: JSON.stringify({ phones: [phoneNumber], offerSlug }),
                    signal: controller.signal
                });
                const responseText = await xpresResponse.text();
                try {
                    xpresBody = JSON.parse(responseText);
                } catch (_) {
                    xpresState = { skipped: false, ok: false, temporary: true, status: xpresResponse.status, code: 'XPRESSPORTAL_INVALID_RESPONSE' };
                }
            } catch (upstreamError) {
                xpresState = {
                    skipped: false,
                    ok: false,
                    temporary: true,
                    status: 503,
                    code: upstreamError?.name === 'AbortError' ? 'XPRESSPORTAL_TIMEOUT' : 'XPRESSPORTAL_UNAVAILABLE'
                };
            } finally {
                clearTimeout(timeoutId);
            }

            if (xpresResponse && xpresBody) {
                if (xpresResponse.ok && xpresBody?.success === true) {
                    const results = xpresBody?.data?.results;
                    const match = Array.isArray(results) ? results.find(item =>
                        normalizeGhanaLocalPhone(item?.phone) === phoneNumber
                    ) : null;
                    if (!match || typeof match.eligible !== 'boolean') {
                        xpresState = { skipped: false, ok: false, temporary: true, status: 503, code: 'XPRESSPORTAL_RESULT_MISSING' };
                    } else {
                        xpresState = {
                            skipped: false,
                            ok: true,
                            servable: match.eligible === true,
                            config: xpresConfig,
                            code: match.code || null,
                            reason: match.reason || null
                        };
                        if (xpresState.servable) {
                            const result = {
                                success: true,
                                servable: true,
                                verifiedBy: 'XpresPortal',
                                routeProvider: 'XpresPortal',
                                phoneNumber,
                                network: 'MTN',
                                recommendation: match.code || null,
                                message: match.reason || 'XpresPortal verified this number.',
                                orderApiConfig: xpresConfig.name,
                                orderApiConfigToken: createDataMartRouteToken(phoneNumber, xpresConfig.name, 'XpresPortal')
                            };
                            console.log('[MTN Fallback Verify] XpresPortal verified number', {
                                phoneSuffix: phoneNumber.slice(-4),
                                routeConfig: result.orderApiConfig
                            });
                            captureNumberRecord({ phoneNumber, status: 'verified', network: 'MTN', verifiedBy: 'XpresPortal', source: 'auto_verify' }).catch(() => {});
                            return res.json(result);
                        }
                    }
                } else if (xpresResponse.status === 401 || xpresResponse.status === 403 ||
                    (xpresResponse.status >= 400 && xpresResponse.status < 500 && xpresResponse.status !== 429)) {
                    // Invalid credentials/configuration must not be disguised as
                    // an unverified number or silently masked by the next vendor.
                    return res.status(503).json({
                        success: false,
                        code: xpresBody?.error?.code || xpresBody?.code || 'XPRESSPORTAL_VERIFY_FAILED',
                        message: 'XpresPortal could not complete the MTN check. Please wait and try again.'
                    });
                } else {
                    xpresState = { skipped: false, ok: false, temporary: true, status: xpresResponse.status, code: xpresBody?.error?.code || xpresBody?.code || 'XPRESSPORTAL_UNAVAILABLE' };
                }
            }

            console.log('[MTN Fallback Verify] Continuing after XpresPortal', {
                phoneSuffix: phoneNumber.slice(-4),
                result: xpresState.ok ? 'not_eligible' : 'temporarily_unavailable',
                code: xpresState.code || null
            });
        }

        // DataHub is the fourth route. It is reached only after XpresPortal has
        // returned a definite negative or has a temporary 5xx/429/network failure.
        const dataHubConfig = getDataHubMTNFallbackConfig(mtnProvider);
        if (dataHubConfig) {
            const dataHub = await checkDataHubMTN(
                phoneNumber,
                req.body?.isPortedNumber === true,
                dataHubConfig
            );
            if (dataHub.ok && dataHub.servable === true) {
                const result = {
                    success: true,
                    servable: true,
                    verifiedBy: 'DataHub',
                    routeProvider: 'DataHub',
                    phoneNumber,
                    network: 'MTN',
                    recommendation: null,
                    message: dataHub.message || 'DataHub verified this number.',
                    orderApiConfig: dataHubConfig.name,
                    orderApiConfigToken: createDataMartRouteToken(phoneNumber, dataHubConfig.name, 'DataHub'),
                    dataHub: { verified: true }
                };
                console.log('[MTN Fallback Verify] DataHub verified number', {
                    phoneSuffix: phoneNumber.slice(-4),
                    routeConfig: dataHubConfig.name,
                    networkKey: dataHubConfig.networkKey || 'YELLO'
                });
                captureNumberRecord({ phoneNumber, status: 'verified', network: 'MTN', verifiedBy: 'DataHub', source: 'auto_verify' }).catch(() => {});
                return res.json(result);
            }
            if (dataHub.ok && dataHub.servable === false) {
                console.log('[MTN Fallback Verify] DataHub rejected number', {
                    phoneSuffix: phoneNumber.slice(-4),
                    routeConfig: dataHubConfig.name
                });
                captureNumberRecord({ phoneNumber, status: 'unverified', network: 'MTN', rejectedBy: 'DataHub', rejectionCode: dataHub.body?.code || null, source: 'auto_verify' }).catch(() => {});
                return res.json({
                    success: true,
                    servable: false,
                    verifiedBy: 'DataHub',
                    routeProvider: 'DataHub',
                    phoneNumber,
                    network: 'MTN',
                    recommendation: dataHub.body?.code || null,
                    message: dataHub.message || 'This MTN number is not verified on DataHub.',
                    dataHub: { verified: false }
                });
            }
            return res.status(503).json({
                success: false,
                code: dataHub.code || 'DATAHUB_VERIFY_FAILED',
                message: 'The final MTN backup verification service could not complete the check. Please wait and try again.'
            });
        }

        // If XpresPortal definitively rejected the number and DataHub is not
        // configured, keep the established unverified-number response. A vendor
        // outage, however, must remain a retryable service error, never a number
        // rejection.
        if (xpresState.ok && xpresState.servable === false) {
            return res.json({
                success: true,
                servable: false,
                verifiedBy: 'XpresPortal',
                routeProvider: 'XpresPortal',
                phoneNumber,
                network: 'MTN',
                recommendation: xpresState.code || null,
                message: xpresState.reason || 'This MTN number is not eligible for data right now.'
            });
        }

        return res.status(503).json({
            success: false,
            code: xpresState.code || 'MTN_FALLBACKS_UNAVAILABLE',
            message: 'The MTN backup verification services are temporarily unavailable. Please wait and try again.'
        });
    } catch (error) {
        console.error('[MTN Fallback Verify] Request failed:', {
            message: error?.message || 'Unknown error'
        });
        return res.status(503).json({
            success: false,
            code: 'VERIFY_UNAVAILABLE',
            message: 'MTN verification is temporarily unavailable. Please wait and try again.'
        });
    }
});

// ============================================================
// PUBLIC MTN PRECHECK PROXY
// ============================================================
// The customer browser calls our backend instead of calling
// mamscoenterprise.com directly. This avoids browser CORS issues.

app.post('/api/orders/mtn/precheck', async (req, res) => {
    try {
        const { phoneNumbers } = req.body;

        if (
            !Array.isArray(phoneNumbers) ||
            phoneNumbers.length === 0
        ) {
            return res.status(400).json({
                success: false,
                message: 'phoneNumbers is required'
            });
        }

        // Keep diagnostics useful without writing full beneficiary numbers to logs.
        console.log(
            '[MTN Precheck] Checking:',
            phoneNumbers.map(phone => ({
                phoneSuffix: normalizeGhanaLocalPhone(phone).slice(-4)
            }))
        );

        const response = await fetch(
            'https://mamscoenterprise.com/api/orders/mtn/precheck',
            {
                method: 'POST',

                headers: {
                    'Content-Type': 'application/json'
                },

                body: JSON.stringify({
                    phoneNumbers
                })
            }
        );

        const contentType =
            response.headers.get('content-type') || '';

        let data;

        if (contentType.includes('application/json')) {
            data = await response.json();
        } else {
            const text = await response.text();

            console.error(
                '[MTN Precheck] Non-JSON response:',
                text
            );

            return res.status(502).json({
                success: false,
                message:
                    'MTN precheck service returned an invalid response.'
            });
        }

        // Attach a short-lived, signed result proof to each usable result. The
        // frontend passes it back only if it needs to request DataMart fallback;
        // the backend then enforces the Mamsco-first routing decision itself.
        if (response.ok && Array.isArray(data?.results)) {
            data.results = data.results.map(item => {
                const proofPhone = item?.normalized || item?.phone || item?.phoneNumber;
                if (!proofPhone || typeof item?.valid !== 'boolean' || typeof item?.known !== 'boolean') {
                    return item;
                }
                return {
                    ...item,
                    mamscoVerificationToken: createMamscoVerificationToken(
                        proofPhone,
                        item.valid,
                        item.known
                    )
                };
            });
        }

        // Show Mamsco's decision flags again, but never log the signed proof token
        // or a full beneficiary number. Some Mamsco responses omit top-level
        // `success`; that omission is not an error when HTTP status is 200.
        const loggedResults = Array.isArray(data?.results)
            ? data.results.map(item => {
                const resultPhone = item?.normalized || item?.phone || item?.phoneNumber || '';
                const normalizedPhone = normalizeGhanaLocalPhone(resultPhone);
                return {
                    phoneSuffix: normalizedPhone.slice(-4) || null,
                    valid: typeof item?.valid === 'boolean' ? item.valid : null,
                    known: typeof item?.known === 'boolean' ? item.known : null,
                    proofAttached: Boolean(item?.mamscoVerificationToken)
                };
            })
            : [];

        console.log(
            '[MTN Precheck] Response:',
            response.status,
            {
                resultCount: loggedResults.length,
                proofTokensAdded: loggedResults.filter(item => item.proofAttached).length,
                results: loggedResults
            }
        );

        return res
            .status(response.status)
            .json(data);

    } catch (error) {

        console.error(
            '[MTN Precheck] Proxy error:',
            error
        );

        return res.status(502).json({
            success: false,
            message:
                'MTN precheck service is currently unavailable.'
        });
    }
});

// ==================== MTN VERIFICATION SUBMISSIONS ====================

// Dealer submits phone numbers for MTN verification
app.post('/api/mtn-verification', async (req, res) => {
    try {
        const { numbers, note, storeSlug } = req.body;

        if (!numbers || !Array.isArray(numbers) && typeof numbers !== 'string') {
            return res.status(400).json({ success: false, message: 'numbers is required' });
        }

        // Accept either an array or a newline-separated string
        const rawList = Array.isArray(numbers) ? numbers : String(numbers).split(/[\n,]+/);
        const cleaned = rawList
            .map(n => n.replace(/[^0-9+]/g, '').trim())
            .filter(n => n.length >= 9);

        if (cleaned.length === 0) {
            return res.status(400).json({ success: false, message: 'No valid phone numbers found' });
        }

        // Resolve dealer identity from token (optional — guests can also submit)
        let userId = null;
        let username = '';
        let resolvedSlug = storeSlug || '';
        try {
            const authHeader = req.headers.authorization || '';
            const token = authHeader.replace('Bearer ', '');
            if (token) {
                const jwt = require('jsonwebtoken');
                const decoded = jwt.verify(token, process.env.JWT_SECRET);
                userId = decoded.id || decoded._id || null;
                if (userId) {
                    const User = require('./models/User');
                    const user = await User.findById(userId).select('username storeSlug').lean();
                    if (user) {
                        username = user.username || '';
                        resolvedSlug = resolvedSlug || user.storeSlug || '';
                    }
                }
            }
        } catch (_) { /* token optional */ }

        // Save one record per number (new per-number schema)
        const records = cleaned.map(num => ({
            phoneNumber: normalizeGhanaLocalPhone(num),
            status: 'pending',
            network: 'MTN',
            source: 'agent_submission',
            userId: userId || null,
            storeSlug: resolvedSlug || null,
            username,
            note: String(note || '').trim(),
            capturedAt: new Date()
        }));
        await MtnVerification.insertMany(records, { ordered: false }).catch(err => {
            // ordered: false lets valid records save even if some are duplicates
            if (err?.code !== 11000) throw err;
        });

        res.json({ success: true, message: `${cleaned.length} number(s) submitted successfully.`, count: cleaned.length });
    } catch (err) {
        console.error('[MtnVerification] Submit error:', err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==================== NUMBER DATABASE ADMIN API ====================

// GET /api/admin/number-database
// Query params: status, network, source, storeSlug, dateFrom, dateTo, search, page, limit
app.get('/api/admin/number-database', auth, admin, async (req, res) => {
    try {
        const {
            status, network, source, storeSlug,
            dateFrom, dateTo, search,
            page = 1, limit = 100
        } = req.query;

        const filter = {};
        if (status && status !== 'all') filter.status = status;
        if (network && network !== 'all') filter.network = new RegExp(network, 'i');
        if (source && source !== 'all') filter.source = source;
        if (storeSlug) filter.storeSlug = storeSlug;
        if (dateFrom || dateTo) {
            filter.capturedAt = {};
            if (dateFrom) filter.capturedAt.$gte = new Date(dateFrom);
            if (dateTo) {
                const end = new Date(dateTo);
                end.setHours(23, 59, 59, 999);
                filter.capturedAt.$lte = end;
            }
        }
        if (search) {
            filter.$or = [
                { phoneNumber: new RegExp(search.replace(/\D/g, ''), 'i') },
                { storeSlug: new RegExp(search, 'i') },
                { username: new RegExp(search, 'i') },
                { packageName: new RegExp(search, 'i') }
            ];
        }

        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(500, Math.max(1, parseInt(limit)));
        const skip = (pageNum - 1) * limitNum;

        const [records, total] = await Promise.all([
            MtnVerification.find(filter)
                .sort({ capturedAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean(),
            MtnVerification.countDocuments(filter)
        ]);

        res.json({
            records,
            total,
            page: pageNum,
            pages: Math.ceil(total / limitNum),
            limit: limitNum
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// GET /api/admin/number-database/stats — counts by status/network for dashboard badges
app.get('/api/admin/number-database/stats', auth, admin, async (req, res) => {
    try {
        const [byStatus, byNetwork, bySource, recent] = await Promise.all([
            MtnVerification.aggregate([
                { $group: { _id: '$status', count: { $sum: 1 } } }
            ]),
            MtnVerification.aggregate([
                { $group: { _id: '$network', count: { $sum: 1 } } }
            ]),
            MtnVerification.aggregate([
                { $group: { _id: '$source', count: { $sum: 1 } } }
            ]),
            MtnVerification.countDocuments({
                capturedAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
            })
        ]);

        const statusMap = Object.fromEntries(byStatus.map(s => [s._id, s.count]));
        const networkMap = Object.fromEntries(byNetwork.map(n => [n._id, n.count]));
        const sourceMap = Object.fromEntries(bySource.map(s => [s._id, s.count]));

        res.json({
            total: Object.values(statusMap).reduce((a, b) => a + b, 0),
            verified: statusMap.verified || 0,
            unverified: statusMap.unverified || 0,
            pending: statusMap.pending || 0,
            byNetwork: networkMap,
            bySource: sourceMap,
            last24h: recent
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// GET /api/admin/number-database/export — returns CSV for download
app.get('/api/admin/number-database/export', auth, admin, async (req, res) => {
    try {
        const { status, network, source, storeSlug, dateFrom, dateTo } = req.query;

        const filter = {};
        if (status && status !== 'all') filter.status = status;
        if (network && network !== 'all') filter.network = new RegExp(network, 'i');
        if (source && source !== 'all') filter.source = source;
        if (storeSlug) filter.storeSlug = storeSlug;
        if (dateFrom || dateTo) {
            filter.capturedAt = {};
            if (dateFrom) filter.capturedAt.$gte = new Date(dateFrom);
            if (dateTo) {
                const end = new Date(dateTo);
                end.setHours(23, 59, 59, 999);
                filter.capturedAt.$lte = end;
            }
        }

        const records = await MtnVerification.find(filter)
            .sort({ capturedAt: -1 })
            .limit(10000)
            .lean();

        const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const headers = ['Phone Number', 'Status', 'Network', 'Verified By', 'Rejected By', 'Rejection Code', 'Source', 'Package', 'Amount (GHS)', 'Store', 'Client Type', 'Captured At'];
        const rows = records.map(r => [
            esc(r.phoneNumber),
            esc(r.status),
            esc(r.network),
            esc(r.verifiedBy || ''),
            esc(r.rejectedBy || ''),
            esc(r.rejectionCode || ''),
            esc(r.source),
            esc(r.packageName || ''),
            esc(r.amount ?? ''),
            esc(r.storeSlug || ''),
            esc(r.clientType || ''),
            esc(r.capturedAt ? new Date(r.capturedAt).toLocaleString() : '')
        ].join(','));

        const csv = [headers.join(','), ...rows].join('\r\n');
        const filename = `number-database-${new Date().toISOString().slice(0, 10)}.csv`;

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send('\uFEFF' + csv); // BOM for Excel UTF-8 compatibility
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// DELETE /api/admin/number-database/:id — delete single record
app.delete('/api/admin/number-database/:id', auth, admin, async (req, res) => {
    try {
        await MtnVerification.findByIdAndDelete(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// DELETE /api/admin/number-database — bulk delete by filter
app.delete('/api/admin/number-database', auth, admin, async (req, res) => {
    try {
        const { status, network, source, ids } = req.body;
        let filter = {};
        if (Array.isArray(ids) && ids.length) {
            filter._id = { $in: ids };
        } else {
            if (status && status !== 'all') filter.status = status;
            if (network && network !== 'all') filter.network = new RegExp(network, 'i');
            if (source && source !== 'all') filter.source = source;
        }
        if (!Object.keys(filter).length) {
            return res.status(400).json({ message: 'Provide ids, status, network or source to delete.' });
        }
        const result = await MtnVerification.deleteMany(filter);
        res.json({ success: true, deleted: result.deletedCount });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// PATCH /api/admin/number-database/:id — update status of a record (e.g. mark as verified after manual check)
app.patch('/api/admin/number-database/:id', auth, admin, async (req, res) => {
    try {
        const { status, note } = req.body;
        const update = {};
        if (status) update.status = status;
        if (note !== undefined) update.note = note;
        const record = await MtnVerification.findByIdAndUpdate(req.params.id, update, { new: true });
        if (!record) return res.status(404).json({ message: 'Record not found' });
        res.json(record);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Keep old endpoints for backwards compatibility with existing admin UI
app.get('/api/admin/mtn-verifications', auth, admin, async (req, res) => {
    try {
        const records = await MtnVerification.find({ source: 'agent_submission' })
            .sort({ capturedAt: -1 })
            .lean();
        // Return in old format so existing admin.js doesn't break
        const grouped = {};
        records.forEach(r => {
            const key = `${r.username || r.storeSlug || 'unknown'}_${new Date(r.capturedAt).toDateString()}`;
            if (!grouped[key]) grouped[key] = { _id: r._id, userId: r.userId, storeSlug: r.storeSlug, username: r.username, numbers: [], note: r.note, submitted: r.capturedAt };
            grouped[key].numbers.push(r.phoneNumber);
        });
        res.json(Object.values(grouped).sort((a, b) => new Date(b.submitted) - new Date(a.submitted)));
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

app.delete('/api/admin/mtn-verifications/:id', auth, admin, async (req, res) => {
    try {
        await MtnVerification.findByIdAndDelete(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// ── Clean domain redirects ─────────────────────────────────────────────────
// These make jdyoungsterent.com/shop, /jobs, /services etc. redirect cleanly
// to the Django site — so you advertise a professional short URL publicly.
app.get('/shop', (req, res) => {
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/shop/');
});
app.get('/jobs', (req, res) => {
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/jobs-arena/');
});
app.get('/services', (req, res) => {
    // Jobs Arena Browse tab — where service providers are listed
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/jobs-arena/');
});
app.get('/list-service', (req, res) => {
    // Deep link with query param to auto-open the "List a service" modal
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/jobs-arena/?action=list-service');
});
app.get('/find-work', (req, res) => {
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/jobs-arena/');
});
app.get('/scholarships', (req, res) => {
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/jobs-arena/?type=scholarship');
});
app.get('/marketplace', (req, res) => {
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/shop/');
});
app.get('/sell', (req, res) => {
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/shop/add-product/');
});
app.get('/add-product', (req, res) => {
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/shop/add-product/');
});
app.get('/plans', (req, res) => {
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/subscription/');
});
app.get('/subscribe', (req, res) => {
    res.redirect(301, 'https://youngsterentgh.pythonanywhere.com/subscription/');
});

// ── Clean storefront route: GET /:slug/:clientType ───────────────────────────
// Cleanest possible URL: jdyoungsterent.com/youngster-data-shop/Customers
// Must be defined AFTER all other named routes to avoid shadowing them.
app.get('/:slug/:clientType', async (req, res, next) => {
    const slug       = req.params.slug;
    const clientType = req.params.clientType;

    // Skip reserved system paths
    const RESERVED = ['api', 'referral', 'Dashboard', 's', 'Admin', 'favicon.ico',
                       'health', 'webhook', 'static', 'assets', 'public',
                       'shop', 'jobs', 'services', 'marketplace', 'sell', 'add-product',
                       'list-service', 'find-work', 'scholarships', 'plans', 'subscribe'];
    if (RESERVED.includes(slug) || slug.startsWith('_')) return next();

    return handleStorefrontSlug(slug, clientType, res, next);
});

async function handleStorefrontSlug(slug, clientType, res, next) {
    const destUrl    = `${FRONTEND_BASE}/Dashboard/dashboard2.html?store=${encodeURIComponent(slug)}`;

    let storeName = 'Data Shop';
    let storeDesc = 'Buy affordable data bundles here.';
    let storeLogo = '';
    try {
        const store = await StoreSettings.findOne({
            $or: [{ storeSlug: slug.toLowerCase() }, { previousSlugs: slug.toLowerCase() }]
        }).lean();
        if (store) {
            storeName = store.storeName || storeName;
            storeDesc = store.storeDescription || storeDesc;
            storeLogo = store.storeLogo || '';
        } else {
            // Slug not found — not a valid store, skip
            return res.status(404).send('Not found');
        }
    } catch (_) {
        return res.status(404).send('Not found');
    }

    const logoTag = storeLogo ? `<meta property="og:image" content="${storeLogo}">` : '';
    const esc = (s) => String(s || '').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>${esc(storeName)}</title>
  <meta property="og:title"       content="${esc(storeName)}">
  <meta property="og:description" content="${esc(storeDesc)}">
  <meta property="og:type"        content="website">
  <meta property="og:url"         content="${esc(destUrl)}">
  ${logoTag}
  <meta name="twitter:card"  content="summary">
  <meta name="twitter:title" content="${esc(storeName)}">
  <meta http-equiv="refresh" content="0;url=${esc(destUrl)}">
  <script>window.location.replace(${JSON.stringify(destUrl)});</script>
</head>
<body></body>
</html>`);
}

// Same route without clientType — defaults to Customers
app.get('/:slug', async (req, res, next) => {
    const slug = req.params.slug;
    const RESERVED = ['api', 'referral', 'Dashboard', 's', 'Admin', 'favicon.ico',
                       'health', 'webhook', 'static', 'assets', 'public',
                       'shop', 'jobs', 'services', 'marketplace', 'sell', 'add-product',
                       'list-service', 'find-work', 'scholarships', 'plans', 'subscribe'];
    if (RESERVED.includes(slug) || slug.startsWith('_')) return next();
    return handleStorefrontSlug(slug, req.query.client || 'Customers', res, next);
});

// ==================== START SERVER ====================
// On Vercel, module.exports = app is used and listen is not called.
// ── GIVEAWAY ──────────────────────────────────────────────────────────────────
const GiveawayCode = require('./models/GiveawayCode');

// Generate a unique YNG-XXXX-XXXX code
function generateGiveawayCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to avoid confusion
    const rand = (n) => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    return `YNG-${rand(4)}-${rand(4)}`;
}

async function createGiveawayCode(bundleGB, source, triggeredByUserId = null, triggeredByOrderId = null, note = '') {
    let code, exists;
    let attempts = 0;
    do {
        code = generateGiveawayCode();
        exists = await GiveawayCode.findOne({ code });
        attempts++;
    } while (exists && attempts < 10);
    if (exists) throw new Error('Could not generate unique code after 10 attempts');
    return GiveawayCode.create({ code, bundleGB, source, triggeredByUserId, triggeredByOrderId, note });
}

// Admin: generate a batch of codes
app.post('/api/giveaway/generate', auth, admin, async (req, res) => {
    try {
        const count = Math.min(parseInt(req.body.count) || 1, 100);
        const bundleGB = parseInt(req.body.bundleGB) || 1;
        const note = req.body.note || '';
        const expiresAt = req.body.expiresAt ? new Date(req.body.expiresAt) : null;
        const codes = await Promise.all(
            Array.from({ length: count }, () =>
                createGiveawayCode(bundleGB, 'manual', null, null, note).then(async gc => {
                    if (expiresAt) { gc.expiresAt = expiresAt; await gc.save(); }
                    return { code: gc.code, bundleGB: gc.bundleGB };
                })
            )
        );
        return res.json({ success: true, generated: codes.length, codes });
    } catch (err) {
        console.error('[Giveaway] generate error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// Public: get giveaway code awarded for a specific transaction (shown on success screen)
app.get('/api/giveaway/for-transaction/:txid', async (req, res) => {
    try {
        const { txid } = req.params;
        if (!txid) return res.json({ found: false });
        const PaymentTransaction = require('./models/PaymentTransaction');
        const txn = await PaymentTransaction.findById(txid).lean();
        if (!txn) return res.json({ found: false });
        // Find the order linked to this transaction
        const order = await Order.findOne({
            $or: [
                { _id: txn.orderId },
                { phoneNumber: txn.phoneNumber },
                { beneficiary: txn.metadata?.beneficiary || txn.phoneNumber }
            ]
        }).sort({ createdAt: -1 }).lean();
        if (!order) return res.json({ found: false });
        // Find a giveaway code triggered by this order
        const gc = await GiveawayCode.findOne({
            triggeredByOrderId: order._id,
            used: false
        }).lean();
        if (!gc) return res.json({ found: false });
        return res.json({ found: true, code: gc.code, bundleGB: gc.bundleGB });
    } catch (err) {
        console.error('[Giveaway] for-transaction error:', err.message);
        return res.json({ found: false });
    }
});
// ── Giveaway global on/off toggle (admin-controlled) ─────────────────────────
let _giveawayEnabled = true;

(async function loadGiveawayState() {
    try {
        const doc = await StoreSettings.findOne({ storeSlug: '__giveaway_global__' }).lean();
        if (doc && typeof doc.giveawayEnabled === 'boolean') {
            _giveawayEnabled = doc.giveawayEnabled;
            console.log(`[Giveaway] Loaded state: ${_giveawayEnabled ? 'enabled' : 'disabled'}`);
        }
    } catch (e) { /* use default on */ }
})();

// Django→Render: count today's completed orders for an agent by phone/email
// Used by the Django giveaway page to combine order counts from both platforms.
app.get('/api/agent-orders-today', async (req, res) => {
    try {
        const { phone, email, date, secret } = req.query;
        const expectedSecret = process.env.SELLER_SYNC_SECRET || '';
        if (!expectedSecret || secret !== expectedSecret) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        if (!phone && !email) return res.json({ count: 0 });

        // Find the user by phone or email
        const userQuery = [];
        if (phone) userQuery.push({ phone: phone.replace(/\D/g, '') });
        if (phone) userQuery.push({ phone: '0' + phone.replace(/^233/, '').replace(/\D/g, '') });
        if (email) userQuery.push({ email: email.toLowerCase() });
        const user = await User.findOne({ $or: userQuery }).lean();
        if (!user) return res.json({ count: 0 });

        // Count today's orders
        const targetDate = date ? new Date(date) : new Date();
        const startOfDay = new Date(targetDate);
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date(targetDate);
        endOfDay.setHours(23, 59, 59, 999);

        const count = await Order.countDocuments({
            userId: user._id,
            createdAt: { $gte: startOfDay, $lte: endOfDay },
            status: { $in: ['Completed', 'Processing', 'complete'] }
        });
        return res.json({ count });
    } catch (err) {
        console.error('[agent-orders-today]', err.message);
        return res.json({ count: 0 });
    }
});

// Public: check guest eligibility — 1+ order today by guestSessionId
app.get('/api/giveaway/guest-eligibility', async (req, res) => {
    try {
        const { guestSessionId, store } = req.query;
        if (!guestSessionId || !store) {
            return res.json({ eligible: false, ordersToday: 0, ordersNeeded: 1, progressPct: 0 });
        }
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const ordersToday = await Order.countDocuments({
            guestSessionId,
            storeSlug: store,
            createdAt: { $gte: startOfToday },
            status: { $in: ['Completed', 'Processing', 'complete'] }
        });
        const eligible = ordersToday >= 1;
        return res.json({
            eligible,
            ordersToday,
            ordersNeeded: Math.max(0, 1 - ordersToday),
            progressPct: Math.min(100, ordersToday * 100)
        });
    } catch (err) {
        return res.json({ eligible: false, ordersToday: 0, ordersNeeded: 1, progressPct: 0 });
    }
});

// Public: check if giveaway is currently enabled
app.get('/api/giveaway/status', async (req, res) => {
    return res.json({ enabled: _giveawayEnabled });
});

// Admin: enable or disable the giveaway page
app.post('/api/giveaway/toggle', auth, admin, async (req, res) => {
    try {
        const { enabled } = req.body;
        if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
        _giveawayEnabled = enabled;
        await StoreSettings.findOneAndUpdate(
            { storeSlug: '__giveaway_global__' },
            { $set: { giveawayEnabled: enabled } },
            { upsert: true, new: true }
        );
        console.log(`[Giveaway] Admin ${enabled ? 'enabled' : 'disabled'} giveaway page`);
        return res.json({ success: true, enabled });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.post('/api/giveaway/validate-code', async (req, res) => {
    try {
        if (!_giveawayEnabled) return res.json({ valid: false, error: 'Giveaway is currently unavailable. Check back later.' });
        const { code } = req.body || {};
        if (!code) return res.status(400).json({ valid: false, error: 'No code provided' });
        const gc = await GiveawayCode.findOne({ code: code.trim().toUpperCase() });
        if (!gc) return res.json({ valid: false, error: 'Invalid code. Please check and try again.' });
        if (gc.used) return res.json({ valid: false, error: 'This code has already been used.' });
        if (gc.expiresAt && new Date() > gc.expiresAt) return res.json({ valid: false, error: 'This code has expired.' });
        return res.json({ valid: true, bundleGB: gc.bundleGB, code: gc.code });
    } catch (err) {
        console.error('[Giveaway] validate error:', err.message);
        return res.status(500).json({ valid: false, error: 'Server error. Please try again.' });
    }
});

// Public: claim a code (step 2 — submit phone number)
app.post('/api/giveaway/claim', async (req, res) => {
    try {
        const { code, phoneNumber } = req.body || {};
        if (!code || !phoneNumber) return res.status(400).json({ success: false, error: 'Code and phone number are required.' });
        const cleanPhone = String(phoneNumber).replace(/\s+/g, '').replace(/^\+233/, '0');
        if (!/^0[235]\d{8}$/.test(cleanPhone)) {
            return res.status(400).json({ success: false, error: 'Please enter a valid MTN Ghana phone number (e.g. 024XXXXXXX).' });
        }
        // One claim per phone number PER DAY — resets at midnight
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const alreadyClaimedToday = await GiveawayCode.findOne({
            claimedBy: cleanPhone,
            usedAt: { $gte: startOfToday }
        });
        if (alreadyClaimedToday) {
            return res.status(400).json({ success: false, error: 'You have already claimed a giveaway today. Come back tomorrow for a new code!' });
        }
        // Re-validate under a lock — prevents race conditions
        const gc = await GiveawayCode.findOne({ code: code.trim().toUpperCase() });
        if (!gc) return res.status(400).json({ success: false, error: 'Invalid code.' });
        if (gc.used) return res.status(400).json({ success: false, error: 'This code has already been used.' });
        if (gc.expiresAt && new Date() > gc.expiresAt) return res.status(400).json({ success: false, error: 'This code has expired.' });
        // Mark used
        gc.used = true;
        gc.usedAt = new Date();
        gc.claimedBy = cleanPhone;
        await gc.save();
        console.log(`[Giveaway] Code ${gc.code} claimed by ${cleanPhone} — ${gc.bundleGB}GB`);
        return res.json({ success: true, bundleGB: gc.bundleGB, phoneNumber: cleanPhone });
    } catch (err) {
        console.error('[Giveaway] claim error:', err.message);
        return res.status(500).json({ success: false, error: 'Server error. Please try again.' });
    }
});

// Admin: list all codes + claims
// Agent eligibility check — 3+ orders today before 6 PM
app.get('/api/giveaway/eligibility', auth, async (req, res) => {
    try {
        const userId = req.user.id;
        const now = new Date();
        const startOfDay = new Date(now);
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date(now);
        endOfDay.setHours(23, 59, 59, 999);

        const ordersToday = await Order.countDocuments({
            userId,
            createdAt: { $gte: startOfDay, $lte: endOfDay },
            status: { $in: ['Completed', 'Processing', 'complete'] }
        });

        const eligible = ordersToday >= 3;
        const ordersNeeded = Math.max(0, 3 - ordersToday);
        const progressPct = Math.min(100, Math.floor((ordersToday / 3) * 100));

        return res.json({
            eligible,
            ordersToday,
            ordersNeeded,
            progressPct
        });
    } catch (err) {
        console.error('[Giveaway] eligibility error:', err.message);
        return res.status(500).json({ eligible: false, error: 'Could not check eligibility.' });
    }
});

app.get('/api/giveaway/list', auth, admin, async (req, res) => {
    try {
        const filter = {};
        if (req.query.used === 'true') filter.used = true;
        if (req.query.used === 'false') filter.used = false;
        if (req.query.delivered === 'false') { filter.used = true; filter.delivered = false; }
        const codes = await GiveawayCode.find(filter).sort({ createdAt: -1 }).limit(500).lean();
        return res.json({ success: true, total: codes.length, codes });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Admin: mark a claim as delivered
app.post('/api/giveaway/deliver', auth, admin, async (req, res) => {
    try {
        const { code } = req.body || {};
        const gc = await GiveawayCode.findOne({ code: code?.trim().toUpperCase() });
        if (!gc) return res.status(404).json({ error: 'Code not found' });
        gc.delivered = true;
        gc.deliveredAt = new Date();
        await gc.save();
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ── Auto-award giveaway codes on successful orders ────────────────────────
// New tier rules (single order triggers bonus, one per phone per window):
//   5–15 GB  bought TWICE in 7 days    → 1 GB bonus
//   20–50 GB bought 3+ times in 28 days → 2 GB bonus
//   60–100 GB within 60 days            → 3 GB bonus
//   100 GB+  within 150 days            → 5 GB bonus
async function autoAwardGiveaway(order, paymentTransaction) {
    try {
        const phone = order.beneficiary || order.phoneNumber || paymentTransaction?.phoneNumber;
        if (!phone) return;

        function gbFromPackage(pkg) {
            if (!pkg) return 0;
            const m = String(pkg).toLowerCase().match(/(\d+(?:\.\d+)?)\s*(?:gb|g)/);
            return m ? parseFloat(m[1]) : 0;
        }

        const pkg = order.packageName || order.bundleSize || order.bundle_size || order.bundle || '';
        const orderGB = gbFromPackage(pkg);
        if (orderGB < 5) return; // below minimum threshold

        // Look up recent orders for this phone number to check frequency
        const phoneRegex = new RegExp(phone.replace(/[+]/g, '\\+'));

        // ── Tier: 100 GB+ within 150 days → 5 GB ────────────────────────
        if (orderGB >= 100) {
            const since = new Date(Date.now() - 150 * 24 * 60 * 60 * 1000);
            const recent = await GiveawayCode.findOne({
                note: phoneRegex,
                source: 'bonus_100gb',
                createdAt: { $gte: since }
            }).lean();
            if (!recent) {
                const gc = await createGiveawayCode(5, 'bonus_100gb', order.userId, order._id,
                    `Auto: 100GB+ order by ${phone}`);
                console.log(`[Giveaway] 5GB bonus → ${phone} (${orderGB}GB order)`);
            }
            return;
        }

        // ── Tier: 60–100 GB within 60 days → 3 GB ───────────────────────
        if (orderGB >= 60) {
            const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
            const recent = await GiveawayCode.findOne({
                note: phoneRegex,
                source: 'bonus_60gb',
                createdAt: { $gte: since }
            }).lean();
            if (!recent) {
                const gc = await createGiveawayCode(3, 'bonus_60gb', order.userId, order._id,
                    `Auto: 60-100GB order by ${phone}`);
                console.log(`[Giveaway] 3GB bonus → ${phone} (${orderGB}GB order)`);
            }
            return;
        }

        // ── Tier: 20–50 GB — 3+ times in 28 days → 2 GB ─────────────────
        if (orderGB >= 20) {
            const since28 = new Date(Date.now() - 28 * 24 * 60 * 60 * 1000);
            const recentBonus = await GiveawayCode.findOne({
                note: phoneRegex,
                source: 'bonus_20gb',
                createdAt: { $gte: since28 }
            }).lean();
            if (!recentBonus) {
                // Count qualifying orders in last 28 days
                const recentOrders = await Order.find({
                    $or: [{ beneficiary: phone }, { phoneNumber: phone }],
                    status: { $in: ['Completed', 'Processing'] },
                    createdAt: { $gte: since28 }
                }).lean();
                const qualCount = recentOrders.filter(o => {
                    const gb = gbFromPackage(o.packageName || o.bundleSize || o.bundle_size);
                    return gb >= 20 && gb < 60;
                }).length;
                if (qualCount >= 3) {
                    const gc = await createGiveawayCode(2, 'bonus_20gb', order.userId, order._id,
                        `Auto: 20-50GB x${qualCount} in 28d by ${phone}`);
                    console.log(`[Giveaway] 2GB bonus → ${phone} (${qualCount} orders of 20-50GB)`);
                }
            }
            return;
        }

        // ── Tier: 5–15 GB — twice in 7 days → 1 GB ──────────────────────
        if (orderGB >= 5) {
            const since7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
            const recentBonus = await GiveawayCode.findOne({
                note: phoneRegex,
                source: 'bonus_5gb',
                createdAt: { $gte: since7 }
            }).lean();
            if (!recentBonus) {
                const recentOrders = await Order.find({
                    $or: [{ beneficiary: phone }, { phoneNumber: phone }],
                    status: { $in: ['Completed', 'Processing'] },
                    createdAt: { $gte: since7 }
                }).lean();
                const qualCount = recentOrders.filter(o => {
                    const gb = gbFromPackage(o.packageName || o.bundleSize || o.bundle_size);
                    return gb >= 5 && gb <= 15;
                }).length;
                if (qualCount >= 2) {
                    const gc = await createGiveawayCode(1, 'bonus_5gb', order.userId, order._id,
                        `Auto: 5-15GB x${qualCount} in 7d by ${phone}`);
                    console.log(`[Giveaway] 1GB bonus → ${phone} (${qualCount} orders of 5-15GB)`);
                }
            }
        }
    } catch (err) {
        console.error('[Giveaway] autoAwardGiveaway error:', err.message);
    }
}

// Locally, listen on PORT as normal.
if (require.main === module) {
    const PORT = process.env.PORT || 5000;
    app.listen(PORT, () => {
        console.log(`Server running on port ${PORT}`);
        startOrderStatusUpdater();
        startKeepAlive();
    });
}

// ── Keep-alive self-ping ───────────────────────────────────────────────────
// Render free plan spins down after 15 min of inactivity causing 30-50s cold
// starts on login. This pings the health endpoint every 10 minutes to keep
// the server warm. Runs only in production (not locally).
function startKeepAlive() {
    if (process.env.NODE_ENV === 'development') return;
    const backendUrl = process.env.BACKEND_URL || 'https://youngster-backend.onrender.com';
    const INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

    // Randomise the first ping between 1-5 min so multiple dynos don't sync
    const firstPing = Math.floor(Math.random() * 4 * 60 * 1000) + 60 * 1000;

    setTimeout(() => {
        ping();
        setInterval(ping, INTERVAL_MS);
    }, firstPing);

    async function ping() {
        try {
            const res = await fetch(`${backendUrl}/`, { method: 'GET' });
            console.log(`[KeepAlive] Ping OK — status ${res.status}`);
        } catch (err) {
            console.warn('[KeepAlive] Ping failed:', err.message);
        }
    }

    console.log(`[KeepAlive] Started — pinging every 10 minutes to prevent cold starts`);
}

module.exports = app;
