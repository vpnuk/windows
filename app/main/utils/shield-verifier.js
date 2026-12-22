'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const dns = require('dns');
const net = require('net');
const {
    SHIELD_CONTROL_NAME,
    SHIELD_CONTROL_IP,
    SHIELD_MODULES,
    SHIELD_STATUS,
    shieldDnsForMask,
    normalizeShieldSettings,
    computeShieldMask,
    getEnableAllState,
} = require('../../modules/shield');

const SOCKET_TIMEOUT_MS = 1800;
const OVERALL_DEADLINE_MS = 7000;
const TYPE_A = 1;
const CLASS_IN = 1;

function encodeDomainName(name) {
    const labels = String(name).replace(/\.$/, '').split('.');
    const parts = [];
    for (const label of labels) {
        const buf = Buffer.from(label, 'ascii');
        if (!buf.length || buf.length > 63) throw new Error('Invalid DNS label.');
        parts.push(Buffer.from([buf.length]), buf);
    }
    parts.push(Buffer.from([0]));
    return Buffer.concat(parts);
}

function buildDnsQuery(name, txId = crypto.randomBytes(2).readUInt16BE(0)) {
    const header = Buffer.alloc(12);
    header.writeUInt16BE(txId, 0);
    header.writeUInt16BE(0x0100, 2); // Standard query, RD=1
    header.writeUInt16BE(1, 4);      // QDCOUNT=1
    const qname = encodeDomainName(name);
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(TYPE_A, 0);
    tail.writeUInt16BE(CLASS_IN, 2);
    return { txId, packet: Buffer.concat([header, qname, tail]) };
}

function decodeDomainName(buf, offset) {
    const labels = [];
    let pos = offset;
    let jumped = false;
    let endOffset = offset;
    let steps = 0;

    while (pos < buf.length) {
        if (++steps > 64) throw new Error('DNS name compression loop.');
        const len = buf[pos];
        if (len === 0) {
            if (!jumped) endOffset = pos + 1;
            return { name: labels.join('.').toLowerCase(), nextOffset: endOffset };
        }
        if ((len & 0xc0) === 0xc0) {
            if (pos + 1 >= buf.length) throw new Error('Truncated DNS pointer.');
            const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
            if (ptr >= buf.length) throw new Error('Out-of-bounds DNS pointer.');
            if (!jumped) endOffset = pos + 2;
            pos = ptr;
            jumped = true;
        } else if ((len & 0xc0) !== 0) {
            throw new Error('Invalid DNS label flags.');
        } else {
            if (pos + 1 + len > buf.length) throw new Error('Truncated DNS label.');
            labels.push(buf.slice(pos + 1, pos + 1 + len).toString('ascii'));
            pos += 1 + len;
        }
    }
    throw new Error('Unterminated DNS name.');
}

