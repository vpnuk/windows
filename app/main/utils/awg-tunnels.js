'use strict';

const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { settingsPath } = require('../../modules/constants');
const recovery = require('../../modules/awg-recovery');
const { removeLocalConfig } = require('../../modules/awg-config');

function run(file, args, timeout = 10000) {
    return cp.spawnSync(file, args, {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        timeout,
    });
}

function serviceName(tunnel) {
    if (!recovery.validTunnel(tunnel)) throw new Error('Invalid AmneziaWG tunnel name.');
    return `AmneziaWGTunnel$${tunnel}`;
}

function serviceState(tunnel) {
    const result = run('sc.exe', ['query', serviceName(tunnel)]);
    if (result.status === 1060 || /FAILED\s+1060/.test(result.stdout || '')) return null;
    if (result.error || result.status !== 0) {
        throw new Error('Cannot query the VPNUK AmneziaWG tunnel service.');
    }
    const numericFields = String(result.stdout || '').match(/^[ \t]+[^:\r\n]+:\s*\d+\b/gm) || [];
    const match = String(result.stdout || '').match(/STATE\s*:\s*(\d+)/)
        || numericFields[1]?.match(/:\s*(\d+)/);
    if (!match) throw new Error('Cannot determine the AmneziaWG tunnel service state safely.');
    return Number(match[1]);
}

function assertOwnedService(tunnel, expectedExe = null) {
    const result = run('sc.exe', ['qc', serviceName(tunnel)]);
    if (result.status === 1060) return false;
    if (result.error || result.status !== 0) {
        throw new Error('Could not verify AmneziaWG service ownership; cleanup was not attempted.');
    }
    const command = String(result.stdout || '').toLowerCase();
    if (!/amneziawg\.exe/.test(command) || !/tunnelservice/.test(command)) {
        throw new Error('The saved AmneziaWG service does not match the expected tunnel command; it was left untouched.');
    }
    if (expectedExe && !command.includes(expectedExe.toLowerCase())) {
        throw new Error('The saved AmneziaWG service uses a different engine path; it was left untouched.');
    }
    return true;
}

async function waitForState(tunnel, expected, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const state = serviceState(tunnel);
        if (state === expected) return;
        if (expected === 4 && (state === null || state === 1)) {
            throw new Error('AmneziaWG tunnel service stopped before it became ready.');
        }
        await new Promise(resolve => setTimeout(resolve, 300));
    }
    throw new Error(expected === 4
        ? 'AmneziaWG tunnel service did not start in time.'
        : 'AmneziaWG tunnel service did not stop in time; its protected config was retained.');
}

async function installTunnel(exe, file, tunnel) {
    if (!recovery.validTunnel(tunnel) || path.resolve(file) !== path.resolve(settingsPath.awgConfig(tunnel))) {
        throw new Error('AmneziaWG tunnel ownership could not be verified.');
    }
    if (!fs.existsSync(file)) throw new Error('The protected AmneziaWG config file is missing.');
    const result = run(exe, ['/installtunnelservice', file], 30000);
    if (result.error || result.status !== 0) {
        throw new Error('The AmneziaWG service could not install the protected tunnel config.');
    }
    await waitForState(tunnel, 4);
    const service = run('sc.exe', ['config', serviceName(tunnel), 'start=', 'demand']);
    if (service.error || service.status !== 0) {
        throw new Error('The AmneziaWG tunnel could not be set to manual startup.');
    }
}

function hasFreshHandshake(cli, tunnel, expectedPeer, startedAt) {
    const result = run(cli, ['show', tunnel, 'latest-handshakes'], 5000);
    if (result.error || result.status !== 0) return false;
    for (const line of String(result.stdout || '').split(/\r?\n/)) {
        const match = line.trim().match(/^([A-Za-z0-9+/]{43}=)\s+(\d+)$/);
        if (match && match[1] === expectedPeer
            && Number(match[2]) >= Math.floor(startedAt / 1000) - 2) return true;
    }
    return false;
}

async function waitForFreshHandshake(cli, tunnel, expectedPeer, startedAt, timeoutMs = 45000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (serviceState(tunnel) !== 4) throw new Error('AmneziaWG tunnel stopped before its first handshake.');
        if (hasFreshHandshake(cli, tunnel, expectedPeer, startedAt)) return;
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('AmneziaWG did not establish a fresh handshake with the selected server.');
}

async function removeTunnel(exe, tunnel) {
    const state = serviceState(tunnel);
    if (state === null) {
        removeLocalConfig(tunnel);
        recovery.forgetTunnel(tunnel);
        return;
    }
    assertOwnedService(tunnel, exe || null);
    if (state !== 1) {
        const stopped = run('sc.exe', ['stop', serviceName(tunnel)]);
        if (stopped.error && serviceState(tunnel) !== 1) {
            throw new Error('AmneziaWG tunnel did not stop; its service and protected config were retained.');
        }
        await waitForState(tunnel, 1);
    }

    if (exe && fs.existsSync(exe)) {
        const removed = run(exe, ['/uninstalltunnelservice', tunnel], 15000);
        if (removed.error && serviceState(tunnel) !== null) {
            throw new Error('AmneziaWG could not remove its stopped tunnel service.');
        }
    } else {
        const removed = run('sc.exe', ['delete', serviceName(tunnel)]);
        if (removed.error && serviceState(tunnel) !== null) {
            throw new Error('AmneziaWG service removal could not be confirmed.');
        }
    }
    if (serviceState(tunnel) !== null) {
        throw new Error('AmneziaWG tunnel removal is pending; retry cleanup before reconnecting.');
    }
    removeLocalConfig(tunnel);
    recovery.forgetTunnel(tunnel);
}

async function cleanupOwnedTunnels(exe = null) {
    const names = recovery.tunnels();
    for (const tunnel of names) await removeTunnel(exe, tunnel);
    return names.length;
}

module.exports = {
    serviceName,
    serviceState,
    assertOwnedService,
    installTunnel,
    hasFreshHandshake,
    waitForFreshHandshake,
    removeTunnel,
    cleanupOwnedTunnels,
};
