'use strict';

const axios = require('axios');
const fs = require('fs');
const net = require('net');
const { AWG_AUTH_URL, optionsAmneziaWGPorts, settingsPath } = require('./constants');
const recovery = require('./awg-recovery');
const { bypassPrefixes } = require('./ip-bypass');
const { resolveEffectiveDns, applyShieldToWireGuardConfig } = require('./shield');
const { protectConfig } = require('../main/utils/awg-protect-config');

const INTERFACE_KEYS = new Set([
    'PrivateKey', 'Address', 'DNS', 'MTU',
    'Jc', 'Jmin', 'Jmax', 'S1', 'S2', 'S3', 'S4',
    'H1', 'H2', 'H3', 'H4', 'I1', 'I2', 'I3', 'I4', 'I5',
]);
const PEER_KEYS = new Set([
    'PublicKey', 'PresharedKey', 'AllowedIPs', 'Endpoint', 'PersistentKeepalive',
]);
const REQUIRED_OBFS = [
    'Jc', 'Jmin', 'Jmax', 'S1', 'S2', 'S3', 'S4', 'H1', 'H2', 'H3', 'H4',
];
const VALID_PORTS = new Set(optionsAmneziaWGPorts.map(option => option.value));

function parseIPv4Cidr(value) {
    const [address, prefixText] = String(value).split('/');
    if (!net.isIPv4(address) || (prefixText !== undefined
        && (!/^\d{1,2}$/.test(prefixText) || Number(prefixText) > 32))) {
        throw new Error('AmneziaWG returned an invalid IPv4 address or route.');
    }
}

function validateAddressList(value) {
    const addresses = value.split(',').map(item => item.trim()).filter(Boolean);
    if (!addresses.length) throw new Error('AmneziaWG returned no client address.');
    for (const entry of addresses) {
        const [address, prefix] = entry.split('/');
        if (net.isIPv4(address)) parseIPv4Cidr(entry);
        else if (!net.isIPv6(address) || (prefix !== undefined
            && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > 128))) {
            throw new Error('AmneziaWG returned an invalid client address.');
        }
    }
    if (!addresses.some(entry => entry === '0.0.0.0/0' || /^(\d{1,3}\.){3}\d{1,3}\/32$/.test(entry))) {
        throw new Error('AmneziaWG did not return the expected IPv4 client address.');
    }
}

function validateKey(value, name) {
    if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) {
        throw new Error(`AmneziaWG returned an invalid ${name}.`);
    }
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length !== 32 || decoded.toString('base64') !== value) {
        throw new Error(`AmneziaWG returned an invalid ${name}.`);
    }
}