function parseDnsResponse(buf, expectedTxId, expectedName) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) {
        throw new Error('Malformed DNS response: too short.');
    }
    const txId = buf.readUInt16BE(0);
    if (txId !== expectedTxId) throw new Error('DNS transaction ID mismatch.');
    const flags = buf.readUInt16BE(2);
    const qr = (flags >> 15) & 1;
    if (qr !== 1) throw new Error('DNS packet is not a response.');
    const truncated = Boolean((flags >> 9) & 1);
    const rcode = flags & 0x0f;
    const qdcount = buf.readUInt16BE(4);
    const ancount = buf.readUInt16BE(6);

    if (qdcount !== 1) throw new Error('Unexpected DNS question count.');
    let offset = 12;
    const q = decodeDomainName(buf, offset);
    offset = q.nextOffset;
    if (offset + 4 > buf.length) throw new Error('Truncated DNS question.');
    const qtype = buf.readUInt16BE(offset);
    const qclass = buf.readUInt16BE(offset + 2);
    offset += 4;

    if (q.name !== expectedName.toLowerCase() || qtype !== TYPE_A || qclass !== CLASS_IN) {
        throw new Error('DNS question mismatch.');
    }

    const answers = [];
    for (let i = 0; i < ancount; i++) {
        const rrName = decodeDomainName(buf, offset);
        offset = rrName.nextOffset;
        if (offset + 10 > buf.length) throw new Error('Truncated DNS answer header.');
        const type = buf.readUInt16BE(offset);
        const cls = buf.readUInt16BE(offset + 2);
        const rdlength = buf.readUInt16BE(offset + 8);
        offset += 10;
        if (offset + rdlength > buf.length) throw new Error('Truncated DNS answer rdata.');
        if (type === TYPE_A && cls === CLASS_IN && rdlength === 4) {
            const ip = `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
            answers.push({ name: rrName.name, type, cls, ip });
        }
        offset += rdlength;
    }

    return { txId, truncated, rcode, answers };
}

function queryUdp(serverIp, packet, expectedTxId, expectedName, timeoutMs) {
    return new Promise((resolve, reject) => {
        const socket = dgram.createSocket('udp4');
        let settled = false;
        const finish = (err, res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { socket.close(); } catch {}
            if (err) reject(err);
            else resolve(res);
        };
        const timer = setTimeout(() => {
            const err = new Error('DNS UDP query timed out.');
            err.code = 'ETIMEDOUT';
            finish(err);
        }, timeoutMs);

        socket.on('error', err => finish(err));
        socket.on('message', (msg, rinfo) => {
            if (rinfo.address !== serverIp || rinfo.port !== 53) return;
            try {
                finish(null, parseDnsResponse(msg, expectedTxId, expectedName));
            } catch (err) {
                err.code = 'EMALFORMED';
                finish(err);
            }
        });
        socket.send(packet, 53, serverIp, err => {
            if (err) finish(err);
        });
    });
}

function queryTcp(serverIp, packet, expectedTxId, expectedName, timeoutMs) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: serverIp, port: 53 });
        let settled = false;
        let chunks = Buffer.alloc(0);
        const finish = (err, res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { socket.destroy(); } catch {}
            if (err) reject(err);
            else resolve(res);
        };
        const timer = setTimeout(() => {
            const err = new Error('DNS TCP query timed out.');
            err.code = 'ETIMEDOUT';
            finish(err);
        }, timeoutMs);

        socket.on('error', err => finish(err));
        socket.on('connect', () => {
            const framed = Buffer.alloc(2 + packet.length);
            framed.writeUInt16BE(packet.length, 0);
            packet.copy(framed, 2);
            socket.write(framed);
        });
        socket.on('data', chunk => {
            chunks = Buffer.concat([chunks, chunk]);
            if (chunks.length < 2) return;
            const expectedLen = chunks.readUInt16BE(0);
            if (chunks.length < 2 + expectedLen) return;
            const body = chunks.slice(2, 2 + expectedLen);
            try {
                finish(null, parseDnsResponse(body, expectedTxId, expectedName));
            } catch (err) {
                err.code = 'EMALFORMED';
                finish(err);
            }
        });
        socket.on('end', () => {
            if (!settled) {
                const err = new Error('DNS TCP connection closed early.');
                err.code = 'ECONNRESET';
                finish(err);
            }
        });
    });
}

async function defaultQueryResolver(serverIp, name, timeoutMs) {
    const { txId, packet } = buildDnsQuery(name);
    const udp = await queryUdp(serverIp, packet, txId, name, timeoutMs);
    if (!udp.truncated) return udp;
    const tcpReq = buildDnsQuery(name);
    const tcp = await queryTcp(serverIp, tcpReq.packet, tcpReq.txId, name, timeoutMs);
    if (tcp.truncated) {
        const err = new Error('DNS TCP response remained truncated.');
        err.code = 'EMALFORMED';
        throw err;
    }
    return tcp;
}

function defaultSystemControlCheck(timeoutMs) {
    return new Promise(resolve => {
        let settled = false;
        const done = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => done({ ok: false, reason: 'System DNS control timed out.' }), timeoutMs);
        dns.lookup(SHIELD_CONTROL_NAME, { family: 4, all: true }, (err, addresses) => {
            if (err || !Array.isArray(addresses)) {
                return done({ ok: false, reason: 'System DNS control resolution failed.' });
            }
            const ips = addresses.map(a => a.address);
            const matched = ips.includes(SHIELD_CONTROL_IP);
            done({
                ok: matched,
                reason: matched ? null : 'System DNS control did not return the expected Shield control address.',
            });
        });
    });
}

function isUnreachableError(err) {
    const code = err?.code || '';
    return ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED', 'ECONNRESET'].includes(code);
}

async function evaluateResolver(serverIp, settings, queryFn, deadlineAt) {
    const remaining = () => Math.max(100, Math.min(SOCKET_TIMEOUT_MS, deadlineAt - Date.now()));
    if (Date.now() >= deadlineAt) {
        return { state: 'unreachable', controlValid: false, categories: {}, reason: 'Probe deadline exceeded.' };
    }

    let controlResp;
    try {
        controlResp = await queryFn(serverIp, SHIELD_CONTROL_NAME, remaining());
    } catch (err) {
        return {
            state: isUnreachableError(err) ? 'unreachable' : 'policy_error',
            controlValid: false,
            categories: {},
            reason: isUnreachableError(err) ? 'Resolver unreachable.' : (err.message || 'Malformed control response.'),
        };
    }

    const controlAnswers = Array.isArray(controlResp?.answers) ? controlResp.answers : [];
    const controlOk = controlResp?.rcode === 0
        && controlAnswers.some(a => a.ip === SHIELD_CONTROL_IP);
    if (!controlOk) {
        return {
            state: 'policy_error',
            controlValid: false,
            categories: {},
            reason: 'Control record did not return the expected Shield test address.',
        };
    }

    const categories = {};
    let allMatched = true;
    for (const mod of SHIELD_MODULES) {
        if (Date.now() >= deadlineAt) {
            return { state: 'unreachable', controlValid: true, categories, reason: 'Probe deadline exceeded.' };
        }
        const enabled = Boolean(settings[mod.key]);
        try {
            const resp = await queryFn(serverIp, mod.testName, remaining());
            const answers = Array.isArray(resp?.answers) ? resp.answers : [];
            if (enabled) {
                // Enabled category MUST return valid NXDOMAIN (RCODE 3).
                const ok = resp?.rcode === 3;
                categories[mod.key] = {
                    enabled: true,
                    ok,
                    reason: ok ? null : `Expected NXDOMAIN (RCODE 3), received RCODE ${resp?.rcode}.`,
                };
            } else {
                // Disabled category within a non-zero mask MUST resolve normally with an A record.
                const ok = resp?.rcode === 0 && answers.length > 0;
                categories[mod.key] = {
                    enabled: false,
                    ok,
                    reason: ok ? null : `Expected normal A record for disabled category, received RCODE ${resp?.rcode}.`,
                };
            }
            if (!categories[mod.key].ok) allMatched = false;
        } catch (err) {
            categories[mod.key] = {
                enabled,
                ok: false,
                reason: err.message || 'Category query failed.',
            };
            allMatched = false;
        }
    }

    return {
        state: allMatched ? 'verified' : 'policy_error',
        controlValid: true,
        categories,
        reason: allMatched ? null : 'One or more Shield categories did not match the requested policy.',
    };
}

async function verifyShield({
    shieldSettings,
    queryResolver = defaultQueryResolver,
    systemControlCheck = defaultSystemControlCheck,
    deadlineMs = OVERALL_DEADLINE_MS,
    isCancelled = () => false,
}) {
    const startedAt = Date.now();
    const deadlineAt = startedAt + deadlineMs;
    const settings = normalizeShieldSettings(shieldSettings);
    const mask = computeShieldMask(settings);
    const selectedCount = getEnableAllState(settings).selectedCount;

    if (mask === 0) {
        return {
            status: SHIELD_STATUS.disabled,
            reason: null,
            requestedMask: 0,
            appliedMask: 0,
            selectedCount: 0,
            modules: Object.fromEntries(SHIELD_MODULES.map(m => [m.key, { enabled: false, status: SHIELD_STATUS.disabled }])),
            resolvers: { primary: null, secondary: null },
            systemControlValid: null,
            elapsedMs: Date.now() - startedAt,
        };
    }

    const pair = shieldDnsForMask(mask);
    const [primaryRes, secondaryRes, sysRes] = await Promise.all([
        evaluateResolver(pair.primary, settings, queryResolver, deadlineAt),
        evaluateResolver(pair.secondary, settings, queryResolver, deadlineAt),
        systemControlCheck(Math.max(100, Math.min(SOCKET_TIMEOUT_MS, deadlineAt - Date.now()))),
    ]);

    if (isCancelled()) return null;

    const systemControlValid = Boolean(sysRes?.ok);
    const states = [primaryRes.state, secondaryRes.state];

    let status;
    let reason = null;

    if (states.every(s => s === 'unreachable')) {
        status = SHIELD_STATUS.unavailable;
        reason = 'Neither Shield DNS resolver could be reached through the tunnel.';
    } else if (states.includes('policy_error')) {
        // Never hide a policy error on a reachable resolver behind the other resolver passing.
        status = SHIELD_STATUS.verificationFailed;
        reason = primaryRes.state === 'policy_error' ? primaryRes.reason : secondaryRes.reason;
    } else if (!systemControlValid) {
        status = SHIELD_STATUS.verificationFailed;
        reason = sysRes?.reason || 'Windows system resolver did not confirm the Shield control record.';
    } else if (states.every(s => s === 'verified')) {
        status = SHIELD_STATUS.active;
    } else {
        status = SHIELD_STATUS.degraded;
        reason = primaryRes.state === 'unreachable'
            ? 'Primary Shield resolver unreachable; secondary resolver verified.'
            : 'Secondary Shield resolver unreachable; primary resolver verified.';
    }

    const modules = {};
    for (const mod of SHIELD_MODULES) {
        const enabled = Boolean(settings[mod.key]);
        if (!enabled) {
            modules[mod.key] = { enabled: false, status: SHIELD_STATUS.disabled };
            continue;
        }
        const pCat = primaryRes.categories[mod.key];
        const sCat = secondaryRes.categories[mod.key];
        const anyError = (pCat && !pCat.ok) || (sCat && !sCat.ok);
        if (status === SHIELD_STATUS.unavailable) {
            modules[mod.key] = { enabled: true, status: SHIELD_STATUS.unavailable };
        } else if (anyError || !systemControlValid || states.includes('policy_error')) {
            modules[mod.key] = { enabled: true, status: SHIELD_STATUS.verificationFailed };
        } else if (status === SHIELD_STATUS.degraded) {
            modules[mod.key] = { enabled: true, status: SHIELD_STATUS.degraded };
        } else {
            modules[mod.key] = { enabled: true, status: SHIELD_STATUS.active };
        }
    }

    return {
        status,
        reason,
        requestedMask: mask,
        appliedMask: mask,
        selectedCount,
        modules,
        resolvers: {
            primary: { ip: pair.primary, state: primaryRes.state, controlValid: primaryRes.controlValid },
            secondary: { ip: pair.secondary, state: secondaryRes.state, controlValid: secondaryRes.controlValid },
        },
        systemControlValid,
        elapsedMs: Date.now() - startedAt,
    };
}

module.exports = {
    buildDnsQuery,
    parseDnsResponse,
    verifyShield,
    SOCKET_TIMEOUT_MS,
    OVERALL_DEADLINE_MS,
};
