import React, { useEffect, useRef, useState } from 'react';
import { action, toJS } from 'mobx';
import { observer } from 'mobx-react-lite';
import { Switch } from 'antd';
import { connectionStates } from '@modules/constants.js';
import {
    SHIELD_MODULES,
    SHIELD_STATUS,
    applyEnableAll,
    buildDisconnectedShieldState,
    computeShieldMask,
    defaultShieldSettings,
    evaluateShieldSupport,
    getEnableAllState,
    hasCustomDns,
    normalizeShieldSettings,
} from '@modules/shield.js';
import { ConnectionStore, useStore } from '@domain';
import { useConnectAction } from './connection/useConnectAction';
import { t } from './i18n';

const { ipcRenderer } = require('electron');

const STATUS_COLORS = {
    [SHIELD_STATUS.active]: '#2ecc71',
    [SHIELD_STATUS.degraded]: '#f39c12',
    [SHIELD_STATUS.applying]: '#4a90d9',
    [SHIELD_STATUS.ready]: '#90b8f8',
    [SHIELD_STATUS.disabled]: '#888',
    [SHIELD_STATUS.unavailable]: '#999',
    [SHIELD_STATUS.verificationFailed]: '#e74c3c',
    [SHIELD_STATUS.customDnsActive]: '#f39c12',
};