function parseConfig(source, expectedServer, expectedPort) {
    if (typeof source !== 'string' || source.length < 100 || source.length > 65536) {
        throw new Error('AmneziaWG returned an invalid configuration.');
    }
    const sections = { Interface: new Map(), Peer: new Map() };
    const seenSections = new Set();
    let section = null;
    for (const rawLine of source.replace(/\r\n/g, '\n').split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith(';')) continue;
        const header = line.match(/^\[([A-Za-z]+)\]$/);
        if (header) {
            if (!Object.prototype.hasOwnProperty.call(sections, header[1])
                || seenSections.has(header[1])) {
                throw new Error('AmneziaWG returned an unsupported configuration section.');
            }
            section = header[1];
            seenSections.add(section);
            continue;
        }
        if (!section) throw new Error('AmneziaWG returned a malformed configuration.');
        const split = line.indexOf('=');
        if (split < 1) throw new Error('AmneziaWG returned a malformed configuration option.');
        const key = line.slice(0, split).trim();
        const value = line.slice(split + 1).trim();
        const allowed = section === 'Interface' ? INTERFACE_KEYS : PEER_KEYS;
        if (!allowed.has(key) || !value || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
            throw new Error('AmneziaWG returned an unsupported or invalid configuration option.');
        }
        if (sections[section].has(key)) throw new Error('AmneziaWG returned a duplicate configuration option.');
        sections[section].set(key, value);
    }

    const iface = sections.Interface;
    const peer = sections.Peer;
    if (seenSections.size !== 2 || !iface.size || !peer.size
        || !['PrivateKey', 'Address', 'DNS', 'MTU'].every(key => iface.has(key))
        || !['PublicKey', 'PresharedKey', 'AllowedIPs', 'Endpoint', 'PersistentKeepalive'].every(key => peer.has(key))
        || REQUIRED_OBFS.some(key => !iface.has(key))) {
        throw new Error('AmneziaWG returned an incomplete configuration.');
    }

    validateKey(iface.get('PrivateKey'), 'private key');
    validateKey(peer.get('PublicKey'), 'server public key');
    validateKey(peer.get('PresharedKey'), 'preshared key');
    validateAddressList(iface.get('Address'));

    const dns = iface.get('DNS').split(',').map(item => item.trim()).filter(Boolean);
    if (!dns.length || dns.some(address => net.isIP(address) === 0)) {
        throw new Error('AmneziaWG returned invalid DNS servers.');
    }

    const mtu = Number(iface.get('MTU'));
    if (!Number.isInteger(mtu) || mtu < 576 || mtu > 9000) {
        throw new Error('AmneziaWG returned an invalid MTU.');
    }
    for (const key of REQUIRED_OBFS) {
        const value = Number(iface.get(key));
        const max = key.startsWith('H') ? 0xffffffff : 0xffff;
        if (!Number.isSafeInteger(value) || value < 0 || value > max) {
            throw new Error('AmneziaWG returned an invalid obfuscation parameter.');
        }
    }
    for (const key of ['I1', 'I2', 'I3', 'I4', 'I5']) {
        const value = iface.get(key);
        if (value && value.length > 4096) throw new Error('AmneziaWG returned an oversized extension parameter.');
    }

    const allowedIps = peer.get('AllowedIPs').split(',').map(item => item.trim()).filter(Boolean);
    for (const entry of allowedIps) {
        const [address, prefix] = entry.split('/');
        if (net.isIPv4(address)) parseIPv4Cidr(entry);
        else if (!net.isIPv6(address) || (prefix !== undefined
            && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > 128))) {
            throw new Error('AmneziaWG returned an invalid peer route.');
        }
    }
    if (!allowedIps.includes('0.0.0.0/0') || !allowedIps.includes('::/0')) {
        throw new Error('AmneziaWG did not return both IPv4 and IPv6 tunnel routes.');
    }

    const endpoint = peer.get('Endpoint').match(/^((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})$/);
    if (!endpoint || !net.isIPv4(endpoint[1])
        || endpoint[1] !== expectedServer || endpoint[2] !== String(expectedPort)) {
        throw new Error('AmneziaWG returned a server or port that does not match the selected connection.');
    }
    const keepalive = Number(peer.get('PersistentKeepalive'));
    if (!Number.isInteger(keepalive) || keepalive < 0 || keepalive > 65535) {
        throw new Error('AmneziaWG returned an invalid keepalive value.');
    }

    return { sections, endpoint: endpoint[1], peerKey: peer.get('PublicKey') };
}

function serializeConfig(sections) {
    return ['Interface', 'Peer'].map(section => {
        const entries = [...sections[section].entries()]
            .map(([key, value]) => `${key} = ${value}`);
        return `[${section}]\n${entries.join('\n')}`;
    }).join('\n\n') + '\n';
}

function buildRequest(profile, label) {
    const login = profile.credentials?.login;
    const password = profile.credentials?.password;
    const server = profile.server?.host;
    const port = String(profile.awgPort || '3478');
    if (typeof login !== 'string' || !login || typeof password !== 'string' || !password) {
        throw new Error('Enter your VPN username and password first.');
    }
    if (!server || !net.isIPv4(server)) {
        throw new Error('Select a valid AmneziaWG server first.');
    }
    if (!VALID_PORTS.has(port)) throw new Error('Select one of the supported AmneziaWG UDP ports.');
    if (!recovery.validLabel(label)) throw new Error('The saved AmneziaWG device identity is invalid.');

    return new URLSearchParams({
        action: 'get_config',
        username: login,
        password,
        server,
        device_label: label,
        protocol: 'amneziawg',
        port,
    });
}

