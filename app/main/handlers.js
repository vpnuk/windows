const { app, dialog, ipcMain, BrowserWindow, shell } = require('electron');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const publicIp = require('public-ip');
const {
    createVpn,
    getOvpnAdapterNames,
    installOvpnUpdate,
    checkWireGuardInstalled,
    installWireGuard,
    checkAmneziaWGInstalled,
    installAmneziaWG,
} = require('./vpn');
const { openLogFileExternal, appendToLog } = require('./utils/logs');
const {
    getDefaultGateway,
    defaultRoute,
    addRouteSync,
    deleteRouteSync,
    getIPv6Adapters,
    disableIPv6,
    disableAllIPv6,
    enableAllIPv6,
} = require('./utils/routing');
const { connectionStates, settingsPath, settingsFolder, VpnType } = require('../modules/constants');
const { replaceVersionsEntry } = require('./utils/versions');
const { tr } = require('./utils/i18n');
const {
    checkRootCert,
    removeRootCert,
    importRootCert
} = require('./utils/certs');
const { enableAutoUpdate } = require('./updater');
const { bypassPrefixes } = require('../modules/ip-bypass');
const { installBypassRoutes, cleanupBypassRoutes } = require('./utils/bypass-routes');
const {
    SHIELD_STATUS,
    resolveEffectiveDns,
    filterBypassForShield,
    buildDisconnectedShieldState,
} = require('../modules/shield');
const { verifyShield } = require('./utils/shield-verifier');

const isDev = process.env.ELECTRON_ENV === 'Dev';

let vpnConnection = null;
let activeProfile = null;
let connectionStarting = false;
let wireGuardInstalling = false;
let amneziaWGInstalling = false;
let connectionStartTask = null;
let shieldGeneration = 0;
let currentShieldState = null;

function emitShieldStatus(sender, state) {
    currentShieldState = state;
    try { sender?.send('shield-status', state); } catch {}
}

function runShieldVerification(sender, profile, pid, generation) {
    const effective = resolveEffectiveDns(profile);
    if (effective.mode !== 'shield') {
        const state = buildDisconnectedShieldState(profile);
        emitShieldStatus(sender, state);
        return;
    }

    emitShieldStatus(sender, {
        ...buildDisconnectedShieldState(profile),
        status: SHIELD_STATUS.applying,
        appliedMask: effective.shieldMask,
    });

    verifyShield({
        shieldSettings: profile.shield,
        isCancelled: () => generation !== shieldGeneration,
    }).then(result => {
        if (!result || generation !== shieldGeneration) return;
        appendToLog(pid, `Shield: protocol=${profile.vpnType} server=${profile.server?.label || '(none)'} mask=${result.appliedMask} status=${result.status} primary=${result.resolvers.primary?.state} secondary=${result.resolvers.secondary?.state} systemControl=${result.systemControlValid} elapsedMs=${result.elapsedMs}${result.reason ? ` reason=${result.reason}` : ''}`);
        emitShieldStatus(sender, result);
    }).catch(err => {
        if (generation !== shieldGeneration) return;
        const failed = {
            ...buildDisconnectedShieldState(profile),
            status: SHIELD_STATUS.verificationFailed,
            appliedMask: effective.shieldMask,
            reason: err.message || 'Shield verification failed.',
        };
        appendToLog(pid, `Shield: protocol=${profile.vpnType} mask=${effective.shieldMask} status=${failed.status} reason=${failed.reason}`);
        emitShieldStatus(sender, failed);
    });
}

// ─── Kill-switch crash-recovery state file ────────────────────────────────────
// Written to disk whenever the kill switch is active so that if the app is
// force-killed or crashes we can restore the default route on next startup.
const ksStatePath = path.join(settingsFolder, 'ks.json');

const writeKsState = (active, gateway = null) => {
    try {
        fsSync.writeFileSync(ksStatePath, JSON.stringify({ active, gateway }), 'utf-8');
    } catch { /* best-effort */ }
};

// ─── Friendly notification helper ─────────────────────────────────────────────
const sendNotification = (sender, { type = 'error', title, message }) => {
    try {
        sender.send('app-notification', { type, title, message });
    } catch {}
};

