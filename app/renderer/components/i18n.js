import { observable, runInAction } from 'mobx';
import ElectronStore from 'electron-store';
import { ipcRenderer } from 'electron';

const { LANGUAGES, isSupported, detectLanguage, translate } = require('@modules/i18n.js');

const store = new ElectronStore();
const saved = store.get('language');
// language stays null until the customer has chosen (or needs no asking).
const state = observable({ language: isSupported(saved) ? saved : null });

const apply = code => {
    document.documentElement.lang = code;
    // Arabic reads right to left within each block; the layout is unchanged.
    document.body.classList.toggle('lang-rtl', code === 'ar');
};

export const currentLanguage = () => state.language || 'en';
export const deviceLanguage = () => detectLanguage(navigator.language);
export const needsLanguageChoice = () => !state.language && deviceLanguage() !== 'en';

export const setLanguage = code => {
    if (!isSupported(code)) return;
    store.set('language', code);
    apply(code);
    runInAction(() => { state.language = code; });
    ipcRenderer.send('language-changed');
};

// Components calling t() must be MobX observers so they update immediately.
export const t = (text, ...args) => translate(text, currentLanguage(), args);
// Text in a specific language, for the first-run question.
export const tIn = (language, text, ...args) => translate(text, language, args);

apply(currentLanguage());

export { LANGUAGES };
