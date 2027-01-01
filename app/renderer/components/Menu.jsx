import React, { useState, useEffect } from 'react';
import { action }          from 'mobx';
import { observer }        from 'mobx-react-lite';
import { Tabs, Radio }     from 'antd';
import {
    ValueSelector,
    ServerSelector,
    ConnectionButton,
    ConnectionDetails,
    OvpnDetails,
    WireGuardDetails,
    ConfigEditor,
    ShieldPanel,
    UserAccountPanel,
} from '@components';
import '@components/index.css';
import { VpnType }         from '@modules/constants.js';
import { Servers, useStore } from '@domain';
import { isDev }           from '@app';
import IpBypassSettings from './IpBypassSettings';
import ConnectionLog from './ConnectionLog';
import { t } from './i18n';

const { TabPane }       = Tabs;
const { ipcRenderer }   = require('electron');

const TAWK_URL = 'https://tawk.to/chat/56bae5de496019e65d794d8f/default';

const annotateProviderLabels = providers =>
    Object.entries(providers).map(([, provider]) => ({
        value:      provider.label,
        label:      provider.isDisabled ? t('{0} — Coming soon', provider.label) : provider.label,
        isDisabled: provider.isDisabled,
    }));

const Menu = observer(() => {
    const store    = useStore();
    const profiles = store.profiles;
    const profile  = profiles.currentProfile;
    const vpnTypes = annotateProviderLabels(VpnType);

    const [newName, setNewName] = useState('');
    const [logMsg,  setLogMsg]  = useState('');
    const [saveMessage, setSaveMessage] = useState('');
    const [activeTab, setActiveTab] = useState('profile');

    useEffect(() => {
        const handler = (_, msg) => setLogMsg(msg);
        ipcRenderer.on('log-open-error', handler);
        return () => ipcRenderer.removeListener('log-open-error', handler);
    }, []);

    const handleCreate = action(() => {
        const name = newName.trim();
        if (!name) return;
        profiles.createProfile(name);
        setNewName('');
    });

    const handleDelete = action(() => {
        profiles.deleteProfile(profile.id);
    });

    return (
        <div>
            {/* ── Type (left) + Profile (right) ──────────────────────────── */}
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginBottom: 8 }}>
                <div style={{ flex: '0 0 42%' }}>
                    <div className="form-label">{t('Connection Type')}</div>
                    <ValueSelector
                        options={vpnTypes}
                        value={vpnTypes.find(t => t.value === store.settings.vpnType)}
                        onChange={action(opt => store.settings.vpnType = opt.value)}
                    />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="form-label">{t('Profile')}</div>
                    <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                            <ValueSelector
                                options={profiles.getProfiles(store.settings.vpnType)}
                                getOptionLabel={o => o.label}
                                value={profile}
                                onChange={action(v => store.settings.profileId = v.id)}
                            />
                        </div>
                        <button className="icon-btn" onClick={handleDelete} title={t('Delete profile')}>&times;</button>
                    </div>
                </div>
            </div>

            {/* ── Create new profile ─────────────────────────────────────── */}
            <div style={{ display: 'flex', gap: 6, marginBottom: 4 }}>
                <input
                    className="form-input"
                    placeholder={t('New profile name…')}
                    value={newName}
                    onChange={e => setNewName(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && handleCreate()}
                    style={{ flex: 1 }}
                />
                <button className="form-button-sm" onClick={handleCreate}>{t('+ Create')}</button>
                <button className="form-button-sm" onClick={() => {
                    try {
                        store.triggerPersist();
                        setSaveMessage('Profile saved to this PC.');
                    } catch (error) { setSaveMessage(`Save failed: ${error.message}`); }
                }}>{t('Save Profile')}</button>
            </div>
            {saveMessage && <p role="status">{t(saveMessage)}</p>}

            {/* ── Tabs ───────────────────────────────────────────────────── */}
            <Tabs className="menu-tabs" defaultActiveKey="profile" onChange={setActiveTab} tabBarStyle={{ marginBottom: 0 }}>
                <TabPane tab={t('Profile')} key="profile">
                    <ProfileTab logMsg={logMsg} setLogMsg={setLogMsg} />
                </TabPane>

                <TabPane tab={t('Connection')} key="connection">
                    <div style={{ paddingTop: 10 }}>
                        <ConnectionDetails />
                        {store.settings.vpnType === VpnType.OpenVPN.label   && <OvpnDetails />}
                        {store.settings.vpnType === VpnType.WireGuard.label && <WireGuardDetails />}
                        {[VpnType.OpenVPN.label, VpnType.WireGuard.label].includes(store.settings.vpnType) && <IpBypassSettings key={profile.id} />}
                        {store.settings.vpnType === VpnType.AmneziaWG.label && <IpBypassSettings key={profile.id} />}
                    </div>
                </TabPane>

                <TabPane tab={t('Config')} key="config">
                    <ConfigEditor
                        vpnType={store.settings.vpnType}
                        profileId={profile.id}
                        serverType={profile.serverType}
                        serverDns={profile.server?.dns}
                        reloadKey={profile.wgConfigFetched}
                    />
                </TabPane>

                <TabPane tab={t('Shield')} key="shield">
                    <ShieldPanel />
                </TabPane>

                <TabPane tab={t('Log')} key="log">
                    <ConnectionLog profileId={profile.id} active={activeTab === 'log'} />
                    {logMsg && <p role="alert" style={{ color: 'var(--text)' }}>{t(logMsg)}</p>}
                </TabPane>

                <TabPane tab={t('Live Help')} key="livehelp">
                    <div style={{ paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                            <button
                                onClick={() => ipcRenderer.send('open-live-help')}
                                title={t('Open chat in a separate window so you can navigate the app freely')}
                                style={{
                                    fontSize: 11,
                                    padding: '3px 10px',
                                    cursor: 'pointer',
                                    border: '1px solid #555',
                                    borderRadius: 3,
                                    background: 'transparent',
                                    color: '#ccc',
                                    userSelect: 'none',
                                }}
                            >
                                &uarr; {t('Detach Chat')}
                            </button>
                        </div>
                        <webview
                            src={TAWK_URL}
                            style={{
                                width: '100%',
                                height: 'calc(100vh - 300px)',
                                minHeight: 360,
                                border: 'none',
                                borderRadius: 4,
                                background: '#fff',
                                marginBottom: 14,
                            }}
                            allowpopups="true"
                        />
                    </div>
                </TabPane>
            </Tabs>

            {isDev && (
                <button
                    className="form-button form-button--danger"
                    style={{ marginTop: 4 }}
                    onClick={() => console.log('STORE', store)}
                >
                    DEBUG
                </button>
            )}
        </div>
    );
});

// ── Profile tab ───────────────────────────────────────────────────────────────
const ProfileTab = observer(({ logMsg, setLogMsg }) => {
    const store   = useStore();
    const profile = store.profiles.currentProfile;
    const [showPw, setShowPw] = useState(false);

    const isUserAccount = profile.accountType === 'user';

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 14 }}>

            {/* Row 1: credentials (narrow) | server selector (wider) */}
            <div style={{ display: 'flex', gap: 10 }}>
                <div style={{ flex: '0 0 42%', display: 'flex', flexDirection: 'column', gap: 5 }}>

                    {/* ── Account type toggle ─────────────────────────────── */}
                    <div style={{ display: 'flex', gap: 4, marginBottom: 4 }}>
                        <button
                            className={`acct-tab${!isUserAccount ? ' acct-tab--active' : ''}`}
                            onClick={action(() => { profile.accountType = 'vpn'; })}
                        >
                            {t('VPN Account')}
                        </button>
                        <button
                            className={`acct-tab${isUserAccount ? ' acct-tab--active' : ''}`}
                            onClick={action(() => { profile.accountType = 'user'; })}
                        >
                            {t('User Account')}
                        </button>
                    </div>

                    {/* ── VPN Account credentials ─────────────────────────── */}
                    {!isUserAccount && (
                        <>
                            <div className="form-label">{t('Username')}</div>
                            <input
                                className="form-input"
                                placeholder={t('login')}
                                autoComplete="username"
                                value={profile.credentials.login}
                                onChange={action(e => profile.credentials.login = e.target.value.trim())}
                            />
                            <div className="form-label" style={{ marginTop: 14 }}>{t('Password')}</div>
                            <div style={{ position: 'relative' }}>
                                <input
                                    className="form-input"
                                    type={showPw ? 'text' : 'password'}
                                    placeholder={t('password')}
                                    autoComplete="current-password"
                                    value={profile.credentials.password}
                                    onChange={action(e => profile.credentials.password = e.target.value.trim())}
                                    style={{ paddingRight: 30, width: '100%', boxSizing: 'border-box' }}
                                />
                                <span
                                    onClick={() => setShowPw(v => !v)}
                                    title={showPw ? t('Hide password') : t('Show password')}
                                    style={{
                                        position: 'absolute',
                                        right: 7,
                                        top: '50%',
                                        transform: 'translateY(-50%)',
                                        cursor: 'pointer',
                                        userSelect: 'none',
                                        lineHeight: 1,
                                        color: showPw ? '#4a90d9' : '#aaa',
                                        fontSize: 15,
                                    }}
                                >
                                    {showPw ? (
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/>
                                            <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/>
                                            <line x1="1" y1="1" x2="23" y2="23"/>
                                        </svg>
                                    ) : (
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                                            <circle cx="12" cy="12" r="3"/>
                                        </svg>
                                    )}
                                </span>
                            </div>
                        </>
                    )}

                    {/* ── User Account panel ──────────────────────────────── */}
                    {isUserAccount && <UserAccountPanel profile={profile} />}
                </div>

                <div style={{ flex: 1, minWidth: 0 }}>
                    <ServerSelector />
                </div>
            </div>

            {/* Row 2: account type radio buttons — full width */}
            <div>
                <Radio.Group
                    className="server-type-radio"
                    value={profile.serverType}
                    onChange={action(e => {
                        profile.serverType = e.target.value;
                        const cat = Servers.getCatalog(e.target.value);
                        if (cat.length > 0) profile.server = cat[0];
                    })}
                >
                    <Radio.Button value="shared">{t('Shared')}</Radio.Button>
                    <Radio.Button value="dedicated">{t('Dedicated')}</Radio.Button>
                    <Radio.Button value="dedicated11">1:1</Radio.Button>
                </Radio.Group>
            </div>

            {/* Row 3: connect button (full width) + persistent status panel inside */}
            <div style={{ marginTop: 17 }}>
                <ConnectionButton />
            </div>

        </div>
    );
});

export default Menu;
