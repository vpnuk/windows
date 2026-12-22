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
const newTunnelName = () => `vpnuk-awg-${crypto.randomBytes(16).toString('hex')}`;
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
function syntheticConfig() {
    const key = () => crypto.randomBytes(32).toString('base64');
    return ['[Interface]', `PrivateKey = ${key()}`, 'Address = 10.254.254.252/32', '',
        '[Peer]', `PublicKey = ${key()}`, 'AllowedIPs = 198.18.0.2/32',
        'Endpoint = 127.0.0.1:9', ''].join('\r\n');
}

// Diagnostic only: a DPAPI blob that records the tunnel name as its
// description, which .NET ProtectedData cannot do.
function protectWithName(config, name) {
    const script = `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class NamedDpapi {
    [StructLayout(LayoutKind.Sequential)] public struct Blob { public int Size; public IntPtr Data; }
    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CryptProtectData(ref Blob input, string description, IntPtr entropy,
        IntPtr reserved, IntPtr prompt, int flags, out Blob output);
    public static byte[] Protect(byte[] plain, string name) {
        var input = new Blob { Size = plain.Length, Data = Marshal.AllocHGlobal(plain.Length) };
        Marshal.Copy(plain, 0, input.Data, plain.Length);
        Blob output;
        // CRYPTPROTECT_UI_FORBIDDEN | CRYPTPROTECT_LOCAL_MACHINE
        if (!CryptProtectData(ref input, name, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 5, out output))
            throw new Exception("CryptProtectData failed");
        var result = new byte[output.Size];
        Marshal.Copy(output.Data, result, 0, output.Size);
        return result;
    }
}
'@
$plain = [Convert]::FromBase64String([Console]::In.ReadToEnd())
[Console]::Out.Write([Convert]::ToBase64String([NamedDpapi]::Protect($plain, '${name}')))`;
    const result = powershell(script, Buffer.from(config).toString('base64'));
    assert.strictEqual(result.status, 0, result.stderr);
    return Buffer.from(result.stdout.trim(), 'base64');
}

// The tunnel outside the VPNUK folder is installed directly, because the app
// itself refuses to install configs from anywhere else.
async function startUnrelatedTunnel() {
    const name = newTunnelName();
    const file = path.join(temporary, `${name}.conf`);
    fs.writeFileSync(file, syntheticConfig());
    created.push(name);
    const result = run(engine.exe, ['/installtunnelservice', file]);
    assert.strictEqual(result.status, 0, 'could not install the unrelated tunnel');
    await waitFor(() => tunnels.serviceState(name) === 4, 'unrelated tunnel did not start');
    return name;
}
async function waitFor(condition, message, timeout = 30000) {
    const deadline = Date.now() + timeout;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(message);
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}
async function createOwnedTunnel(useProductProtection) {
    const name = newTunnelName();
    const file = settingsPath.awgConfig(name);
    const config = syntheticConfig();
    fs.mkdirSync(settingsPath.folder, { recursive: true });
    fs.writeFileSync(file, useProductProtection ? protectConfig(config) : protectWithName(config, name));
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
        const blob = protectConfig(config);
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
    const productWorks = await check('AmneziaWG engine starts a tunnel from the app-protected config', async () => {
        owned = await createOwnedTunnel(true);
    });
    if (!productWorks) {
        console.log(run(engine.exe, ['/dumplog']).stdout.split(/\r?\n/).slice(-30).join('\n'));
        await check('failed tunnel can be removed by the app', () => tunnels.removeTunnel(engine.exe, created[created.length - 1]));
        await check('diagnostic: engine starts when the DPAPI blob records the tunnel name', async () => {
            owned = await createOwnedTunnel(false);
        });
    }
    if (!owned) return;
    const unrelated = await startUnrelatedTunnel();

    await check('silent upgrade removes only the VPNUK AmneziaWG tunnel and config', () => {
        const result = run(installerPath, ['/S']);
        assert([0, 3010].includes(result.status), `installer exit ${result.status}`);
        assert(fs.existsSync(appExe), 'VPNUK missing after upgrade');
        assertCleaned(owned, unrelated);
    });

    await check('silent uninstall removes only the VPNUK AmneziaWG tunnel and config', async () => {
        const second = await createOwnedTunnel(productWorks);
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
