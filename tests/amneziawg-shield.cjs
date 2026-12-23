'use strict';

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function loadWithMocks(relPath, mocks = {}) {
    const absPath = path.join(root, relPath);
    const saved = new Map();
    const origLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
        return origLoad.call(this, request, parent, isMain);
    };
    try {
        for (const key of Object.keys(require.cache)) {
            if (key.startsWith(path.join(root, 'app'))) {
                saved.set(key, require.cache[key]);
                delete require.cache[key];
            }
        }
        return require(absPath);
    } finally {
        Module._load = origLoad;
        for (const key of Object.keys(require.cache)) {
            if (key.startsWith(path.join(root, 'app'))) delete require.cache[key];
        }
        for (const [k, v] of saved.entries()) require.cache[k] = v;
    }
}

function makeKey(byte) {
    return Buffer.alloc(32, byte).toString('base64');
}

function makeAwgConfig({
    server = '151.236.24.9',
    port = '3478',
    s3 = '0',
    s4 = '0',
    h1 = '3900000001',
    i1 = '<b 0xc0ffee>',
    extra = '',
} = {}) {
    return [
        '[Interface]',
        `PrivateKey = ${makeKey(1)}`,
        'Address = 10.66.0.42/32',
        'DNS = 10.10.10.1, 10.10.11.1',
        'MTU = 1380',
        'Jc = 4',
        'Jmin = 40',
        'Jmax = 70',
        'S1 = 15',
        'S2 = 25',
        `S3 = ${s3}`,
        `S4 = ${s4}`,
        `H1 = ${h1}`,
        'H2 = 3900000002',
        'H3 = 3900000003',
        'H4 = 3900000004',
        i1 ? `I1 = ${i1}` : null,
        extra || null,
        '',
        '[Peer]',
        `PublicKey = ${makeKey(2)}`,
        `PresharedKey = ${makeKey(3)}`,
        'AllowedIPs = 0.0.0.0/0, ::/0',
        `Endpoint = ${server}:${port}`,
        'PersistentKeepalive = 25',
    ].filter(Boolean).join('\n');
}

function buildDnsReplyPacket(queryPacket, { rcode = 0, answers = [], truncated = false, txIdOverride = null } = {}) {
    const txId = txIdOverride !== null ? txIdOverride : queryPacket.readUInt16BE(0);
    const question = queryPacket.slice(12);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(txId, 0);
    const flags = 0x8180 | (truncated ? 0x0200 : 0) | (rcode & 0x0f);
    header.writeUInt16BE(flags, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answers.length, 6);

    const rrBuffers = answers.map(ip => {
        const octets = ip.split('.').map(Number);
        const rr = Buffer.alloc(16);
        rr.writeUInt16BE(0xc00c, 0); // pointer to question name at offset 12
        rr.writeUInt16BE(1, 2);      // TYPE A
        rr.writeUInt16BE(1, 4);      // CLASS IN
        rr.writeUInt32BE(60, 6);     // TTL
        rr.writeUInt16BE(4, 10);     // RDLENGTH
        octets.forEach((b, i) => { rr[12 + i] = b; });
        return rr;
    });
    return Buffer.concat([header, question, ...rrBuffers]);
}

// ── AmneziaWG tests ──────────────────────────────────────────────────────────

test('AWG request uses exact form encoding, special characters, all 4 UDP ports, and rejects invalid ports', () => {
    const awg = loadWithMocks('app/modules/awg-config.js', {
        axios: { post: async () => { throw new Error('unexpected'); } },
        '../main/utils/awg-protect-config': { protectConfig: s => Buffer.from(s) },
    });

    const label = 'awg-0123456789abcdef01234567';
    for (const port of ['3478', '3480', '19302', '8801']) {
        const params = awg.buildRequest({
            credentials: { login: 'user+test@vpnuk', password: 'p&w=1%20#!' },
            server: { host: '151.236.24.9' },
            awgPort: port,
        }, label);
        const encoded = params.toString();
        assert(encoded.includes('action=get_config'));
        assert(encoded.includes('protocol=amneziawg'));
        assert(encoded.includes(`port=${port}`));
        assert(encoded.includes(`device_label=${label}`));
        assert(encoded.includes('password=p%26w%3D1%2520%23%21'));
        assert(encoded.includes('username=user%2Btest%40vpnuk'));
    }

    assert.throws(() => awg.buildRequest({
        credentials: { login: 'u', password: 'p' },
        server: { host: '151.236.24.9' },
        awgPort: '51820',
    }, label), /supported AmneziaWG UDP ports/);
});

