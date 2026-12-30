'use strict';
const axios = require('axios');

const PORTAL_BASE = 'https://vpnuk.info/wp-json/vpnuk/v1';
const WG_API_URL  = 'https://clientcp.vpnuk.info/vpnuk/clients/wg_v2_app_api.php';

// ── Portal sign-in ─────────────────────────────────────────────────────────

// Two-factor authentication follows the VPNUK WP 2FA bridge contract. All codes are
// checked by the server. Never log passwords, codes, challenge IDs or tokens.
const TWO_FACTOR_METHODS = ['totp', 'email', 'backup_code'];

const authError = (code, message, extra) =>
    Object.assign(new Error(`${message} (${code})`), { code }, extra);

const unexpectedResponse = () =>
    authError('E1003', 'Sign-in failed — unexpected response from server. Please try again.');
const wrongCredentials = () => authError('E1001', 'Incorrect email or password.');
const serviceUnavailable = extra => authError('E3002',
    'The sign-in service is temporarily unavailable. Please try again shortly.', extra);

// Seconds the server asks us to wait (0 when it does not say).
const retrySeconds = data => Math.max(0, Math.ceil(Number(data.retry_after ?? data.data?.retry_after) || 0));
const waitText = seconds => seconds > 90 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} seconds`;

// fetch (not axios/XHR) so that a redirect is refused instead of being followed
// with the password or verification code still in the request body.
const authPost = async (route, contentType, body) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const response = await fetch(`${PORTAL_BASE}${route}`, {
            method: 'POST',
            headers: { 'Content-Type': contentType },
            body,
            redirect: 'error',
            credentials: 'omit',
            cache: 'no-store',
            signal: controller.signal,
        });
        const text = await response.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* handled as unexpected */ }
        return { status: response.status, data: data && typeof data === 'object' ? data : {} };
    } catch {
        throw authError('E3001', 'Network error — could not reach VPNUK servers.');
    } finally { clearTimeout(timer); }
};

const readChallenge = (data, fallback = {}) => ({
    id:        data.challenge_id,
    method:    data.method || fallback.method,
    methods:   fallback.methods,
    expiresAt: Date.now() + (Number(data.expires_in) > 0 ? Number(data.expires_in) : 300) * 1000,
});

/**
 * Sign in with VPNUK portal (User Account) credentials.
 * Returns { token } or, when the account needs a second factor, { challenge }.
 * A challenge is NOT a signed-in session.
 */
const fetchToken = async (email, password) => {
    const body = new URLSearchParams({ grant_type: 'password', username: email, password });
    const res = await authPost('/token', 'application/x-www-form-urlencoded', body.toString());

    if (res.status === 503) throw serviceUnavailable();
    if (res.status === 200 && res.data.status === 'two_factor_required') {
        const offered = Array.isArray(res.data.available_methods)
            ? res.data.available_methods : [res.data.method];
        const methods = TWO_FACTOR_METHODS.filter(method => offered.includes(method));
        if (!methods.length) {
            throw authError('E1005', 'Your verification method is not supported by this app. Please contact VPNUK support.');
        }
        if (!res.data.challenge_id) throw unexpectedResponse();
        const method = methods.includes(res.data.method) ? res.data.method : methods[0];
        return { challenge: readChallenge({ ...res.data, method }, { methods }) };
    }
    if (res.status === 200 && res.data.access_token) return { token: res.data.access_token };
    if (res.status === 403 || res.data.code === 'invalid_grant') throw wrongCredentials();
    throw unexpectedResponse();
};

// `restart: true` means the challenge is unusable and the customer must sign in again.
const twoFactorError = (res, challenge) => {
    const data = res.data;
    const status = data.status || data.code;
    const retryAfter = retrySeconds(data);
    const replacement = data.challenge_id && data.challenge_id !== challenge.id
        ? readChallenge(data, challenge) : null;
    if (replacement) replacement.method = challenge.method;
    // An outage says nothing about the challenge: keep it, and let the customer retry.
    if (res.status === 503) return serviceUnavailable({ challenge: replacement || challenge, retryAfter });
    switch (status) {
        case 'invalid_2fa_code':
            return replacement
                ? authError('E1004', 'Incorrect verification code. Please try again.', { challenge: replacement, retryAfter })
                : authError('E1004', 'Incorrect verification code. Please sign in again.', { restart: true });
        case 'expired_2fa_challenge':
            return authError('E1006', 'Your verification request expired. Please sign in again.', { restart: true });
        case 'invalid_2fa_challenge':
            return authError('E1007', 'Your verification request is no longer valid. Please sign in again.', { restart: true });
        case 'two_factor_locked':
            return authError('E1008', 'Verification is temporarily locked after too many attempts. ' +
                `Please try again ${retryAfter ? `in ${waitText(retryAfter)}` : 'later'}.`, { restart: true });
        case 'resend_rate_limited':
            return authError('E1009',
                `Please wait ${retryAfter ? waitText(retryAfter) : 'a little'} before trying again.`,
                { challenge: replacement || challenge, retryAfter });
        case 'invalid_grant':
            return Object.assign(wrongCredentials(), { restart: true });
        default:
            return Object.assign(unexpectedResponse(), { restart: true });
    }
};

/** Submit a code. The code stays a string so leading zeroes are preserved. */
const verifyTwoFactor = async (challenge, method, code) => {
    const res = await authPost('/2fa/verify', 'application/json',
        JSON.stringify({ challenge_id: challenge.id, method, code: String(code) }));
    if (res.status === 200 && res.data.access_token && !res.data.status) {
        return { token: res.data.access_token };
    }
    throw twoFactorError(res, { ...challenge, method });
};

/** Request a new email code. Returns the challenge to use from now on. */
const resendTwoFactor = async challenge => {
    const res = await authPost('/2fa/resend', 'application/json',
        JSON.stringify({ challenge_id: challenge.id, method: 'email' }));
    if (res.status === 200 && res.data.status === 'code_resent') {
        return readChallenge({ ...res.data, challenge_id: res.data.challenge_id || challenge.id, method: 'email' }, challenge);
    }
    throw twoFactorError(res, { ...challenge, method: 'email' });
};

/**
 * Fetch all subscriptions for a signed-in user.
 * Returns an array of subscription objects.
 */
const fetchSubscriptions = async (token) => {
    let res;
    try {
        res = await axios.get(`${PORTAL_BASE}/subscriptions`, {
            headers: { Authorization: `Bearer ${token}` },
            validateStatus: () => true,
            timeout: 15000,
        });
    } catch {
        throw Object.assign(
            new Error('Network error fetching subscriptions. (E3001)'),
            { code: 'E3001' }
        );
    }

    if (!Array.isArray(res.data)) {
        throw Object.assign(
            new Error('Unexpected response from subscriptions API. Please try again. (E1003)'),
            { code: 'E1003' }
        );
    }

    return res.data;
};

/**
 * Returns true if the subscription is currently active.
 */
const isSubActive = (sub) => sub?.status === 'active';

/**
 * Build the renewal URL for a subscription.
 * Uses the WooCommerce subscription ID when available.
 */
const renewalUrl = (subId) =>
    subId
        ? `https://www.vpnuk.net/my-account/view-subscription/${subId}/`
        : 'https://www.vpnuk.net/my-account/subscriptions/';

// ── VPN Account status check (WireGuard only) ─────────────────────────────

/**
 * Check if a VPN Account (direct VPN credentials) subscription is active.
 * Calls check_status on the WireGuard API.
 *
 * Returns: { active: bool, subscriptionId: string|null, isDedicated: bool }
 * On network error: returns { active: true } — fail-open, don't block unnecessarily.
 */
const checkVpnAccountStatus = async (login, password) => {
    try {
        const params = new URLSearchParams({
            action:   'check_status',
            username: login,
            password,
        });
        const res = await axios.post(WG_API_URL, params.toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            validateStatus: () => true,
            timeout: 12000,
        });

        const data = res.data || {};
        if (typeof data.active === 'boolean' && !data.active) {
            return {
                active:         false,
                subscriptionId: data.subscription_id ?? null,
                isDedicated:    data.is_dedicated     ?? true,
            };
        }
        return { active: true };
    } catch {
        // Network error — fail-open so we don't block on a bad connection
        return { active: true };
    }
};

module.exports = { fetchToken, verifyTwoFactor, resendTwoFactor, fetchSubscriptions, isSubActive, renewalUrl, checkVpnAccountStatus };
