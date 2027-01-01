import React from 'react';
import { observer } from 'mobx-react-lite';
import { Drawer } from 'antd';
import '@components/index.css';
import ShieldImage from '@assets/icon.png';
import { Menu } from '@components';
import { t } from './i18n';

const Sidebar = observer(({ visible, setVisible }) =>
    <Drawer
        title={<SettingsTitle />}
        placement="left"
        onClose={() => setVisible(false)}
        visible={visible}
        width="100%"
        closable
        headerStyle={{ background: '#0d1422', borderBottom: '1px solid #1e2d4a', padding: '12px 16px' }}
        drawerStyle={{ background: '#0d1422' }}
        bodyStyle={{ padding: '14px 16px', overflowX: 'hidden' }}>

        <Menu />
    </Drawer>
);

const SettingsTitle = observer(() => (
    <div className="settings-button-modal">
        <img alt="vpnuk-logo" src={`${ShieldImage}`} style={{ width: 32, height: 32, filter: 'none' }} />
        <div>
            <p>{t('VPNUK Settings')}</p>
        </div>
    </div>
));

export default Sidebar;