function applyOverrides(sections, profile) {
    const details = profile.details || {};
    if (details.mtu?.value) {
        const mtu = Number(details.mtu.value);
        if (!Number.isInteger(mtu) || mtu < 576 || mtu > 9000) {
            throw new Error('Choose a valid MTU between 576 and 9000.');
        }
        sections.Interface.set('MTU', String(mtu));
    }
    if (details.dns?.value?.length) {
        const dns = details.dns.value;
        if (!Array.isArray(dns) || dns.some(address => typeof address !== 'string' || net.isIP(address) === 0)) {
            throw new Error('Choose valid custom DNS server addresses.');
        }
        sections.Interface.set('DNS', dns.join(', '));
    }
}

// First-time setup makes the service list, create and download a registration,
// so allow much longer than an ordinary request.
const PROVISIONING_TIMEOUT_MS = 60000;
const PROVISIONING_ERRORS = {
    400: 'The VPNUK service did not accept the AmneziaWG server, port or device details.',
    401: 'Your VPN username or password was not accepted.',
    403: 'This VPN account cannot use this server. Check that the subscription is active and, for a dedicated IP, that you selected its assigned server.',
    409: 'This account has reached its AmneziaWG device limit, or the server is busy with another request for it.',
    503: 'AmneziaWG setup is temporarily unavailable on this server. Try again shortly.',
};
let pendingProvisioning = null;

function cancelProvisioning() {
    pendingProvisioning?.cancel('cancelled');
}

// The service's own explanation, without control characters or credentials.
function serverReason(data, profile) {
    if (typeof data?.error !== 'string') return '';
    let text = data.error.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
    for (const secret of [profile.credentials?.password, profile.credentials?.login]) {
        if (secret) text = text.split(secret).join('[hidden]');
    }
    return text ? ` The server said: ${text}` : '';
}

function provisioningError(error, profile) {
    if (error.response) {
        const { status, data } = error.response;
        const message = PROVISIONING_ERRORS[status] || 'AmneziaWG setup failed.';
        return new Error(`${message} (HTTP ${status})${serverReason(data, profile)}`);
    }
    if (error.code === 'ECONNABORTED') {
        return new Error('The VPNUK AmneziaWG service did not answer within 60 seconds. Try again.');
    }
    return new Error('Could not reach the VPNUK AmneziaWG provisioning service.');
}

