import React, { useEffect, useRef, useState } from 'react';
import Modal from 'react-modal';
import { modalStyle } from '@styles';
import { observer } from 'mobx-react-lite';
import { t } from './i18n';

const { verifyTwoFactor, resendTwoFactor } = require('./vpnukUserApi');

const METHODS = {
    totp: {
        text: 'Enter the current verification code from your authenticator app.',
        link: 'Use authenticator app',
        numeric: true,
    },
    email: {
        text: 'Enter the verification code sent to your email address.',
        link: 'Use email verification',
        numeric: true,
    },
    backup_code: {
        text: 'Enter one of your unused backup recovery codes.',
        link: 'Use a backup code',
        numeric: false,
    },
};

const linkStyle = {
    background: 'transparent', border: 'none', color: '#4a90d9', cursor: 'pointer',
    fontSize: 12, padding: 2,
};

// The challenge lives only in this component's memory and is discarded on close.
const TwoFactorDialog = observer(({ initialChallenge, onVerified, onCancel, onRestart }) => {
    const [challenge, setChallenge] = useState(initialChallenge);
    const [method,    setMethod]    = useState(initialChallenge.method);
    const [code,      setCode]      = useState('');
    const [busy,      setBusy]      = useState(false);
    const [error,     setError]     = useState('');
    const [notice,    setNotice]    = useState('');
    // Server-requested waits (retry_after), as the time each action re-opens.
    const [waits,     setWaits]     = useState({ verify: 0, resend: 0 });
    const [, setTick] = useState(0);
    const open  = useRef(true);
    const input = useRef(null);

    useEffect(() => {
        open.current = true;
        return () => { open.current = false; };
    }, []);

    useEffect(() => {
        const timer = setTimeout(() => {
            if (open.current && !busy) {
                onRestart('Your verification request expired. Please sign in again. (E1006)');
            }
        }, Math.max(0, challenge.expiresAt - Date.now()));
        return () => clearTimeout(timer);
    }, [challenge, busy, onRestart]);

    useEffect(() => { if (!busy) input.current?.focus(); }, [busy, method]);

    const cancel = () => { open.current = false; onCancel(); };

    useEffect(() => {
        const next = Math.max(waits.verify, waits.resend) - Date.now();
        if (next <= 0) return undefined;
        const timer = setTimeout(() => setTick(tick => tick + 1), Math.min(next, 1000));
        return () => clearTimeout(timer);
    });

    const secondsLeft = action => Math.max(0, Math.ceil((waits[action] - Date.now()) / 1000));

    const run = async (action, work) => {
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await work();
        } catch (err) {
            if (!open.current) return;
            if (err.restart) return onRestart(err.message);
            if (err.challenge) setChallenge(err.challenge);
            if (err.retryAfter) {
                setWaits(current => ({ ...current, [action]: Date.now() + err.retryAfter * 1000 }));
            }
            setError(err.message);
        }
        if (open.current) setBusy(false);
    };

    const submit = event => {
        event.preventDefault();
        const value = METHODS[method].numeric ? code.replace(/\s/g, '') : code.trim();
        if (busy || !value || secondsLeft('verify')) return;
        setCode('');
        run('verify', async () => {
            const { token } = await verifyTwoFactor(challenge, method, value);
            if (open.current) await onVerified(token);
        });
    };

    // Used both when the customer switches to email and by Resend Code.
    const sendEmailCode = sent => run('resend', async () => {
        const next = await resendTwoFactor(challenge);
        if (!open.current) return;
        setChallenge(next);
        setCode('');
        setNotice(sent);
    });

    const chooseMethod = other => {
        setMethod(other);
        setCode('');
        setError('');
        setNotice('');
        if (other !== 'email') return;
        const left = secondsLeft('resend');
        if (left) setError(`Please wait ${left} seconds before requesting another code.`);
        else sendEmailCode('A verification code has been sent. Please check your email.');
    };

    return (
        <Modal
            isOpen
            ariaHideApp={false}
            contentLabel={t('Two-Factor Authentication')}
            onRequestClose={cancel}
            shouldCloseOnOverlayClick={false}
            shouldFocusAfterRender={false}
            style={{
                overlay: { ...modalStyle.overlay, zIndex: 2000 },
                content: {
                    ...modalStyle.content,
                    top: '50%', left: '50%', right: 'auto', bottom: 'auto',
                    transform: 'translate(-50%, -50%)',
                    padding: '22px 24px', width: 340, maxWidth: '90vw',
                },
            }}
        >
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 8, color: '#d6e4f7' }}>
                <div style={{ fontSize: 16, fontWeight: 700 }}>{t('Two-Factor Authentication')}</div>
                <div style={{ fontSize: 12, color: '#6b8cad' }}>
                    {t('Your VPNUK account is protected by two-factor authentication.')}
                </div>
                <label htmlFor="two-factor-code" style={{ fontSize: 12, margin: 0 }}>{t(METHODS[method].text)}</label>
                <input
                    id="two-factor-code"
                    ref={input}
                    autoFocus
                    className="form-input"
                    type="text"
                    inputMode={METHODS[method].numeric ? 'numeric' : 'text'}
                    autoComplete="one-time-code"
                    spellCheck={false}
                    placeholder={t('Verification code')}
                    value={code}
                    onChange={e => { setCode(e.target.value); setError(''); }}
                    disabled={busy}
                />
                {error && <div role="alert" style={{ fontSize: 12, color: '#e74c3c' }}>{t(error)}</div>}
                {notice && <div role="status" style={{ fontSize: 12, color: '#1ACEB8' }}>{t(notice)}</div>}
                <button type="submit" className="form-button" disabled={busy || !code.trim() || secondsLeft('verify') > 0}
                    style={{ height: 34, fontSize: 13 }}>
                    {busy ? t('Please wait…')
                        : secondsLeft('verify') ? t('Wait {0}s', secondsLeft('verify')) : t('Verify and Sign In')}
                </button>
                {method === 'email' && (
                    <button type="button" style={linkStyle} disabled={busy || secondsLeft('resend') > 0} onClick={() => sendEmailCode('A new verification code has been sent. Please check your email.')}>
                        {secondsLeft('resend') ? t('Resend Code ({0}s)', secondsLeft('resend')) : t('Resend Code')}
                    </button>
                )}
                {challenge.methods.filter(other => other !== method).map(other => (
                    <button key={other} type="button" style={linkStyle} disabled={busy}
                        onClick={() => chooseMethod(other)}>
                        {t(METHODS[other].link)}
                    </button>
                ))}
                <button type="button" style={{ ...linkStyle, color: '#6b8cad' }} onClick={cancel}>{t('Cancel')}</button>
            </form>
        </Modal>
    );
});

export default TwoFactorDialog;
