'use strict';

const cp = require('child_process');
const fs = require('fs');
const path = require('path');

function protectConfig(config, tunnel) {
    if (typeof config !== 'string' || !config.trim()) {
        throw new Error('AmneziaWG returned an empty configuration.');
    }

    const script = process.env.ELECTRON_ENV === 'Dev'
        ? path.resolve(__dirname, '../../../nsis/awg-protect-config.ps1')
        : path.join(path.dirname(process.execPath), 'install-tools', 'awg-protect-config.ps1');
    if (!fs.existsSync(script)) throw new Error('AmneziaWG protected-config support is unavailable.');

    const root = process.env.SystemRoot || 'C:\\Windows';
    const nativePowerShell = path.join(root, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const powershell = fs.existsSync(nativePowerShell) ? nativePowerShell
        : path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = cp.spawnSync(powershell, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-TunnelName', tunnel,
    ], {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        input: Buffer.from(config, 'utf8').toString('base64'),
        timeout: 15000,
        maxBuffer: 1024 * 1024,
    });
    if (result.error || result.status !== 0 || !String(result.stdout || '').trim()) {
        throw new Error('Windows could not protect the AmneziaWG configuration with DPAPI.');
    }

    let encrypted;
    try { encrypted = Buffer.from(String(result.stdout).trim(), 'base64'); }
    catch { throw new Error('Windows returned an invalid protected AmneziaWG configuration.'); }
    if (encrypted.length < 32) throw new Error('Windows returned an invalid protected AmneziaWG configuration.');
    return encrypted;
}

module.exports = { protectConfig };
