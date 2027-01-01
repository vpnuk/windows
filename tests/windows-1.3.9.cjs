'use strict';
// No Windows commands or live VPN API requests are made by these tests.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const root = path.resolve(__dirname, '..');
const toolRequire = process.env.WINDOWS_TEST_TOOLS
    ? createRequire(path.resolve(process.env.WINDOWS_TEST_TOOLS, 'package.json'))
    : require;
const babel = toolRequire('@babel/core');
const commonjs = toolRequire('@babel/plugin-transform-modules-commonjs');
const mobx = toolRequire('mobx');
mobx.configure({ enforceActions: 'never' });
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const json = value => JSON.parse(JSON.stringify(value));
const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vpnuk-win-test-'));
const folders = [];
const temp = () => { const dir = fresh(); folders.push(dir); return dir; };

// Screens and menus are tested in English, without the Electron-backed language store.
const { translate } = require('../app/modules/i18n');
const english = (text, ...args) => translate(text, 'en', args);
const i18nStub = { t: english, tr: english };
const languageMocks = { './i18n': i18nStub, '../i18n': i18nStub, './utils/i18n': i18nStub };

function load(relative, overrides = {}, globals = {}) {
    const mocks = { ...languageMocks, ...overrides };
    const filename = path.join(root, relative);
    const realRequire = createRequire(filename);
    const module = { exports: {} };
    const source = babel.transformSync(fs.readFileSync(filename, 'utf8'), {
        filename, babelrc: false, configFile: false,
        plugins: [commonjs, ...(filename.endsWith('.jsx') ? [toolRequire('@babel/plugin-transform-react-jsx')] : [])],
        parserOpts: { plugins: ['classProperties', 'classPrivateProperties', 'classPrivateMethods'] },
    }).code;
    const context = { module, exports: module.exports, require: id => (
        Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : realRequire(id)
    ), Buffer, process, console, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, ...globals };
    vm.runInNewContext(source, context, { filename });
    return module.exports;
}

