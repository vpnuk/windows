'use strict';

// Native AmneziaWG checks: real engine install, DPAPI protection, tunnel start,
// and the packaged NSIS upgrade/uninstall hooks. Synthetic keys, loopback
// endpoint and a single unused /32 route only; no live server or account.
// Destructive: restricted to disposable GitHub-hosted Windows runners.

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
    || process.platform !== 'win32') {
    console.error('AmneziaWG native checks run only on disposable GitHub-hosted Windows runners.');
    process.exit(1);
}
process.env.ELECTRON_ENV = 'Dev'; // load the repository PowerShell workers
// Match an app launched from the desktop: Windows PowerShell must not inherit
// the PowerShell 7 module path of the CI shell (it hides Get-FileHash).
delete process.env.PSModulePath;

const assert = require('assert');
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { settingsPath } = require('../app/modules/constants');
const { protectConfig } = require('../app/main/utils/awg-protect-config');
const { getAmneziaWGPaths } = require('../app/main/utils/awg-engine');
const tunnels = require('../app/main/utils/awg-tunnels');

const appDir = path.join(process.env.ProgramFiles, 'VPNUK');
const appExe = path.join(appDir, 'VPNUK.exe');
const temporary = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'vpnuk-awg-native-'));
const uninstallLog = path.join(process.env.LOCALAPPDATA, 'VPNUK-AmneziaWG-Recovery', 'awg-uninstall.log');
const newTunnelName = () => `vpnuk-awg-${crypto.randomBytes(11).toString('hex')}`;
const failures = [];
const created = [];
let engine;

function run(file, args, options = {}) {
    return cp.spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 480000, ...options });
}
function powershell(command, input) {
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { input });
}
async function check(name, body) {
    try {
        await body();
        console.log(`PASS ${name}`);
        return true;
    } catch (error) {
        failures.push(name);
        console.error(`FAIL ${name}: ${error.message}`);
        return false;
    }
}
// Each live tunnel needs its own address and route.
function syntheticConfig(address = 252, route = 2) {
    const key = () => crypto.randomBytes(32).toString('base64');
    return ['[Interface]', `PrivateKey = ${key()}`, `Address = 10.254.254.${address}/32`, '',
        '[Peer]', `PublicKey = ${key()}`, `AllowedIPs = 198.18.0.${route}/32`,
        'Endpoint = 127.0.0.1:9', ''].join('\r\n');
}

// The tunnel outside the VPNUK folder is installed directly, because the app
// itself refuses to install configs from anywhere else.
async function startUnrelatedTunnel() {
    const name = newTunnelName();
    const file = path.join(temporary, `${name}.conf`);
    fs.writeFileSync(file, syntheticConfig(253, 3));
    created.push(name);
    const result = run(engine.exe, ['/installtunnelservice', file]);
    assert.strictEqual(result.status, 0, 'could not install the unrelated tunnel');
    try { await waitFor(() => tunnels.serviceState(name) === 4, 'unrelated tunnel did not start'); }
    catch (error) {
        console.log(run(engine.exe, ['/dumplog'], { timeout: 30000 }).stdout?.slice(-3000));
        throw error;
    }
    return name;
}
async function waitFor(condition, message, timeout = 30000) {
    const deadline = Date.now() + timeout;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(message);
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}
async function createOwnedTunnel() {
    const name = newTunnelName();
    const file = settingsPath.awgConfig(name);
    const config = syntheticConfig();
    fs.mkdirSync(settingsPath.folder, { recursive: true });
    fs.writeFileSync(file, protectConfig(config, name));
    created.push(name);
    await tunnels.installTunnel(engine.exe, file, name);
    return { name, file };
}
function assertCleaned(owned, unrelated) {
    assert.strictEqual(tunnels.serviceState(owned.name), null, 'VPNUK tunnel service remains');
    assert(!fs.existsSync(owned.file), 'VPNUK protected config remains');
    assert.strictEqual(tunnels.serviceState(unrelated), 4, 'unrelated tunnel was stopped or removed');
    assert(fs.readFileSync(uninstallLog, 'utf8').includes(`Deleting owned AmneziaWG service AmneziaWGTunnel$${owned.name}`),
        'the packaged hook did not log removal of the VPNUK tunnel');
}