const showMessageBoxOnError = (error, title = 'Error', sender = null) => {
    isDev && console.error(error);
    if (sender) {
        sendNotification(sender, {
            type: 'error',
            title,
            message: error.message || String(error)
        });
    } else {
        dialog.showMessageBoxSync({
            type: 'error',
            title: tr(title),
            message: tr(error.message || String(error))
        });
    }
};

const closeConnection = async (beforeDisconnectCb = () => { }) => {
    if (connectionStarting) await connectionStartTask;
    let status = await vpnConnection?.getConnectionStatus();
    isDev && console.log(`closeConnection. status=${status}`);
    // Disconnect if connected OR still connecting — the tunnel service is already
    // installed in both states and must be torn down, otherwise it stays running
    // as an orphan in Network Adapters after the app exits.
    const needsDisconnect = status === connectionStates.connected ||
                            status === connectionStates.connecting;
    if (!vpnConnection || !needsDisconnect) {
        return true;
    }
    if (dialog.showMessageBoxSync({
        type: 'warning',
        icon: path.join(__dirname, '../assets/icon.png'),
        title: tr('VPNUK'),
        message: tr('VPN is active. Disconnect and exit?'),
        buttons: [tr('Disconnect & Exit'), tr('Cancel')],
        cancelId: 1
    }) !== 1) {
        beforeDisconnectCb();
        await disconnectVpn();
        return true;
    }
    return false;
};
exports.closeConnection = closeConnection;

// ─── Connection ───────────────────────────────────────────────────────────────

