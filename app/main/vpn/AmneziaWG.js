'use strict';

const { connectionStates } = require('../../modules/constants');
const VpnBase = require('./VpnBase');
const { createConfig, cancelProvisioning, releaseRegistrations } = require('../../modules/awg-config');
const {
    installTunnel,
    serviceState,
    waitForFreshHandshake,
    removeTunnel,
} = require('../utils/awg-tunnels');
const { getAmneziaWGPaths } = require('../utils/awg-engine');
const { tunnelNameForProfile } = require('../../modules/awg-recovery');
const { cleanupBypassRoutes } = require('../utils/bypass-routes');

class AmneziaWG extends VpnBase {
    #profile;
    #tunnel;
    #status = connectionStates.disconnected;
    #watcher = null;
    #queue = Promise.resolve();
    #pending = 0;
    #logClosed = false;
    #cancelled = false;

    constructor(profile, hooks) {
        super(profile, hooks);
        this.#profile = profile;
        if (typeof profile.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(profile.id)) {
            throw new Error('Invalid AmneziaWG profile identity.');
        }
        this.#tunnel = tunnelNameForProfile(profile.id);
    }

    #serialize(operation) {
        this.#pending++;
        const next = this.#queue.then(operation);
        this.#queue = next.catch(() => {}).then(() => { this.#pending--; });
        return next;
    }

    #log(message) {
        if (!this.#logClosed) this._logStream.write(message);
    }

    #closeLog() {
        if (!this.#logClosed) this._logStream.end();
        this.#logClosed = true;
    }

    #stopWatcher() {
        if (this.#watcher) clearInterval(this.#watcher);
        this.#watcher = null;
    }

    async #removeSession(intentional) {
        this.#stopWatcher();
        const paths = (() => { try { return getAmneziaWGPaths(); } catch { return null; } })();
        await removeTunnel(paths?.exe || null, this.#tunnel);
        cleanupBypassRoutes();
        this.#status = connectionStates.disconnected;
        this._disconnectedHook?.(intentional);
        if (!intentional && this.#profile.killSwitchEnabled) {
            this.#log('Server config removal deferred while the kill switch blocks internet access.\n');
            this.#closeLog();
            return;
        }
        try {
            const [failure] = await releaseRegistrations(this.#profile);
            if (failure) {
                this.#log(`AmneziaWG server config removal failed: ${failure.message}\n`);
                this._errorHook?.(new Error('Local AmneziaWG config removed. Server-side cleanup could not finish; it will be retried before the next connection.'));
            }
        } finally {
            this.#closeLog();
        }
    }

    // Called before disconnect() queues behind a connect that is still waiting.
    cancel() {
        this.#cancelled = true;
        cancelProvisioning();
    }

    connect() {
        return this.#serialize(async () => {
            this.#logClosed = false;
            this.#cancelled = false;
            let paths;
            try {
                paths = getAmneziaWGPaths();
                this.#status = connectionStates.connecting;
                this._connectingHook?.();
                this.#log(`AmneziaWG 3.1.0 selected; UDP port ${this.#profile.awgPort || '3478'}.\n`);

                // Recover only this profile's VPNUK-owned tunnel; never touch standard WireGuard.
                await removeTunnel(paths.exe, this.#tunnel);
                const config = await createConfig(this.#profile);
                if (this.#cancelled) throw new Error('AmneziaWG connection cancelled.');
                if (config.tunnel !== this.#tunnel) {
                    throw new Error('AmneziaWG returned a mismatched local tunnel identity.');
                }
                const startedAt = Date.now();
                await installTunnel(paths.exe, config.file, this.#tunnel);
                await waitForFreshHandshake(paths.cli, this.#tunnel, config.peerKey, startedAt);

                this.#status = connectionStates.connected;
                this._connectedHook?.();
                this.#watcher = setInterval(() => {
                    try {
                        if (serviceState(this.#tunnel) === 4) return;
                        this.#stopWatcher();
                        this.#serialize(() => this.#removeSession(false))
                            .catch(error => this._errorHook?.(error));
                    } catch (error) {
                        this.#stopWatcher();
                        this._errorHook?.(error);
                    }
                }, 5000);
            } catch (error) {
                this.#log(`AmneziaWG connection failed: ${error.message}\n`);
                try { await this.#removeSession(true); }
                catch (cleanupError) {
                    this.#log(`AmneziaWG cleanup needs attention: ${cleanupError.message}\n`);
                    this._errorHook?.(cleanupError);
                }
                if (this.#cancelled) return; // the user asked to stop; not an error
                this._errorHook?.(error);
                throw error;
            }
        });
    }

    disconnect() {
        return this.#serialize(() => this.#removeSession(true));
    }

    getConnectionStatus() { return this.#status; }
    isBusy() { return this.#pending > 0; }
}

module.exports = { AmneziaWG };
