'use strict';

const { VpnType } = require('./constants');
const { applyWireGuardBypass, bypassPrefixes, parseCidr } = require('./ip-bypass');

const SHIELD_CONTROL_NAME = 'allowed.shield-test.test';
const SHIELD_CONTROL_IP = '192.0.2.10';

const SHIELD_MODULES = [
    {
        key: 'ads',
        bit: 1,
        label: 'Ad Blocker',
        description: 'Blocks known advertising domains via DNS filtering.',
        testName: 'ads.shield-test.test',
    },
    {
        key: 'trackers',
        bit: 2,
        label: 'Anti-Tracker',
        description: 'Blocks known tracking, analytics, and telemetry domains via DNS filtering.',
        testName: 'trackers.shield-test.test',
    },
    {
        key: 'malware',
        bit: 4,
        label: 'Malware Protection',
        description: 'Blocks known malware domains via DNS filtering (not an antivirus scanner).',
        testName: 'malware.shield-test.test',
    },
    {
        key: 'phishing',
        bit: 8,
        label: 'Phishing Protection',
        description: 'Blocks known phishing and fraudulent domains via DNS filtering.',
        testName: 'phishing.shield-test.test',
    },
];

const SHIELD_STATUS = {
    disabled: 'Disabled',
    ready: 'Ready',
    applying: 'Applying',
    active: 'Active',
    degraded: 'Degraded',
    unavailable: 'Unavailable',
    verificationFailed: 'Verification failed',
    customDnsActive: 'Custom DNS active',
};

const SHIELD_SUPPORTED_PROTOCOLS = new Set([
    VpnType.OpenVPN.label,
    VpnType.WireGuard.label,
    VpnType.AmneziaWG.label,
]);

function defaultShieldSettings() {
    return {
        ads: false,
        trackers: false,
        malware: false,
        phishing: false,
        savedCustomDns: null,
    };
}

function normalizeShieldSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        ads: Boolean(src.ads),
        trackers: Boolean(src.trackers),
        malware: Boolean(src.malware),
        phishing: Boolean(src.phishing),
        savedCustomDns: src.savedCustomDns && typeof src.savedCustomDns === 'object'
            ? { ...src.savedCustomDns }
            : null,
    };
}

function computeShieldMask(settings) {
    const s = normalizeShieldSettings(settings);
    return (s.ads ? 1 : 0)
        | (s.trackers ? 2 : 0)
        | (s.malware ? 4 : 0)
        | (s.phishing ? 8 : 0);
}

function shieldDnsForMask(mask) {
    if (!Number.isInteger(mask) || mask < 0 || mask > 15) {
        throw new Error(`Invalid VPNUK Shield mask: ${mask}`);
    }
    if (mask === 0) return null;
    const primary = `10.250.10.${mask}`;
    const secondary = `10.250.11.${mask}`;
    return { primary, secondary, servers: [primary, secondary] };
}

function getEnableAllState(settings) {
    const s = normalizeShieldSettings(settings);
    const selectedCount = (s.ads ? 1 : 0)
        + (s.trackers ? 1 : 0)
        + (s.malware ? 1 : 0)
        + (s.phishing ? 1 : 0);
    return {
        selectedCount,
        allEnabled: selectedCount === 4,
        noneEnabled: selectedCount === 0,
        isPartial: selectedCount > 0 && selectedCount < 4,
    };
}

function applyEnableAll(settings, enabled) {
    const s = normalizeShieldSettings(settings);
    const flag = Boolean(enabled);
    return {
        ...s,
        ads: flag,
        trackers: flag,
        malware: flag,
        phishing: flag,
    };
}

function hasCustomDns(profile) {
    const val = profile?.details?.dns?.value;
    return Array.isArray(val) && val.length > 0;
}

function evaluateShieldSupport(vpnType, server) {
    if (!SHIELD_SUPPORTED_PROTOCOLS.has(vpnType)) {
        return {
            available: false,
            reason: `VPNUK Shield is unavailable on ${vpnType || 'this protocol'}.`,
        };
    }
    const meta = server?.shield;
    if (meta && typeof meta === 'object') {
        if (meta.available === false) {
            return {
                available: false,
                reason: 'VPNUK Shield is not available on this server.',
            };
        }
        if (Array.isArray(meta.excludedProtocols) && meta.excludedProtocols.includes(vpnType)) {
            return {
                available: false,
                reason: `VPNUK Shield is not available for ${vpnType} on this server.`,
            };
        }
    }
    return { available: true, reason: null };
}