ipcMain.on('connection-start', async (event, args) => {
    if (connectionStarting || vpnConnection?.isBusy?.() ||
        [connectionStates.connected, connectionStates.connecting].includes(vpnConnection?.getConnectionStatus())) {
        sendNotification(event.sender, { type: 'warning', title: 'VPN busy', message: 'Disconnect the current connection before starting another.' });
        return;
    }
    connectionStarting = true;
    let completeStart;
    connectionStartTask = new Promise(resolve => { completeStart = resolve; });
    try {
    const { profile, gateway, wVpnOptions } = args;
    const { tray } = require('./main');
    const pid = profile.id || 'default';
    const isAmneziaWG = profile.vpnType === VpnType.AmneziaWG.label;

    appendToLog(pid, `=== Connection Start ===`);
    if (!isAmneziaWG) appendToLog(pid, `profileName  : ${profile.name || '(unnamed)'}`);
    appendToLog(pid, `vpnType      : ${profile.vpnType}`);
    appendToLog(pid, `serverType   : ${profile.serverType}`);
    appendToLog(pid, `server.label : ${profile.server?.label || '(none)'}`);
    if (isAmneziaWG) {
        appendToLog(pid, `udpPort      : ${profile.awgPort || '3478'}`);
    } else {
        appendToLog(pid, `server.host  : ${profile.server?.host  || '(none)'}`);
        appendToLog(pid, `server.dns   : ${profile.server?.dns   || '(none)'}`);
    }
    appendToLog(pid, `killSwitch   : ${profile.killSwitchEnabled ? 'ON' : 'off'}`);
    if (!isAmneziaWG) appendToLog(pid, `gateway      : ${gateway || '(unknown)'}`);

    if (isAmneziaWG && !checkAmneziaWGInstalled()) {
        if (amneziaWGInstalling) {
            showMessageBoxOnError(new Error('AmneziaWG engine installation is already running.'), 'AmneziaWG Install', event.sender);
            return;
        }
        if (dialog.showMessageBoxSync({
            type: 'question',
            icon: path.join(__dirname, '../assets/icon.png'),
            title: tr('VPNUK — AmneziaWG'),
            message: tr('The verified AmneziaWG 3.1.0 tunnel engine is required.\nInstall it now? The standalone AmneziaWG window will remain closed.'),
            buttons: [tr('Install and Connect'), tr('Cancel')],
            cancelId: 1,
        }) !== 0) return;
        try {
            amneziaWGInstalling = true;
            sendNotification(event.sender, {
                type: 'info',
                title: 'Installing AmneziaWG',
                message: 'Downloading and verifying the official AmneziaWG engine. The standalone app will not be launched.',
            });
            const code = await installAmneziaWG();
            if (![0, 3010].includes(code) || !checkAmneziaWGInstalled()) {
                throw new Error('AmneziaWG engine installation could not be verified.');
            }
        } catch (err) {
            appendToLog(pid, `AmneziaWG install FAILED — ${err.message}`);
            showMessageBoxOnError(err, 'AmneziaWG Install Error', event.sender);
            return;
        } finally {
            amneziaWGInstalling = false;
        }
    }

    // ── IKEv2: auto-install the root certificate if not already present ────────
    if (profile.vpnType === VpnType.IKEv2.label) {
        try {
            const certPresent = await checkRootCert();
            if (!certPresent) {
                appendToLog(pid, `IKEv2: root cert not found — importing...`);
                await importRootCert(settingsPath.ikev2Cert);
                appendToLog(pid, `IKEv2: root cert imported OK`);
            } else {
                appendToLog(pid, `IKEv2: root cert already in store`);
            }
        } catch (err) {
            appendToLog(pid, `IKEv2: cert import FAILED — ${err.message}`);
            sendNotification(event.sender, {
                type: 'error',
                title: 'IKEv2 Certificate Error',
                message: `Could not install the IKEv2 certificate: ${err.message}. Try Settings → Connection → Install Certificate first.`
            });
            return;
        }
    }

    // Flag cleared by disconnectedHook so async IP lookup does not
    // fire tray/UI updates after the user has already disconnected.
    let connectionActive = true;
    const sessionShieldGen = ++shieldGeneration;
    activeProfile = profile;
    const effectiveShield = resolveEffectiveDns(profile);

    try {
    bypassPrefixes(profile.bypassIps);
    cleanupBypassRoutes();
    if ([VpnType.OpenVPN.label, VpnType.WireGuard.label, VpnType.AmneziaWG.label].includes(profile.vpnType)) {
        const safeBypass = filterBypassForShield(profile.bypassIps, effectiveShield);
        installBypassRoutes(safeBypass, gateway);
    }
    vpnConnection = createVpn(profile, {
        connectedHook: async () => {
            appendToLog(pid, `Hook: connected to ${profile.server?.label}`);
            if (profile.killSwitchEnabled) {
                // Remove the ISP default route — all traffic must now flow through
                // the VPN tunnel. If the tunnel drops unexpectedly the system has no
                // fallback route so internet is blocked (kill switch is active).
                deleteRouteSync(defaultRoute, gateway);
                appendToLog(pid, `Kill-switch: default route removed`);

                // Block IPv6 on every adapter so there is no IPv6 leak path.
                disableAllIPv6();
                appendToLog(pid, `Kill-switch: IPv6 disabled on all adapters`);

                // Persist state so startup recovery can restore the route if the
                // app is force-killed or crashes while the kill switch is active.
                writeKsState(true, gateway);
            }
            // Mark connected immediately so the UI responds without waiting for the IP lookup.
            event.sender.send('connection-changed', connectionStates.connected);
            tray.setConnectedState(`Connected to ${profile.server.label}`);
            tray.setConnectionDetails(profile.vpnType, profile.server.label);
            const { setJumpListStatus } = require('./utils/jumplist');
            setJumpListStatus('connected', profile.vpnType, profile.server.label);
            runShieldVerification(event.sender, profile, pid, sessionShieldGen);
            if (isAmneziaWG) return;
            // WireGuard: the tunnel service starts before the kernel completes its
            // handshake and applies the new routing table.  Fetching the public IP
            // too early returns the ISP address instead of the VPN exit IP.
            // Wait 3 s for routing to stabilise, then do the lookup through the tunnel.
            await new Promise(r => setTimeout(r, 3000));
            // Guard: abort if disconnect happened during the wait.
            if (!connectionActive) return;
            const ip = await publicIp.v4({ timeout: 10000 }).catch(() => null);
            // Guard again — disconnect may have happened during the IP lookup.
            if (!connectionActive) return;
            appendToLog(pid, `Public IP after connect: ${ip || '(lookup failed)'}`);
            if (ip) {
                tray.setConnectedState(`Connected to ${profile.server.label}\nYour IP: ${ip}`);
                tray.setExternalIp(ip);
                event.sender.send('vpn-ip-update', ip);
            }
        },

        // intentional = true  → user clicked Disconnect (restore internet)
        // intentional = false → tunnel dropped unexpectedly (keep internet blocked)
        disconnectedHook: (intentional = true) => {
            connectionActive = false;
            shieldGeneration++;
            activeProfile = null;
            emitShieldStatus(event.sender, buildDisconnectedShieldState(profile));
            try { cleanupBypassRoutes(); }
            catch (error) { showMessageBoxOnError(error, 'Bypass route cleanup', event.sender); }
            appendToLog(pid, `Hook: disconnected (intentional=${intentional})`);
            try {
                event.sender.send('connection-changed', connectionStates.disconnected);
            } catch (error) {
                if (error.message !== 'Object has been destroyed') throw error;
            }
            tray.setDisconnectedState('Disconnected');
            const { setJumpListStatus: _setStatus } = require('./utils/jumplist');
            _setStatus('disconnected');

            if (profile.killSwitchEnabled) {
                if (intentional) {
                    // User chose to disconnect — restore full internet access.
                    addRouteSync(defaultRoute, gateway, defaultRoute);
                    appendToLog(pid, `Kill-switch: default route restored`);
                    enableAllIPv6();
                    appendToLog(pid, `Kill-switch: IPv6 re-enabled on all adapters`);
                    writeKsState(false);
                } else {
                    // Unexpected drop — keep internet blocked and tell the user.
                    appendToLog(pid, `Kill-switch: tunnel dropped — internet remains blocked`);
                    sendNotification(event.sender, {
                        type: 'warning',
                        title: 'VPN Dropped — Kill Switch Active',
                        message: 'The VPN dropped unexpectedly. Internet access is blocked to protect your IP. Reconnect or disable the kill switch to restore access.'
                    });
                }
            }

            deleteRouteSync(profile.server.host, gateway);
        },

        connectingHook: () => {
            appendToLog(pid, `Hook: connecting...`);
            event.sender.send('connection-changed', connectionStates.connecting);
            tray.setConnectingState(`Connecting to ${profile.server.label}...`);
            const { setJumpListStatus } = require('./utils/jumplist');
            setJumpListStatus('connecting', profile.vpnType, profile.server.label);
        },
        errorHook: error => {
            appendToLog(pid, `Hook: ERROR — ${error.message}`);
            showMessageBoxOnError(error, 'VPN connection', event.sender);
        }
    }, wVpnOptions);

        await vpnConnection.connect();
    } catch (err) {
        appendToLog(pid, `FATAL: createVpn/connect threw — ${err.message}`);
        try { cleanupBypassRoutes(); } catch (cleanupError) {
            showMessageBoxOnError(cleanupError, 'Bypass route cleanup', event.sender);
        }
        // Raw error stays in the log only — send a clean disconnect so the
        // renderer shows its own 'Connection failed' message.
        try { event.sender.send('connection-changed', vpnConnection?.getConnectionStatus() || connectionStates.disconnected); } catch { /* renderer gone */ }
        showMessageBoxOnError(err, 'VPN connection', event.sender);
    }
    } finally {
        connectionStarting = false;
        completeStart();
    }
});