test('AWG parser preserves zero S3/S4, unsigned 32-bit H1..H4, and I1..I5 while rejecting plain WireGuard or port mismatch', () => {
    const awg = loadWithMocks('app/modules/awg-config.js', {
        axios: { post: async () => { throw new Error('unexpected'); } },
        '../main/utils/awg-protect-config': { protectConfig: s => Buffer.from(s) },
    });

    const raw = makeAwgConfig({ port: '19302', s3: '0', s4: '0', h1: '4294967295', i1: '<b 0x1234>' });
    const parsed = awg.parseConfig(raw, '151.236.24.9', '19302');
    const serialized = awg.serializeConfig(parsed.sections);
    assert(serialized.includes('S3 = 0'));
    assert(serialized.includes('S4 = 0'));
    assert(serialized.includes('H1 = 4294967295'));
    assert(serialized.includes('I1 = <b 0x1234>'));

    // Port mismatch must be rejected, never silently substituted
    assert.throws(() => awg.parseConfig(raw, '151.236.24.9', '3478'), /does not match/);

    // Plain WireGuard without obfuscation fields must be rejected
    const plainWg = [
        '[Interface]',
        `PrivateKey = ${makeKey(1)}`,
        'Address = 10.66.0.42/32',
        'DNS = 10.10.10.1',
        'MTU = 1380',
        '[Peer]',
        `PublicKey = ${makeKey(2)}`,
        `PresharedKey = ${makeKey(3)}`,
        'AllowedIPs = 0.0.0.0/0, ::/0',
        'Endpoint = 151.236.24.9:3478',
        'PersistentKeepalive = 25',
    ].join('\n');
    assert.throws(() => awg.parseConfig(plainWg, '151.236.24.9', '3478'), /incomplete configuration/);
});

