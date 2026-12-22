'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { settingsPath } = require('./constants');

const validLabel = label =>
    typeof label === 'string' && /^(win-[a-f0-9]{16}|awg-[a-f0-9]{24})$/.test(label);

const validTunnel = tunnel =>
    typeof tunnel === 'string' && /^vpnuk-awg-[a-f0-9]{22}$/.test(tunnel);

function journalPath() {
    return path.join(settingsPath.awgRecoveryFolder, 'recovery.json');
}

function readJournal() {
    const file = journalPath();
    if (!fs.existsSync(file)) return { label: null, tunnels: [], pendingRevocations: [] };
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ((data.label !== null && !validLabel(data.label))
        || !Array.isArray(data.tunnels)
        || data.tunnels.some(tunnel => !validTunnel(tunnel))) {
        throw new Error('The saved AmneziaWG recovery record is invalid.');
    }
    const pending = Array.isArray(data.pendingRevocations)
        ? data.pendingRevocations.filter(item =>
            item && typeof item === 'object'
            && validLabel(item.label)
            && typeof item.server === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(item.server))
        : [];
    return { label: data.label, tunnels: [...new Set(data.tunnels)], pendingRevocations: pending };
}

function writeJournal(data) {
    fs.mkdirSync(settingsPath.awgRecoveryFolder, { recursive: true });
    const file = journalPath();
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({
        label: data.label,
        tunnels: [...new Set(data.tunnels || [])],
        pendingRevocations: Array.isArray(data.pendingRevocations) ? data.pendingRevocations : [],
    }), { mode: 0o600 });
    fs.renameSync(temporary, file);
}

// Registrations that still have to be removed from a server. Each entry names the
// profile that made it, so only that account's credentials are used to remove it.
// Returns true when the entry is new.
function rememberPendingRevocation(server, label, profile) {
    if (!validLabel(label) || typeof server !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(server)) {
        throw new Error('Invalid AmneziaWG pending revocation reference.');
    }
    const data = readJournal();
    if (data.pendingRevocations.some(item =>
        item.server === server && item.label === label && item.profile === profile)) return false;
    data.pendingRevocations.push({ server, label, profile });
    writeJournal(data);
    return true;
}

function pendingRevocations() {
    return readJournal().pendingRevocations;
}

function clearPendingRevocation(server, label, profile) {
    const data = readJournal();
    data.pendingRevocations = data.pendingRevocations.filter(
        item => !(item.server === server && item.label === label && item.profile === profile)
    );
    writeJournal(data);
}

function deviceLabel() {
    const data = readJournal();
    if (!data.label) {
        data.label = `win-${crypto.randomBytes(8).toString('hex')}`;
        writeJournal(data);
    }
    return data.label;
}

function tunnelNameForProfile(profileId) {
    if (typeof profileId !== 'string' || !/^[a-f0-9-]{36}$/i.test(profileId)) {
        throw new Error('Invalid AmneziaWG profile identity.');
    }
    // AmneziaWG rejects tunnel names longer than 32 characters.
    return `vpnuk-awg-${profileId.replace(/-/g, '').toLowerCase().slice(0, 22)}`;
}

function rememberTunnel(tunnel) {
    if (!validTunnel(tunnel)) throw new Error('Invalid AmneziaWG tunnel identity.');
    const data = readJournal();
    if (!data.tunnels.includes(tunnel)) data.tunnels.push(tunnel);
    if (!data.label) data.label = `win-${crypto.randomBytes(8).toString('hex')}`;
    writeJournal(data);
    return data.label;
}

function tunnels() {
    return readJournal().tunnels;
}

function forgetTunnel(tunnel) {
    if (!validTunnel(tunnel)) throw new Error('Invalid AmneziaWG tunnel identity.');
    const data = readJournal();
    data.tunnels = data.tunnels.filter(saved => saved !== tunnel);
    writeJournal(data);
}

module.exports = {
    deviceLabel,
    tunnelNameForProfile,
    rememberTunnel,
    tunnels,
    forgetTunnel,
    rememberPendingRevocation,
    pendingRevocations,
    clearPendingRevocation,
    validLabel,
    validTunnel,
};