const arch = require('../app/modules/windows-arch');
const bypass = require('../app/modules/ip-bypass');
test('WireGuard diagnostics include the native adapter failure, exclude other tunnels, redact keys and avoid duplicate reads', async () => {
    const entries = [];
    let callback;
    let reads = 0;
    const native = [
        '2026-10-30 05:00:07: [MGR] Starting UI process for another account',
        '2026-10-30 05:00:07: [TUN] [other] private message',
        '2026-10-30 05:00:30: [TUN] [vpnuk-test] Timed out waiting for device query: The wait operation timed out. (Code 0x00000102)',
        '2026-10-30 05:00:30: [TUN] [vpnuk-test] Unable to create network adapter: Error creating adapter: The device is not ready for use.',
        `2026-10-30 05:00:30: [TUN] [vpnuk-test] PrivateKey = ${'A'.repeat(43)}=`,
    ].join('\r\n');
    const api = load('app/main/utils/wg-diagnostics.js', {
        child_process: { execFile: (file, args, options, cb) => {
            reads++;
            assert.equal(file, 'wireguard.exe');
            assert.deepEqual(json(args), ['/dumplog']);
            assert.equal(options.shell, false);
            assert(options.timeout > 0 && options.maxBuffer > 0);
            callback = cb;
        } },
    });
    const refresh = api.createDiagnostics('wireguard.exe', 'vpnuk-test', line => entries.push(line));
    const first = refresh();
    const concurrent = refresh();
    assert.equal(reads, 1);
    callback(null, native);
    const lines = await first;
    await concurrent;
    assert.equal(lines.length, 3);
    assert(api.startupFailure(lines).includes('Windows network adapter'));
    assert(!entries.join('').includes('another account'));
    assert(!entries.join('').includes('private message'));
    assert(!entries.join('').includes('A'.repeat(43)));
    assert(entries.join('').includes('[redacted]'));
    const repeat = refresh();
    callback(null, native);
    assert.equal((await repeat).length, 0);
    assert.equal(entries.length, 3);
    const failure = refresh();
    callback(Object.assign(new Error('private details must not be logged'), { code: 'ENOENT' }), '');
    await failure;
    assert(entries[3].includes('Diagnostic log unavailable'));
    assert(!entries.join('').includes('private details'));
    const recovered = refresh();
    callback(null, native + '\r\n2026-10-30 05:00:31: [TUN] [vpnuk-test] Shutting down');
    assert.equal((await recovered).length, 1);
});
test('connection log readers are bounded and append writers cannot overwrite native diagnostics', async () => {
    const folder = temp();
    const api = load('app/main/utils/logs.js', { '../../modules/constants': { settingsFolder: folder } });
    const stream = api.getLogFileStream('profile');
    const write = line => new Promise(resolve => stream.write(line, resolve));
    await write('Wrapper start\n');
    api.appendToLog('profile', '[WireGuard native] adapter failure');
    await write('Wrapper end\n');
    await new Promise(resolve => stream.end(resolve));
    const text = api.readLog('profile');
    assert(text.includes('Wrapper start') && text.includes('adapter failure') && text.includes('Wrapper end'));
    assert(text.indexOf('adapter failure') < text.indexOf('Wrapper end'));
    assert.equal(api.readLog('missing'), '');
    assert.throws(() => api.readLog('../another-profile'));
    assert.throws(() => api.readLog(null));
    fs.writeFileSync(path.join(folder, 'logs', 'large.log'), 'x'.repeat(300000) + 'latest error');
    const bounded = api.readLog('large');
    assert(bounded.length < 263000 && bounded.endsWith('latest error'));
});
test('the in-app Log tab loads native errors, refreshes, switches profiles and stops polling when hidden', async () => {
    const { JSDOM } = toolRequire('jsdom');
    const React = toolRequire('react');
    const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
    const oldGlobals = {};
    for (const name of ['window', 'document', 'navigator', 'MessageChannel']) {
        oldGlobals[name] = Object.getOwnPropertyDescriptor(global, name);
        Object.defineProperty(global, name, { configurable: true, value: dom.window[name] });
    }
    const ReactDOM = toolRequire('react-dom');
    const { act, Simulate } = toolRequire('react-dom/test-utils');
    const container = dom.window.document.getElementById('root');
    const calls = [];
    let poll;
    let fail = false;
    const Component = load('app/renderer/components/ConnectionLog.jsx', {
        react: React, electron: { ipcRenderer: {
            invoke: async (channel, id) => {
                calls.push([channel, id]);
                if (fail) throw new Error('read failed');
                return { success: true, text: `${id}: [WireGuard native] Unable to create network adapter` };
            },
            send: (channel, id) => calls.push([channel, id]),
        } },
    }, {
        setInterval: callback => { poll = callback; return 1; },
        clearInterval: () => { poll = null; },
    }).default;
    const render = async (profileId, active) => act(async () => {
        ReactDOM.render(React.createElement(Component, { profileId, active }), container);
    });
    try {
        await render('first', true);
        assert(container.querySelector('pre').textContent.includes('first: [WireGuard native]'));
        assert.equal(container.querySelector('pre').style.whiteSpace, 'pre-wrap');
        await act(async () => Simulate.click(container.querySelectorAll('button')[0]));
        assert.equal(calls.filter(c => c[0] === 'log-read').length, 2);
        act(() => Simulate.click(container.querySelectorAll('button')[1]));
        assert.deepEqual(calls[calls.length - 1], ['log-open', 'first']);
        await render('second', true);
        assert(container.querySelector('pre').textContent.startsWith('second:'));
        fail = true;
        await act(async () => poll());
        assert(container.querySelector('[role="alert"]'));
        fail = false;
        await act(async () => poll());
        assert(!container.querySelector('[role="alert"]'));
        if (process.env.WINDOWS_LOG_PREVIEW) {
            fs.writeFileSync(process.env.WINDOWS_LOG_PREVIEW, '<!doctype html><html><head><style>:root{--text:#dce6f2;--text-muted:#9cacc1}body{background:#0d1422;color:var(--text);font:14px Arial;padding:20px;max-width:470px}.form-button-sm{background:#162035;color:var(--text);border:1px solid #415573;border-radius:16px;padding:8px 12px}</style></head><body><h3>VPNUK — Connection Log</h3>' + container.innerHTML + '</body></html>');
        }
        await render('second', false);
        assert.equal(poll, null);
        const menu = fs.readFileSync(path.join(root, 'app/renderer/components/Menu.jsx'), 'utf8');
        assert(menu.includes('<ConnectionLog profileId={profile.id} active={activeTab === \'log\'}'));
    } finally {
        act(() => { ReactDOM.unmountComponentAtNode(container); });
        dom.window.close();
        for (const [name, descriptor] of Object.entries(oldGlobals)) {
            if (descriptor) Object.defineProperty(global, name, descriptor);
            else delete global[name];
        }
    }
});
const constants = require('../app/modules/constants');
test('real UUID profiles retain the short working 1.3.8 tunnel names without changing saved profile identities', () => {
    const ids = [
        '8a6145bb-e4cd-4bc8-b42e-b7d73cf370aa',
        '8a6145bb-e4cd-4bc8-b42e-b7d73cf370ab',
        'profile_with_underscores',
        'a'.repeat(48),
    ];
    const names = ids.map(id => path.basename(constants.settingsPath.wgConf('shared', null, id), '.conf'));
    for (const name of names) assert(/^[a-zA-Z0-9_=+.-]{1,32}$/.test(name), `WireGuard rejects ${name}`);
    assert(names.every(name => name === 'shared'));
    assert.equal(path.basename(constants.settingsPath.wgConf('dedicated', null, ids[0])), 'dedicated.conf');
    assert.equal(path.basename(constants.settingsPath.wgConf('dedicated11', null, ids[0])), '11dedicated.conf');
    assert.throws(() => constants.settingsPath.wgConf('shared', null, '../invalid'));
});
test('profile dropdowns distinguish unique IDs while preserving ordinary option values and hover colours', () => {
    const React = toolRequire('react');
    const { selectOptionColors } = load('app/renderer/styles.js');
    const Select = () => null;
    const Selector = load('app/renderer/components/common/ValueSelector.jsx', {
        react: React, 'react-select': Select,
        'mobx-react-lite': { observer: component => component },
        '@styles': { selectOptionColors },
    }, { document: { body: {} } }).default;
    const profiles = [
        { id: 'profile-one', label: 'Default' },
        { id: 'profile-two', label: 'Work' },
        { id: 'profile-three', label: 'Work' },
    ];
    let changed;
    const render = value => Selector({
        options: profiles, value, onChange: option => { changed = option; },
    }).props;
    const props = render({ ...profiles[1] });
    const key = props.getOptionValue;
    assert.deepEqual(profiles.map(key), ['profile-one', 'profile-two', 'profile-three']);
    const selected = profiles.filter(option => key(option) === key(props.value));
    assert.deepEqual(selected, [profiles[1]], 'only the selected ID, not every missing .value, should match');
    assert.equal(key({ ...profiles[1], label: 'Renamed' }), 'profile-two');
    props.onChange(profiles[2]);
    assert.equal(changed.id, 'profile-three');
    const switched = render(changed);
    assert.deepEqual(profiles.filter(option => key(option) === key(switched.value)), [profiles[2]]);
    assert.equal(key({ label: 'OpenVPN', value: 'OpenVPN' }), 'OpenVPN');
    assert.equal(key({ label: 'Default', value: 0 }), '0');
    const selectedStyle = selectOptionColors.option({}, { isSelected: true, isFocused: false });
    const normalStyle = selectOptionColors.option({}, { isSelected: false, isFocused: false });
    const hoverStyle = selectOptionColors.option({}, { isSelected: false, isFocused: true });
    assert.equal(selectedStyle.backgroundColor, '#237be7');
    assert.equal(normalStyle.backgroundColor, '#0d1422');
    assert.equal(hoverStyle.backgroundColor, '#162035');
    assert.equal(selectOptionColors.option({}, { isSelected: true, isFocused: true }).backgroundColor,
        selectedStyle.backgroundColor, 'hover must preserve the selected highlight');
    for (const file of ['Menu.jsx', 'MainPage.jsx']) {
        const source = fs.readFileSync(path.join(root, 'app/renderer/components', file), 'utf8');
        assert(source.includes('<ValueSelector'), `${file} must use the shared fixed selector`);
    }
});
test('split tunnelling expands, preserves drafts, validates and saves comma-separated rules per profile', () => {
    const { JSDOM } = toolRequire('jsdom');
    const React = toolRequire('react');
    const dom = new JSDOM('<!doctype html><div id="test-root"></div>', { pretendToBeVisual: true });
    const oldGlobals = {};
    // Use jsdom's browser globals, not Node's worker-thread MessageChannel:
    // React 17's scheduler otherwise leaves a worker port open after the test.
    for (const name of ['window', 'document', 'navigator', 'MessageChannel']) {
        oldGlobals[name] = Object.getOwnPropertyDescriptor(global, name);
        Object.defineProperty(global, name, { configurable: true, value: dom.window[name] });
    }
    const ReactDOM = toolRequire('react-dom');
    const { act, Simulate } = toolRequire('react-dom/test-utils');
    const container = dom.window.document.getElementById('test-root');
    Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', { get: () => 230 });
    let saves = 0;
    const store = {
        profiles: { currentProfile: { id: 'first', bypassIps: ['192.168.1.10/32'] } },
        triggerPersist() { saves++; },
    };
    class ResizeObserverMock { observe() {} disconnect() {} }
    const Component = load('app/renderer/components/IpBypassSettings.jsx', {
        react: React, mobx, 'mobx-react-lite': { observer: component => component },
        '@domain': { useStore: () => store }, '@modules/ip-bypass.js': bypass,
    }, { ResizeObserver: ResizeObserverMock }).default;
    const render = () => act(() => {
        ReactDOM.render(React.createElement(Component, { key: store.profiles.currentProfile.id }), container);
    });
    const toggle = () => container.querySelector('.ip-bypass-toggle');
    const input = () => container.querySelector('textarea');
    const change = text => act(() => Simulate.change(input(), { target: { value: text } }));
    try {
        render();
        assert.equal(toggle().textContent, 'SPLIT TUNNELLING — BYPASS IP ADDRESSES');
        assert.equal(toggle().getAttribute('aria-expanded'), 'false');
        assert.equal(container.querySelector('.ip-bypass-panel').style.height, '0px');
        assert.equal(input().tabIndex, -1);
        act(() => Simulate.click(toggle()));
        assert.equal(toggle().getAttribute('aria-expanded'), 'true');
        assert.equal(container.querySelector('.ip-bypass-panel').style.height, '230px');
        assert.equal(input().rows, 4);
        assert.equal(input().value, '192.168.1.10/32');
        assert.equal(container.querySelector('.ip-bypass-description').textContent.trim(),
            'Comma separated IPs bypass the VPN and Kill Switch.');
        change('192.168.1.20, 10.0.0.0/8');
        act(() => Simulate.click(toggle()));
        act(() => Simulate.click(toggle()));
        assert.equal(input().value, '192.168.1.20, 10.0.0.0/8', 'closing must preserve unsaved edits');
        act(() => Simulate.click(container.querySelector('.ip-bypass-save')));
        assert.deepEqual(json(store.profiles.currentProfile.bypassIps), ['192.168.1.20/32', '10.0.0.0/8']);
        assert.equal(input().value, '192.168.1.20/32, 10.0.0.0/8');
        assert.equal(saves, 1);
        assert(container.querySelector('[role="status"]'));
        change('example.com');
        act(() => Simulate.click(container.querySelector('.ip-bypass-save')));
        assert(container.querySelector('[role="alert"]'));
        assert.equal(saves, 1, 'invalid rules must not be persisted');
        change('');
        act(() => Simulate.click(container.querySelector('.ip-bypass-save')));
        assert.deepEqual(json(store.profiles.currentProfile.bypassIps), []);
        assert.equal(saves, 2, 'saving empty rules must clear the bypass list');
        store.profiles.currentProfile = { id: 'second', bypassIps: ['172.16.0.0/12'] };
        render();
        assert.equal(toggle().getAttribute('aria-expanded'), 'false');
        assert.equal(input().value, '172.16.0.0/12');
        assert(!container.querySelector('[role="alert"]'));
        assert(!container.textContent.includes('This is separate from WireGuard Allowed IPs'));
        assert(!container.textContent.includes('Domains and apps are not included'));
    } finally {
        act(() => { ReactDOM.unmountComponentAtNode(container); });
        dom.window.close();
        for (const name of Object.keys(oldGlobals)) {
            if (oldGlobals[name]) Object.defineProperty(global, name, oldGlobals[name]);
            else delete global[name];
        }
    }
});
test('split tunnelling uses its own four-row editor instead of single-line input styling', () => {
    const source = fs.readFileSync(path.join(root, 'app/renderer/components/IpBypassSettings.jsx'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'app/renderer/components/index.css'), 'utf8');
    assert(!source.includes('className="form-input"'));
    const style = css.match(/\.ip-bypass-input\s*\{([^}]+)\}/)[1];
    for (const rule of ['height: 110px', 'line-height: 22px', 'color: var(--text)', 'border-radius: 8px', 'resize: none']) {
        assert(style.includes(rule), `missing multiline editor style: ${rule}`);
    }
    assert(css.includes('transition: height 0.2s ease'));
    assert(css.includes('.ip-bypass-toggle:focus { outline: none; box-shadow: none; }'),
        'mouse clicks must not show the native orange/beige focus outline');
    assert(css.indexOf('.ip-bypass-toggle:focus-visible,') > css.indexOf('.ip-bypass-toggle:focus {'),
        'keyboard-only focus must override the mouse-click reset');
    const menu = fs.readFileSync(path.join(root, 'app/renderer/components/Menu.jsx'), 'utf8');
    assert(menu.includes('[VpnType.OpenVPN.label, VpnType.WireGuard.label].includes(store.settings.vpnType) && <IpBypassSettings'));
});
test('installer quotes the installed OpenVPN path and does not block upgrades on version-query failure', () => {
    const source = fs.readFileSync(path.join(root, 'nsis/extension.nsh'), 'utf8');
    const fn = source.match(/Function getOvpnVersion\r?\n([\s\S]*?)FunctionEnd/)[1];
    assert(fn.includes('nsExec::ExecToStack /TIMEOUT=10000 \'"$ovpnPath" --version\''));
    assert(/Pop \$R0[\s\S]*?Pop \$R1/.test(fn));
    assert(fn.includes('GetDLLVersion "$ovpnPath"'));
    assert(fn.includes('StrCpy $installedOvpnVer "version unavailable"'));
    assert(!fn.includes('MessageBox'));
    assert(!fn.includes('Abort'));
});
test('new renderer shared-module imports match the existing exact-file whitelist', () => {
    const allowed = new Set(fs.readdirSync(path.join(root, 'app/modules')).map(file => path.join(root, 'app/modules', file)));
    for (const file of ['wgApi.js', 'IpBypassSettings.jsx', 'OvpnDetails.jsx']) {
        const source = fs.readFileSync(path.join(root, 'app/renderer/components', file), 'utf8');
        for (const match of source.matchAll(/['"]@modules\/([^'"]+)['"]/g)) {
            assert(allowed.has(path.join(root, 'app/modules', match[1])), `${file}: shared module import must name the exact whitelisted file`);
        }
    }
});
test('draft feed names, version, size and hash match the final renamed installer', () => {
    const { writeMetadata } = require('../scripts/update-metadata');
    const folder = temp();
    const file = path.join(folder, 'VPNUK-Setup-1.3.9-build123.exe');
    const out = path.join(folder, 'latest.yml');
    fs.writeFileSync(file, 'fake installer bytes for metadata test only');
    const result = writeMetadata(file, out, '1.3.9');
    const yaml = fs.readFileSync(out, 'utf8');
    const hash = require('crypto').createHash('sha512').update(fs.readFileSync(file)).digest('base64');
    assert.equal(result.hash, hash);
    assert.equal(result.size, fs.statSync(file).size);
    assert(yaml.includes('version: 1.3.9\n'));
    assert(yaml.includes('path: VPNUK-Setup-1.3.9-build123.exe\n'));
    assert(yaml.includes('url: VPNUK-Setup-1.3.9-build123.exe\n'));
    assert(yaml.includes(`sha512: ${hash}`));
    assert.throws(() => writeMetadata(file, out, '1.3.8-test'));
    assert.throws(() => writeMetadata(path.join(folder, 'Name with spaces.exe'), out, '1.3.9'));
});
test('native ARM64 is detected even with emulated x64 or ia32 Electron', () => {
    assert.equal(arch.windowsArch('x64', { PROCESSOR_ARCHITEW6432: 'ARM64' }), 'arm64');
    assert.equal(arch.windowsArch('ia32', { PROCESSOR_ARCHITECTURE: 'ARM64' }), 'arm64');
    assert.equal(arch.windowsArch('ia32', { PROCESSOR_ARCHITEW6432: 'AMD64' }), 'x64');
    assert.equal(arch.windowsArch('ia32', {}), 'ia32');
});
test('ARM uses versions.json arm64; missing ARM never falls back to x64', () => {
    const links = { arm64: 'https://example.test/arm.msi', win64: 'https://example.test/x64.msi', win32: 'https://example.test/x86.msi' };
    assert.equal(arch.downloadForArch(links, 'arm64'), links.arm64);
    assert.equal(arch.downloadForArch(links, 'x64'), links.win64);
    assert.equal(arch.downloadForArch(links, 'ia32'), links.win32);
    assert.throws(() => arch.downloadForArch({ win64: links.win64 }, 'arm64'));
    assert.throws(() => arch.downloadForArch({ arm64: 'http://example.test/a' }, 'arm64'));
});
test('native OpenVPN detection reads PE machine type rather than trusting the installed version', () => {
    const folder = temp();
    for (const [machine, expected] of [[0xaa64, 'arm64'], [0x8664, 'x64'], [0x14c, 'ia32']]) {
        const buffer = Buffer.alloc(128);
        buffer.writeUInt16LE(0x5a4d, 0);
        buffer.writeUInt32LE(80, 0x3c);
        buffer.write('PE\u0000\u0000', 80, 'ascii');
        buffer.writeUInt16LE(machine, 84);
        const file = path.join(folder, `${expected}.exe`);
        fs.writeFileSync(file, buffer);
        assert.equal(arch.executableArch(file), expected);
    }
});
function fakePe(machine) {
    const data = Buffer.alloc(128);
    data.writeUInt16LE(0x5a4d, 0);
    data.writeUInt32LE(80, 0x3c);
    data.write('PE\u0000\u0000', 80, 'ascii');
    data.writeUInt16LE(machine, 84);
    return data;
}
function patchFixture() {
    class Zip {
        constructor(data) {
            this.entries = JSON.parse(data.toString()).map(entry => ({ ...entry, entryName: entry.name }));
        }
        getEntries() { return this.entries; }
        extractAllTo(folder) {
            for (const entry of this.entries) {
                const target = path.join(folder, entry.entryName);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, Buffer.from(entry.data, 'base64'));
            }
        }
    }
    return load('app/modules/ovpn-obfuscation.js', { 'adm-zip': Zip });
}
function patchZip(entries) {
    return Buffer.from(JSON.stringify(entries.map(([name, machine]) =>
        ({ name, data: fakePe(machine).toString('base64') }))));
}
test('scramble packages install the existing bin layout for ARM64, x64 and x86', () => {
    const helper = patchFixture();
    for (const [machine, native] of [[0xaa64, 'arm64'], [0x8664, 'x64'], [0x14c, 'ia32']]) {
        const folder = path.join(temp(), 'ovpnBin');
        assert(helper.installPatchZip(patchZip([['bin/openvpn.exe', machine], ['bin/libssl.dll', machine]]), folder, native));
        assert(helper.patchAvailable(folder, native));
        assert.equal(helper.patchExecutable(folder, native), path.join(folder, 'bin/openvpn.exe'));
        assert(!helper.patchAvailable(folder, native === 'arm64' ? 'x64' : 'arm64'));
    }
});
test('Windows-created ARM64 ZIPs normalize backslash paths before extraction', () => {
    const helper = patchFixture();
    const folder = path.join(temp(), 'ovpnBin');
    helper.installPatchZip(patchZip([['bin\\openvpn.exe', 0xaa64], ['bin\\libssl-3-arm64.dll', 0xaa64]]), folder, 'arm64');
    assert(helper.patchAvailable(folder, 'arm64'));
    assert(fs.existsSync(path.join(folder, 'bin/libssl-3-arm64.dll')));
});
test('scramble update rejects wrong architecture, bad DLLs and invalid ZIPs without deleting the good installation', () => {
    const helper = patchFixture();
    const folder = path.join(temp(), 'ovpnBin');
    helper.installPatchZip(patchZip([['bin/openvpn.exe', 0xaa64]]), folder, 'arm64');
    const original = fs.readFileSync(path.join(folder, 'bin/openvpn.exe'));
    for (const bad of [
        patchZip([['bin/openvpn.exe', 0x8664]]),
        patchZip([['bin/openvpn.exe', 0xaa64], ['bin/libssl.dll', 0x8664]]),
        patchZip([['openvpn.exe', 0xaa64]]),
        patchZip([['bin/../outside.exe', 0xaa64]]),
        patchZip([['bin/.. /outside.exe', 0xaa64]]),
        Buffer.from('not a ZIP'),
    ]) {
        assert.throws(() => helper.installPatchZip(bad, folder, 'arm64'));
        assert.deepEqual(fs.readFileSync(path.join(folder, 'bin/openvpn.exe')), original);
    }
});
test('missing scramble binaries fail explicitly instead of falling back to stock OpenVPN', () => {
    const helper = patchFixture();
    assert(!helper.patchAvailable(temp(), 'arm64'));
    assert.throws(() => helper.patchExecutable(temp(), 'arm64'), /compatible arm64/);
    const source = fs.readFileSync(path.join(root, 'app/main/vpn/OpenVpn.js'), 'utf8');
    assert(source.includes('patchExecutable(settingsPath.ovpnBinFolder)'));
    assert(!source.includes('obfuscation is not available for ARM64'));
    assert(source.includes("...(this.#obfuscate ? ['--disable-dco'] : [])"));
});
test('scramble downloader preserves working packages on failure and detects newly added ARM URLs', async () => {
    const folder = path.join(temp(), 'patch');
    let installed = 0;
    let downloads = 0;
    const fixture = load('app/modules/catalogs.js', {
        axios: { get: async () => { downloads++; throw new Error('download offline'); } },
        './constants': { settingsPath: { ovpnBinFolder: folder }, settingsLink: {} },
        './windows-arch': { windowsArch: () => 'arm64', downloadForArch: links => arch.downloadForArch(links, 'arm64') },
        './ovpn-obfuscation': { patchAvailable: () => false, installPatchZip: () => { installed++; } },
    });
    assert.equal(await fixture.downloadPatchedOvpnExe({ win64: 'https://example.test/x64.zip' }), false);
    assert.equal(downloads, 0);
    assert.equal(await fixture.downloadPatchedOvpnExe({ arm64: 'https://example.test/arm64.zip' }), false);
    assert.equal(downloads, 1);
    assert.equal(installed, 0);
    const source = fs.readFileSync(path.join(root, 'app/modules/catalogs.js'), 'utf8');
    assert(source.includes('oldPatchLink !== newPatchLink'));
    assert(!source.includes('fs.rmdirSync(settingsPath.ovpnBinFolder'));
});
test('ARM64 scramble workflow is manual, pinned, unsigned and artifact-only', () => {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/openvpn-scramble-arm64.yml'), 'utf8');
    const script = fs.readFileSync(path.join(root, 'scripts/build-openvpn-scramble-arm64.ps1'), 'utf8');
    assert(workflow.includes('workflow_dispatch:') && !workflow.includes('  push:'));
    assert(!/secrets\.|sign\.js|gh release|CodeSignTool/.test(workflow));
    assert(workflow.includes('contents: read'));
    assert(script.includes("'openvpn-2612-arm64.zip'"));
    assert(script.includes("'NotSigned'"));
    assert(script.includes('runtimeTested = $false'));
    assert(script.includes('Assert-Arm64 $file.FullName'));
    assert(script.includes("'bin/openvpn.exe'"));
});
test('bypass input is normalized and rejects invalid addresses and shell fragments', () => {
    assert.deepEqual(bypass.bypassPrefixes('192.168.1.7\n10.7.4.3/8,192.168.1.7'), ['192.168.1.7/32', '10.0.0.0/8']);
    for (const invalid of ['256.1.1.1', '1.2.3.4/33', 'example.com', '::1', '1.2.3.4 & calc.exe']) {
        assert.throws(() => bypass.bypassPrefixes(invalid));
    }
    assert.deepEqual(bypass.bypassPrefixes(''), []);
});
test('WireGuard bypass preserves existing Allowed IPs and removes only excluded IPv4 ranges', () => {
    assert.equal(bypass.subtractBypass('10.0.0.0/8', ['192.168.0.0/16']), '10.0.0.0/8');
    const result = bypass.subtractBypass('0.0.0.0/0, ::/0', ['10.0.0.0/8']);
    assert(!result.split(', ').includes('0.0.0.0/0'));
    assert(result.includes('::/1, 8000::/1'));
    assert(!result.split(', ').filter(v => !v.includes(':')).some(v => {
        const r = bypass.parseCidr(v);
        return r.start <= bypass.parseCidr('10.0.0.1').start && r.end >= bypass.parseCidr('10.0.0.1').start;
    }));
    assert.throws(() => bypass.subtractBypass('10.0.0.0/8', ['10.0.0.0/8']));
});
test('CIDR subtraction covers every intended address without adding routes outside Allowed IPs', () => {
    for (let offset = 0; offset < 256; offset += 7) {
        const result = bypass.subtractBypass('192.0.2.0/24', [`192.0.2.${offset}`]);
        const ranges = result.split(', ').map(bypass.parseCidr);
        for (let n = 0; n < 256; n++) {
            const address = bypass.parseCidr(`192.0.2.${n}`).start;
            assert.equal(ranges.filter(r => address >= r.start && address <= r.end).length, n === offset ? 0 : 1);
        }
        assert(ranges.every(r => r.start >= bypass.parseCidr('192.0.2.0/24').start && r.end <= bypass.parseCidr('192.0.2.0/24').end));
    }
});
test('WireGuard config transforms only AllowedIPs, leaving keys and endpoints intact', () => {
    const conf = '[Interface]\nPrivateKey = test-private\n[Peer]\nPublicKey = test-public\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 203.0.113.1:51820\n';
    const result = bypass.applyWireGuardBypass(conf, ['192.168.1.0/24']);
    assert(result.includes('PrivateKey = test-private'));
    assert(result.includes('Endpoint = 203.0.113.1:51820'));
    assert.equal(bypass.applyWireGuardBypass(conf, []), conf);
    assert.throws(() => bypass.applyWireGuardBypass('[Peer]\n', ['1.2.3.4']));
});