test('AWG preserves stable device_label across port changes/reconnects, releases its own registration before a new one, and requires both flags on explicit revocation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpnuk-awg-test-'));
    const calls = [];
    let deleteReply = { deleted: true, cleanup_confirmed: false };

    const mockConstants = {
        ...require(path.join(root, 'app/modules/constants.js')),
        settingsPath: {
            folder: path.join(tmpDir, 'settings'),
            awgRecoveryFolder: path.join(tmpDir, 'recovery'),
            awgConfig: tunnel => path.join(tmpDir, 'settings', `${tunnel}.conf.dpapi`),
        },
    };

    const awg = loadWithMocks('app/modules/awg-config.js', {
        './constants': mockConstants,
        axios: {
            CancelToken: { source: () => ({ token: {}, cancel() {} }) },
            post: async (url, body) => {
                const parsed = new URLSearchParams(body);
                calls.push({ url, action: parsed.get('action'), port: parsed.get('port'), label: parsed.get('device_label'), protocol: parsed.get('protocol') });
                if (parsed.get('action') === 'get_config') {
                    return { data: { config: makeAwgConfig({ port: parsed.get('port') }) } };
                }
                return { data: deleteReply };
            },
        },
        '../main/utils/awg-protect-config': { protectConfig: s => Buffer.concat([Buffer.from('DPAPI:'), Buffer.from(s)]) },
    });

    const profile = {
        id: '11111111-2222-3333-4444-555555555555',
        vpnType: 'AmneziaWG',
        credentials: { login: 'vpnuser', password: 'secret' },
        server: { host: '151.236.24.9' },
        awgPort: '3478',
        details: { dns: { label: 'DNS: Default' } },
        shield: { ads: false, trackers: false, malware: false, phishing: false },
    };

    const first = await awg.createConfig(profile);
    profile.awgPort = '8801';
    const second = await awg.createConfig(profile);

    // AmneziaWG refuses tunnel names longer than 32 characters.
    assert(/^[a-zA-Z0-9_=+.-]{1,32}$/.test(first.tunnel), `tunnel name too long: ${first.tunnel}`);
    assert(/^win-[a-f0-9]{16}$/.test(first.label), 'PC config name must use the win- form');
    assert.strictEqual(first.label, second.label, 'device_label must remain stable across port changes');
    // The first registration was never released, so it is removed before the second.
    assert.deepStrictEqual(calls.map(c => c.action), ['get_config', 'delete_config', 'get_config']);
    assert.strictEqual(calls[0].port, '3478');
    assert.strictEqual(calls[2].port, '8801');

    // Explicit revocation: missing cleanup_confirmed must reject and persist non-secret pending revocation
    await assert.rejects(() => awg.revokeDeviceConfig(profile, '151.236.24.9', first.label), /did not confirm/);
    const journal = JSON.parse(fs.readFileSync(path.join(tmpDir, 'recovery', 'recovery.json'), 'utf8'));
    assert.strictEqual(journal.pendingRevocations.length, 1);
    assert.strictEqual(journal.pendingRevocations[0].label, first.label);
    assert(!JSON.stringify(journal).includes('secret'), 'recovery journal must never store credentials');

    // Confirmed revocation with BOTH booleans clears pending revocation
    deleteReply = { deleted: true, cleanup_confirmed: true };
    const revoked = await awg.revokeDeviceConfig(profile, '151.236.24.9', first.label);
    assert.strictEqual(revoked.deleted, true);
    assert.strictEqual(revoked.cleanup_confirmed, true);
    const deleteCall = calls[calls.length - 1];
    assert.strictEqual(deleteCall.action, 'delete_config');
    assert.strictEqual(deleteCall.protocol, 'amneziawg');
    assert.strictEqual(deleteCall.port, null, 'delete_config must not require port');

    const journalAfter = JSON.parse(fs.readFileSync(path.join(tmpDir, 'recovery', 'recovery.json'), 'utf8'));
    assert.strictEqual(journalAfter.pendingRevocations.length, 0);
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AWG disconnect removes the local and server config, unless the kill switch is blocking the internet', async () => {
    const released = [];
    const removed = [];
    let failures = [];
    const errors = [];
    let state = 4;
    let watcher;
    const { AmneziaWG } = loadWithMocks('app/main/vpn/AmneziaWG.js', {
        './VpnBase': class {
            constructor(profile, hooks) {
                this._logStream = { write() {}, end() {} };
                this._errorHook = hooks.errorHook;
            }
        },
        '../../modules/awg-config': {
            createConfig: async () => ({ tunnel: 'vpnuk-awg-1111111122223333444455', file: 'f', peerKey: 'k' }),
            cancelProvisioning() {},
            releaseRegistrations: async profile => { released.push(profile.id); return failures; },
        },
        '../utils/awg-tunnels': {
            installTunnel: async () => {},
            serviceState: () => state,
            waitForFreshHandshake: async () => {},
            removeTunnel: async (exe, tunnel) => { removed.push(tunnel); },
        },
        '../utils/awg-engine': { getAmneziaWGPaths: () => ({ exe: 'e', cli: 'c' }) },
        '../utils/bypass-routes': { cleanupBypassRoutes() {} },
    });
    const make = killSwitchEnabled => new AmneziaWG(
        { id: '11111111-2222-3333-4444-555555555555', killSwitchEnabled },
        { errorHook: error => errors.push(error.message) });

    const vpn = make(true);
    await vpn.connect();
    removed.length = 0;
    await vpn.disconnect();
    assert.strictEqual(removed.length, 1, 'local tunnel and config must be removed');
    assert.strictEqual(released.length, 1, 'server config must be removed on disconnect');

    failures = [new Error('not confirmed')];
    await make(false).disconnect();
    assert(errors.some(message => /retried before the next connection/.test(message)), 'a failed removal must be reported');

    const original = global.setInterval;
    global.setInterval = callback => { watcher = callback; return original(() => {}, 1e9); };
    try {
        const dropped = make(true);
        await dropped.connect();
        released.length = 0;
        state = null;
        watcher();
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(released.length, 0, 'removal waits while the kill switch blocks the internet');
    } finally {
        global.setInterval = original;
    }
});

