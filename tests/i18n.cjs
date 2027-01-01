'use strict';
const assert = require('assert');
const { LANGUAGES, translate, detectLanguage } = require('../app/modules/i18n');
const strings = require('../app/modules/i18n-strings.json');

const placeholders = text => (text.match(/\{\d\}/g) || []).sort().join();
for (const [key, row] of Object.entries(strings)) {
    for (const { code } of LANGUAGES.slice(1)) {
        assert(row[code], `${code} is missing: ${key}`);
        assert.strictEqual(placeholders(row[code]), placeholders(key), `${code} placeholders: ${key}`);
    }
}
console.log('PASS every language has every phrase with matching placeholders');

assert.strictEqual(translate('Connect', 'en'), 'Connect');
assert.strictEqual(translate('uk42.example.net', 'de'), 'uk42.example.net');
assert(translate('Incorrect email or password. (E1001)', 'de').endsWith(' (E1001)'));
assert(translate('Connected to United Kingdom 20 ✓', 'fr').includes('United Kingdom 20'));
assert(translate('Connecting over UDP (obfuscated) port 443…', 'es').includes('443'));
assert.notStrictEqual(translate('Wait {0}s', 'ru', [5]), 'Wait 5s');
assert.strictEqual(detectLanguage('pt-BR'), 'pt');
assert.strictEqual(detectLanguage('sv-SE'), 'en');
console.log('PASS unknown text is unchanged; values and error codes survive translation');
