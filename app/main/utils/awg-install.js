'use strict';

const cp = require('child_process');
const fs = require('fs');
const path = require('path');

function installAmneziaWG() {
    const directory = process.env.ELECTRON_ENV === 'Dev'
        ? path.resolve(__dirname, '../../../nsis')
        : path.join(path.dirname(process.execPath), 'install-tools');
    const script = path.join(directory, 'awg-install.ps1');
    if (!fs.existsSync(script)) throw new Error('AmneziaWG installer support is missing.');

    const root = process.env.SystemRoot || 'C:\\Windows';
    const nativePowerShell = path.join(root, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const powershell = fs.existsSync(nativePowerShell) ? nativePowerShell
        : path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return new Promise((resolve, reject) => {
        cp.execFile(powershell, [
            '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
        ], {
            shell: false,
            windowsHide: true,
            encoding: 'utf8',
            timeout: 480000,
            maxBuffer: 1024 * 1024,
        }, (error, stdout, stderr) => {
            const code = error ? error.code : 0;
            if ([0, 3010].includes(code)) return resolve(code);
            if (error && (error.killed || typeof code !== 'number')) {
                return reject(new Error('AmneziaWG installation did not finish. Retry the install from the Connection tab.'));
            }
            const detail = String(stderr || stdout || '');
            const safe = detail.match(/INSTALL FAILED: ([A-Za-z0-9 .,()_-]{1,180})/)?.[1];
            reject(new Error(safe || 'AmneziaWG installation failed verification. Nothing was started.'));
        });
    });
}

module.exports = { installAmneziaWG };
