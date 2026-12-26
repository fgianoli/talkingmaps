/**
 * Defects found by driving the running application in a browser.
 *
 * None of these showed up in the suites that read the code: each needed real
 * events, a real map or a real database to appear. The checks here pin the fix
 * for each one at the smallest level that would have caught it.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const REPO = path.resolve(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(REPO, f), 'utf8');

let failures = 0;
const check = (name, cond, extra) => {
    if (cond) console.log('  PASS  ' + name);
    else { console.log('  FAIL  ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); failures++; }
};

/** Load a browser script that declares one global object and hand that object back. */
const load = (file, name, globals = {}) => {
    const ctx = vm.createContext({ console, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams, ...globals });
    vm.runInContext(read(file) + `\n;this.__out = ${name};`, ctx);
    return ctx.__out;
};

// ── The first slide of a story that has layers ──
console.log('\nwhenReady with two waiters');

// Two callers wait for the style: the layers and the first slide. The first one
// adds sources, which makes the style "not loaded" again before the second has
// run, and no further "styledata" follows. The second waited for ever and the
// story opened on an empty cover.
{
    const TmMap = load('frontend/js/map.js', 'TmMap', { maplibregl: {}, document: {} });
    const listeners = {};
    let loaded = true;
    const map = {
        isStyleLoaded: () => loaded,
        on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
        off: (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); },
    };
    const fire = ev => (listeners[ev] || []).slice().forEach(fn => fn());
    TmMap._map = map;
    loaded = false;
    const ran = [];
    TmMap.whenReady(() => { ran.push('layers'); loaded = false; });   // adding sources unloads the style
    TmMap.whenReady(() => { ran.push('first slide'); });
    loaded = true;
    fire('styledata');
    check('the first waiter runs on styledata', ran.join() === 'layers', ran);
    loaded = true;                 // the sources finish loading: only "idle" announces it
    fire('idle');
    check('the second waiter runs when the map settles', ran.join() === 'layers,first slide', ran);
    check('no listener is left behind', Object.values(listeners).every(l => l.length === 0),
        Object.fromEntries(Object.entries(listeners).map(([k, v]) => [k, v.length])));

    // ── Marker icons written the old way ──
    console.log('\nMarker icons');
    const old = TmMap._parseIcon('bi-geo-alt-fill|md|pin');
    check('a "bi-" prefix is not doubled', old.icon === 'geo-alt-fill', old);
    check('short size and shape names are understood', old.size === 'medium' && old.shape === 'circle', old);
    const current = TmMap._parseIcon('star-fill|large|diamond');
    check('the current format is untouched', current.icon === 'star-fill' && current.size === 'large' && current.shape === 'diamond', current);

    // ── WMS tiles ──
    console.log('\nWMS tile URL');
    const wms = TmMap._buildWmsUrl('https://example.org/wms', { layers: 'a:b' });
    check('the bounding-box placeholder survives for MapLibre to fill in', wms.endsWith('{bbox-epsg-3857}') && !/%7Bbbox/i.test(wms), wms);
    const target = decodeURIComponent(wms.split('url=')[1].replace('{bbox-epsg-3857}', '1,2,3,4'));
    check('once filled in, the proxied URL is a valid GetMap', /^https:\/\/example\.org\/wms\?SERVICE=WMS&.*LAYERS=a%3Ab.*&BBOX=1,2,3,4$/.test(target), target);
    const withQuery = TmMap._buildWmsUrl('https://example.org/ows?map=x', { layers: 'l' });
    check('a base URL that already has a query is extended, not broken', decodeURIComponent(withQuery).includes('ows?map=x&SERVICE=WMS'), withQuery);
}

// ── Undo ──
console.log('\nUndo and redo');
{
    const U = load('frontend/js/undo.js', 'UndoManager');
    U.reset();
    // The editor snapshots BEFORE each change: A, then A1, and the present is A2
    U.push(['A']); U.push(['A1']);
    const u1 = U.undo(['A2']);
    const u2 = U.undo(['A1']);
    check('undo steps back one change at a time', u1[0] === 'A1' && u2[0] === 'A', [u1, u2]);
    check('there is nothing before the first state', U.canUndo() === false);
    const r1 = U.redo(), r2 = U.redo();
    check('redo returns to the state undo started from', r1[0] === 'A1' && r2[0] === 'A2', [r1, r2]);
    check('and stops there', U.canRedo() === false);
    U.undo(['A2']);                 // back to A1
    U.push(['A1']);                 // a new change is about to be made from A1
    check('a change after an undo does not leave a duplicate step', U._history.length === 2 && U._pointer === 1, U._history);
}

