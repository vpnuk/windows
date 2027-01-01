/**
 * WireGuardDetails — Read-only status panel shown in the WireGuard tab.
 *
 * Config is generated and kept up-to-date automatically in ConnectionButton
 * via wgApi.js — there are no manual buttons here.
 */

import React             from 'react';
import { observer }      from 'mobx-react-lite';
import '@components/index.css';
import { useStore, ConnectionStore } from '@domain';
import { settingsPath }  from '@modules/constants.js';
import { t } from './i18n';

const fs        = require('fs');
const path      = require('path');
const { ipcRenderer } = require('electron');
const { getConfEndpointIp } = require('./wgApi');


const WireGuardDetails = observer(() => {
    const profile    = useStore().profiles.currentProfile;
    void profile.wgConfigFetched;   // track observable so panel re-renders after connect
    void ConnectionStore.state;    // main creates/removes configs after renderer preflight

    const serverType    = profile.serverType || 'shared';
    const serverHost    = profile.server?.host || '';
    const confPath      = settingsPath.wgConf(serverType, null, profile.id);
    const confName      = path.basename(confPath);
    const confExists    = (() => { try { return fs.existsSync(confPath); } catch { return false; } })();
    const endpointIp    = confExists ? getConfEndpointIp(confPath) : null;
    const serverMismatch = confExists && endpointIp && serverHost && endpointIp !== serverHost;

    return (
        <div style={{ paddingTop: 8 }}>

            <div className="app-notification app-notification--info">
                <span className="app-notification-icon">🔒</span>
                <div className="app-notification-body">
                    <h4>{t('WireGuard — Auto-Connect')}</h4>
                    <p>{t('Your config is generated automatically when you click Connect. Each connection releases the previous device config and requests a new one. Disconnect removes the local config and releases the server-side config when reachable.')}</p>

                    {confExists && !serverMismatch && (
                        <p style={{ fontSize: 11, opacity: 0.7, margin: '4px 0 0' }}>
                            {t('Active config:')} <strong>{confName}</strong>
                            {endpointIp ? ` · Endpoint ${endpointIp}` : ''}
                        </p>
                    )}

                    {serverMismatch && (
                        <p style={{ fontSize: 11, color: '#e67e22', margin: '4px 0 0' }}>
                            ⚠ {t('Config is for a different server ({0}) — will refresh on next Connect.', endpointIp)}
                        </p>
                    )}

                    {!confExists && (
                        <p style={{ fontSize: 11, opacity: 0.6, margin: '4px 0 0' }}>
                            {t('No config saved yet — will be generated on Connect.')}
                        </p>
                    )}
                </div>
            </div>

            <div style={{ textAlign: 'center', marginTop: 14 }}>
                <button
                    onClick={() => ipcRenderer.send('open-wg-manage')}
                    style={{
                        background: 'none',
                        border: 'none',
                        color: 'var(--text-muted)',
                        fontSize: 11,
                        cursor: 'pointer',
                        textDecoration: 'underline',
                        padding: 0,
                    }}
                >
                    {t('View / manage all WireGuard configs')}
                </button>
            </div>
        </div>
    );
});

export default WireGuardDetails;
