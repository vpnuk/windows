import React from 'react';
import Modal from 'react-modal';
import { observer } from 'mobx-react-lite';
import { modalStyle } from '@styles';
import { LANGUAGES, t, tIn, currentLanguage, deviceLanguage, needsLanguageChoice, setLanguage } from './i18n';

const nameOf = code => LANGUAGES.find(language => language.code === code).name;

const Options = () => LANGUAGES.map(language =>
    <option key={language.code} value={language.code}>{language.name}</option>);

// First run on a non-English device: ask, in that language, which one to use.
const LanguagePrompt = observer(() => {
    if (!needsLanguageChoice()) return null;
    const device = deviceLanguage();
    return (
        <Modal
            isOpen
            ariaHideApp={false}
            contentLabel={tIn(device, 'Language')}
            shouldCloseOnOverlayClick={false}
            onRequestClose={() => setLanguage('en')}
            style={{
                overlay: { ...modalStyle.overlay, zIndex: 3000 },
                content: {
                    ...modalStyle.content,
                    top: '50%', left: '50%', right: 'auto', bottom: 'auto',
                    transform: 'translate(-50%, -50%)',
                    padding: '22px 24px', width: 340, maxWidth: '90vw',
                },
            }}
        >
            <div dir={device === 'ar' ? 'rtl' : 'ltr'}
                style={{ display: 'flex', flexDirection: 'column', gap: 10, color: '#d6e4f7', textAlign: 'center' }}>
                <div style={{ fontSize: 14 }}>
                    {tIn(device, 'Your device language is {0}. Would you like to use it for VPNUK?', nameOf(device))}
                </div>
                <button type="button" className="form-button" style={{ height: 34, fontSize: 13 }}
                    onClick={() => setLanguage(device)}>
                    {tIn(device, 'Use {0}?', nameOf(device)).replace(/^¿|[?？؟]$/g, '')}
                </button>
                <button type="button" className="form-button-sm" onClick={() => setLanguage('en')}>
                    Keep English
                </button>
                <label htmlFor="language-other" style={{ fontSize: 11, color: '#6b8cad', margin: 0 }}>
                    {tIn(device, 'Or choose another language')}
                </label>
                <select id="language-other" className="language-select" value=""
                    onChange={event => setLanguage(event.target.value)}>
                    <option value="" disabled>…</option>
                    <Options />
                </select>
            </div>
        </Modal>
    );
});

const LanguagePicker = observer(() => (
    <>
        <select
            className="language-select language-select--corner"
            aria-label={t('Language')}
            value={currentLanguage()}
            onChange={event => setLanguage(event.target.value)}
        >
            <Options />
        </select>
        <LanguagePrompt />
    </>
));

export default LanguagePicker;
