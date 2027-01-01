'use strict';
const ElectronStore = require('electron-store');
const { translate } = require('../../modules/i18n');

const store = new ElectronStore();

// Read on each use so native dialogs follow the customer's latest choice.
const tr = text => translate(text, store.get('language'));

module.exports = { tr };