function configFixture(failAction, deleteResult = { deleted: true, cleanup_confirmed: true }) {
    const folder = temp();
    const calls = [];
    let serial = 0;
    const settingsPath = { folder, device: path.join(folder, 'device.json'), wgRecoveryFolder: path.join(temp(), 'recovery'), wgConf: () => path.join(folder, 'shared.conf') };
    const recovery = load('app/modules/wg-recovery.js', { './constants': { settingsPath } });
    const api = load('app/modules/wg-config.js', {
        './constants': { settingsPath },
        './wg-recovery': recovery,
        axios: { post: async (url, form) => {
            const input = new URLSearchParams(form);
            assert.equal(input.get('confirm_peer_removal'), input.get('action') === 'delete_config' ? '1' : null);
            calls.push({ url, action: input.get('action'), server: input.get('server'), device: input.get('device_label') });
            if (input.get('action') === failAction) return { data: { error: 'API rejected request' } };
            return { data: input.get('action') === 'delete_config' ? deleteResult : {
                config: `[Interface]\nPrivateKey = test-key-${++serial}\nAddress = 10.0.0.2/32\n[Peer]\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = uk1.example.test:51820\n`,
            } };
        } },
    });
    return { api, recovery, settingsPath, calls, profile: { credentials: { login: 'test', password: 'test' }, server: { host: '203.0.113.1' }, bypassIps: ['192.168.1.0/24'], details: { mtu: { value: 1380 } } } };
}
test('cleared app data recovers the same identity and releases its old peer before replacement', async () => {
    const f = configFixture();
    await f.api.createConfig(f.profile);
    const label = f.calls[0].device;
    fs.rmSync(f.settingsPath.folder, { recursive: true });
    f.calls.length = 0;
    await f.api.createConfig(f.profile);
    assert.deepEqual(f.calls.map(c => [c.action, c.device]), [
        ['delete_config', label], ['get_config', label],
    ]);
    const saved = fs.readFileSync(path.join(f.settingsPath.wgRecoveryFolder, 'devices.json'), 'utf8');
    assert.deepEqual(JSON.parse(saved), { labels: [label] });
    assert(!saved.includes('password') && !saved.includes('PrivateKey') && !saved.includes('login'));
});
test('legacy uninstaller identity backup is recovered and all known labels are cleaned for the authenticated account', async () => {
    const f = configFixture();
    fs.mkdirSync(f.settingsPath.wgRecoveryFolder);
    fs.writeFileSync(path.join(f.settingsPath.wgRecoveryFolder, 'device.json'), JSON.stringify({ label: 'win-1234abcd' }));
    f.recovery.remember(['win-87654321']);
    await f.api.createConfig(f.profile);
    assert.deepEqual(f.calls.map(c => [c.action, c.device]), [
        ['delete_config', 'win-87654321'],
        ['delete_config', 'win-1234abcd'],
        ['get_config', 'win-1234abcd'],
    ]);
});
test('explicit offline uninstall cleanup retains its journal for retry', async () => {
    const f = configFixture('delete_config');
    f.recovery.deviceLabel();
    await assert.rejects(() => f.api.releasePending(f.profile));
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].action, 'delete_config');
    assert.equal(f.recovery.labels()[0], f.calls[0].device);
    fs.rmSync(f.settingsPath.folder, { recursive: true });
    await assert.rejects(() => f.api.releasePending(f.profile));
    assert(f.calls.every(c => c.action === 'delete_config'));
    assert.equal(new Set(f.calls.map(c => c.device)).size, 1);
});
test('corrupt recovery records cannot silently create a replacement identity', async () => {
    const f = configFixture();
    fs.mkdirSync(f.settingsPath.wgRecoveryFolder);
    fs.writeFileSync(path.join(f.settingsPath.wgRecoveryFolder, 'devices.json'), '{"labels":[""]}');
    await assert.rejects(() => f.api.createConfig(f.profile), /device identity is invalid/);
    assert.equal(f.calls.length, 0);
});
test('headless uninstall uses saved credentials only in memory and leaves retry metadata on API failure', async () => {
    const f = configFixture();
    f.recovery.deviceLabel();
    const attempted = [];
    const profiles = [
        { credentials: { login: 'first', password: 'not-saved-in-recovery' } },
        { credentials: { login: 'second', password: 'another-password' } },
    ];
    const cleanup = load('app/main/utils/wg-uninstall.js', {
        'electron-store': class { get() { return JSON.stringify({ profiles: { WireGuard: profiles } }); } },
        '../../modules/wg-recovery': f.recovery,
        '../../modules/constants': { settingsPath: f.settingsPath },
        '../../modules/wg-config': { releasePending: async profile => {
            attempted.push(profile.credentials.login);
            if (profile.credentials.login === 'first') throw new Error('offline');
        } },
        './bypass-routes': { cleanupBypassRoutes: () => {} },
    });
    assert.equal(await cleanup(), false);
    assert.deepEqual(attempted, ['first', 'second']);
    assert.equal(f.recovery.labels().length, 1);
    const saved = fs.readFileSync(path.join(f.settingsPath.wgRecoveryFolder, 'devices.json'), 'utf8');
    assert(!saved.includes('first') && !saved.includes('password'));
});
test('uninstall without a saved device never generates a new peer identity', async () => {
    const f = configFixture();
    const cleanup = load('app/main/utils/wg-uninstall.js', {
        'electron-store': class { get() { throw new Error('should not need credentials'); } },
        '../../modules/wg-recovery': f.recovery,
        '../../modules/constants': { settingsPath: f.settingsPath },
        '../../modules/wg-config': {},
    });
    assert.equal(await cleanup(), true);
    assert(!fs.existsSync(f.settingsPath.device));
    assert.deepEqual(json(f.recovery.labels()), []);
});
test('silent and interactive uninstall run cleanup before removing application files and data', () => {
    const nsis = fs.readFileSync(path.join(root, 'nsis/extension.nsh'), 'utf8');
    const hook = nsis.match(/!macro customRemoveFiles[\s\S]*?!macroend/)[0];
    const page = nsis.match(/Function un\.OvpnPageLeave[\s\S]*?FunctionEnd/)[0];
    assert(hook.indexOf('CopyFiles /SILENT') < hook.indexOf('!insertmacro cleanupVpnukTunnels'));
    assert(hook.indexOf('!insertmacro cleanupVpnukTunnels') < hook.indexOf('--cleanup-wireguard'));
    assert(hook.indexOf('--cleanup-wireguard') < hook.indexOf('Delete "$APPDATA'));
    assert(hook.indexOf('--cleanup-wireguard') < hook.indexOf('RMDir /r "$INSTDIR"'));
    assert(!hook.includes('${Silent}'));
    assert(!hook.includes('RMDir /r "$APPDATA\\VPNUK"'),
        'interactive data deletion must not run before the extras page asks the user');
    assert(page.includes('${NSD_GetState} $userDataYes $R0'));
    assert(page.indexOf('${NSD_GetState} $userDataYes $R0') < page.indexOf('RMDir /r "$APPDATA\\VPNUK"'));
    assert(page.includes('${If} $userDataFlag == "true"'));
    assert(page.includes('Application user data removal NOT COMPLETE'));
    assert(!page.includes('RMDir /r "$LOCALAPPDATA\\VPNUK-WireGuard-Recovery"'),
        'clear-data must retain credential-free pending server-cleanup recovery');
    assert(!hook.includes('password') && !hook.includes('credentials.login'));
});
test('packaged uninstall checks actual clear-data Yes and No controls and verifies reinstall outcomes', () => {
    const native = fs.readFileSync(path.join(root, 'tests/wireguard-uninstall-native.ps1'), 'utf8');
    const ui = fs.readFileSync(path.join(root, 'tests/wireguard-uninstall-dialog.ps1'), 'utf8');
    assert(ui.includes('[VpnukUninstallDialog]::Click($dataYes[0].Handle)'));
    assert(ui.includes('User-data removal must default to No.'));
    assert(ui.includes('Actual user-data radio state did not match'));
    assert(native.includes('Invoke-PackagedUninstall $false $false'));
    assert(native.includes('Invoke-PackagedUninstall $true $true'));
    assert(native.includes('User-data Yes selection left the application data folder behind.'));
    assert(native.includes('User-data No selection deleted saved application data.'));
    assert(native.includes('Reinstall after user-data Yes restored the old application data.'));
});
test('WireGuard removal is optional, upgrade-guarded, and dispatched from the correct uninstall stage', () => {
    const nsis = fs.readFileSync(path.join(root, 'nsis/extension.nsh'), 'utf8');
    const init = nsis.match(/!macro customUnInit[\s\S]*?!macroend/)[0];
    assert(/!ifdef BUILD_UNINSTALLER\s+Var wgRemovalFlag\s+!endif/.test(nsis),
        'uninstall-only state must not create an unused global in the installer compilation pass');
    const hook = nsis.match(/!macro customRemoveFiles[\s\S]*?!macroend/)[0];
    const page = nsis.match(/Function un\.OvpnPageCreate[\s\S]*?FunctionEnd/)[0];
    const leave = nsis.match(/Function un\.OvpnPageLeave[\s\S]*?FunctionEnd/)[0];
    assert(init.includes('StrCpy $wgRemovalFlag "0"'));
    assert(init.includes('${IfNot} ${isUpdated}'));
    assert(init.includes('${If} ${Silent}'));
    assert(init.includes('${GetOptions} $R0 "/REMOVEWIREGUARD" $R1'));
    assert(page.includes('${NSD_Check} $wgRemovalNo'));
    assert(page.includes('${NSD_CreateRadioButton} 12u 52u 100% 12u "Yes"'));
    assert(page.includes('${NSD_CreateRadioButton} 12u 64u 100% 12u "No"'));
    assert(page.includes('${NSD_AddStyle} $wgRemovalYes ${WS_GROUP}'));
    assert(!page.includes('${NSD_CreateCheckbox}'));
    assert(page.includes('"Uninstall WireGuard"'));
    assert(!page.includes('Removes WireGuard for all apps'));
    assert(page.includes('${NSD_OnClick} $wgRemovalYes un.wgRemovalClick'));
    assert(page.includes('${NSD_OnClick} $wgRemovalNo un.wgRemovalClick'));
    assert(!page.includes('StrCpy $wgRemovalFlag "0"'), 'page recreation must not erase the saved selection');
    assert(leave.indexOf('${NSD_GetState} $wgRemovalYes $wgRemovalFlag') <
        leave.indexOf('runWireGuardCleanup "RemoveWireGuard"'));
    assert(leave.includes('runWireGuardCleanup "RemoveWireGuard"'),
        'electron-builder shows extras after INSTFILES; interactive removal must run on page leave');
    assert(leave.includes('${NSD_GetState} $wgRemovalYes $wgRemovalFlag'));
    assert(hook.includes('${IfNot} ${isUpdated}'));
    assert(hook.includes('${If} $wgRemovalFlag == "1"'));
    assert(hook.includes('WireGuard removal selection=$wgRemovalFlag'));
    assert(nsis.includes('FileSeek $R4 0 END'), 'append logging must not overwrite previous dispatch evidence');
    assert(hook.indexOf('runWireGuardCleanup "RemoveWireGuard"') < hook.indexOf('--cleanup-wireguard'),
        'selected local removal must not wait behind remote cleanup');
    assert(hook.indexOf('runWireGuardCleanup "RemoveWireGuard"') < hook.indexOf('Delete "$APPDATA'));
    assert(!nsis.includes('"$1" /uninstall'));
    const installPage = nsis.match(/Function wgPageLeave[\s\S]*?FunctionEnd/)[0];
    assert(!installPage.includes('uninstallWg'), 'dependency updates must use MSI upgrade, not pre-uninstall');
    assert(installPage.includes('wireguard-install.ps1'));
    assert(installPage.includes('${NSD_SetText} $wgInstallStatus "Installing WireGuard...'));
    assert(installPage.indexOf('user32::UpdateWindow(p $wgInstallStatus)') <
        installPage.indexOf('nsExec::ExecToStack'),
        'visible install status must repaint before the quiet worker blocks page leave');
    assert(installPage.includes('${NSD_SetText} $wgInstallStatus ""'),
        'failure and completion must clear stale installation status');
    assert(!installPage.includes('wgInstaller.exe" /quiet'), 'bootstrapper does not support no-launch MSI properties');
    assert(!installPage.includes('taskkill /F /IM wireguard.exe'), 'never kill every native tunnel to close the tray UI');
});
test('packaged removal tests click the real Yes/No radios instead of bypassing them with a switch', () => {
    const native = fs.readFileSync(path.join(root, 'tests/wireguard-uninstall-native.ps1'), 'utf8');
    const ui = fs.readFileSync(path.join(root, 'tests/wireguard-uninstall-dialog.ps1'), 'utf8');
    assert(native.includes('Invoke-RadioUninstall'));
    assert(!native.includes("$arguments += '/REMOVEWIREGUARD'"));
    assert(ui.includes('WireGuard removal must default to No.'));
    assert(ui.includes('[VpnukUninstallDialog]::Click($yes[0].Handle)'));
    assert(ui.includes('$nextHeading.Count -eq 1 -and -not $selectionConfirmed)'),
        'confirmed radio buttons must not be polled while the page-leave callback is busy');
    assert(ui.includes('Actual radio state did not match'));
    assert(native.includes("Beginning cleanup mode RemoveWireGuard"));
});
test('both WireGuard install entry points use the shared quiet MSI helper', () => {
    const script = fs.readFileSync(path.join(root, 'nsis/wireguard-install.ps1'), 'utf8').replace(/\r\n/g, '\n');
    assert(script.includes("'/qn', '/norestart', 'DO_NOT_LAUNCH=1'"));
    assert(script.includes('Assert-WgMsi $file $entry.Hash'));
    assert(script.includes('[VpnukWireGuardHash]::FileBlake2b256($File)'));
    assert(!script.includes('-Algorithm SHA256'), 'official manifest uses BLAKE2b-256, not SHA256');
    assert(script.indexOf('Assert-WgMsi $file') < script.indexOf('    Stop-WgManager\n'));
    assert(script.includes('Assert-NoActiveWgTunnels'));
    assert(!script.includes('Stop-WgServices'), 'dependency install must not sweep tunnel services');
    const handler = fs.readFileSync(path.join(root, 'app/main/handlers.js'), 'utf8');
    assert(!handler.includes('downloadWireGuardInstaller'));
    assert(handler.includes('code === 3010'));
    const files = require('../package.json').build.extraFiles;
    assert(files.some(file => file.to === 'install-tools/wireguard-install.ps1'));
    assert(files.some(file => file.to === 'install-tools/WireGuardHash.cs'));
    assert(fs.readFileSync(path.join(root, 'nsis/extension.nsh'), 'utf8').includes('File /oname=$PLUGINSDIR\\WireGuardHash.cs'));
    for (const testFile of ['wireguard-install.cases.ps1', 'wireguard-install-native.ps1']) {
        assert(fs.readFileSync(path.join(root, 'tests', testFile), 'utf8').trimEnd().endsWith('exit 0'),
            `${testFile} must return explicit success to its workflow caller`);
    }
    assert(files.some(file => file.to === 'install-tools/wireguard-uninstall.ps1'));
});
test('WireGuard app installer uses native PowerShell, preserves restart and reports failures', async () => {
    let result = { error: { code: 3010 } };
    const api = load('app/main/utils/wg-install.js', {
        fs: { existsSync: () => true },
        child_process: { execFile(exe, args, options, callback) {
            assert(exe.includes('Sysnative'));
            assert(args.includes('-NonInteractive'));
            assert(args.some(arg => arg.endsWith('wireguard-install.ps1')));
            assert.equal(options.shell, false);
            assert.equal(options.windowsHide, true);
            callback(result.error || null, result.stdout, '');
        } },
    });
    assert.equal(await api.installWireGuard(), 3010);
    result = { error: { code: 1 }, stdout: 'Disconnect all WireGuard tunnels before installing' };
    await assert.rejects(api.installWireGuard(), /Disconnect all WireGuard tunnels/);
    result = { error: { code: 'ETIMEDOUT' } };
    await assert.rejects(api.installWireGuard(), /ETIMEDOUT/);
});
test('uninstall helper reports failures and restart requirements without erasing native exit codes', () => {
    const nsis = fs.readFileSync(path.join(root, 'nsis/extension.nsh'), 'utf8');
    const helper = nsis.match(/!macro runWireGuardCleanup[\s\S]*?!macroend/)[0];
    const resultPops = /Pop \$R7\r?\n[ \t]+Pop \$R8/;
    assert(resultPops.test(helper.replace(/\r?\n/g, '\n')));
    assert(resultPops.test(helper.replace(/\r?\n/g, '\r\n')));
    assert(helper.includes('${If} $R7 == 3010'));
    assert(helper.includes('SetRebootFlag true'));
    assert(helper.includes('${ElseIf} $R7 != 0'));
    assert(helper.includes('SetErrorLevel 1'));
    assert(helper.includes('Abort'));
    assert(!helper.includes('Get-CimInstance'));
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/build.yml'), 'utf8');
    assert(workflow.includes('tests\\wireguard-uninstall-native.ps1'));
});
test('reconnect creates fresh keys with stable device identity after confirmed peer deletion', async () => {
    const f = configFixture();
    await f.api.createConfig(f.profile);
    const first = fs.readFileSync(f.settingsPath.wgConf(), 'utf8');
    await f.api.createConfig(f.profile);
    const second = fs.readFileSync(f.settingsPath.wgConf(), 'utf8');
    assert.notEqual(first, second);
    assert.deepEqual(f.calls.map(c => c.action), ['delete_config', 'get_config', 'delete_config', 'get_config']);
    assert.equal(new Set(f.calls.map(c => c.device)).size, 1);
    assert(second.includes('Endpoint = 203.0.113.1:51820'));
    assert(second.includes('MTU = 1380'));
    assert(!second.includes('AllowedIPs = 0.0.0.0/0'));
    f.api.removeLocalConfig(f.profile);
    assert(!fs.existsSync(f.settingsPath.wgConf()));
});
test('upgrading preserves the existing win label while replacing only its own registered peer', async () => {
    const f = configFixture();
    const label = 'win-1234abcd';
    const identity = JSON.stringify({ label });
    fs.writeFileSync(f.settingsPath.device, identity);
    fs.writeFileSync(f.settingsPath.wgConf(), 'old-private-key');
    await f.api.createConfig(f.profile);
    assert.deepEqual(f.calls.map(c => [c.action, c.device, c.server]), [
        ['delete_config', label, ''],
        ['get_config', label, '203.0.113.1'],
    ]);
    assert.equal(fs.readFileSync(f.settingsPath.device, 'utf8'), identity);
    assert(!fs.readFileSync(f.settingsPath.wgConf(), 'utf8').includes('old-private-key'));
    await f.api.releaseConfig(f.profile);
    f.api.removeLocalConfig(f.profile);
    assert.equal(f.calls[2].action, 'delete_config');
    assert.equal(f.calls[2].device, label);
    assert(!fs.existsSync(f.settingsPath.wgConf()));
    assert.equal(fs.readFileSync(f.settingsPath.device, 'utf8'), identity);
});
test('explicit remote cleanup still requires confirmed deletion acknowledgement', async () => {
    for (const response of [{ deleted: false }, { deleted: true }, { deleted: true, cleanup_confirmed: false }, { success: true }, 'unexpected response']) {
        const f = configFixture(undefined, response);
        await assert.rejects(() => f.api.releaseConfig(f.profile), /did not confirm config deletion/);
        assert.deepEqual(f.calls.map(c => c.action), ['delete_config']);
        assert(!fs.existsSync(f.settingsPath.wgConf()));
    }
});
test('invalid saved device labels cannot become a broad server-side deletion request', async () => {
    for (const label of ['', '!!!', 'win_bad', 'a'.repeat(33)]) {
        const f = configFixture();
        const identity = JSON.stringify({ label });
        fs.writeFileSync(f.settingsPath.device, identity);
        await assert.rejects(() => f.api.createConfig(f.profile), /device identity is invalid/);
        assert.equal(f.calls.length, 0);
        assert.equal(fs.readFileSync(f.settingsPath.device, 'utf8'), identity);
    }
});
test('failed config retrieval cannot start stale local keys', async () => {
    const f = configFixture('get_config');
    fs.writeFileSync(f.settingsPath.wgConf(), 'old-private-key');
    await assert.rejects(() => f.api.createConfig(f.profile));
    assert(!fs.existsSync(f.settingsPath.wgConf()));
    assert.deepEqual(f.calls.map(c => c.action), ['delete_config', 'get_config']);
});
test('switching server releases the old endpoint and pending device peer before replacement', async () => {
    const f = configFixture();
    fs.writeFileSync(f.settingsPath.wgConf(), '[Peer]\nEndpoint = 198.51.100.8:51820\n');
    await f.api.createConfig(f.profile);
    assert.deepEqual(f.calls.map(c => c.server), ['198.51.100.8', '', '203.0.113.1']);
});