const ShieldPanel = observer(() => {
    const store = useStore();
    const profile = store.profiles.currentProfile;
    const isConnected = ConnectionStore.state === connectionStates.connected;
    const isConnecting = ConnectionStore.state === connectionStates.connecting;
    const { startConnect } = useConnectAction(profile);

    const shield = normalizeShieldSettings(profile.shield);
    const mask = computeShieldMask(shield);
    const enableAll = getEnableAllState(shield);
    const support = evaluateShieldSupport(profile.vpnType, profile.server);
    const customDnsOn = hasCustomDns(profile);

    const [verifiedState, setVerifiedState] = useState(() => buildDisconnectedShieldState(toJS(profile)));
    const reconnectTimerRef = useRef(null);
    const pendingReconnectRef = useRef(false);

    useEffect(() => {
        let active = true;
        const sync = () => {
            const snapshot = toJS(profile);
            ipcRenderer.invoke('shield-get-status', snapshot)
                .then(state => { if (active && state) setVerifiedState(state); })
                .catch(() => { if (active) setVerifiedState(buildDisconnectedShieldState(snapshot)); });
        };
        sync();
        const onStatus = (_, state) => {
            if (active && state) setVerifiedState(state);
        };
        ipcRenderer.on('shield-status', onStatus);
        return () => {
            active = false;
            ipcRenderer.removeListener('shield-status', onStatus);
        };
    }, [profile.id, profile.vpnType, profile.server?.host, mask, customDnsOn, isConnected]);

    useEffect(() => {
        if (ConnectionStore.state === connectionStates.disconnected && pendingReconnectRef.current) {
            pendingReconnectRef.current = false;
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current);
                reconnectTimerRef.current = null;
            }
        }
    }, [ConnectionStore.state]);

    useEffect(() => () => {
        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    }, []);

    const scheduleControlledReconnect = ({ allowCustomDns = false } = {}) => {
        if (!isConnected || isConnecting || !support.available) return;
        if (!allowCustomDns && hasCustomDns(profile)) return;
        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
        pendingReconnectRef.current = true;
        reconnectTimerRef.current = setTimeout(() => {
            reconnectTimerRef.current = null;
            if (ConnectionStore.state !== connectionStates.connected) {
                pendingReconnectRef.current = false;
                return;
            }
            const onDisconnected = (_, nextState) => {
                if (nextState !== connectionStates.disconnected) return;
                ipcRenderer.removeListener('connection-changed', onDisconnected);
                if (!pendingReconnectRef.current) return;
                pendingReconnectRef.current = false;
                startConnect();
            };
            ipcRenderer.on('connection-changed', onDisconnected);
            ipcRenderer.send('connection-stop');
        }, 600);
    };

    const ensureShieldObject = action(() => {
        if (!profile.shield || typeof profile.shield !== 'object') {
            profile.shield = defaultShieldSettings();
        }
    });

    const handleToggleModule = action((key, checked) => {
        ensureShieldObject();
        profile.shield[key] = Boolean(checked);
        store.triggerPersist();
        scheduleControlledReconnect();
    });

    const handleToggleAll = action(checked => {
        ensureShieldObject();
        const updated = applyEnableAll(profile.shield, checked);
        profile.shield.ads = updated.ads;
        profile.shield.trackers = updated.trackers;
        profile.shield.malware = updated.malware;
        profile.shield.phishing = updated.phishing;
        store.triggerPersist();
        scheduleControlledReconnect();
    });

    const handleSwitchToShield = action(() => {
        ensureShieldObject();
        if (hasCustomDns(profile)) {
            profile.shield.savedCustomDns = toJS(profile.details.dns);
            profile.details.dns = { label: 'DNS: Default' };
            store.triggerPersist();
            scheduleControlledReconnect();
        }
    });

    const handleRestoreCustomDns = action(() => {
        ensureShieldObject();
        if (profile.shield.savedCustomDns) {
            profile.details.dns = toJS(profile.shield.savedCustomDns);
            profile.shield.savedCustomDns = null;
            store.triggerPersist();
            scheduleControlledReconnect({ allowCustomDns: true });
        }
    });

    const displayState = isConnected
        ? verifiedState
        : buildDisconnectedShieldState(toJS(profile));
    const statusColor = STATUS_COLORS[displayState.status] || '#90b8f8';
    const selectedLabel = enableAll.allEnabled
        ? t('All 4 selected')
        : enableAll.noneEnabled
            ? t('{0} of 4 selected', 0)
            : t('{0} of 4 selected', enableAll.selectedCount);

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 10 }}>
            {/* Status summary: selected vs verified shown separately */}
            <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '8px 10px',
                borderRadius: 6,
                background: 'rgba(255,255,255,0.04)',
                border: '1px solid rgba(255,255,255,0.1)',
            }}>
                <div>
                    <div style={{ fontSize: 12, fontWeight: 600 }}>{t('VPNUK Shield')}</div>
                    <div style={{ fontSize: 11, opacity: 0.75 }}>{t('Selected: {0}', selectedLabel)}</div>
                </div>
                <div style={{ textAlign: 'right' }}>
                    <span
                        role="status"
                        style={{
                            display: 'inline-block',
                            padding: '2px 8px',
                            borderRadius: 10,
                            fontSize: 11,
                            fontWeight: 600,
                            color: '#fff',
                            background: statusColor,
                        }}
                    >
                        {t(displayState.status)}
                    </span>
                </div>
            </div>

            {displayState.reason && (
                <div style={{
                    fontSize: 11,
                    padding: '6px 8px',
                    borderRadius: 4,
                    background: 'rgba(243, 156, 18, 0.12)',
                    border: '1px solid rgba(243, 156, 18, 0.35)',
                    color: '#f5cba7',
                }}>
                    {t(displayState.reason)}
                </div>
            )}

            {/* Custom DNS conflict handling */}
            {customDnsOn && (
                <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '7px 9px',
                    borderRadius: 4,
                    background: 'rgba(243, 156, 18, 0.14)',
                    border: '1px solid rgba(243, 156, 18, 0.4)',
                    fontSize: 11,
                }}>
                    <span>{t('Custom DNS is active and overrides VPNUK Shield.')}</span>
                    <button
                        type="button"
                        className="form-button-sm"
                        onClick={handleSwitchToShield}
                    >
                        {t('Switch to VPNUK Shield')}
                    </button>
                </div>
            )}

            {!customDnsOn && shield.savedCustomDns && (
                <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 9px',
                    borderRadius: 4,
                    background: 'rgba(74, 144, 217, 0.12)',
                    border: '1px solid rgba(74, 144, 217, 0.35)',
                    fontSize: 11,
                }}>
                    <span>{t('Previous Custom DNS saved ({0}).', shield.savedCustomDns.label || t('Custom'))}</span>
                    <button
                        type="button"
                        className="form-button-sm"
                        onClick={handleRestoreCustomDns}
                    >
                        {t('Restore Custom DNS')}
                    </button>
                </div>
            )}

            {/* Derived Enable All master switch */}
            <div className="auto-connect-row">
                <div>
                    <label htmlFor="shield-enable-all">{t('Enable All Protection')}</label>
                    <br />
                    <small>{selectedLabel}</small>
                </div>
                <Switch
                    id="shield-enable-all"
                    checked={enableAll.allEnabled}
                    onChange={handleToggleAll}
                    style={{ background: enableAll.allEnabled ? '#237be7' : undefined }}
                />
            </div>

            {/* Four independent Shield switches */}
            {SHIELD_MODULES.map(mod => {
                const enabled = Boolean(shield[mod.key]);
                const modState = displayState.modules?.[mod.key]?.status || (enabled ? SHIELD_STATUS.ready : SHIELD_STATUS.disabled);
                return (
                    <div className="auto-connect-row" key={mod.key}>
                        <div style={{ paddingRight: 8 }}>
                            <label htmlFor={`shield-${mod.key}`}>{t(mod.label)}</label>
                            <span style={{
                                marginLeft: 8,
                                fontSize: 10,
                                opacity: 0.85,
                                color: STATUS_COLORS[modState] || '#90b8f8',
                            }}>
                                {t(modState)}
                            </span>
                            <br />
                            <small>{t(mod.description)}</small>
                        </div>
                        <Switch
                            id={`shield-${mod.key}`}
                            checked={enabled}
                            onChange={checked => handleToggleModule(mod.key, checked)}
                            style={{ background: enabled ? '#237be7' : undefined }}
                        />
                    </div>
                );
            })}

            {isConnected && mask > 0 && support.available && !customDnsOn && (
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button
                        type="button"
                        className="form-button-sm"
                        onClick={() => ipcRenderer.send('shield-verify-now', toJS(profile))}
                    >
                        {t('Re-verify Shield')}
                    </button>
                </div>
            )}
        </div>
    );
});

export default ShieldPanel;