test('AWG fresh handshake check rejects stale timestamps and wrong peers, accepts fresh expected peer', () => {
    const expectedPeer = makeKey(7);
    const otherPeer = makeKey(8);
    let stdout = '';

    const tunnels = loadWithMocks('app/main/utils/awg-tunnels.js', {
        axios: { post: async () => { throw new Error('unexpected'); } },
        child_process: {
            spawnSync: () => ({ status: 0, stdout }),
        },
    });

    const startedAt = 1_700_000_000_000;
    stdout = `${expectedPeer}\t0\n`;
    assert.strictEqual(tunnels.hasFreshHandshake('awg.exe', 'vpnuk-awg-0123456789abcdef012345', expectedPeer, startedAt), false);

    stdout = `${expectedPeer}\t${Math.floor(startedAt / 1000) - 60}\n`;
    assert.strictEqual(tunnels.hasFreshHandshake('awg.exe', 'vpnuk-awg-0123456789abcdef012345', expectedPeer, startedAt), false);

    stdout = `${otherPeer}\t${Math.floor(startedAt / 1000) + 5}\n`;
    assert.strictEqual(tunnels.hasFreshHandshake('awg.exe', 'vpnuk-awg-0123456789abcdef012345', expectedPeer, startedAt), false);

    stdout = `${expectedPeer}\t${Math.floor(startedAt / 1000) + 2}\n`;
    assert.strictEqual(tunnels.hasFreshHandshake('awg.exe', 'vpnuk-awg-0123456789abcdef012345', expectedPeer, startedAt), true);
});

test('Packaging and NSIS uninstall/upgrade hooks include AmneziaWG cleanup without disrupting WireGuard order', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const extraTargets = pkg.build.extraFiles.map(e => e.to);
    for (const expected of [
        'install-tools/awg-install.ps1',
        'install-tools/awg-protect-config.ps1',
        'install-tools/awg-uninstall.ps1',
    ]) {
        assert(extraTargets.includes(expected), `Missing extraFiles entry: ${expected}`);
    }

    const nsis = fs.readFileSync(path.join(root, 'nsis/extension.nsh'), 'utf8');
    assert(nsis.includes('!macro cleanupVpnukAmneziaWGTunnels'));
    assert(nsis.includes('awg-uninstall.ps1'));
    const wgIdx = nsis.indexOf('!insertmacro cleanupVpnukTunnels');
    const awgIdx = nsis.indexOf('!insertmacro cleanupVpnukAmneziaWGTunnels');
    const remoteIdx = nsis.indexOf('--cleanup-wireguard');
    assert(wgIdx > 0 && awgIdx > wgIdx && remoteIdx > awgIdx, 'AWG cleanup must run in customRemoveFiles between WG local cleanup and remote cleanup');
});

test('Setup offers AmneziaWG and takes its download link from versions.json with the checksum still pinned', () => {
    const nsis = fs.readFileSync(path.join(root, 'nsis/extension.nsh'), 'utf8');
    assert(nsis.includes('Page custom awgPageCreate awgPageLeave'));
    assert(nsis.match(/Function awgPageLeave[\s\S]*?FunctionEnd/)[0].includes('awg-install.ps1'));
    const worker = fs.readFileSync(path.join(root, 'nsis/awg-install.ps1'), 'utf8');
    assert(worker.includes('.windows.amneziawg.$key'));
    assert(worker.includes('Assert-OfficialMsi $file $entry.Hash'));
});

// ── VPNUK Shield policy & DNS verifier tests ─────────────────────────────────

test('Shield covers all 16 masks (0..15), never uses .0, and handles Enable All + single toggles', () => {
    const shield = require(path.join(root, 'app/modules/shield.js'));

    assert.strictEqual(shield.shieldDnsForMask(0), null);
    for (let m = 1; m <= 15; m++) {
        const pair = shield.shieldDnsForMask(m);
        assert.strictEqual(pair.primary, `10.250.10.${m}`);
        assert.strictEqual(pair.secondary, `10.250.11.${m}`);
        assert.deepStrictEqual(pair.servers, [`10.250.10.${m}`, `10.250.11.${m}`]);
    }
    assert.throws(() => shield.shieldDnsForMask(-1));
    assert.throws(() => shield.shieldDnsForMask(16));

    // Verify all 16 bit combinations
    for (let m = 0; m <= 15; m++) {
        const s = {
            ads: Boolean(m & 1),
            trackers: Boolean(m & 2),
            malware: Boolean(m & 4),
            phishing: Boolean(m & 8),
        };
        assert.strictEqual(shield.computeShieldMask(s), m);
    }

    const allOn = shield.applyEnableAll(shield.defaultShieldSettings(), true);
    assert.strictEqual(shield.computeShieldMask(allOn), 15);
    assert.strictEqual(shield.getEnableAllState(allOn).allEnabled, true);

    const partial = { ...allOn, ads: false, phishing: false };
    const partialState = shield.getEnableAllState(partial);
    assert.strictEqual(partialState.selectedCount, 2);
    assert.strictEqual(partialState.isPartial, true);
    assert.strictEqual(shield.computeShieldMask(partial), 6);

    const allOff = shield.applyEnableAll(allOn, false);
    assert.strictEqual(shield.computeShieldMask(allOff), 0);
    assert.strictEqual(shield.getEnableAllState(allOff).noneEnabled, true);
});

