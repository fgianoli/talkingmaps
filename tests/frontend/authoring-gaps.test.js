/**
 * Authoring features that reported success without doing the work.
 *
 * Each of these looked finished from the screen: a toast said "saved", a button
 * was there, a setting had a field. Behind it, the layer filter lived only in the
 * browser, the attribute table sent a field the server does not have, undo never
 * told the server, the chart wizard had no button, and the storage setting was
 * read by nothing. The checks pin each fix where it can be read without a stack.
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
const load = (file, name, globals = {}) => {
    const ctx = vm.createContext({ console, setTimeout, clearTimeout, URLSearchParams, ...globals });
    vm.runInContext(read(file) + `\n;this.__out = ${name};`, ctx);
    return ctx.__out;
};

// ── A filter stored with the layer's style is applied when the layer is added ──
console.log('\nLayer filter');
{
    const TmMap = load('frontend/js/map.js', 'TmMap', { maplibregl: {}, document: {} });
    const added = [];
    TmMap._map = {
        isStyleLoaded: () => true,
        addSource() {}, getSource: () => ({}), setFilter() {},
        addLayer: def => added.push(def),
    };
    const filter = ['>', ['get', 'ettari'], 100];
    TmMap.addLayer({
        id: 7, layer_type: 'geojson', source_config: { data: { type: 'FeatureCollection', features: [] } },
        style_config: { type: 'fill', paint: { 'fill-color': '#0a0' }, filter },
    });
    check('the layer is added with its filter', JSON.stringify(added[0]?.filter) === JSON.stringify(filter), added[0]);
    check('and so is its outline', JSON.stringify(added[1]?.filter) === JSON.stringify(filter), added[1]);
    added.length = 0;
    TmMap.addLayer({ id: 8, layer_type: 'geojson', source_config: { data: {} }, style_config: { type: 'circle', paint: {} } });
    check('a layer without one is added unfiltered', !('filter' in added[0]), added[0]);

    const editor = read('frontend/js/editor.js');
    check('the editor saves the filter with the story', /Api\.updateStoryLayer\(this\._storyId, layerId, \{ custom_style: custom \}\)/.test(editor));
    check('Cancel is told apart from Apply', /if \(!result\) return;\s*\n\s*const \{ field, op \} = result;/.test(editor));
    check('the API client can update a story layer', /updateStoryLayer\(storyId, layerId, data\)/.test(read('frontend/js/api.js')));
    const layersPy = read('backend/routers/layers.py');
    check('the server has the route, behind the story access check',
        /@router\.put\("\/story\/\{story_id\}\/\{layer_id\}"\)[\s\S]{0,900}require_story_access\(db, story_id, user, require_role="editor"\)/.test(layersPy));
    check('adding and removing a story layer check access too',
        (layersPy.match(/require_story_access\(db, story_id, user, require_role="editor"\)/g) || []).length >= 3);
}

// ── Attribute table ──
console.log('\nAttribute table');
{
    const editor = read('frontend/js/editor.js');
    check('it no longer sends a field the server ignores', !/JSON\.stringify\(\{ geojson: updatedGeojson \}\)/.test(editor));
    check('it saves through the API client, which reports a refusal', /Api\.updateLayer\(layerId, \{ source_config: sourceConfig \}\)/.test(editor));
    check('it reads a layer whose features are in a file', /fetch\(src\.url \|\| src\.data\)/.test(editor));
    check('numbers are written back as numbers', /typeof original === 'number'/.test(editor));
}

// ── Undo ──
console.log('\nUndo reaches the server');
{
    const U = load('frontend/js/undo.js', 'UndoManager');
    U.reset();
    U.push([{ id: 5, title: 'a' }, { id: 6, title: 'b' }]);
    U.push([{ id: 5, title: 'a2' }]);
    U.remapId(6, 60);
    check('a slide recreated under a new id is renamed through the history',
        U._history[0][1].id === 60 && U._history[0][0].id === 5, U._history);
    const editor = read('frontend/js/editor.js');
    check('undo and redo both sync', (editor.match(/await this\._syncSlidesWithServer\(before, this\._slides\)/g) || []).length === 2);
    check('a slide that comes back is created on the server', /_syncSlidesWithServer[\s\S]{0,2500}Api\.createSlide\(/.test(editor));
    check('one that goes away again is deleted there', /_syncSlidesWithServer[\s\S]{0,1200}Api\.deleteSlide\(s\.id\)/.test(editor));
}

// ── Chart wizard ──
console.log('\nChart wizard');
{
    const editor = read('frontend/js/editor.js');
    check('the panel has a button for it', /id="prop-chart-wizard"/.test(editor));
    check('and the button opens it', /getElementById\('prop-chart-wizard'\)\?\.addEventListener\('click', \(\) => this\._insertChart\(\)\)/.test(editor));
    check('the wizard does not use the label column as a series', /\.filter\(idx => idx !== labelIdx\)/.test(read('frontend/js/chart-wizard.js')));

    // What the wizard writes for two columns has to draw
    const made = [];
    const TmCharts = load('frontend/js/charts.js', 'TmCharts', {
        document: { getElementById: () => ({}) },
        getComputedStyle: () => ({ color: 'rgb(30, 41, 59)' }),
        Chart: function (canvas, config) { made.push(config); this.destroy = () => {}; },
    });
    let threw = null;
    try {
        TmCharts.renderSlideChart({ set innerHTML(v) {} }, {
            type: 'bar', labels: ['Roma', 'Milano'],
            datasets: [{ label: 'Residenti', data: [42, 38] }, { label: 'Turisti', data: [18, 25] }],
        });
    } catch (e) { threw = e.message; }
    check('a chart with several series does not throw', threw === null, threw);
    check('and draws every series', made[0]?.data?.datasets?.length === 2 && made[0].data.datasets[1].label === 'Turisti', made[0]?.data);
    check('its legend takes the colour of the card it sits on',
        made[0]?.options?.plugins?.legend?.labels?.color === 'rgb(30, 41, 59)', made[0]?.options?.plugins?.legend);
}

// ── Storage quota ──
console.log('\n3D storage quota');
{
    const upload = read('backend/routers/upload3d.py');
    check('the quota falls back to the admin setting', /default_storage_limit_mb/.test(upload) && /async def effective_storage_limit_mb/.test(upload));
    check('both the check and the report use it', (upload.match(/await effective_storage_limit_mb\(/g) || []).length === 2);
    check('an administrator can set a per-user limit', /@router\.put\("\/\{user_id\}\/storage-limit"\)/.test(read('backend/routers/users.py')));
    const system = read('backend/setup_system.sql');
    check('new accounts are not born with a fixed 100 MB', !/storage_limit_mb NUMERIC\(10,2\) DEFAULT 100/.test(system));
    const migrations = fs.readdirSync(path.join(REPO, 'backend/migrations_system')).map(f => read('backend/migrations_system/' + f)).join('\n');
    check('existing accounts are moved onto the default', /UPDATE users SET storage_limit_mb = NULL WHERE storage_limit_mb = 100/.test(migrations));
}

// ── Publishing, logging in, CKAN services ──
console.log('\nPublishing, logging in, OGC imports');
{
    const dash = read('frontend/js/dashboard.js');
    check('publishing no longer forces the story public', !/const newVis = newStatus === 'published' \? 'public' : 'private'/.test(dash));
    check('it asks, starting from the author\'s choice', /currentVisibility === 'unlisted' \? 'unlisted' : 'public'/.test(dash));

    const viewer = read('frontend/js/viewer.js');
    check('"log in to contribute" goes to the login screen', /tm_return_to_story[\s\S]{0,200}App\.showLogin\(\)/.test(viewer));
    check('and the app returns to the story afterwards', /getItem\('tm_return_to_story'\)[\s\S]{0,300}_viewPublicStory/.test(read('frontend/js/app.js')));

    const ckan = read('backend/routers/ckan.py');
    check('a WFS resource is stored as a WFS layer', /layer_type = "wfs"/.test(ckan) && !/VALUES \(:name, 'wms',/.test(ckan));
    check('the layer or feature type is resolved from the service', /async def _resolve_ogc_service/.test(ckan));
    check('WMS tiles are allowed for hosts an author registered', /_registered_wms_hosts/.test(read('backend/routers/wms_proxy.py')));
}

// ── Every key the new screens use exists in every language ──
console.log('\nTranslations');
{
    const i18n = read('frontend/js/i18n.js');
    const keys = ['editor.chart_wizard_open', 'editor.chart_remove', 'editor.chart_saved', 'editor.chart_removed',
        'editor.filter_removed', 'editor.attr_no_features', 'editor.attr_readonly', 'editor.attr_saved',
        'editor.undo_slide_restored', 'editor.undo_sync_failed', 'story.publish_title', 'story.publish_how',
        'users.quota_title', 'users.quota_prompt', 'users.quota_saved', 'contrib.drag_hint', 'contrib.pending_note',
        'viewer.legend'];
    for (const key of keys) {
        const n = (i18n.match(new RegExp("'" + key.replace('.', '\\.') + "':", 'g')) || []).length;
        check(key + ' is translated in all five languages', n === 5, n);
    }
}

console.log('\n' + (failures ? failures + ' FAILURE(S)' : 'ALL AUTHORING GAP CHECKS PASSED'));
process.exit(failures ? 1 : 0);