function tunnelFixture(states, services = []) {
    const calls = [];
    let lastState = states[0];
    const tunnel = load('app/main/utils/wg-tunnels.js', {
        '../../modules/constants': { settingsFolder: 'C:\\Users\\test\\AppData\\Roaming\\VPNUK' },
        fs: { existsSync: () => false },
        child_process: { spawnSync: (file, args, opts) => {
            assert.equal(opts.shell, false);
            calls.push({ file, args });
            assert.notEqual(file, 'powershell.exe', 'startup service scanning must not depend on PowerShell/CIM');
            if (args[0] === 'query' && args.includes('type=')) {
                return { status: 0, stdout: services.map(s => `SERVICE_NAME: ${s.Name}\r\n`).join('') };
            }
            if (args[0] === 'qc') {
                const service = services.find(s => s.Name === args[1]);
                return service ? { status: 0, stdout: `BINARY_PATH_NAME : ${service.PathName}\r\n` }
                    : { status: 1060, stdout: '' };
            }
            if (args[0] === 'query') {
                if (states.length) lastState = states.shift();
                return lastState === null ? { status: 1060, stdout: 'FAILED 1060' }
                    : { status: 0, stdout: `STATE              : ${lastState} SOME_LOCALIZED_DISPLAY_NAME` };
            }
            return { status: 0, stdout: '' };
        } },
    });
    return { tunnel, calls };
}
test('external WireGuard removal still stops and deletes the owned tunnel through Service Control', () => {
    const f = tunnelFixture([4, 3, 1, null]);
    f.tunnel.stopAndRemoveTunnel('shared', null);
    assert.deepEqual(f.calls.filter(c => c.file === 'sc.exe').map(c => c.args[0]), ['query', 'stop', 'query', 'query', 'delete', 'query']);
    assert(f.calls.every(c => c.file !== 'wireguard.exe'));
});
test('a driver that does not stop is never deleted', () => {
    const f = tunnelFixture([4]);
    assert.throws(() => f.tunnel.stopAndRemoveTunnel('shared', null), /did not stop/);
    assert(!f.calls.some(c => c.args[0] === 'delete'));
});
test('already absent services are harmless; shell metacharacters are rejected', () => {
    const f = tunnelFixture([null]);
    f.tunnel.stopAndRemoveTunnel('shared', null);
    assert.throws(() => f.tunnel.stopAndRemoveTunnel('shared & calc', null));
    assert(!f.calls.some(c => c.args[0] === 'delete'));
});
test('normal session teardown waits for the native uninstaller close event without raw service deletion', async () => {
    const { EventEmitter } = require('events');
    const proc = new EventEmitter();
    const calls = [];
    let present = true;
    const api = load('app/main/utils/wg-tunnels.js', {
        '../../modules/constants': { settingsFolder: 'C:\\VPNUK' },
        fs: { existsSync: () => true },
        child_process: {
            spawnSync: (file, args) => {
                calls.push(args[0]);
                assert.equal(file, 'sc.exe');
                assert.equal(args[0], 'query', 'normal teardown must not invoke raw sc delete');
                return present ? { status: 0, stdout: 'STATE : 1 STOPPED' }
                    : { status: 1060, stdout: 'FAILED 1060' };
            },
            spawn: (file, args, options) => {
                assert.equal(file, 'wireguard.exe');
                assert.deepEqual(json(args), ['/uninstalltunnelservice', 'shared']);
                assert.equal(options.shell, false);
                return proc;
            },
        },
    });
    let complete = false;
    const pending = api.stopSessionTunnel('shared', 'wireguard.exe').then(() => { complete = true; });
    await Promise.resolve();
    assert.equal(complete, false, 'replacement must wait for native process completion');
    present = false;
    proc.emit('close', 0);
    await pending;
    assert(complete);
    assert.deepEqual(calls, ['query', 'query']);
});
test('native uninstall failure with an existing service blocks session replacement', async () => {
    const { EventEmitter } = require('events');
    const proc = new EventEmitter();
    const api = load('app/main/utils/wg-tunnels.js', {
        '../../modules/constants': { settingsFolder: 'C:\\VPNUK' },
        fs: { existsSync: () => true },
        child_process: {
            spawnSync: () => ({ status: 0, stdout: 'STATE : 1 STOPPED' }),
            spawn: () => proc,
        },
    });
    const pending = api.stopSessionTunnel('shared', 'wireguard.exe');
    const check = assert.rejects(pending, /removal is incomplete/);
    proc.emit('close', 1);
    await check;
});
test('service state parsing also works with localized Windows labels', () => {
    const api = load('app/main/utils/wg-tunnels.js', {
        '../../modules/constants': { settingsFolder: 'C:\\VPNUK' },
        child_process: { spawnSync: () => ({
            status: 0, stdout: 'NOM_SERVICE: WireGuardTunnel$shared\n        TYPE               : 10 WIN32_OWN_PROCESS\n        ÉTAT               : 4 EN_COURS\n',
        }) },
    });
    assert.equal(api.serviceState('shared'), 4);
});
test('startup cleanup distinguishes VPNUK config paths from other WireGuard applications', () => {
    const f = tunnelFixture([], [
        { Name: 'WireGuardTunnel$shared', PathName: '"C:\\Program Files\\WireGuard\\wireguard.exe" /tunnelservice "C:\\Users\\test\\AppData\\Roaming\\VPNUK\\shared.conf"' },
        { Name: 'WireGuardTunnel$other', PathName: '"C:\\Program Files\\WireGuard\\wireguard.exe" /tunnelservice "C:\\OtherVPN\\other.conf"' },
    ]);
    assert.deepEqual(json(f.tunnel.findOwnedTunnels()), ['shared']);
});
test('native service discovery handles localized labels without invoking PowerShell', () => {
    const commands = [];
    const api = load('app/main/utils/wg-tunnels.js', {
        '../../modules/constants': { settingsFolder: 'C:\\Users\\test\\AppData\\Roaming\\VPNUK' },
        child_process: { spawnSync: (file, args) => {
            commands.push(args[0]);
            assert.equal(file, 'sc.exe');
            if (args[0] === 'query') return { status: 0, stdout: 'NOM_SERVICE: WireGuardTunnel$shared\r\nNOM_AFFICHAGE: WireGuard Tunnel: shared\r\n' };
            assert.deepEqual(json(args), ['qc', 'WireGuardTunnel$shared']);
            return { status: 0, stdout: 'CHEMIN_BINAIRE : "C:\\Program Files\\WireGuard\\wireguard.exe" /tunnelservice "C:\\Users\\test\\AppData\\Roaming\\VPNUK\\shared.conf"\r\n' };
        } },
    });
    assert.deepEqual(json(api.findOwnedTunnels()), ['shared']);
    assert.deepEqual(commands, ['query', 'qc']);
});
test('service discovery excludes similar folders, nested folders and unrelated command arguments', () => {
    const f = tunnelFixture([], [
        { Name: 'WireGuardTunnel$similar', PathName: '"C:\\WireGuard\\wireguard.exe" /tunnelservice "C:\\Users\\test\\AppData\\Roaming\\VPNUK-Other\\shared.conf"' },
        { Name: 'WireGuardTunnel$nested', PathName: '"C:\\WireGuard\\wireguard.exe" /tunnelservice "C:\\Users\\test\\AppData\\Roaming\\VPNUK\\OtherVPN\\shared.conf"' },
        { Name: 'WireGuardTunnel$argument', PathName: '"C:\\WireGuard\\wireguard.exe" /tunnelservice "C:\\OtherVPN\\shared.conf" "C:\\Users\\test\\AppData\\Roaming\\VPNUK\\shared.conf"' },
    ]);
    assert.deepEqual(json(f.tunnel.findOwnedTunnels()), []);
    assert(!f.calls.some(c => c.args[0] === 'stop' || c.args[0] === 'delete'));
});
test('failed or incomplete service enumeration retains configs instead of pretending cleanup completed', () => {
    for (const status of [5, 234]) {
        const api = load('app/main/utils/wg-tunnels.js', {
            '../../modules/constants': { settingsFolder: 'C:\\VPNUK' },
            fs: { existsSync: () => { throw new Error('must not touch configs after failed enumeration'); } },
            child_process: { spawnSync: (file, args) => {
                assert.equal(file, 'sc.exe');
                assert.equal(args[0], 'query');
                return { status, stdout: 'SERVICE_NAME: WireGuardTunnel$shared\r\n' };
            } },
        });
        assert.throws(() => api.cleanupOwnedTunnels(null), /Could not enumerate/);
    }
});
test('a tunnel removed during native enumeration is harmless but ownership lookup errors block cleanup', () => {
    for (const status of [1060, 5]) {
        const api = load('app/main/utils/wg-tunnels.js', {
            '../../modules/constants': { settingsFolder: 'C:\\VPNUK' },
            child_process: { spawnSync: (file, args) => {
                assert.equal(file, 'sc.exe');
                return args[0] === 'query'
                    ? { status: 0, stdout: 'SERVICE_NAME: WireGuardTunnel$shared\r\n' }
                    : { status, stdout: '' };
            } },
        });
        if (status === 1060) assert.deepEqual(json(api.findOwnedTunnels()), []);
        else assert.throws(() => api.findOwnedTunnels(), /verify WireGuard service ownership/);
    }
});
test('unconfirmed remote deletion blocks fresh key generation rather than consuming another slot', async () => {
    const f = configFixture(undefined, { deleted: true, cleanup_confirmed: false });
    await assert.rejects(() => f.api.createConfig(f.profile), /did not confirm config deletion/);
    assert.deepEqual(f.calls.map(c => c.action), ['delete_config']);
});