test('Shield evaluates protocol/server support, Custom DNS conflict, and preserves Shield host routes across 10.0.0.0/8 bypass and narrow AllowedIPs', () => {
    const shield = require(path.join(root, 'app/modules/shield.js'));

    // IKEv2 is always unavailable
    assert.strictEqual(shield.evaluateShieldSupport('IKEv2', { host: '151.236.24.9' }).available, false);
    // Missing metadata is NOT an Iceland-only restriction
    assert.strictEqual(shield.evaluateShieldSupport('OpenVPN', { host: '1.2.3.4' }).available, true);
    assert.strictEqual(shield.evaluateShieldSupport('WireGuard', { host: '1.2.3.4' }).available, true);
    assert.strictEqual(shield.evaluateShieldSupport('AmneziaWG', { host: '1.2.3.4' }).available, true);
    // Explicit negative metadata is honoured
    assert.strictEqual(shield.evaluateShieldSupport('WireGuard', { host: '1.2.3.4', shield: { available: false } }).available, false);
    assert.strictEqual(shield.evaluateShieldSupport('OpenVPN', { host: '1.2.3.4', shield: { excludedProtocols: ['OpenVPN'] } }).available, false);

    // Custom DNS takes precedence over Shield
    const customProfile = {
        vpnType: 'AmneziaWG',
        server: { host: '151.236.24.9' },
        details: { dns: { label: 'Cloudflare', value: ['1.1.1.1', '1.0.0.1'] } },
        shield: { ads: true, trackers: true, malware: false, phishing: false },
    };
    const effCustom = shield.resolveEffectiveDns(customProfile, ['10.10.10.1']);
    assert.strictEqual(effCustom.mode, 'custom');
    assert.strictEqual(effCustom.customDnsConflict, true);
    assert.deepStrictEqual(effCustom.dns, ['1.1.1.1', '1.0.0.1']);

    // Shield active with broad 10.0.0.0/8 bypass + narrow AllowedIPs
    const shieldProfile = {
        vpnType: 'WireGuard',
        server: { host: '151.236.24.9' },
        details: { dns: { label: 'DNS: Default' } },
        shield: { ads: true, trackers: false, malware: true, phishing: false }, // mask 5
    };
    const effShield = shield.resolveEffectiveDns(shieldProfile, ['10.10.10.1']);
    assert.strictEqual(effShield.mode, 'shield');
    assert.strictEqual(effShield.shieldMask, 5);
    assert.strictEqual(effShield.primary, '10.250.10.5');
    assert.strictEqual(effShield.secondary, '10.250.11.5');

    // Physical bypass must NOT include 10.250.10.5/32 or 10.250.11.5/32 even if user bypasses 10.0.0.0/8
    const filteredBypass = shield.filterBypassForShield(['10.0.0.0/8'], effShield);
    assert(!filteredBypass.includes('10.0.0.0/8'));
    assert(!filteredBypass.includes('10.250.10.5/32'));
    assert(!filteredBypass.includes('10.250.11.5/32'));

    // WireGuard/AWG config must receive Shield DNS and both /32 host routes even with narrow AllowedIPs
    const narrowConf = [
        '[Interface]',
        `PrivateKey = ${makeKey(1)}`,
        'Address = 10.66.0.42/32',
        'DNS = 10.10.10.1',
        '[Peer]',
        `PublicKey = ${makeKey(2)}`,
        'AllowedIPs = 192.168.50.0/24',
        'Endpoint = 151.236.24.9:3478',
    ].join('\n');
    const updated = shield.applyShieldToWireGuardConfig(narrowConf, effShield, ['10.0.0.0/8']);
    assert(updated.includes('DNS = 10.250.10.5, 10.250.11.5'));
    assert(updated.includes('10.250.10.5/32'));
    assert(updated.includes('10.250.11.5/32'));
});