async function disconnectVpn() {
    vpnConnection?.cancel?.();
    if (connectionStarting) await connectionStartTask;
    await vpnConnection?.disconnect();
    cleanupBypassRoutes();
}
exports.disconnectVpn = disconnectVpn;

ipcMain.on('connection-stop', async event => {
    try { await disconnectVpn(); }
    catch (error) { showMessageBoxOnError(error, 'Disconnect failed', event.sender); }
});

ipcMain.handle('wg-preflight', () => checkWireGuardInstalled()
    ? { success: true }
    : { success: false, error: 'WireGuard is not installed. Install it from Settings and try again.' });

ipcMain.handle('shield-get-status', (_, profile) => {
    if (currentShieldState && activeProfile && profile && activeProfile.id === profile.id) {
        return currentShieldState;
    }
    return buildDisconnectedShieldState(profile);
});

ipcMain.on('shield-verify-now', (event, profile) => {
    if (!vpnConnection || vpnConnection.getConnectionStatus() !== connectionStates.connected || !activeProfile) {
        emitShieldStatus(event.sender, buildDisconnectedShieldState(profile || activeProfile));
        return;
    }
    const gen = ++shieldGeneration;
    runShieldVerification(event.sender, activeProfile, activeProfile.id || 'default', gen);
});

ipcMain.on('dependency-download-error', (event, arg) => {
    showMessageBoxOnError(new Error(arg.message), 'OpenVPN download failed', event.sender);
});