function lifecycleFixture({ offlineCleanup = false, stopFails = false, states = [4], nativeOutput = [] } = {}) {
    const events = [];
    const profile = { id: '8a6145bb-e4cd-4bc8-b42e-b7d73cf370aa', credentials: { login: 'test', password: 'test' } };
    const file = constants.settingsPath.wgConf('shared', null, profile.id);
    let installed = true;
    let watcher;
    class Base {
        constructor(profile, hooks) {
            this._logStream = { write: () => {}, end: () => events.push('log-closed') };
            this._connectingHook = hooks.connectingHook;
            this._connectedHook = hooks.connectedHook;
            this._disconnectedHook = hooks.disconnectedHook;
            this._errorHook = hooks.errorHook;
        }
    }
    const { WireGuard } = load('app/main/vpn/WireGuard.js', {
        './VpnBase': Base,
        fs: { existsSync: () => installed },
        '../utils/bypass-routes': { cleanupBypassRoutes: () => events.push('routes-removed') },
        '../utils/wg-diagnostics': {
            createDiagnostics: (exe, tunnel, write) => async () => {
                events.push('native-log-read');
                const lines = nativeOutput.shift() || [];
                for (const line of lines) write(line);
                return lines;
            },
            startupFailure: require('../app/main/utils/wg-diagnostics').startupFailure,
        },
        '../utils/logs': { appendToLog: (id, line) => events.push(`native:${line}`) },
        '../../modules/wg-config': {
            confPath: () => file,
            createConfig: async () => { events.push('new-config'); return { file, server: '203.0.113.1' }; },
            removeLocalConfig: () => events.push('keys-removed'),
            releaseConfig: async () => {
                events.push('remote-release');
                if (offlineCleanup) throw new Error('Offline');
            },
        },
        '../utils/wg-tunnels': {
            serviceState: () => states.length > 1 ? states.shift() : states[0],
            stopSessionTunnel: async (name, exe) => {
                events.push(exe ? 'stop-with-exe' : 'stop-without-exe');
                if (stopFails) throw new Error('Service did not stop');
            },
            cleanupOwnedTunnels: () => events.push('orphans-cleaned'),
        },
        child_process: { spawnSync: (_, args) => {
            if (args[0] === '/installtunnelservice') {
                const name = path.basename(args[1], '.conf');
                // Mirror WireGuard for Windows conf.TunnelNameIsValid, not an
                // unconditional success that hides invalid real-profile names.
                if (!/^[a-zA-Z0-9_=+.-]{1,32}$/.test(name)) return { status: 1 };
                events.push('service-installed');
            }
            return { status: 0, stdout: 'InstallationDirectory REG_SZ C:\\WireGuard' };
        } },
    }, {
        setInterval: callback => { watcher = callback; return 1; }, clearInterval: () => {},
        setTimeout: callback => { callback(); },
    });
    const vpn = new WireGuard(profile, {
        connectingHook: () => events.push('connecting'),
        connectedHook: () => events.push('connected'),
        disconnectedHook: intentional => events.push(intentional ? 'disconnected' : 'dropped'),
        errorHook: error => events.push(`error:${error.message}`),
    });
    return { vpn, events, removeExternalApp: () => { installed = false; }, tick: () => watcher() };
}
test('WireGuard serializes connect/disconnect and deletes keys only after stopping the driver', async () => {
    const f = lifecycleFixture();
    const connect = f.vpn.connect();
    const disconnect = f.vpn.disconnect();
    await Promise.all([connect, disconnect]);
    assert.equal(f.vpn.getConnectionStatus(), 'Disconnected');
    assert(f.events.indexOf('new-config') < f.events.indexOf('service-installed'));
    assert(f.events.indexOf('connected') < f.events.indexOf('keys-removed'));
    assert(f.events.indexOf('keys-removed') < f.events.indexOf('remote-release'));
    assert(f.events.includes('disconnected'));
    assert(!f.events.includes('orphans-cleaned'), 'normal connects must not sweep all profiles');
    assert(f.events.indexOf('native-log-read') < f.events.indexOf('keys-removed'));
});
test('slow adapter startup is awaited asynchronously beyond the former ten-second window', async () => {
    const f = lifecycleFixture({ states: [...Array(24).fill(2), 4] });
    await f.vpn.connect();
    assert.equal(f.vpn.getConnectionStatus(), 'Connected');
    await f.vpn.disconnect();
});
test('native adapter failure is captured before cleanup and reported without blaming credentials', async () => {
    const failure = '[TUN] [shared] Unable to create network adapter: Error creating adapter: The device is not ready for use.';
    const f = lifecycleFixture({ states: [1], nativeOutput: [[], [failure]] });
    await assert.rejects(() => f.vpn.connect(), /Windows network adapter/);
    assert(!f.events.includes('connected'));
    assert(f.events.indexOf(`native:${failure}`) < f.events.indexOf('keys-removed'));
    assert(f.events.some(event => event.includes('device is not ready')));
});
test('old native adapter errors do not make a new successful session fail', async () => {
    const failure = '[TUN] [shared] Unable to create network adapter: Error creating adapter: The device is not ready for use.';
    const f = lifecycleFixture({ nativeOutput: [[failure], []] });
    await f.vpn.connect();
    assert.equal(f.vpn.getConnectionStatus(), 'Connected');
    await f.vpn.disconnect();
});
test('external uninstall while connected triggers watcher cleanup without wireguard.exe', async () => {
    const f = lifecycleFixture();
    await f.vpn.connect();
    f.removeExternalApp();
    f.tick();
    await f.vpn.disconnect(); // queue waits for watcher cleanup as well
    assert(f.events.includes('stop-without-exe'));
    assert(f.events.includes('keys-removed'));
    assert(f.events.includes('dropped'));
});
test('an unsuccessful driver stop does not delete keys or report a clean disconnect', async () => {
    const f = lifecycleFixture();
    await f.vpn.connect();
    const other = lifecycleFixture({ stopFails: true });
    await assert.rejects(() => other.vpn.connect());
    assert(!other.events.includes('keys-removed'));
    assert(!other.events.includes('disconnected'));
    await f.vpn.disconnect();
});
test('offline remote deletion still removes local keys and reports pending server cleanup', async () => {
    const f = lifecycleFixture({ offlineCleanup: true });
    await f.vpn.connect();
    await f.vpn.disconnect();
    assert(f.events.includes('keys-removed'));
    assert(f.events.includes('remote-release'));
    assert(f.events.some(event => event.includes('Server-side cleanup could not finish')));
    assert.equal(f.vpn.getConnectionStatus(), 'Disconnected');
});
test('profile hydration completes before observing; nested edits and explicit saves are immediate', () => {
    const disk = new Map([['profiles', JSON.stringify({ profiles: { OpenVPN: [{ id: 'saved', label: 'Saved', credentials: { login: 'old' } }] } })]]);
    const writes = [];
    class Store {
        get(key) { return disk.get(key); }
        set(key, value) { writes.push(key); disk.set(key, value); }
    }
    const persistor = load('app/renderer/domain/store/persistence/persistor.js', {
        'electron-store': Store,
        mobx,
        './migrator': (name, data) => data,
    }).default;
    const store = mobx.observable({ profiles: { OpenVPN: [{ id: 'default', label: 'Default' }] } });
    persistor(store, 'profiles', ['profiles']);
    assert.equal(store.profiles.OpenVPN[0].id, 'saved');
    assert.equal(JSON.parse(disk.get('profiles')).profiles.OpenVPN[0].id, 'saved');
    store.profiles.OpenVPN[0].credentials.login = 'changed-without-disconnecting';
    assert.equal(JSON.parse(disk.get('profiles')).profiles.OpenVPN[0].credentials.login, 'changed-without-disconnecting');
    store.profiles.OpenVPN.push({ id: 'new', label: 'New before forced exit' });
    assert.equal(JSON.parse(disk.get('profiles')).profiles.OpenVPN.length, 2);
    store.saveNow();
    assert(writes.length >= 4);
    const restarted = mobx.observable({ profiles: {} });
    persistor(restarted, 'profiles', ['profiles']);
    assert.equal(restarted.profiles.OpenVPN[1].id, 'new');
});
test('explicit Save Profile reports disk write errors rather than claiming success', () => {
    class Store { get() {} set() { throw new Error('Disk full'); } }
    const persistor = load('app/renderer/domain/store/persistence/persistor.js', {
        'electron-store': Store, mobx, './migrator': (_, value) => value,
    }).default;
    const store = mobx.observable({ profiles: {} });
    persistor(store, 'profiles', ['profiles']);
    assert.throws(() => store.saveNow(), /Disk full/);
});
test('bypass routes are bound to the physical interface and recovered without touching other routes', () => {
    const folder = temp();
    const scripts = [];
    const api = load('app/main/utils/bypass-routes.js', {
        '../../modules/constants': { settingsFolder: folder },
        child_process: { spawnSync: (file, args, options) => {
            assert.equal(options.shell, false);
            const script = Buffer.from(args[args.length - 1], 'base64').toString('utf16le');
            scripts.push(script);
            return { status: 0, stdout: script.includes(').InterfaceIndex') ? '7' : script.includes(').Count') ? '0' : '' };
        } },
    });
    api.installBypassRoutes(['192.0.2.1'], '192.168.1.1');
    const journal = path.join(folder, 'bypass-routes.json');
    assert.equal(JSON.parse(fs.readFileSync(journal))[0].index, 7);
    api.cleanupBypassRoutes();
    assert.deepEqual(JSON.parse(fs.readFileSync(journal)), []);
    assert(scripts.some(s => s.includes('New-NetRoute') && s.includes('-InterfaceIndex 7') && s.includes('-PolicyStore ActiveStore')));
    assert(scripts.some(s => s.includes('Remove-NetRoute') && s.includes('-NextHop') && s.includes('RouteMetric -eq 3')));
});

(async () => {
    let failures = 0;
    for (const item of tests) {
        try { await item.fn(); console.log(`PASS ${item.name}`); }
        catch (error) { failures++; console.error(`FAIL ${item.name}\n${error.stack}`); }
    }
    for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true });
    console.log(`${tests.length - failures}/${tests.length} checks passed.`);
    process.exitCode = failures ? 1 : 0;
})();