test('Shield DNS wire encoder/decoder validates transaction ID, answers, and rejects malformed packets', () => {
    const verifier = require(path.join(root, 'app/main/utils/shield-verifier.js'));
    const { txId, packet } = verifier.buildDnsQuery('allowed.shield-test.test', 0x4242);
    const reply = buildDnsReplyPacket(packet, { rcode: 0, answers: ['192.0.2.10'] });
    const parsed = verifier.parseDnsResponse(reply, txId, 'allowed.shield-test.test');
    assert.strictEqual(parsed.rcode, 0);
    assert.strictEqual(parsed.answers[0].ip, '192.0.2.10');

    const badTx = buildDnsReplyPacket(packet, { txIdOverride: 0x9999, answers: ['192.0.2.10'] });
    assert.throws(() => verifier.parseDnsResponse(badTx, txId, 'allowed.shield-test.test'), /transaction ID mismatch/);
    assert.throws(() => verifier.parseDnsResponse(Buffer.alloc(4), txId, 'allowed.shield-test.test'), /too short/);
});

test('Shield automatic DNS verifier handles Active, Degraded, Unavailable, wrong control, public all-NXDOMAIN, wrong category, system failure, and cancellation', async () => {
    const { SHIELD_STATUS } = require(path.join(root, 'app/modules/shield.js'));
    const { verifyShield } = require(path.join(root, 'app/main/utils/shield-verifier.js'));

    const settings = { ads: true, trackers: false, malware: true, phishing: false }; // mask 5: 10.250.10.5 & 10.250.11.5

    const goodResolver = async (ip, name) => {
        if (name === 'allowed.shield-test.test') return { rcode: 0, answers: [{ ip: '192.0.2.10' }] };
        if (name === 'ads.shield-test.test' || name === 'malware.shield-test.test') return { rcode: 3, answers: [] };
        return { rcode: 0, answers: [{ ip: '192.0.2.20' }] };
    };

    // 1. Active: both resolvers + system control pass
    const active = await verifyShield({
        shieldSettings: settings,
        queryResolver: goodResolver,
        systemControlCheck: async () => ({ ok: true }),
    });
    assert.strictEqual(active.status, SHIELD_STATUS.active);
    assert.strictEqual(active.modules.ads.status, SHIELD_STATUS.active);
    assert.strictEqual(active.modules.trackers.status, SHIELD_STATUS.disabled);
    assert.strictEqual(active.modules.malware.status, SHIELD_STATUS.active);
    assert.strictEqual(active.modules.phishing.status, SHIELD_STATUS.disabled);

    // 2. Public resolver returning NXDOMAIN for everything (including allowed control) -> Verification failed
    const publicNx = await verifyShield({
        shieldSettings: settings,
        queryResolver: async () => ({ rcode: 3, answers: [] }),
        systemControlCheck: async () => ({ ok: true }),
    });
    assert.strictEqual(publicNx.status, SHIELD_STATUS.verificationFailed);

    // 3. Wrong category policy on primary while secondary passes -> Verification failed (NEVER Degraded!)
    const wrongCat = await verifyShield({
        shieldSettings: settings,
        queryResolver: async (ip, name) => {
            if (ip === '10.250.10.5' && name === 'ads.shield-test.test') return { rcode: 0, answers: [] }; // NOERROR empty != blocking
            return goodResolver(ip, name);
        },
        systemControlCheck: async () => ({ ok: true }),
    });
    assert.strictEqual(wrongCat.status, SHIELD_STATUS.verificationFailed);
    assert.strictEqual(wrongCat.modules.ads.status, SHIELD_STATUS.verificationFailed);

    // 4. Disabled category wrongly blocked (NXDOMAIN) -> Verification failed
    const overBlocked = await verifyShield({
        shieldSettings: settings,
        queryResolver: async (ip, name) => {
            if (name === 'trackers.shield-test.test') return { rcode: 3, answers: [] };
            return goodResolver(ip, name);
        },
        systemControlCheck: async () => ({ ok: true }),
    });
    assert.strictEqual(overBlocked.status, SHIELD_STATUS.verificationFailed);

    // 5. Primary unreachable + secondary verified + system control valid -> Degraded
    const primaryDown = await verifyShield({
        shieldSettings: settings,
        queryResolver: async (ip, name) => {
            if (ip === '10.250.10.5') {
                const err = new Error('timeout');
                err.code = 'ETIMEDOUT';
                throw err;
            }
            return goodResolver(ip, name);
        },
        systemControlCheck: async () => ({ ok: true }),
    });
    assert.strictEqual(primaryDown.status, SHIELD_STATUS.degraded);

    // 6. Both unreachable -> Unavailable
    const bothDown = await verifyShield({
        shieldSettings: settings,
        queryResolver: async () => {
            const err = new Error('unreachable');
            err.code = 'ETIMEDOUT';
            throw err;
        },
        systemControlCheck: async () => ({ ok: false }),
    });
    assert.strictEqual(bothDown.status, SHIELD_STATUS.unavailable);

    // 7. System resolver fails -> Verification failed
    const sysFail = await verifyShield({
        shieldSettings: settings,
        queryResolver: goodResolver,
        systemControlCheck: async () => ({ ok: false, reason: 'System DNS bypassed tunnel' }),
    });
    assert.strictEqual(sysFail.status, SHIELD_STATUS.verificationFailed);

    // 8. Cancelled generation returns null
    const cancelled = await verifyShield({
        shieldSettings: settings,
        queryResolver: goodResolver,
        systemControlCheck: async () => ({ ok: true }),
        isCancelled: () => true,
    });
    assert.strictEqual(cancelled, null);
});

