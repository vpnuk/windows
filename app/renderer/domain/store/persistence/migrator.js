import { VpnType } from '@modules/constants.js';
import { defaultShieldSettings, normalizeShieldSettings } from '@modules/shield.js';
import { createDefaultProfiles } from '../ProfileStore';

function ensureProfileDefaults(profile) {
    if (!profile || typeof profile !== 'object') return profile;
    // Earlier versions saved the User Account password; remove it on load.
    if (profile.userAccount) delete profile.userAccount.password;
    if (!profile.awgPort) profile.awgPort = '3478';
    profile.shield = profile.shield
        ? normalizeShieldSettings(profile.shield)
        : defaultShieldSettings();
    return profile;
}

function migrate(name, data) {
    if (name === 'profiles') {
        let entity = JSON.parse(data);
        const defaults = createDefaultProfiles();
        if (Array.isArray(entity.profiles)) {
            defaults[VpnType.OpenVPN.label] = entity.profiles.map(ensureProfileDefaults);
            return JSON.stringify({ profiles: defaults }, undefined, 0);
        }
        if (entity.profiles && typeof entity.profiles === 'object') {
            for (const key of Object.keys(defaults)) {
                if (!Array.isArray(entity.profiles[key]) || !entity.profiles[key].length) {
                    entity.profiles[key] = defaults[key];
                } else {
                    entity.profiles[key] = entity.profiles[key].map(ensureProfileDefaults);
                }
            }
            return JSON.stringify(entity, undefined, 0);
        }
    }
    return data;
};

export default migrate;