function resolveEffectiveDns(profile, baselineDns = []) {
    const settings = normalizeShieldSettings(profile?.shield);
    const requestedMask = computeShieldMask(settings);
    const support = evaluateShieldSupport(profile?.vpnType, profile?.server);
    const baseline = Array.isArray(baselineDns) ? [...baselineDns] : [];

    if (hasCustomDns(profile)) {
        return {
            mode: 'custom',
            dns: [...profile.details.dns.value],
            primary: null,
            secondary: null,
            shieldMask: 0,
            requestedMask,
            customDnsConflict: requestedMask > 0,
            support,
        };
    }

    if (requestedMask === 0) {
        return {
            mode: 'baseline',
            dns: baseline,
            primary: null,
            secondary: null,
            shieldMask: 0,
            requestedMask: 0,
            customDnsConflict: false,
            support,
        };
    }

    if (!support.available) {
        return {
            mode: 'unavailable',
            dns: baseline,
            primary: null,
            secondary: null,
            shieldMask: 0,
            requestedMask,
            customDnsConflict: false,
            support,
        };
    }

    const pair = shieldDnsForMask(requestedMask);
    return {
        mode: 'shield',
        dns: [...pair.servers],
        primary: pair.primary,
        secondary: pair.secondary,
        shieldMask: requestedMask,
        requestedMask,
        customDnsConflict: false,
        support,
    };
}

function intervalCidrs(start, end) {
    const toIp = n => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.');
    const result = [];
    while (start <= end) {
        let bits = 32;
        while (bits > 0 && start % 2 ** (33 - bits) === 0 && start + 2 ** (33 - bits) - 1 <= end) bits--;
        result.push(`${toIp(start)}/${bits}`);
        start += 2 ** (32 - bits);
    }
    return result;
}

function filterBypassForShield(bypassIps, effective) {
    const prefixes = bypassPrefixes(bypassIps);
    if (!prefixes.length || effective?.mode !== 'shield') return prefixes;
    const protectedHosts = [`${effective.primary}/32`, `${effective.secondary}/32`].map(parseCidr);
    const out = [];
    for (const prefix of prefixes) {
        const base = parseCidr(prefix);
        let ranges = [[base.start, base.end]];
        for (const host of protectedHosts) {
            ranges = ranges.flatMap(([start, end]) => {
                if (host.end < start || host.start > end) return [[start, end]];
                const pieces = [];
                if (host.start > start) pieces.push([start, host.start - 1]);
                if (host.end < end) pieces.push([host.end + 1, end]);
                return pieces;
            });
        }
        for (const [start, end] of ranges) out.push(...intervalCidrs(start, end));
    }
    return [...new Set(out)];
}

function applyShieldToWireGuardConfig(conf, effective, bypassIps) {
    const effectiveBypass = filterBypassForShield(bypassIps, effective);
    let result = applyWireGuardBypass(conf, effectiveBypass);

    if (effective?.mode === 'shield') {
        const dnsValue = `${effective.primary}, ${effective.secondary}`;
        const dnsMatch = /^DNS\s*=.*$/m;
        result = dnsMatch.test(result)
            ? result.replace(dnsMatch, `DNS = ${dnsValue}`)
            : result.replace(/(\[Interface\]\s*\r?\n)/, `$1DNS = ${dnsValue}\n`);

        const requiredHosts = [`${effective.primary}/32`, `${effective.secondary}/32`];
        result = result.replace(/^AllowedIPs\s*=\s*(.+)$/gm, (_, allowed) => {
            const entries = allowed.split(',').map(s => s.trim()).filter(Boolean);
            for (const host of requiredHosts) {
                if (!entries.includes(host)) entries.push(host);
            }
            return `AllowedIPs = ${entries.join(', ')}`;
        });
    }

    return result;
}

function buildDisconnectedShieldState(profile) {
    const settings = normalizeShieldSettings(profile?.shield);
    const mask = computeShieldMask(settings);
    const support = evaluateShieldSupport(profile?.vpnType, profile?.server);
    const customConflict = hasCustomDns(profile);

    let status;
    let reason = null;
    if (customConflict && mask > 0) {
        status = SHIELD_STATUS.customDnsActive;
        reason = 'Custom DNS overrides VPNUK Shield. Switch to VPNUK Shield to activate filtering.';
    } else if (mask === 0) {
        status = SHIELD_STATUS.disabled;
    } else if (!support.available) {
        status = SHIELD_STATUS.unavailable;
        reason = support.reason;
    } else {
        status = SHIELD_STATUS.ready;
    }

    const modules = {};
    for (const mod of SHIELD_MODULES) {
        const enabled = Boolean(settings[mod.key]);
        modules[mod.key] = {
            enabled,
            status: !enabled
                ? SHIELD_STATUS.disabled
                : (status === SHIELD_STATUS.customDnsActive || status === SHIELD_STATUS.unavailable)
                    ? status
                    : SHIELD_STATUS.ready,
        };
    }

    return {
        status,
        reason,
        requestedMask: mask,
        appliedMask: 0,
        selectedCount: getEnableAllState(settings).selectedCount,
        modules,
        resolvers: { primary: null, secondary: null },
        systemControlValid: null,
    };
}

module.exports = {
    SHIELD_CONTROL_NAME,
    SHIELD_CONTROL_IP,
    SHIELD_MODULES,
    SHIELD_STATUS,
    SHIELD_SUPPORTED_PROTOCOLS,
    defaultShieldSettings,
    normalizeShieldSettings,
    computeShieldMask,
    shieldDnsForMask,
    getEnableAllState,
    applyEnableAll,
    hasCustomDns,
    evaluateShieldSupport,
    resolveEffectiveDns,
    filterBypassForShield,
    applyShieldToWireGuardConfig,
    buildDisconnectedShieldState,
};