// ── Legend classes ──
console.log('\nLegend for data-driven colours');
{
    const src = read('frontend/js/viewer.js');
    const body = src.slice(src.indexOf('    _legendClasses(expr) {'), src.indexOf('    // ── Drawn Features'));
    const fn = vm.runInNewContext(`({ ${body.trim().replace(/,\s*$/, '')} })`, { I18n: { getLang: () => 'it' } })._legendClasses;
    const step = fn(['step', ['get', 'ettari'], '#a', 250, '#b', 500, '#c']);
    check('a graduated colour becomes one row per class', step && step.length === 3 && step[0].label === '< 250' && step[1].label === '250 – 500' && step[2].label === '≥ 500', step);
    const match = fn(['match', ['get', 'tipo'], 'bosco', '#0a0', 'lago', '#00a', '#999']);
    check('a categorised colour becomes one row per value', match && match.map(m => m.label).join() === 'bosco,lago', match);
    check('a plain colour is left to the caller', fn('#ff0000') === null);
    check('an expression it cannot read is not guessed at', fn(['case', ['has', 'x'], '#f00', '#0f0']) === null);
}

// ── Things only readable in the source ──
console.log('\nSource-level guards');
{
    const slidesPy = read('backend/routers/slides.py');
    check('a slide update tells "sent as null" from "not sent"', /model_fields_set/.test(slidesPy));
    check('a template slide keeps its animation', /class SlideCreate[\s\S]*?map_animation/.test(slidesPy));

    const storiesPy = read('backend/routers/stories.py');
    check('duplicate, import and restore share one slide writer', (storiesPy.match(/await insert_slide\(/g) || []).length === 3);
    check('the export goes through the JSON encoder', /JSONResponse\(content=jsonable_encoder\(export\)/.test(storiesPy));
    // Deleting a story stays the author's (or an admin's) alone; reading, exporting
    // and snapshotting follow the shared access rule.
    check('export, versions and templates no longer check ownership by author_id alone',
        !/(SELECT \* FROM stories|UPDATE stories SET settings)[^"]*AND author_id = :uid/.test(storiesPy));

    const copyPy = read('backend/core/story_copy.py');
    for (const col of ['map_bounds', 'basemap_id', 'map_config', 'audio_url', 'audio_autoplay']) {
        check('the slide writer carries ' + col, new RegExp('\\b' + col + '\\b').test(copyPy));
    }

    const migrations = fs.readdirSync(path.join(REPO, 'backend/migrations')).map(f => read('backend/migrations/' + f)).join('\n');
    check('no data-database table references users, which lives in the other database',
        !/REFERENCES\s+users/i.test(migrations.replace(/--.*$/gm, '')));

    const editor = read('frontend/js/editor.js');
    check('saving a slide targets the slide the panel shows', /this\._slides\.find\(s => s\.id === this\._propsSlideId\)/.test(editor));
    check('per-slide layer visibility is part of the save', /updates\.layer_visibility = slide\.layer_visibility/.test(editor));
    check('no dialog is wired after it has been awaited',
        !/await App\.modal\(\{[\s\S]{0,6000}?\n        \}\);\n\n        \/\/[^\n]*\n        setTimeout\(/.test(editor));
    check('the editor names the map module correctly', !/\bTMap\./.test(editor));

    const app = read('frontend/js/app.js');
    check('App.modal calls onReady', /opts\.onReady\(el\)/.test(app));

    const cesium = read('frontend/js/cesium3d.js');
    check('the globe has imagery and terrain that need no account', /_OPEN_IMAGERY/.test(cesium) && /_OPEN_TERRAIN/.test(cesium));

    const css = read('frontend/css/style.css');
    check('the phone layout no longer forces a dark card under dark text', !/rgba\(13, 17, 23, 0\.85\) !important/.test(css));
}

// ── The demo stories ──
console.log('\nDemo stories');
{
    const dir = path.join(REPO, 'backend/demo');
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
        const demo = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        const keys = new Set((demo.layers || []).map(l => l.key));
        const text = JSON.stringify(demo);
        const assets = [...text.matchAll(/"(\/img\/demo\/[^"]+)"/g)].map(m => m[1]);
        const missing = assets.filter(a => !fs.existsSync(path.join(REPO, 'frontend', a)));
        check(file + ': every image it names is in the repository', missing.length === 0, missing);
        const badRefs = [];
        (demo.slides || []).forEach((s, i) => {
            Object.keys(s.layer_visibility || {}).forEach(k => { if (!keys.has(k)) badRefs.push(`slide ${i}: ${k}`); });
            const tl = s.map_config?.timeline;
            if (tl && !keys.has(tl.layer_key)) badRefs.push(`slide ${i} timeline: ${tl.layer_key}`);
            (s.markers || []).forEach(m => { if (/^bi-|\|md\||\|pin$/.test(m.icon || '')) badRefs.push(`slide ${i} marker icon: ${m.icon}`); });
        });
        check(file + ': layers and marker icons are referenced correctly', badRefs.length === 0, badRefs);
        check(file + ': nothing in it is labelled as invented data any more, or it says so honestly',
            !/Non sono misure reali|Valore di esempio|generati per la dimostrazione/.test(text));
    }
}

console.log('\n' + (failures ? failures + ' FAILURE(S)' : 'ALL RUNTIME AUDIT CHECKS PASSED'));
process.exit(failures ? 1 : 0);