// ─── Misc ─────────────────────────────────────────────────────────────────────

ipcMain.on('is-dev-request', event => {
    event.sender.send('is-dev-response', isDev);
});

ipcMain.handle('get-version', () => app.getVersion());

// Allow the renderer process (wgApi, ConnectionButton) to append diagnostic
// lines into the same log file that WireGuard / OpenVPN write to.
ipcMain.on('log-append', (_, { profileId, line }) => {
    if (!profileId || !line) return;
    try { appendToLog(profileId, line); } catch { /* best-effort */ }
});

ipcMain.on('log-open', (event, profileId) => {
    try {
        openLogFileExternal(profileId);
    } catch (error) {
        isDev && console.error('log-open error', error);
        event.sender.send('log-open-error', error.message || 'Could not open log file.');
    }
});

ipcMain.handle('log-read', async (_, profileId) => {
    try {
        if (typeof profileId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(profileId)) throw new Error('Invalid profile identity.');
        await vpnConnection?.refreshDiagnostics?.(profileId);
        return { success: true, text: require('./utils/logs').readLog(profileId) };
    } catch {
        return { success: false, error: 'Could not read the connection log.' };
    }
});

ipcMain.on('default-gateway-request', async event => {
    event.sender.send('default-gateway-response', await getDefaultGateway());
});

ipcMain.on('ipv6-fix', async (event) => {
    isDev && console.log('ipv6-fix');
    try {
        const ovpnAdapters = await getOvpnAdapterNames();
        (await getIPv6Adapters()).forEach(async adapter => {
            if (adapter.ipv6Enabled && ovpnAdapters.some(_ => _ === adapter.name)) {
                await disableIPv6(adapter.name);
            }
        });
    } catch (error) {
        if (error.message !== 'No OpenVPN found.') {
            isDev && console.error('ipv6-fix error', error.message);
        }
    }
});

// ─── OpenVPN update ───────────────────────────────────────────────────────────

ipcMain.on('ovpn-update-request', async (event, arg) => {
    if (dialog.showMessageBoxSync({
        type: 'question',
        icon: path.join(__dirname, '../assets/icon.png'),
        title: tr('VPNUK Update'),
        message: tr(`OpenVPN ${arg.version} update available.\nInstall now?`),
        buttons: [tr('Install'), tr('Later')],
        cancelId: 1
    }) !== 1) {
        vpnConnection?.type === 'OpenVPN' && (await vpnConnection?.disconnect());
        event.sender.send('ovpn-update-response', arg);
    }
});

ipcMain.on('ovpn-update-install', (event, arg) => {
    const code = installOvpnUpdate(arg.file);
    if (code === 0 || code === 3010) {
        dialog.showMessageBoxSync({
            type: 'info',
            icon: path.join(__dirname, '../assets/icon.png'),
            title: tr('VPNUK Update'),
            message: tr(code === 3010 ? 'OpenVPN updated successfully. Restart Windows to finish installing its driver.' : 'OpenVPN updated successfully.'),
            buttons: [tr('OK')]
        });
        replaceVersionsEntry('openvpn', arg.info);
        event.sender.send('ovpn-update-installed', true);
    } else {
        if (dialog.showMessageBoxSync({
            type: 'warning',
            title: tr('VPNUK Update'),
            message: tr('OpenVPN update failed. Try again?'),
            buttons: [tr('Retry'), tr('Skip')],
            cancelId: 1
        }) !== 1) {
            event.sender.send('ovpn-update-response', arg.info);
        }
    }
});

// ─── WireGuard install ────────────────────────────────────────────────────────

