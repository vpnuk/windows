const cp = require('child_process');
const fs = require('fs');
const { settingsPath, connectionStates } = require('../../modules/constants');
const { spawnChild } = require('../utils/async');
const { escapeSpaces } = require('../utils/cmd');
const VpnBase = require('./VpnBase');
const { windowsArch, executableArch } = require('../../modules/windows-arch');
const { patchExecutable } = require('../../modules/ovpn-obfuscation');
const { resolveEffectiveDns } = require('../../modules/shield');

const isDev = process.env.ELECTRON_ENV === 'Dev';

const getOpenVpnExePathSync = (obfuscate = false) => {
    if (process.env.OVPN_EXT_PATH && isDev) {
        return escapeSpaces(process.env.OVPN_EXT_PATH);
    }

    if (obfuscate) {
        // Never silently fall back to stock OpenVPN without scramble support.
        return escapeSpaces(patchExecutable(settingsPath.ovpnBinFolder));
    }

    let exeKey = '' + cp
        .spawnSync('cmd', ['/c\ reg\ query\ HKLM\\SOFTWARE\\OpenVPN\\\ /v\ exe_path'],
            { shell: true })
        .stdout;
    let exePath = exeKey.substring(exeKey.indexOf('REG_SZ') + 6).trim();

    if (fs.existsSync(exePath)) {
        if (windowsArch() === 'arm64' && executableArch(exePath) !== 'arm64') {
            throw new Error('Install the native ARM64 OpenVPN package from Settings. An emulated x86/x64 installation cannot supply native ARM drivers.');
        }
        return escapeSpaces(exePath);
    }

    throw new Error('No OpenVPN found.');
};

const killWindowsProcessSync = pid => {
    let code = cp.spawnSync('taskkill', [`/PID\ ${pid}\ /T\ /F`], { shell: true })
        .status;
    isDev && console.log(`kill process PID=${pid} result=${code}`);
    return code;
};

const getOvpnAdapterNames = async () =>
    (await spawnChild(getOpenVpnExePathSync(),
        ['--show-adapters'], { shell: true }))
        .split('\r\n')
        .filter(_ => _)
        .slice(1)
        .map(line => line.substring(1, line.indexOf('\'', 1)));

const installOvpnUpdate = file =>
    cp.spawnSync('msiexec.exe', ['/i', file,
        ...(windowsArch() === 'arm64' ? [] : ['ADDLOCAL=OpenVPN,OpenVPN.Service,Drivers,Drivers.TAPWindows6']),
        'SELECT_ASSOCIATIONS=0', '/passive', '/norestart'], { shell: false })
        .status;

class OpenVpn extends VpnBase {
    #obfuscate; #port; #protocol; #connectionStatus;
    #connection;
    #profile;
    // Set to true before killing the process so the close handler knows this
    // was intentional and passes the correct flag to disconnectedHook.
    #intentionalDisconnect = false;

    constructor(profile, hooks) {
        super(profile, hooks);
        this.#profile = profile;
        this.#obfuscate = profile.details.protocol.toLowerCase() === 'obfuscation';
        this.#port = profile.details.port;
        this.#protocol = profile.details.protocol.toLowerCase() === 'tcp' ? 'tcp' : 'udp';
        this.#connectionStatus = connectionStates.disconnected;
    }

    connect() {
        this.#connection = null;
        this.#intentionalDisconnect = false;
        try {
            this.#connection = this.#runOpenVpn(
                code => { // on close
                    this._logStream.end();
                    isDev && console.log(`ovpn exited with code ${code}`);
                    this.#connectionStatus = connectionStates.disconnected;
                    // Pass whether this was a user-initiated disconnect or an unexpected drop.
                    // intentional = false means the kill switch stays active.
                    this._disconnectedHook?.(this.#intentionalDisconnect);
                    this.#intentionalDisconnect = false;
                },
                data => { // on data
                    isDev && console.log(`ovpn-out:\n${data}`);
                    if (data.includes('End ipconfig commands for register-dns')) {
                        // connection succeeded
                        this.#connectionStatus = connectionStates.connected;
                        this._connectedHook?.();
                    }
                }
            );
            isDev && console.log('ovpn connecting:', this.#connection.pid, this.#connection.exitCode);
            this.#connectionStatus = connectionStates.connecting;
            this._connectingHook?.();
        }
        catch (error) {
            this.#connection = null;
            this.#connectionStatus = connectionStates.disconnected;
            this._disconnectedHook?.(true);
            this._errorHook?.(error);
            throw error;
        }
    }

    disconnect() {
        // Mark as intentional BEFORE killing the process so the close handler
        // sees the flag synchronously when the process exits.
        this.#intentionalDisconnect = true;
        this.#connection?.pid && killWindowsProcessSync(this.#connection.pid);
    }

    getConnectionStatus() {
        return this.#connectionStatus;
    }

    #runOpenVpn = (
        onCloseHandler = _ => { },
        onDataHandler = _ => { },
        onErrorHandler = errData => {
            isDev && console.log(`ovpn-error: ${errData}`);
        }
    ) => {
        fs.writeFileSync(
            settingsPath.profile,
            `${this._credentials.login}\n${this._credentials.password}`);

        const effectiveDns = resolveEffectiveDns(this.#profile, this._dns.value || []);
        const shieldActive = effectiveDns.mode === 'shield';
        const dnsServers = shieldActive
            ? effectiveDns.dns
            : (this._dns.value?.length ? this._dns.value : []);

        let proc = cp.execFile(
            getOpenVpnExePathSync(this.#obfuscate),
            [
                ...(this.#obfuscate ? ['--disable-dco'] : []),
                `--config\ ${this.#obfuscate
                    ? escapeSpaces(settingsPath.ovpnObfucation)
                    : escapeSpaces(settingsPath.ovpn)}`,
                `--remote\ ${this._server.host}\ ${this.#port}`,
                `--proto\ ${this.#protocol}`,
                `--auth-user-pass\ ${escapeSpaces(settingsPath.profile)}`,
                ...(shieldActive ? [
                    '--pull-filter ignore "dhcp-option DNS"',
                    `--route ${effectiveDns.primary} 255.255.255.255 vpn_gateway`,
                    `--route ${effectiveDns.secondary} 255.255.255.255 vpn_gateway`,
                ] : []),
                dnsServers.length ? '--redirect-gateway\ def1' : '',
                dnsServers.length ? Array.from(dnsServers,
                    addr => `--dhcp-option\ DNS\ ${addr}`).join(' ') : '',
                this._mtu?.value && `--mssfix\n ${'' + this._mtu.value}`
            ],
            { shell: true });

        isDev && console.log(proc.spawnargs);

        proc.stdout.pipe(this._logStream);
        proc.stderr.pipe(this._logStream);
        proc.stdout.on('data', onDataHandler);
        proc.stderr.on('data', onErrorHandler);
        proc.on('close', onCloseHandler);

        return proc;
    };
}

module.exports = { OpenVpn, getOvpnAdapterNames, installOvpnUpdate };
