'use strict';
// Display-time translation. English text is the key; anything unknown (server
// names, user input, technical errors) is returned unchanged.
const strings = require('./i18n-strings.json');

const LANGUAGES = [
    { code: 'en', name: 'English' },
    { code: 'es', name: 'Español' },
    { code: 'fr', name: 'Français' },
    { code: 'de', name: 'Deutsch' },
    { code: 'it', name: 'Italiano' },
    { code: 'pt', name: 'Português' },
    { code: 'pl', name: 'Polski' },
    { code: 'nl', name: 'Nederlands' },
    { code: 'ru', name: 'Русский' },
    { code: 'zh', name: '简体中文' },
    { code: 'ar', name: 'العربية' },
    { code: 'hi', name: 'हिन्दी' },
    { code: 'ja', name: '日本語' },
    { code: 'tr', name: 'Türkçe' },
];

const isSupported = code => LANGUAGES.some(language => language.code === code);
const detectLanguage = locale => {
    const code = String(locale || '').toLowerCase().split(/[-_]/)[0];
    return isSupported(code) ? code : 'en';
};

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const fill = (template, args) =>
    template.replace(/\{(\d)\}/g, (match, index) => (index < args.length ? String(args[index]) : match));
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Sentences containing values, most specific (longest fixed text) first.
const patterns = Object.keys(strings)
    .filter(key => /\{\d\}/.test(key))
    .sort((a, b) => b.replace(/\{\d\}/g, '').length - a.replace(/\{\d\}/g, '').length)
    .map(key => {
        const order = [];
        const source = key.split(/(\{\d\})/).map(part => {
            const placeholder = part.match(/^\{(\d)\}$/);
            if (!placeholder) return escape(part);
            order.push(Number(placeholder[1]));
            return '([\\s\\S]+?)';
        }).join('');
        return { key, order, regex: new RegExp(`^${source}$`) };
    });

const lookup = (key, language) =>
    (has(strings, key) && strings[key][language]) || null;

const translate = (text, language, args = []) => {
    if (typeof text !== 'string') return text;
    if (!language || language === 'en' || !isSupported(language)) return fill(text, args);
    const exact = lookup(text, language);
    if (exact) return fill(exact, args);
    if (args.length) return fill(text, args);

    // Keep support error codes: "Message. (E1001)".
    const coded = text.match(/^([\s\S]*?)( \(E\d{4}\))$/);
    if (coded) return translate(coded[1], language) + coded[2];
    if (text.includes('\n')) return text.split('\n').map(line => translate(line, language)).join('\n');

    for (const { key, order, regex } of patterns) {
        const match = text.match(regex);
        const template = match && lookup(key, language);
        if (!template) continue;
        const values = [];
        order.forEach((index, position) => { values[index] = match[position + 1]; });
        return fill(template, values);
    }
    return text;
};

module.exports = { LANGUAGES, isSupported, detectLanguage, translate };
