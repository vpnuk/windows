const { OpenVpn, getOvpnAdapterNames, installOvpnUpdate } = require('./OpenVpn');
const WindowsVpn = require('./WindowsVpn');
const { WireGuard, checkWireGuardInstalled, installWireGuard } = require('./WireGuard');
const { AmneziaWG } = require('./AmneziaWG');
const { checkAmneziaWGInstalled } = require('../utils/awg-engine');
const { installAmneziaWG } = require('../utils/awg-install');
const { cleanupOwnedTunnels: cleanupOwnedAmneziaWGTunnels } = require('../utils/awg-tunnels');
const { VpnType } = require('../../modules/constants');

function createVpn(profile, hooks, wVpnOptions) {
    let result;
    switch (profile.vpnType) {
        case VpnType.OpenVPN.label:
            result = new OpenVpn(profile, hooks);
            break;
        case VpnType.IKEv2.label:
            result = new WindowsVpn(profile, hooks, wVpnOptions);
            break;
        case VpnType.WireGuard.label:
            result = new WireGuard(profile, hooks);
            break;
        case VpnType.AmneziaWG.label:
            result = new AmneziaWG(profile, hooks);
            break;
        default:
            throw new TypeError(`Unknown VPN type: ${profile.vpnType}`);
    }
    return result;
}

module.exports = {
    createVpn,
    getOvpnAdapterNames,
    installOvpnUpdate,
    checkWireGuardInstalled,
    installWireGuard,
    checkAmneziaWGInstalled,
    installAmneziaWG,
    cleanupOwnedAmneziaWGTunnels,
};
