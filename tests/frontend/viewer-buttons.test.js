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

    // ── Names, previews, phone layout ──
    const i18nSrc = read('frontend/js/i18n.js');
    const keys = ['btn_close', 'btn_search', 'btn_3d', 'btn_basemap', 'btn_print', 'btn_share', 'btn_prev', 'btn_next', 'swipe_hint', 'cesium_missing', 'cesium_error'];
    const short = keys.filter(k => (i18nSrc.match(new RegExp(`'viewer\\.${k}':`, 'g')) || []).length !== 5);
    check('every viewer button has a name in the five languages', short.length === 0, short.join());
    check('the swipe hint is no longer fixed in English', !viewerSrc.includes('Swipe to navigate'));
    check('3D messages go through the translations', !/App\.toast\('(CesiumJS|Errore)/.test(viewerSrc));

    const thumbSrc = viewerSrc.slice(viewerSrc.indexOf('    _basemapThumb(basemap) {'), viewerSrc.indexOf('    _setupBasemapSelector(basemaps) {'));
    const thumb = new Function(`return ({ _slides: [{ map_center: { lng: 12.33, lat: 45.44 } }], ${thumbSrc.trim().replace(/,\s*$/, '')} })`)();
    check('preview of a tiled basemap is the tile over the story',
        thumb._basemapThumb({ url: 'https://t.example/{z}/{x}/{y}.png' }) === 'https://t.example/6/34/22.png',
        thumb._basemapThumb({ url: 'https://t.example/{z}/{x}/{y}.png' }));
    check('ESRI order (z/y/x) is respected',
        thumb._basemapThumb({ url: 'https://e.example/tile/{z}/{y}/{x}' }) === 'https://e.example/tile/6/22/34');
    check('a picture set by the administrator wins', thumb._basemapThumb({ thumbnail: '/uploads/t.png', url: 'https://t.example/{z}/{x}/{y}.png' }) === '/uploads/t.png');
    check('a WMS has no preview', thumb._basemapThumb({ url: 'https://w.example/wms?bbox={bbox-epsg-3857}' }) === null);
    check('a template that cannot be filled has no preview', thumb._basemapThumb({ url: 'https://t.example/{z}/{x}/{y}.png?key={key}' }) === null);
    check('previews carry no inline handler', !/<img[^>]*onerror/.test(viewerSrc.slice(viewerSrc.indexOf('    _setupBasemapSelector(basemaps) {'), viewerSrc.indexOf('    // ── Keyboard'))));

    const ecss = read('frontend/css/editor.css');
    check('on a phone the legend goes under the comparison labels', /#story-viewer:has\(\.map-compare-label\) \.viewer-legend \{\s*top: 108px;/.test(ecss));

    // ── Finger-sized buttons on a phone ──
    const scss = read('frontend/css/style.css');
    const bar = (scss.match(/#viewer-toolbar \.btn \{[^}]*\}/) || [''])[0];
    check('toolbar buttons are finger-sized on a phone', /min-width:\s*40px/.test(bar) && /min-height:\s*40px/.test(bar), bar.slice(0, 80));
    const phone = css.slice(css.indexOf('    #viewer-toolbar { padding: 0 8px; }'), css.indexOf('STORY THEMES'));
    check('previous and next sit in a row on a phone', /#viewer-nav \{[^}]*flex-direction:\s*row/.test(phone));
    check('the search box stays inside the screen on a phone', /\.viewer-geocode-input \{[^}]*left:\s*8px;[^}]*right:\s*8px;[^}]*width:\s*auto/.test(phone));
    check('the card stays clear of the bottom buttons on a phone', /\.viewer-slide \{\s*padding: 60px 12px 72px;/.test(css));
    check('the index joins that row on a phone', /\.viewer-toc-btn \{ bottom: 16px; right: 108px;/.test(css));

    console.log(failures ? `\n${failures} FAILED` : '\nALL VIEWER BUTTON CHECKS PASSED');
    process.exit(failures ? 1 : 0);
})();