ipcMain.on('wg-update-request', async (event, arg) => {
    if (wireGuardInstalling || checkWireGuardInstalled()) return;
    if (dialog.showMessageBoxSync({
        type: 'question',
        icon: path.join(__dirname, '../assets/icon.png'),
        title: tr('VPNUK — WireGuard'),
        message: tr('WireGuard is not installed.\nInstall it now to use WireGuard connections?'),
        buttons: [tr('Install WireGuard'), tr('Skip')],
        cancelId: 1
    }) !== 1) {
        try {
            wireGuardInstalling = true;
            sendNotification(event.sender, {
                type: 'info',
                title: 'Installing WireGuard',
                message: 'Downloading and verifying the official WireGuard MSI. Installation will run quietly without opening the standalone app.'
            });
            const code = await installWireGuard();
            if (code === 0 || code === 3010) {
                sendNotification(event.sender, {
                    type: 'info',
                    title: 'WireGuard Installed',
                    message: code === 3010
                        ? 'WireGuard installed. Restart Windows before connecting. The standalone WireGuard app has been left closed.'
                        : 'WireGuard installed successfully. You can now create WireGuard profiles. The standalone WireGuard app has been left closed.'
                });
            } else {
                sendNotification(event.sender, {
                    type: 'warning',
                    title: 'WireGuard Install',
                    message: 'WireGuard installation may have failed. Please install manually from wireguard.com.'
                });
            }
        } catch (err) {
            sendNotification(event.sender, {
                type: 'error',
                title: 'WireGuard Install Error',
                message: err.message || 'Installation failed. Please install WireGuard manually.'
            });
        } finally {
            wireGuardInstalling = false;
        }
    }
});

// ─── Auto-run (Windows startup) ───────────────────────────────────────────────

ipcMain.on('auto-run-toggle', (_, enable) => {
    isDev && console.log('auto-run-toggle', enable);
    const exePath = app.getPath('exe');
    if (enable) {
        app.setLoginItemSettings({ openAtLogin: true, path: exePath });
    } else {
        app.setLoginItemSettings({ openAtLogin: false });
    }
});

// ─── Auto-update ──────────────────────────────────────────────────────────────

ipcMain.on('auto-update-enable', event => {
    enableAutoUpdate(event.sender);
});

// ─── IKEv2 cert ───────────────────────────────────────────────────────────────

ipcMain.on('ikev2-cert-install', async (event, arg) => {
    if (arg || !(await checkRootCert())) {
        await removeRootCert();
        try {
            await fs.access(settingsPath.ikev2Cert);
            await importRootCert(settingsPath.ikev2Cert);
        } catch (err) {
            isDev && console.log('ikev2-cert-install error', err);
            event.sender.send('ikev2-cert-installed', false);
            return;
        }
    }
    event.sender.send('ikev2-cert-installed', true);
});

// ── Live Help — open Tawk.to chat in a detached floating window ───────────────
const TAWK_URL = 'https://tawk.to/chat/56bae5de496019e65d794d8f/default';
let liveHelpWindow = null;

let wgManageWindow = null;
ipcMain.on('open-wg-manage', () => {
    if (wgManageWindow && !wgManageWindow.isDestroyed()) {
        wgManageWindow.focus();
        return;
    }
    wgManageWindow = new BrowserWindow({
        width:  800,
        height: 600,
        title:  tr('WireGuard Config Manager'),
        icon:   path.join(__dirname, '../../app/assets/icon.ico'),
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
        },
        resizable: true,
        minimizable: true,
        maximizable: true,
    });
    wgManageWindow.loadURL('https://clientcp.vpnuk.info/vpnuk/clients/wireguard_v2.php');
    wgManageWindow.setMenuBarVisibility(false);
    wgManageWindow.on('closed', () => { wgManageWindow = null; });
});

ipcMain.on('open-external', (_, url) => {
    if (typeof url === 'string' && url.startsWith('https://')) {
        shell.openExternal(url);
    }
});

ipcMain.on('open-live-help', () => {
    if (liveHelpWindow && !liveHelpWindow.isDestroyed()) {
        liveHelpWindow.focus();
        return;
    }
    liveHelpWindow = new BrowserWindow({
        width:  420,
        height: 600,
        title:  tr('VPNUK Live Help'),
        icon:   path.join(__dirname, '../../app/assets/icon.ico'),
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
        },
        resizable: true,
        minimizable: true,
        maximizable: false,
    });
    liveHelpWindow.loadURL(TAWK_URL);
    liveHelpWindow.setMenuBarVisibility(false);
    liveHelpWindow.on('closed', () => { liveHelpWindow = null; });
});

// ─── Tray — profile list sync ──────────────────────────────────────────────────
// The renderer sends this whenever profiles or the active profile change so the
// tray context menu and Windows Jump List stay in sync.
ipcMain.on('tray-state-update', (_, { profiles, activeProfileId }) => {
    const { tray } = require('./main');
    tray?.setProfiles(profiles, activeProfileId);
});
