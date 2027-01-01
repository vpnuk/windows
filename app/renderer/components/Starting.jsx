import React from 'react';
import { Layout } from 'antd';
import ShieldImage from '@assets/shield.png';
import '@components/index.css';
import { observer } from 'mobx-react-lite';
import { t } from './i18n';

const Starting = observer(({ message = 'Starting...', type = 'loading' }) => {
    return (
        <div className="App">
            <Layout style={{ height: "100%" }}>
                <div className="wrapper-content">
                    <div className="column"></div>
                    <div className="column">
                        <div className="column-block column-image_world">
                        </div>
                        <div className="column-block column-content_block">
                            <div className="starting-shield">
                                <img alt="vpnuk-shield" src={`${ShieldImage}`} />
                                <span className="starting-text">{t(message)}</span>
                                {type === 'warning' && (
                                    <div className="app-notification app-notification--warning" style={{ maxWidth: 340, width: '100%' }}>
                                        <span className="app-notification-icon">⚠️</span>
                                        <div className="app-notification-body">
                                            <h4>{t('No internet connection')}</h4>
                                            <p>{t('Could not reach the update server. The app will continue with cached settings.')}</p>
                                        </div>
                                    </div>
                                )}
                                {type === 'error' && (
                                    <div className="app-notification app-notification--error" style={{ maxWidth: 340, width: '100%' }}>
                                        <span className="app-notification-icon">🔴</span>
                                        <div className="app-notification-body">
                                            <h4>{t('Connection issue')}</h4>
                                            <p>{t('Unable to load server list. Check your internet connection and try again.')}</p>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                    <div className="column"></div>
                </div>
            </Layout>
        </div>
    );
});

export default Starting;
