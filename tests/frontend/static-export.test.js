#!/usr/bin/env node
/**
 * Static package export and cross-site embed.
 *
 * Covers the parts that decide whether an exported story still works once it is
 * away from the server: which files are collected, how their references are
 * rewritten, the generated index.html, and a zip that tools can actually open.
 * The nginx checks are here because both features depend on its headers, and the
 * first of them hid a bug for a long time: every uploaded image answered 404.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..', '..');
let failed = 0;
function check(name, ok, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ' — ' + detail}`);
    if (!ok) failed++;
}

// Load the module with the few globals it touches
const source = fs.readFileSync(path.join(ROOT, 'frontend/js/static-export.js'), 'utf8');
const sandbox = {
    console, URL, TextEncoder, TextDecoder, Blob, Response, setTimeout,
    CompressionStream: globalThis.CompressionStream,
    window: { location: { origin: 'https://maps.example.org' } },
    App: { escHtml: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') },
    I18n: { t: k => k },
};
vm.createContext(sandbox);
vm.runInContext(source + '\nthis.StaticExport = StaticExport;', sandbox);
const SE = sandbox.StaticExport;

(async () => {
    console.log('\n1. Which references are collected');
    {
        const json = JSON.stringify({
            a: '/uploads/media/images/a.png',
            html: '<img src="/uploads/media/images/b.jpg"> <img src="/img/demo/c.jpg">',
            external: 'https://other.example.com/uploads/x.png',
            css: "url('/uploads/media/images/d.webp')",
            query: '/uploads/layers/e.geojson?v=2',
        });
        const found = json.match(SE._UPLOAD_RE) || [];
        check('an upload named directly', found.includes('/uploads/media/images/a.png'));
        check('an upload inside narrative HTML', found.includes('/uploads/media/images/b.jpg'));
        check('an image shipped with the application', found.includes('/img/demo/c.jpg'));
        check('an upload inside a CSS url()', found.includes('/uploads/media/images/d.webp'));
        check('a query string is not part of the file name', found.includes('/uploads/layers/e.geojson'));
        check('a file on another host is left alone', !found.some(f => f.includes('x.png')), found.join(' '));

        const rewritten = json.replace(SE._UPLOAD_RE, m => SE.BASE_MARK + m.slice(1));
        check('references become relative to the package', rewritten.includes(SE.BASE_MARK + 'uploads/media/images/a.png'));
        check('and the external one is untouched', rewritten.includes('https://other.example.com/uploads/x.png'));
        check('the result is still valid JSON', (() => { try { JSON.parse(rewritten); return true; } catch (_) { return false; } })());
    }

    console.log('\n2. Files a 3D asset brings along');
    {
        const enc = s => new TextEncoder().encode(s);
        const tileset = enc(JSON.stringify({ root: { content: { uri: 'tiles/0.b3dm' }, children: [{ content: { url: '../other/1.pnts' } }, { content: { uri: 'https://cdn.example.com/x.b3dm' } }, { content: { uri: '../../../../../etc/passwd' } }] } }));
        const kids = SE._childAssets('/uploads/3d/7/abc/tileset/tileset.json', tileset);
        check('a tile next to the tileset', kids.includes('/uploads/3d/7/abc/tileset/tiles/0.b3dm'));
        check('the older "url" spelling', kids.includes('/uploads/3d/7/abc/other/1.pnts'));
        check('an absolute URL is not fetched into the package', !kids.some(k => k.includes('cdn.example.com')));
        check('a reference climbing out of /uploads is dropped', !kids.some(k => k.includes('passwd')), kids.join(' '));
        const potree = SE._childAssets('/uploads/3d/7/abc/potree/metadata.json', enc('{}'));
        check('Potree metadata brings its two binary files', potree.includes('/uploads/3d/7/abc/potree/octree.bin') && potree.includes('/uploads/3d/7/abc/potree/hierarchy.bin'));
        check('an ordinary upload has no children', SE._childAssets('/uploads/layers/a.geojson', enc('{"uri":"x"}')).length === 0);
    }

    console.log('\n3. The generated index.html and data file');
    {
        const html = fs.readFileSync(path.join(ROOT, 'frontend/index.html'), 'utf8');
        const refs = SE._localReferences(html);
        check('the viewer scripts are part of the package', ['js/app.js', 'js/viewer.js', 'js/map.js', 'js/i18n.js', 'css/viewer.css'].every(f => refs.includes(f)), refs.join(' '));
        check('CDN libraries are not copied', !refs.some(f => /^https?:/.test(f)));
        check('index.html loads the export module', html.includes('js/static-export.js'));

        const out = SE._packageIndex(html, 'Titolo <b>"x"</b>');
        check('story-data.js is loaded before the application', out.indexOf('story-data.js') > 0 && out.indexOf('story-data.js') < out.indexOf('js/i18n.js'));
        check('the Google sign-in script is gone', !out.includes('accounts.google.com/gsi'));
        check('the title is the story\'s, escaped', out.includes('<title>Titolo &lt;b&gt;&quot;x&quot;&lt;/b&gt;</title>'));

        const script = SE._dataScript({ data: { story: { title: '</script><script>alert(1)</script>' } }, contributions: [] });
        check('the data file cannot be closed early by its content', !script.includes('</script>'));
        const win = {};
        vm.runInNewContext(script, { window: win });
        check('and it still evaluates to the same story', win.TM_STATIC.data.story.title === '</script><script>alert(1)</script>');
        check('it records where the proxy lives', win.TM_STATIC.origin === 'https://maps.example.org');
    }

    console.log('\n4. The zip opens');
    {
        const files = new Map([
            ['index.html', new TextEncoder().encode('<html>' + 'storia '.repeat(400) + '</html>')],
            ['uploads/media/images/ünì.png', new Uint8Array([1, 2, 3, 4, 5])],
        ]);
        const blob = await SE._zip(files);
        const buf = Buffer.from(await blob.arrayBuffer());
        const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
        check('it ends with a central directory record', eocd > 0);
        check('which counts both files', buf.readUInt16LE(eocd + 10) === 2);

        // Read every entry back through the central directory
        let ptr = buf.readUInt32LE(eocd + 16);
        const read = {};
        for (let i = 0; i < 2; i++) {
            const method = buf.readUInt16LE(ptr + 10);
            const packedSize = buf.readUInt32LE(ptr + 20);
            const nameLen = buf.readUInt16LE(ptr + 28);
            const localOffset = buf.readUInt32LE(ptr + 42);
            const name = buf.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');
            const localNameLen = buf.readUInt16LE(localOffset + 26);
            const body = buf.slice(localOffset + 30 + localNameLen, localOffset + 30 + localNameLen + packedSize);
            read[name] = { method, data: method === 8 ? zlib.inflateRawSync(body) : body };
            ptr += 46 + nameLen;
        }
        check('text is stored deflated and comes back intact',
            read['index.html'] && Buffer.compare(read['index.html'].data, Buffer.from(files.get('index.html'))) === 0,
            read['index.html'] ? 'method ' + read['index.html'].method : 'entry missing');
        check('an image is stored as it is', read['uploads/media/images/ünì.png'] && read['uploads/media/images/ünì.png'].method === 0);
        check('a non-ASCII name survives', !!read['uploads/media/images/ünì.png']);
    }

    console.log('\n5. The viewer knows it is in a package');
    {
        const app = fs.readFileSync(path.join(ROOT, 'frontend/js/app.js'), 'utf8');
        const map = fs.readFileSync(path.join(ROOT, 'frontend/js/map.js'), 'utf8');
        const viewer = fs.readFileSync(path.join(ROOT, 'frontend/js/viewer.js'), 'utf8');
        check('App starts from window.TM_STATIC before anything asks the API',
            app.indexOf('window.TM_STATIC && window.TM_STATIC.data') > 0 && app.indexOf('window.TM_STATIC && window.TM_STATIC.data') < app.indexOf("params.has('embed')"));
        check('no proxy address is left hard-wired to this host in map.js', !/[`'"]\/api\/w[mf]s-proxy/.test(map.replace(/_apiUrl\(`\/api\/w[mf]s-proxy/g, '')));
        check('contributions come from the package, with no way to add one', /App\.staticMode\)\s*\{[\s\S]{0,400}TM_STATIC\.contributions/.test(viewer));
    }

    console.log('\n6. nginx lets both features through');
    {
        const conf = fs.readFileSync(path.join(ROOT, 'docker/nginx.conf'), 'utf8');
        check('/uploads/ wins over the static-assets regex', /location\s+\^~\s+\/uploads\//.test(conf));
        check('X-Frame-Options is lifted only for ?embed=', /map\s+\$arg_embed\s+\$tm_x_frame_options/.test(conf) && /add_header X-Frame-Options \$tm_x_frame_options/.test(conf));
        check('and no fixed SAMEORIGIN header remains', !/add_header X-Frame-Options "SAMEORIGIN"/.test(conf));
        check('frame-ancestors follows the same rule', /frame-ancestors \$tm_frame_ancestors/.test(conf));
        const uploads = (conf.match(/location\s+\^~\s+\/uploads\/\s*\{[\s\S]*?\n    \}/) || [''])[0];
        check('uploaded files cannot run script when opened directly', /script-src 'none'/.test(uploads) && /nosniff/.test(uploads));
    }

    console.log(failed ? `\n${failed} FAILURE(S)` : '\nALL STATIC EXPORT CHECKS PASSED');
    process.exitCode = failed ? 1 : 0;
})().catch(err => { console.error('THREW', err); process.exitCode = 1; });