test('OpenVPN applies Shield pull-filter, DNS, and /32 routes across transports while preserving scramble --disable-dco and Profile 0 baseline', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpnuk-ovpn-shield-'));
    const spawned = [];
    const mockConstants = {
        ...require(path.join(root, 'app/modules/constants.js')),
        settingsPath: {
            profile: path.join(tmpDir, 'auth.txt'),
            ovpn: path.join(tmpDir, 'ovpn.conf'),
            ovpnObfucation: path.join(tmpDir, 'obfs.conf'),
            ovpnBinFolder: tmpDir,
        },
    };
    const fakeStream = { write() {}, end() {}, on() {}, once() {}, emit() {} };

    const { OpenVpn } = loadWithMocks('app/main/vpn/OpenVpn.js', {
        '../../modules/constants': mockConstants,
        '../utils/logs': { getLogFileStream: () => fakeStream },
        '../../modules/ovpn-obfuscation': { patchExecutable: () => 'C:\\OpenVPN\\bin\\openvpn-scramble.exe' },
        child_process: {
            execFile: (exe, args) => {
                spawned.push({ exe, args });
                return {
                    pid: 1234,
                    stdout: { pipe() {}, on() {} },
                    stderr: { pipe() {}, on() {} },
                    on() {},
                };
            },
            spawnSync: () => ({ status: 0, stdout: `REG_SZ ${tmpDir}` }),
        },
    });

    const obfsShield = new OpenVpn({
        id: 'p1',
        vpnType: 'OpenVPN',
        server: { host: '151.236.24.9' },
        credentials: { login: 'u', password: 'p' },
        details: { protocol: 'Obfuscation', port: '443', dns: { label: 'DNS: Default' } },
        shield: { ads: true, trackers: true, malware: true, phishing: true }, // mask 15
    }, {});
    obfsShield.connect();
    const args1 = spawned[0].args.join(' ');
    assert(args1.includes('--disable-dco'), 'Scramble must keep --disable-dco');
    assert(args1.includes('--pull-filter ignore "dhcp-option DNS"'));
    assert(args1.includes('--dhcp-option DNS 10.250.10.15'));
    assert(args1.includes('--dhcp-option DNS 10.250.11.15'));
    assert(args1.includes('--route 10.250.10.15 255.255.255.255 vpn_gateway'));
    assert(args1.includes('--route 10.250.11.15 255.255.255.255 vpn_gateway'));

    // Profile 0 (Shield off) must NOT pass pull-filter or Shield routes
    const obfsBaseline = new OpenVpn({
        id: 'p2',
        vpnType: 'OpenVPN',
        server: { host: '151.236.24.9' },
        credentials: { login: 'u', password: 'p' },
        details: { protocol: 'Obfuscation', port: '443', dns: { label: 'DNS: Default' } },
        shield: { ads: false, trackers: false, malware: false, phishing: false },
    }, {});
    obfsBaseline.connect();
    const args2 = spawned[1].args.join(' ');
    assert(!args2.includes('--pull-filter'));
    assert(!args2.includes('10.250.10.'));

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

(async () => {
    let failed = 0;
    for (const { name, fn } of tests) {
        try {
            await fn();
            console.log(`PASS ${name}`);
        } catch (err) {
            failed++;
            console.error(`FAIL ${name}\n`, err);
        }
    }
    if (failed) process.exit(1);
})();