async function createConfig(profile) {
    bypassPrefixes(profile.bypassIps);
    const label = recovery.deviceLabel();
    const tunnel = recovery.tunnelNameForProfile(profile.id);
    const params = buildRequest(profile, label);
    // Remove anything an earlier session could not, before asking for new keys.
    // A failure is kept for the next attempt and must not block connecting.
    await releaseRegistrations(profile);
    // Recorded before the request: the server may register this PC even if the
    // reply is lost, the user cancels or the app is closed.
    const server = profile.server.host;
    const added = recovery.rememberPendingRevocation(server, label, profile.id);
    let response;
    const cancel = axios.CancelToken.source();
    pendingProvisioning = cancel;
    try {
        response = await axios.post(AWG_AUTH_URL, params.toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: PROVISIONING_TIMEOUT_MS,
            cancelToken: cancel.token,
        });
    } catch (error) {
        // A refused request registers nothing, so there is nothing to remove.
        if (added && [400, 401, 403, 409].includes(error.response?.status)) {
            recovery.clearPendingRevocation(server, label, profile.id);
        }
        throw provisioningError(error, profile);
    } finally {
        pendingProvisioning = null;
    }
    if (!response.data || typeof response.data.config !== 'string' || response.data.error) {
        throw new Error(`The VPNUK AmneziaWG service did not return a valid configuration.${serverReason(response.data, profile)}`);
    }

    const selectedPort = String(profile.awgPort || '3478');
    const parsed = parseConfig(response.data.config, profile.server.host, selectedPort);
    const baselineDns = parsed.sections.Interface.get('DNS')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    const effective = resolveEffectiveDns(profile, baselineDns);
    applyOverrides(parsed.sections, profile);
    let config = serializeConfig(parsed.sections);
    config = applyShieldToWireGuardConfig(config, effective, profile.bypassIps);

    const file = settingsPath.awgConfig(tunnel);
    const encrypted = protectConfig(config, tunnel);
    fs.mkdirSync(settingsPath.folder, { recursive: true });
    fs.writeFileSync(file, encrypted, { mode: 0o600 });
    try { recovery.rememberTunnel(tunnel); }
    catch (error) {
        try { fs.unlinkSync(file); } catch {}
        throw error;
    }
    return { file, server: parsed.endpoint, tunnel, label, peerKey: parsed.peerKey, effectiveDns: effective };
}

function buildRevokeRequest(profile, server, label) {
    const login = profile.credentials?.login;
    const password = profile.credentials?.password;
    const targetServer = server || profile.server?.host;
    const targetLabel = label || recovery.deviceLabel();
    if (typeof login !== 'string' || !login || typeof password !== 'string' || !password) {
        throw new Error('Enter your VPN username and password first.');
    }
    if (!targetServer || !net.isIPv4(targetServer)) {
        throw new Error('Select a valid AmneziaWG server to revoke.');
    }
    if (!recovery.validLabel(targetLabel)) {
        throw new Error('The saved AmneziaWG device identity is invalid.');
    }
    return {
        server: targetServer,
        label: targetLabel,
        params: new URLSearchParams({
            action: 'delete_config',
            username: login,
            password,
            server: targetServer,
            device_label: targetLabel,
            protocol: 'amneziawg',
            confirm_peer_removal: '1',
        }),
    };
}

async function revokeDeviceConfig(profile, server, label) {
    const req = buildRevokeRequest(profile, server, label);
    let response;
    try {
        response = await axios.post(AWG_AUTH_URL, req.params.toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 15000,
        });
    } catch (error) {
        recovery.rememberPendingRevocation(req.server, req.label, profile.id);
        if (error.response) {
            throw new Error(`AmneziaWG device removal failed (HTTP ${error.response.status}).`);
        }
        throw new Error('Could not reach the VPNUK service to confirm AmneziaWG device removal.');
    }
    const data = response.data;
    if (!data || data.error || data.deleted !== true || data.cleanup_confirmed !== true) {
        recovery.rememberPendingRevocation(req.server, req.label, profile.id);
        throw new Error('AmneziaWG server did not confirm device removal.');
    }
    recovery.clearPendingRevocation(req.server, req.label, profile.id);
    return { deleted: true, cleanup_confirmed: true, server: req.server, label: req.label };
}

// Removes every server registration this profile still has. Returns the failures.
async function releaseRegistrations(profile) {
    const failures = [];
    for (const item of recovery.pendingRevocations()) {
        if (item.profile !== profile.id) continue;
        try { await revokeDeviceConfig(profile, item.server, item.label); }
        catch (error) { failures.push(error); }
    }
    return failures;
}

function removeLocalConfig(tunnel) {
    const file = settingsPath.awgConfig(tunnel);
    if (fs.existsSync(file)) fs.unlinkSync(file);
}

module.exports = {
    cancelProvisioning,
    createConfig,
    revokeDeviceConfig,
    releaseRegistrations,
    removeLocalConfig,
    parseConfig,
    serializeConfig,
    buildRequest,
    buildRevokeRequest,
    applyOverrides,
    VALID_PORTS,
};
