'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const SUPPORTED_VERSION = '3.1.0';
const SUPPORTED_VERSION_RE = /^3\.1\.0(?:\.|$)/;

function candidateRoots() {
    return [...new Set([
        process.env.ProgramW6432,
        process.env.ProgramFiles,
        process.env['ProgramFiles(x86)'],
        'C:\\Program Files',
        'C:\\Program Files (x86)',
    ].filter(Boolean))];
}

function readFileVersion(file) {
    if (process.platform !== 'win32') return null;
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows',
        'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = cp.spawnSync(powershell, [
        '-NoProfile', '-NonInteractive', '-Command',
        '[Diagnostics.FileVersionInfo]::GetVersionInfo($env:VPNUK_AWG_EXE).FileVersion',
    ], {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, VPNUK_AWG_EXE: file },
    });
    if (result.error || result.status !== 0) return null;
    return String(result.stdout || '').trim().split(/\s+/)[0] || null;
}

function getAmneziaWGPaths() {
    if (process.env.ELECTRON_ENV === 'Dev'
        && process.env.AMNEZIAWG_EXT_PATH
        && process.env.AMNEZIAWG_CLI_PATH) {
        return {
            exe: process.env.AMNEZIAWG_EXT_PATH,
            cli: process.env.AMNEZIAWG_CLI_PATH,
            version: SUPPORTED_VERSION,
        };
    }

    let foundVersion = null;
    for (const root of candidateRoots()) {
        const folder = path.join(root, 'AmneziaWG');
        const exe = path.join(folder, 'amneziawg.exe');
        const cli = path.join(folder, 'awg.exe');
        if (!fs.existsSync(exe) || !fs.existsSync(cli)) continue;
        const version = readFileVersion(exe);
        if (version && SUPPORTED_VERSION_RE.test(version)) return { exe, cli, version };
        foundVersion = version || 'unknown';
    }
    if (foundVersion) {
        throw new Error(`VPNUK requires the verified AmneziaWG ${SUPPORTED_VERSION} engine; found ${foundVersion}.`);
    }
    throw new Error('AmneziaWG is not installed. Choose Install AmneziaWG and try again.');
}

function checkAmneziaWGInstalled() {
    try { getAmneziaWGPaths(); return true; }
    catch { return false; }
}

module.exports = { getAmneziaWGPaths, checkAmneziaWGInstalled, SUPPORTED_VERSION };
