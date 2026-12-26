/**
 * The viewer's buttons: copying a link must say the truth about whether it
 * worked, the toolbar must not vanish from under the pointer, a closed story
 * must open again, and the index button must stay off the other controls.
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const REPO = path.resolve(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(REPO, f), 'utf8');

let failures = 0;
const check = (name, cond, extra) => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || extra === undefined ? '' : '  -> ' + extra}`);
    if (!cond) failures++;
};

const appSrc = read('frontend/js/app.js');
const viewerSrc = read('frontend/js/viewer.js');
const css = read('frontend/css/viewer.css');

// ── Copying: App.copyText and App.copyLink, lifted out of app.js ──
const method = (name) => {
    const start = appSrc.indexOf(`    async ${name}(`);
    const end = appSrc.indexOf('\n    },', start);
    return appSrc.slice(start, end + 6).trim().replace(/,$/, '');
};
const build = (w) => w.eval(`({ ${method('copyText')}, ${method('copyLink')},
    toasts: [], prompts: [],
    toast(m, t) { this.toasts.push([m, t]); },
    prompt(l, v) { this.prompts.push(v); },
})`);
const page = (secure) => {
    const w = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', url: 'https://example.org/' }).window;
    w.isSecureContext = secure;
    w.I18n = { t: k => k };
    return w;
};

(async () => {
    // HTTPS, clipboard granted
    let w = page(true);
    let written = null;
    Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async (t) => { written = t; } }, configurable: true });
    let app = build(w);
    check('HTTPS: the link goes to the clipboard', await app.copyLink('https://x/#/view/1') === true && written === 'https://x/#/view/1');
    check('HTTPS: success is announced', app.toasts.length === 1 && app.toasts[0][1] === 'success');

    // Plain HTTP: no navigator.clipboard at all
    w = page(false);
    let copied = null;
    w.document.execCommand = (cmd) => { copied = cmd === 'copy' ? w.document.activeElement.value : null; return true; };
    app = build(w);
    check('HTTP: falls back to a selected field', await app.copyText('http://x/#/view/2') === true && copied === 'http://x/#/view/2', copied);
    check('HTTP: the helper field is removed', w.document.querySelectorAll('textarea').length === 0);

    // HTTPS, but the browser refuses (permission, unfocused document)
    w = page(true);
    Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied'); } }, configurable: true });
    w.document.execCommand = () => true;
    app = build(w);
    check('refused clipboard: the fallback still copies', await app.copyText('u') === true);

    // Nothing works: the link is shown, and no success is claimed
    w = page(false);
    w.document.execCommand = () => false;
    app = build(w);
    const done = await app.copyLink('http://x/#/view/3');
    check('no way to copy: reports failure', done === false);
    check('no way to copy: no "copied" message', app.toasts.length === 0, JSON.stringify(app.toasts));
    check('no way to copy: the link is shown to copy by hand', app.prompts[0] === 'http://x/#/view/3');

    // ── Wiring ──
    check('viewer share button uses the checked copy', /viewer-share-btn'\)\.onclick[\s\S]{0,300}App\.copyLink\(url\)/.test(viewerSrc));
    const raw = ['app.js', 'viewer.js', 'editor.js', 'dashboard.js', 'story-extras.js', 'media-library.js']
        .filter(f => f !== 'app.js' && /navigator\.clipboard/.test(read('frontend/js/' + f)));
    check('no unchecked clipboard call left outside App.copyText', raw.length === 0, raw.join());

    const hide = viewerSrc.slice(viewerSrc.indexOf('    _autoHideToolbar() {'), viewerSrc.indexOf('    _slideBounds(slide) {'));
    check('toolbar stays while the pointer is on it', hide.includes("toolbar.matches(':hover')"));
    check('toolbar stays during keyboard use', hide.includes(':focus-visible'));
    check('toolbar comes back on touch and on a key', hide.includes("'touchstart'") && hide.includes("'keydown'"));

    const close = appSrc.slice(appSrc.indexOf("getElementById('viewer-close')?.addEventListener"), appSrc.indexOf('_handleHash() {'));
    check('closing a story clears its address, so it can open again', close.includes("startsWith('#/view/')") && close.includes('replaceState'));

    const toc = css.match(/\.viewer-toc-btn \{[^}]*\}/)[0];
    check('index button no longer sits on the toolbar', /bottom:\s*\d+px/.test(toc) && !/top:\s*16px/.test(toc), toc.slice(0, 80));
    check('zoom buttons clear of the toolbar', /#viewer-map \.maplibregl-ctrl-top-right \{ top: 96px; \}/.test(css));

    console.log(failures ? `\n${failures} FAILED` : '\nALL VIEWER BUTTON CHECKS PASSED');
    process.exit(failures ? 1 : 0);
})();