(async () => {
    const installer = fs.readdirSync('release').filter(f => /Setup.*\.exe$/i.test(f) && !/Web/i.test(f));
    assert.strictEqual(installer.length, 1, 'expected one full installer');
    const installerPath = path.resolve('release', installer[0]);
    assert(fs.existsSync(appExe), 'VPNUK must already be installed');

    await check('packaged AmneziaWG workers match the source', () => {
        for (const name of ['awg-install.ps1', 'awg-protect-config.ps1', 'awg-uninstall.ps1']) {
            assert(fs.readFileSync(path.join(appDir, 'install-tools', name))
                .equals(fs.readFileSync(path.join('nsis', name))), `${name} differs`);
        }
    });

    if (!await check('packaged worker installs the official AmneziaWG engine', () => {
        const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', path.join(appDir, 'install-tools', 'awg-install.ps1')]);
        const logs = path.join(process.env.LOCALAPPDATA, 'VPNUK-AmneziaWG-Recovery');
        for (const name of ['awg-install.log', 'awg-install-msi.log']) {
            const file = path.join(logs, name);
            if (result.status === 0 || !fs.existsSync(file)) continue;
            const bytes = fs.readFileSync(file);
            const text = bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8');
            console.log(`--- ${name}\n${text.split(/\r?\n/).slice(-30).join('\n')}`);
        }
        assert([0, 3010].includes(result.status), `exit ${result.status} ${result.stderr}`);
        engine = getAmneziaWGPaths();
    })) return;

    await check('app DPAPI protection hides the key and round-trips on this machine', () => {
        const config = syntheticConfig();
        const blob = protectConfig(config, newTunnelName());
        const key = config.match(/PrivateKey = (\S+)/)[1];
        assert(!blob.includes(key), 'private key is readable in the protected file');
        const result = powershell('Add-Type -AssemblyName System.Security; '
            + '[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect('
            + '[Convert]::FromBase64String([Console]::In.ReadToEnd()), $null, \'LocalMachine\')))',
        blob.toString('base64'));
        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(Buffer.from(result.stdout, 'base64').toString('utf8'), config);
    });

    let owned;
    await check('AmneziaWG engine starts a tunnel from the app-protected config', async () => {
        owned = await createOwnedTunnel();
    });
    if (!owned) return;
    const unrelated = await startUnrelatedTunnel();

    await check('silent upgrade removes only the VPNUK AmneziaWG tunnel and config', () => {
        const result = run(installerPath, ['/S']);
        assert([0, 3010].includes(result.status), `installer exit ${result.status}`);
        assert(fs.existsSync(appExe), 'VPNUK missing after upgrade');
        assertCleaned(owned, unrelated);
    });

    await check('silent uninstall removes only the VPNUK AmneziaWG tunnel and config', async () => {
        const second = await createOwnedTunnel();
        const uninstallers = fs.readdirSync(appDir).filter(f => /uninstall.*\.exe$/i.test(f));
        assert.strictEqual(uninstallers.length, 1, 'expected one uninstaller');
        // _?= keeps the uninstaller in the foreground so completion is observable.
        const uninstaller = path.join(appDir, uninstallers[0]);
        const result = run(uninstaller, ['/S', '/allusers', `_?=${appDir}`],
            { windowsVerbatimArguments: true, argv0: `"${uninstaller}"` });
        assert([0, 3010].includes(result.status), `uninstaller exit ${result.status}`);
        assert(!fs.existsSync(appExe), 'VPNUK.exe remains after uninstall');
        assertCleaned(second, unrelated);
    });
})().catch(error => {
    failures.push('unexpected error');
    console.error(error.stack);
}).finally(() => {
    for (const name of created) {
        if (engine) run(engine.exe, ['/uninstalltunnelservice', name], { timeout: 30000 });
        if (fs.existsSync(settingsPath.awgConfig(name))) fs.unlinkSync(settingsPath.awgConfig(name));
    }
    if (fs.existsSync(uninstallLog)) console.log(fs.readFileSync(uninstallLog, 'utf8'));
    if (failures.length) {
        console.error(`${failures.length} AmneziaWG native check(s) failed.`);
        process.exitCode = 1;
    }
});
