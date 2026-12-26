/**
 * PMTiles layers, comparison between layers, slide legends, framing by extent.
 *
 * A raster the author coloured in advance arrives as one PMTiles file. It needs
 * its own source, a place in a comparison (two dates of the same product on the
 * two sides of the divider, not just two basemaps), and a legend the author
 * writes, because an image has no symbols the viewer could read one from. The
 * demo story of the Venice lagoon uses all of it, and is checked here too.
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const REPO = path.resolve(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(REPO, f), 'utf8');

const dom = new JSDOM(`<!doctype html><html><body>
    <div id="story-viewer"><div id="viewer-map-container" style="width:1000px;height:700px"><div id="viewer-map"></div></div></div>
</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.org/app/' });
const w = dom.window;

let failures = 0;
const check = (name, cond, extra) => {
    if (cond) console.log('  PASS  ' + name);
    else { console.log('  FAIL  ' + name + (extra !== undefined ? ' -> ' + extra : '')); failures++; }
};

const stub = `
window.__maps = [];
window.__protocols = {};
class FakeMap {
    constructor(opts) { this.opts = opts || {}; this._on = {}; window.__maps.push(this); }
    isStyleLoaded() { return true; }
    on(ev, cb) { (this._on[ev] = this._on[ev] || []).push(cb); }
    off(ev, cb) { this._on[ev] = (this._on[ev] || []).filter(f => f !== cb); }
    once() {}
    addSource(id, cfg) { (this.sources = this.sources || {})[id] = cfg; }
    getSource(id) { return (this.sources || {})[id]; }
    addLayer(def) { (this.layers = this.layers || {})[def.id] = def; }
    getLayer(id) { return (this.layers || {})[id]; }
    setLayoutProperty() {} setPaintProperty() {} addControl() {}
    getCenter() { return { lng: 12.3, lat: 45.4 }; }
    getZoom() { return 10; } getBearing() { return 0; } getPitch() { return 0; }
    getBounds() { return { getWest: () => 12, getSouth: () => 45, getEast: () => 13, getNorth: () => 46 }; }
    getContainer() { return document.getElementById('viewer-map'); }
    getStyle() { return { layers: [], sources: {} }; }
    setStyle() {} remove() { this.removed = true; } resize() {}
    flyTo() {} easeTo() {} jumpTo() {}
    fitBounds(b, o) { this.fitted = { b, o }; }
}
window.maplibregl = {
    Map: FakeMap,
    addProtocol: (name, fn) => { window.__protocols[name] = fn; },
    NavigationControl: class {}, ScaleControl: class {}, AttributionControl: class {},
    Marker: class { setLngLat() { return this; } addTo() { return this; } setPopup() { return this; } remove() {} },
    Popup: class { setHTML() { return this; } },
};
window.App = { escHtml: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') };
`;
w.eval(stub);
w.eval([read('frontend/js/i18n.js'), read('frontend/js/map.js'), read('frontend/js/viewer.js'),
    'window.I18n = I18n; window.TmMap = TmMap; window.StoryViewer = StoryViewer; I18n.init(); I18n.setLang("it");'].join('\n;\n'));
const { TmMap, StoryViewer } = w;

// ── PMTiles source ──
console.log('\nPMTiles source');
check('no library, no source', TmMap._pmtilesSource({ url: '/img/a.pmtiles' }) === null);
w.eval(`window.pmtiles = { Protocol: class { constructor() { this.tile = async (params) => (params.url.includes('missing') ? { data: null } : { data: new Uint8Array([1, 2, 3]) }); } } };`);
const raster = TmMap._pmtilesSource({ url: '/img/demo/a.pmtiles', attribution: 'Somebody' });
check('protocol registered once the library is there', typeof w.__protocols.pmtiles === 'function');
check('raster by default', raster && raster.type === 'raster', JSON.stringify(raster));
check('root path made absolute', raster.url === 'pmtiles://https://example.org/img/demo/a.pmtiles', raster.url);
check('512 px tiles unless told otherwise', raster.tileSize === 512);
check('attribution carried', raster.attribution === 'Somebody');
const vector = TmMap._pmtilesSource({ url: 'https://tiles.example/v.pmtiles', sourceLayer: 'roads' });
check('vector when a source layer is named', vector.type === 'vector' && vector.tileSize === undefined, JSON.stringify(vector));
check('absolute address kept', vector.url === 'pmtiles://https://tiles.example/v.pmtiles');
const pending = [];
pending.push(w.__protocols.pmtiles({ url: 'pmtiles://x/missing/1/2/3', type: 'image' }).then(r =>
    check('a tile the archive does not hold becomes a transparent image', r.data && r.data.byteLength > 40, String(r.data && r.data.byteLength))));
pending.push(w.__protocols.pmtiles({ url: 'pmtiles://x/there/1/2/3', type: 'image' }).then(r =>
    check('a tile it holds is passed on untouched', r.data.length === 3)));
check('counted among the image layers', TmMap.RASTER_TYPES.includes('pmtiles'));
check('no image source for a vector archive', TmMap._rasterSourceSpec('pmtiles', { url: '/v.pmtiles', sourceLayer: 'x' }) === null);
check('no image source for GeoJSON', TmMap._rasterSourceSpec('geojson', { data: {} }) === null);
const xyz = TmMap._rasterSourceSpec('xyz', { url: 'https://t/{z}/{x}/{y}.png', maxzoom: 12 });
check('XYZ source for the comparison map', xyz.type === 'raster' && xyz.maxzoom === 12 && xyz.tiles[0].includes('{z}'));

// ── Adding the layer to the map ──
console.log('\nPMTiles layer on the map');
TmMap.init('viewer-map', { basemaps: [{ id: 1, name: 'Base', type: 'xyz', url: 'https://b/{z}/{x}/{y}.png' }] });
const main = w.__maps[0];
TmMap.addLayer({ id: 7, layer_type: 'pmtiles', source_config: { url: '/img/r.pmtiles' }, style_config: { paint: { 'raster-opacity': 1 } } });
check('raster source added', main.sources['layer-7']?.type === 'raster');
check('raster layer added', main.layers['layer-7']?.type === 'raster');
TmMap.addLayer({ id: 8, layer_type: 'pmtiles', source_config: { url: '/img/v.pmtiles', sourceLayer: 'lines' }, style_config: { type: 'line', paint: { 'line-color': '#f00' } } });
check('vector archive drawn with its source layer', main.layers['layer-8']?.type === 'line' && main.layers['layer-8']['source-layer'] === 'lines',
    JSON.stringify(main.layers['layer-8']));
check('the extent is part of the map state', JSON.stringify(TmMap.getState().bounds) === '[12,45,13,46]');

// ── Comparison between layers ──
console.log('\nComparison between layers');
// jsdom lays nothing out: give the map the width a browser would
Object.defineProperty(w.document.getElementById('viewer-map-container'), 'offsetWidth', { value: 1000, configurable: true });
TmMap.enableCompare({ id: 1, name: 'Base', type: 'xyz', url: 'https://b/{z}/{x}/{y}.png' }, {
    layers: [
        { id: 7, layer_type: 'pmtiles', source_config: { url: '/img/r.pmtiles' }, style_config: {}, opacity: 0.8 },
        { id: 9, layer_type: 'geojson', source_config: { data: {} }, style_config: {} },
    ],
    leftLabel: 'Prima', rightLabel: 'Dopo <b>', startX: 700, handleY: 180,
});
const cmp = w.__maps[w.__maps.length - 1];
check('second map created', cmp !== main && TmMap._compareMap === cmp);
check('image layer in the second map', cmp.opts.style.sources['compare-layer-7']?.url?.startsWith('pmtiles://'));
check('its opacity applied', cmp.opts.style.layers.find(l => l.id === 'compare-layer-7')?.paint['raster-opacity'] === 0.8);
check('a vector layer is left out', !cmp.opts.style.sources['compare-layer-9']);
check('basemap under it', cmp.opts.style.layers[0].id === 'basemap-tiles');
const labels = [...w.document.querySelectorAll('.map-compare-label')].map(l => l.textContent);
check('labels from the slide, as text', labels[0] === 'Prima' && labels[1] === 'Dopo <b>', JSON.stringify(labels));
const divider = w.document.querySelector('.map-compare-divider');
check('divider starts where asked', divider.style.left === '700px', divider.style.left);
check('handle placed where the map is free', divider.querySelector('.map-compare-handle').style.top === '180px');
check('divider reachable by keyboard', divider.tabIndex === 0 && divider.getAttribute('role') === 'slider');
divider.parentElement.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 700 });
divider.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowLeft' }));
check('arrow key moves it', divider.style.left === '650px', divider.style.left);
divider.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'End' }));
check('End stops short of the edge', divider.style.left === '960px', divider.style.left);
check('position announced', divider.getAttribute('aria-valuenow') === '96');
let pageTurns = 0;
const onDocKey = () => { pageTurns++; };
w.document.addEventListener('keydown', onDocKey);
divider.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
divider.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
w.document.removeEventListener('keydown', onDocKey);
check('its arrows do not reach the page-turning keys of the story', pageTurns === 1, String(pageTurns));
divider.getBoundingClientRect = () => ({ left: 498, top: 0, width: 4, bottom: 700, right: 502, height: 700 });
check('a fingertip beside the divider counts as on it', TmMap.compareHit(520, 300) === true);
check('further away does not', TmMap.compareHit(560, 300) === false);
TmMap.compareMoveTo(300);
check('moved to where the finger is', divider.style.left === '300px', divider.style.left);
TmMap.disableCompare();
check('torn down', cmp.removed === true && !w.document.querySelector('.map-compare-divider'));
check('no divider, nothing to hit', TmMap.compareHit(300, 300) === false);

console.log('\nWhich layers the right-hand side shows');
StoryViewer._data = { layers: [
    { layer_id: 1, layer_type: 'pmtiles', source_config: { url: '/a.pmtiles' }, style_config: { paint: { 'raster-opacity': 1 } }, opacity: 1 },
    { layer_id: 2, layer_type: 'pmtiles', source_config: { url: '/b.pmtiles' }, style_config: {}, custom_style: { paint: { 'raster-opacity': 0.5 } }, opacity: 1 },
    { layer_id: 3, layer_type: 'xyz', source_config: { url: 'x' }, style_config: {}, opacity: 1 },
] };
const picked = StoryViewer._compareLayers({ layer_visibility: { 1: true, 2: { visible: true, opacity: 0.4 }, 3: { visible: false } } });
check('only the layers switched on', picked.map(l => l.id).join() === '1,2', JSON.stringify(picked.map(l => l.id)));
check('opacity of the comparison wins', picked[1].opacity === 0.4);
check('the story style of the layer is used', picked[1].style_config.paint['raster-opacity'] === 0.5);
check('nothing listed, nothing drawn', StoryViewer._compareLayers({ enabled: true }).length === 0);

// ── Framing by extent ──
console.log('\nFraming by extent');
check('bounds read from map_config', JSON.stringify(StoryViewer._slideBounds({ map_config: { bounds: [12, 45, 13, 46] } })) === '[[12,45],[13,46]]');
check('reversed bounds refused', StoryViewer._slideBounds({ map_config: { bounds: [13, 45, 12, 46] } }) === null);
check('out of range refused', StoryViewer._slideBounds({ map_config: { bounds: [12, 45, 13, 96] } }) === null);
check('text refused', StoryViewer._slideBounds({ map_config: { bounds: 'everywhere' } }) === null);
check('no bounds, no framing', StoryViewer._slideBounds({ map_config: {} }) === null);

const mapEl = w.document.getElementById('viewer-map-container');
Object.defineProperty(mapEl, 'clientWidth', { value: 1000, configurable: true });
Object.defineProperty(mapEl, 'clientHeight', { value: 700, configurable: true });
const slideEl = w.document.createElement('div');
slideEl.className = 'viewer-slide';
slideEl.dataset.slideIndex = '4';
slideEl.innerHTML = '<div class="viewer-slide-content"></div>';
w.document.body.appendChild(slideEl);
const card = slideEl.querySelector('.viewer-slide-content');
const size = (el, wd, ht) => {
    Object.defineProperty(el, 'offsetWidth', { value: wd, configurable: true });
    Object.defineProperty(el, 'offsetHeight', { value: ht, configurable: true });
};
size(card, 400, 300);
slideEl.dataset.layout = 'side-left';
let pad = StoryViewer._boundsPadding(4);
check('card on the left: room on the left', pad.left > 400 && pad.right < 100, JSON.stringify(pad));
slideEl.dataset.layout = 'side-right';
pad = StoryViewer._boundsPadding(4);
check('card on the right: room on the right', pad.right > 400 && pad.left < 100, JSON.stringify(pad));
size(card, 960, 500);
pad = StoryViewer._boundsPadding(4);
check('card across the screen: room below, at most half the map', pad.bottom === 350 && pad.left < 100, JSON.stringify(pad));
size(card, 400, 300);
Object.defineProperty(mapEl, 'clientWidth', { value: 480, configurable: true });
slideEl.dataset.layout = 'side-left';
pad = StoryViewer._boundsPadding(4);
check('never more padding than map', pad.left + pad.right < 480 * 0.8, JSON.stringify(pad));

// ── Slide legend ──
console.log('\nSlide legend');
StoryViewer._data = { layers: [{ layer_id: 1, layer_name: 'Zones', layer_type: 'geojson', visible: true, style_config: { paint: { 'fill-color': '#00ff00' } } }], markers: [], story: { settings: {} } };
StoryViewer._contributions = [];
const legendOf = slide => { StoryViewer._renderLegend({ layout: 'side-left', ...slide }); return w.document.getElementById('viewer-legend'); };
let lg = legendOf({ style_overrides: { legend: {
    title: 'Depth <i>',
    items: [{ label: '0–1 m', color: '#E3F1EC' }, { label: 'Shore <script>', color: 'red;background:url(x)', type: 'line' }, { label: 'Station', color: '#123456', type: 'circle' }],
    ramp: { colors: ['#000004', '#fcffa4', 'url(evil)'], ticks: [{ label: '27 °C', at: 0 }, { label: '31 °C', at: 250 }] },
    note: 'Approximate',
} } });
check('legend rendered', !!lg);
check('title escaped', lg.querySelector('h4').textContent.includes('Depth <i>') && !lg.querySelector('h4 i:not(.bi)'));
check('one row per class', lg.querySelectorAll('.legend-item').length === 3);
check('label escaped', !lg.querySelector('script') && lg.textContent.includes('Shore <script>'));
check('colour that is not a colour replaced', !lg.innerHTML.includes('url(x)') && !lg.innerHTML.includes('url(evil)'), lg.innerHTML.slice(0, 300));
check('line swatch', lg.querySelectorAll('.legend-swatch.line').length === 1);
check('ramp drawn', lg.querySelector('.legend-ramp-bar').getAttribute('style').includes('linear-gradient'));
const ticks = [...lg.querySelectorAll('.legend-ramp-tick')];
check('ticks placed, clamped to the bar', ticks.length === 2 && ticks[1].style.left === '100%', ticks.map(t => t.style.left).join());
check('note shown', lg.querySelector('.legend-note')?.textContent === 'Approximate');
check('replaces the legend from the layers', !lg.textContent.includes('Zones'));
check('knows which side the card is on', lg.dataset.layout === 'side-left');
lg = legendOf({ style_overrides: { legend: { items: [] } } });
check('an empty legend means none', lg === null);
lg = legendOf({ style_overrides: {} });
check('without one, the legend from the layers', !!lg && lg.textContent.includes('Zones'));
StoryViewer._data.layers = [{ layer_id: 2, layer_name: 'Raster archive', layer_type: 'pmtiles', visible: true, source_config: { url: '/a.pmtiles' }, style_config: {} }];
check('an image archive has no automatic legend', legendOf({ style_overrides: {} }) === null);

// ── The editor's text form of a legend ──
console.log('\nLegend in the editor');
w.eval(`window.__ed = (function () { ${read('frontend/js/editor.js')}; return StoryEditor; })();`);
const ed = w.__ed;
const items = [{ label: 'Open water', color: '#1F4E63', type: 'fill' }, { label: '2022–2026', color: '#4FD1E8', type: 'line' }, { label: 'Retreat over 30 m', color: '#EB5A3C', type: 'circle' }];
const text = ed._legendItemsToText(items);
check('one line per class', text.split('\n').length === 3, text);
check('round trip of the classes', JSON.stringify(ed._legendItemsFromText(text)) === JSON.stringify(items), JSON.stringify(ed._legendItemsFromText(text)));
check('a line without a colour is skipped', ed._legendItemsFromText('just words\n#fff White').length === 1);
const rampText = ed._legendRampToText({ colors: ['#000004', '#fcffa4'], ticks: [{ label: '27 °C', at: 0 }, { label: '31 °C', at: 100 }] });
check('ramp as text', rampText.colors === '#000004 #fcffa4' && rampText.ticks === '27 °C@0, 31 °C@100', JSON.stringify(rampText));
const rampBack = ed._legendRampFromText(rampText.colors, rampText.ticks);
check('round trip of the ramp', rampBack.colors.length === 2 && rampBack.ticks[1].label === '31 °C' && rampBack.ticks[1].at === 100, JSON.stringify(rampBack));
check('one colour is not a ramp', ed._legendRampFromText('#000', '') === null);
check('a tick outside the bar is pulled in', ed._legendRampFromText('#000 #fff', 'x@140').ticks[0].at === 100);

// ── Wiring ──
console.log('\nWiring');
const html = read('frontend/index.html');
check('PMTiles library loaded before the map module', html.indexOf('pmtiles@') > 0 && html.indexOf('pmtiles@') < html.indexOf('js/map.js'));
const csp = read('docker/nginx.conf');
check('its CDN allowed by the content policy', /script-src[^;]*https:\/\/unpkg\.com/.test(csp));
const seed = read('backend/core/seed_demo.py');
check('seed resolves the layers of a comparison', /compare\["layer_visibility"\], key_to_id/.test(seed));
check('seed lets a layer start hidden', /seed_layer\.get\("visible", True\)/.test(seed));
const i18n = read('frontend/js/i18n.js');
['editor.add_pmtiles', 'editor.compare_layers', 'editor.legend_custom', 'editor.fit_bounds'].forEach(k => {
    const n = (i18n.match(new RegExp(`'${k.replace('.', '\\.')}':`, 'g')) || []).length;
    check(`${k} translated in the five languages`, n === 5, String(n));
});

// ── The lagoon demo ──
console.log('\nThe Venice lagoon demo');
const demo = JSON.parse(read('backend/demo/laguna-di-venezia.json'));
const keys = new Set(demo.layers.map(l => l.key));
const archives = demo.layers.filter(l => l.layer_type === 'pmtiles');
check('raster layers are PMTiles archives', archives.length >= 10, String(archives.length));
check('every archive is in the repository', archives.every(l => fs.existsSync(path.join(REPO, 'frontend', l.source_config.url))));
check('every archive starts hidden', archives.every(l => l.visible === false));
check('every archive is credited', archives.every(l => (l.source_config.attribution || '').length > 10));
const compares = demo.slides.filter(s => s.style_overrides?.compare?.enabled);
check('three comparisons', compares.length === 3, String(compares.length));
check('each names layers of this story on its right-hand side',
    compares.every(s => Object.keys(s.style_overrides.compare.layer_visibility).every(k => keys.has(k))));
check('each labels its two sides', compares.every(s => s.style_overrides.compare.left_label && s.style_overrides.compare.right_label));
const mapSlides = demo.slides.filter(s => s.layout.startsWith('side'));
check('map slides are framed by extent', mapSlides.every(s => StoryViewer._slideBounds(s)), String(mapSlides.length));
check('and keep a centre for editors and old viewers', mapSlides.every(s => s.map_center && s.map_zoom));
check('every map slide says what its legend is', mapSlides.every(s => typeof s.style_overrides.legend === 'object'));
check('visibility refers to layers of this story', mapSlides.every(s => Object.keys(s.layer_visibility).every(k => keys.has(k))));
const all = JSON.stringify(demo);
[
    ['tide heights not tied to the scenes', 'Le quote di marea non sono associate alle scene'],
    ['shoreline changes under 30 m', 'Le variazioni sotto i 30 m non sono affidabili'],
    ['EMODnet flat in the north lagoon', 'il DTM EMODnet ha un valore quasi costante'],
    ['turbidity and chlorophyll error', '65% per la torbidità e 105% per la clorofilla'],
    ['Fusina: planned date, no proof of cause', 'La coincidenza non dimostra la causa'],
].forEach(([name, sentence]) => check(`limit stated: ${name}`, all.includes(sentence)));
check('sources on every slide but the cover', demo.slides.slice(1).every(s => s.narrative.includes('<strong>Fonte.</strong>')));

Promise.all(pending).then(() => {
    console.log(failures ? `\n${failures} FAILED` : '\nALL PMTILES, COMPARISON AND LEGEND CHECKS PASSED');
    process.exit(failures ? 1 : 0);
});
