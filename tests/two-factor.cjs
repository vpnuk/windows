'use strict';
const assert = require('assert');
const Module = require('module');

const load = Module._load;
Module._load = function (request, ...rest) {
    if (request === 'axios') return {};
    return load.call(this, request, ...rest);
};
const api = require('../app/renderer/components/vpnukUserApi');
Module._load = load;

// The CI runner's Node predates AbortController; the Electron renderer has it.
global.AbortController = global.AbortController || class { abort() {} };
let calls = [];
const reply = (status, data) => {
    global.fetch = async (url, options) => {
        calls.push({ url, options });
        return { status, text: async () => JSON.stringify(data) };
    };
};
const challenge = { id: 'first', method: 'totp', methods: ['totp', 'email', 'backup_code'], expiresAt: Date.now() + 300000 };
const fails = async (promise, code) => {
    const error = await promise.then(() => assert.fail('expected ' + code), e => e);
    assert.strictEqual(error.code, code);
    return error;
};
const tests = [];
const test = (name, run) => tests.push([name, run]);

test('login without 2FA returns a token and refuses redirects', async () => {
    calls = [];
    reply(200, { access_token: 't', token_type: 'Bearer' });
    assert.deepStrictEqual(await api.fetchToken('a@b.c', 'p'), { token: 't' });
    assert.strictEqual(calls[0].options.redirect, 'error');
    assert(!calls[0].url.includes('?'));
});
test('wrong password is a normal failure, not a challenge', async () => {
    reply(400, { code: 'invalid_grant' });
    const error = await fails(api.fetchToken('a@b.c', 'p'), 'E1001');
    assert(!/two-factor/i.test(error.message));
});
test('a challenge is never treated as signed in', async () => {
        reply(200, { status: 'two_factor_required', challenge_id: 'c', method: 'email',
            available_methods: ['email', 'sms'], access_token: 'ignored', expires_in: 300 });
        const result = await api.fetchToken('a@b.c', 'p');
        assert.strictEqual(result.token, undefined);
        assert.deepStrictEqual(result.challenge.methods, ['email']);
        assert.strictEqual(result.challenge.id, 'c');
});
test('no supported method is reported', async () => {
    reply(200, { status: 'two_factor_required', challenge_id: 'c', available_methods: ['sms'] });
    await fails(api.fetchToken('a@b.c', 'p'), 'E1005');
});
test('code is sent as a string with its leading zero; backup codes keep hyphens', async () => {
    for (const [method, code] of [['totp', '012345'], ['email', '000001'], ['backup_code', 'ab-CD-12']]) {
        calls = [];
        reply(200, { access_token: 't' });
        assert.deepStrictEqual(await api.verifyTwoFactor(challenge, method, code), { token: 't' });
        assert.deepStrictEqual(JSON.parse(calls[0].options.body), { challenge_id: 'first', method, code });
        assert.strictEqual(calls[0].options.redirect, 'error');
    }
});
test('wrong code swaps in the replacement challenge and submits once', async () => {
    calls = [];
    reply(401, { status: 'invalid_2fa_code', challenge_id: 'second', expires_in: 300 });
    const error = await fails(api.verifyTwoFactor(challenge, 'backup_code', 'x'), 'E1004');
    assert.strictEqual(error.challenge.id, 'second');
    assert.strictEqual(error.challenge.method, 'backup_code');
    assert.strictEqual(calls.length, 1);
});
test('consumed, expired, invalid and locked challenges return to sign-in', async () => {
    for (const [status, code] of [['invalid_2fa_code', 'E1004'], ['expired_2fa_challenge', 'E1006'],
        ['invalid_2fa_challenge', 'E1007'], ['two_factor_locked', 'E1008'], ['something_else', 'E1003']]) {
        reply({ expired_2fa_challenge: 410, two_factor_locked: 403 }[status] || 400, { status });
        assert.strictEqual((await fails(api.verifyTwoFactor(challenge, 'totp', '1'), code)).restart, true);
    }
});
test('resend replaces the challenge and respects rate limits', async () => {
    reply(200, { status: 'code_resent', challenge_id: 'third', expires_in: 300 });
    assert.strictEqual((await api.resendTwoFactor(challenge)).id, 'third');
    reply(429, { status: 'resend_rate_limited', retry_after: 45 });
    const error = await fails(api.resendTwoFactor(challenge), 'E1009');
    assert.strictEqual(error.challenge.id, 'first');
    assert(!error.restart);
    assert.strictEqual(error.retryAfter, 45);
    assert(error.message.includes('45 seconds'));
});
test('an unavailable service keeps the challenge and grants nothing', async () => {
    reply(503, {});
    const error = await fails(api.verifyTwoFactor(challenge, 'totp', '1'), 'E3002');
    assert.strictEqual(error.challenge.id, 'first');
    assert(!error.restart);
    await fails(api.fetchToken('a@b.c', 'p'), 'E3002');
});
test('a lockout states how long to wait', async () => {
    reply(403, { status: 'two_factor_locked', retry_after: 600 });
    assert((await fails(api.verifyTwoFactor(challenge, 'totp', '1'), 'E1008')).message.includes('10 minutes'));
});
test('network failure grants nothing and keeps the challenge for a manual retry', async () => {
    global.fetch = async () => { throw new Error('offline'); };
    const error = await fails(api.verifyTwoFactor(challenge, 'totp', '1'), 'E3001');
    assert(!error.restart);
});

(async () => {
    for (const [name, run] of tests) {
        await run();
        console.log('PASS ' + name);
    }
})().catch(error => { console.error(error); process.exit(1); });
