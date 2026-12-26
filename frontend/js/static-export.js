/**
 * TalkingMaps – Static package export
 *
 * Turns one story into a zip that runs on any static web host, with no backend:
 * the viewer's own HTML, CSS and JS, the story as a data file, and every file the
 * story refers to under /uploads.
 *
 * The package is built here in the browser on purpose. The frontend files are not
 * visible to the backend container (nginx serves them), while the browser can
 * fetch all of them from where it already is, with the author's own rights.
 *
 * How the package starts: index.html loads story-data.js before the application,
 * which sets window.TM_STATIC. App.init() sees it and opens the viewer on that
 * data instead of asking the API (see App._loadStatic).
 *
 * What cannot travel in a zip, and what happens to it:
 *  - WMS and WFS layers go through the proxy of the installation that exported
 *    the story (TM_STATIC.origin). They keep working for as long as it is online.
 *  - Participatory contributions are frozen at the approved ones; nobody can add.
 *  - View statistics are not collected.
 *  - Libraries (MapLibre, Cesium, Bootstrap...) still come from their CDNs.
 */
const StaticExport = {
    /**
     * Stands in for "the folder this package is served from" inside the exported
     * data. Replaced with the real address when the package is opened, so every
     * file reference is absolute by the time MapLibre or Cesium sees it — their
     * workers cannot resolve a relative one.
     */
    BASE_MARK: '@@TM_BASE@@',

    /** Stop before the zip format's own limits (no zip64 here) and the browser's memory. */
    MAX_FILES: 20000,
    MAX_BYTES: 1500 * 1024 * 1024,

    /**
     * A file of this installation named by its root path: an upload, or one of
     * the images shipped with the application (the demo stories use those).
     * The lookbehind keeps out the tail of a longer URL on some other host.
     */
    _UPLOAD_RE: /(?<![A-Za-z0-9.:\/_-])\/(?:uploads|img)\/[^"'\\\s)<>?#]+/g,

    // ── Entry point ───────────────────────────────────────────

    /**
     * Build the package for a story and hand it to the browser as a download.
     * @param {number} storyId
     * @param {HTMLElement} [button] - disabled and relabelled while working
     */
    async download(storyId, button, options = {}) {
        const t = I18n.t.bind(I18n);
        const original = button ? button.innerHTML : '';
        const progress = (text) => {
            if (button) button.innerHTML = `<span class="spinner-border spinner-border-sm me-1"></span>${App.escHtml(text)}`;
        };
        if (button) button.disabled = true;

        try {
            progress(t('editor.static_export_working'));
            const result = await this.build(storyId, (done, total) => {
                progress(`${t('editor.static_export_working')} ${done}/${total}`);
            }, options);
            this._saveBlob(result.blob, result.filename);

            if (result.skipped.length) {
                console.warn('[StaticExport] files left out of the package:', result.skipped);
                App.toast(`${t('editor.static_export_partial')} (${result.skipped.length})`, 'warning');
            } else {
                App.toast(t('editor.static_export_done'), 'success');
            }
        } catch (err) {
            console.error('[StaticExport]', err);
            App.toast(`${t('editor.static_export_error')}: ${err.message || err}`, 'error');
        } finally {
            if (button) {
                button.disabled = false;
                button.innerHTML = original;
            }
        }
    },

    /**
     * Assemble the package without downloading it.
     * @returns {Promise<{blob: Blob, filename: string, files: string[], skipped: string[]}>}
     */
    async build(storyId, onProgress, options = {}) {
        const id = parseInt(storyId, 10);
        if (!Number.isFinite(id)) throw new Error('Invalid story id');

        // 1. The story, exactly as the viewer receives it
        const data = await Api.get(`/api/stories/${id}/full`);
        if (data.story) delete data.story.share_token; // a key to the live story, of no use here
        let contributions = [];
        try {
            contributions = await Api.listContributions(id);
        } catch (_) {
            // A story without the participatory mode simply has none
        }

        // 2. Everything it points to under /uploads, and the same data with those
        //    references made relative to the package
        const pkg = { data, contributions };
        const json = JSON.stringify(pkg);
        const assetPaths = [...new Set(json.match(this._UPLOAD_RE) || [])];
        const portable = JSON.parse(json.replace(this._UPLOAD_RE, (m) => this.BASE_MARK + m.slice(1)));

        const files = new Map(); // name inside the zip -> Uint8Array
        const skipped = [];

        // 3. The application itself
        let indexHtml = await this._fetchText('index.html');
        // Still loaded from the internet by the package (listed in its README)
        const online = [];
        if (options.vendor) {
            indexHtml = await this._vendorLibraries(indexHtml, files, online);
        }
        const appFiles = this._localReferences(indexHtml);
        for (const path of appFiles) {
            try {
                files.set(path, await this._fetchBytes(path));
            } catch (err) {
                skipped.push(`${path} (${err.message})`);
            }
        }

        // 4. The story's own files. The queue grows while it is walked: a 3D tileset
        //    or a glTF model names further files that have to come along.
        const queue = [...assetPaths];
        const seen = new Set(queue);
        let bytes = 0;
        for (let i = 0; i < queue.length; i++) {
            const path = queue[i];
            if (onProgress) onProgress(i + 1, queue.length);
            if (files.size >= this.MAX_FILES || bytes >= this.MAX_BYTES) {
                skipped.push(`${path} (package size limit reached)`);
                continue;
            }
            let content;
            try {
                content = await this._fetchBytes(path);
            } catch (err) {
                skipped.push(`${path} (${err.message})`);
                continue;
            }
            bytes += content.length;
            files.set(this._zipName(path), content);

            for (const child of this._childAssets(path, content)) {
                if (!seen.has(child)) {
                    seen.add(child);
                    queue.push(child);
                }
            }
        }

        // 5. The three files that make it a package
        const title = (data.story && data.story.title) || 'TalkingMaps';
        files.set('story-data.js', this._encode(this._dataScript(portable)));
        files.set('index.html', this._encode(this._packageIndex(indexHtml, title)));
        files.set('README.txt', this._encode(this._readme(title, skipped, { vendor: !!options.vendor, online })));

        const blob = await this._zip(files);
        const slug = String((data.story && data.story.slug) || id).replace(/[^a-z0-9_-]+/gi, '-').slice(0, 60) || String(id);
        return { blob, filename: `talkingmaps-${slug}-static.zip`, files: [...files.keys()], skipped };
    },

    // ── Collecting files ──────────────────────────────────────

    // ── Libraries ─────────────────────────────────────────────

    /**
     * CDN hosts whose files are not copied.
     * Cesium loads its workers and data files by itself, from wherever its script
     * came from: a few hundred files that only a full copy of its distribution
     * could replace. The 3D globe therefore keeps needing the internet.
     */
    _VENDOR_SKIP: ['cesium.com', 'accounts.google.com'],

    /**
     * Copy the libraries index.html takes from CDNs into the package, under
     * vendor/<host>/<path>, and point index.html at the copies.
     *
     * A stylesheet brings its fonts and images along: every url() in it is
     * fetched too and rewritten to the copy. Whatever cannot be fetched (the CDN
     * does not allow it, or is unreachable) simply stays as it was, and is named
     * in the package's README.
     *
     * @returns {Promise<string>} index.html with the addresses replaced
     */
    async _vendorLibraries(html, files, online) {
        const found = new Set();
        const re = /<(?:script|link)\b[^>]*?\b(?:src|href)="(https:\/\/[^"]+)"[^>]*>/g;
        let match;
        while ((match = re.exec(html)) !== null) {
            // <link rel="preconnect"> and the like name a host, not a file
            if (/<link\b/i.test(match[0]) && !/rel="stylesheet"/i.test(match[0])) continue;
            found.add(match[1]);
        }

        let out = html;
        for (const address of found) {
            let url;
            try { url = new URL(address); } catch (_) { continue; }
            if (this._VENDOR_SKIP.includes(url.host)) {
                // Google sign-in is removed from the package altogether
                if (url.host !== 'accounts.google.com') online.push(address);
                continue;
            }
            try {
                const res = await fetch(address, { mode: 'cors', credentials: 'omit' });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const isCss = (res.headers.get('content-type') || '').includes('css') || url.pathname.endsWith('.css');
                let name = this._vendorName(url, isCss ? '.css' : '');
                if (isCss) {
                    const css = await this._vendorCss(await res.text(), url, name, files);
                    files.set(name, this._encode(css));
                } else {
                    files.set(name, new Uint8Array(await res.arrayBuffer()));
                }
                out = out.split(`"${address}"`).join(`"${name}"`);
            } catch (err) {
                online.push(`${address} (${err.message})`);
            }
        }
        // The fonts are local now: nothing left to open a connection for
        out = out.replace(/\s*<link rel="preconnect"[^>]*>/g, '');
        return out;
    },

    /** vendor/<host>/<path> for a CDN address; ext is added when the path has none. */
    _vendorName(url, ext) {
        let path = url.pathname.replace(/^\/+/, '').replace(/[^A-Za-z0-9._\/@-]/g, '_');
        if (!path || path.endsWith('/')) path += 'index';
        if (ext && !/\.[a-z0-9]{2,5}$/i.test(path)) path += ext;
        return `vendor/${url.host}/${path}`;
    },

    /** Fetch what a stylesheet refers to and return it pointing at the copies. */
    async _vendorCss(css, cssUrl, cssName, files) {
        const refs = new Set();
        const re = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
        let match;
        while ((match = re.exec(css)) !== null) {
            if (!/^data:/i.test(match[2])) refs.add(match[2]);
        }
        let out = css;
        for (const ref of refs) {
            try {
                const target = new URL(ref, cssUrl);
                if (target.protocol !== 'https:') continue;
                const name = this._vendorName(target, '');
                if (!files.has(name)) {
                    const res = await fetch(target.href, { mode: 'cors', credentials: 'omit' });
                    if (!res.ok) continue;
                    files.set(name, new Uint8Array(await res.arrayBuffer()));
                }
                out = out.split(ref).join(this._relativePath(cssName, name));
            } catch (_) { /* left as it was */ }
        }
        return out;
    },

    /** Path from one file of the package to another, e.g. "../fonts/a.woff2". */
    _relativePath(fromFile, toFile) {
        const from = fromFile.split('/').slice(0, -1);
        const to = toFile.split('/');
        let shared = 0;
        while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared++;
        return '../'.repeat(from.length - shared) + to.slice(shared).join('/');
    },

    /** CSS, JS and images index.html loads from this installation rather than a CDN. */
    _localReferences(html) {
        const found = new Set();
        const re = /(?:src|href)="((?:js|css|img)\/[^"?#]+)"/g;
        let match;
        while ((match = re.exec(html)) !== null) found.add(match[1]);
        // Shown by the viewer while a story loads, referenced from script
        found.add('img/logo.png');
        found.add('img/logo_loader.png');
        return [...found];
    },

    /**
     * Files a 3D asset refers to, as /uploads/... paths.
     * A 3D Tiles tileset and a glTF model both name their parts in "uri" (or the
     * older "url") properties, relative to themselves. Potree 2 keeps two fixed
     * siblings next to metadata.json.
     */
    _childAssets(path, content) {
        const lower = path.toLowerCase();
        if (!lower.includes('/uploads/3d/')) return [];
        const folder = path.slice(0, path.lastIndexOf('/') + 1);
        const children = [];

        if (lower.endsWith('/metadata.json')) {
            children.push(folder + 'octree.bin', folder + 'hierarchy.bin');
        }
        if (lower.endsWith('.json') || lower.endsWith('.gltf')) {
            let doc;
            try {
                doc = JSON.parse(new TextDecoder().decode(content));
            } catch (_) {
                return children;
            }
            const walk = (node) => {
                if (Array.isArray(node)) return node.forEach(walk);
                if (!node || typeof node !== 'object') return;
                for (const [key, value] of Object.entries(node)) {
                    if ((key === 'uri' || key === 'url') && typeof value === 'string') {
                        const resolved = this._resolveSibling(folder, value);
                        if (resolved) children.push(resolved);
                    } else {
                        walk(value);
                    }
                }
            };
            walk(doc);
        }
        return children;
    },

    /** A relative reference resolved against its folder; null if it leaves /uploads. */
    _resolveSibling(folder, ref) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//')) return null; // absolute or data:
        try {
            const url = new URL(ref, 'http://package.invalid' + folder);
            return url.pathname.startsWith('/uploads/') ? url.pathname : null;
        } catch (_) {
            return null;
        }
    },

    /** Where a /uploads/... path lives inside the zip. */
    _zipName(path) {
        let name = path.replace(/^\/+/, '');
        try {
            name = decodeURIComponent(name);
        } catch (_) { /* keep it as it is */ }
        return name;
    },

    async _fetchBytes(path) {
        const res = await fetch(path, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
    },

    async _fetchText(path) {
        const res = await fetch(path, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
        return res.text();
    },

    // ── The generated files ───────────────────────────────────

    /** story-data.js: the story as a script, so the package needs no request to read it. */
    _dataScript(portable) {
        const payload = {
            version: 1,
            exported_at: new Date().toISOString(),
            // Where the WMS/WFS proxy of the exporting installation answers
            origin: window.location.origin,
            base_mark: this.BASE_MARK,
            data: portable.data,
            contributions: portable.contributions,
        };
        // "<" cannot end the script early, and the two separators below are line
        // terminators in JavaScript although JSON allows them inside a string
        const body = JSON.stringify(payload)
            .replace(/</g, '\\u003c')
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');
        return `/* TalkingMaps static package - generated, do not edit */\nwindow.TM_STATIC = ${body};\n`;
    },

    /** index.html for the package: the application's own page, told to start from the data file. */
    _packageIndex(html, title) {
        let out = html;
        // The story comes before the application that reads it
        out = out.replace(/(<script src="js\/i18n\.js"><\/script>)/, '<script src="story-data.js"></script>\n    $1');
        // Sign-in has no meaning without a server
        out = out.replace(/\s*<script src="https:\/\/accounts\.google\.com\/gsi\/client"[^>]*><\/script>/, '');
        out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${App.escHtml(title)}</title>`);
        if (!out.includes('story-data.js')) throw new Error('index.html has an unexpected structure');
        return out;
    },

    _readme(title, skipped, libraries = { vendor: false, online: [] }) {
        const lines = [
            `${title}`,
            `TalkingMaps static package - ${new Date().toISOString().slice(0, 10)}`,
            '',
            'ITALIANO',
            'Copia tutto il contenuto di questa cartella su un qualunque spazio web',
            '(anche in una sottocartella) e apri index.html dal suo indirizzo.',
            'Serve un server web: aperto con un doppio clic dal disco (file://) il',
            'browser blocca il caricamento dei dati.',
            'Limiti: i layer WMS/WFS passano dal server TalkingMaps di origine',
            `(${window.location.origin}) e funzionano finche\' resta online; i contributi`,
            'partecipati sono quelli approvati al momento dell\'esportazione; le librerie',
            'cartografiche sono caricate da CDN, quindi serve la connessione a internet.',
            '',
            'ENGLISH',
            'Copy the whole content of this folder to any web space (a subfolder is',
            'fine) and open index.html from its address. A web server is required:',
            'opened from disk (file://) the browser refuses to load the data.',
            'Limits: WMS/WFS layers go through the originating TalkingMaps server and',
            'work while it stays online; participatory contributions are frozen at',
            'export time; map libraries come from CDNs, so internet access is needed.',
        ];
        if (libraries.vendor) {
            lines.push(
                '',
                'LIBRERIE / LIBRARIES',
                'Le librerie sono nella cartella vendor/ e non dipendono dai CDN.',
                'The libraries are in the vendor/ folder and do not depend on the CDNs.',
                'Restano online / Still online: i tasselli della mappa di base (map tiles), il globo 3D (Cesium)',
                ...libraries.online.map(s => ` - ${s}`),
            );
        }
        if (skipped.length) {
            lines.push('', 'FILE NON INCLUSI / FILES LEFT OUT', ...skipped.map(s => ` - ${s}`));
        }
        return lines.join('\r\n') + '\r\n';
    },

    _encode(text) {
        return new TextEncoder().encode(text);
    },

    // ── Zip writer ────────────────────────────────────────────
    // Small on purpose: no dependency to load, and nothing the CSP has to allow.
    // Entries are deflated when the browser offers CompressionStream and stored
    // as they are otherwise; both are plain zip that every tool opens.

    _crcTable: null,

    _crc32(bytes) {
        if (!this._crcTable) {
            this._crcTable = new Uint32Array(256);
            for (let n = 0; n < 256; n++) {
                let c = n;
                for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
                this._crcTable[n] = c >>> 0;
            }
        }
        let crc = 0xffffffff;
        for (let i = 0; i < bytes.length; i++) crc = this._crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
        return (crc ^ 0xffffffff) >>> 0;
    },

    /** Deflate one entry, or return null when it is not worth it or not possible. */
    async _deflate(name, bytes) {
        if (typeof CompressionStream === 'undefined' || bytes.length < 256) return null;
        // Already compressed formats only get bigger
        if (/\.(png|jpe?g|gif|webp|mp4|webm|mp3|ogg|zip|kmz|laz|glb|b3dm|pnts|woff2?)$/i.test(name)) return null;
        try {
            const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
            const packed = new Uint8Array(await new Response(stream).arrayBuffer());
            return packed.length < bytes.length ? packed : null;
        } catch (_) {
            return null;
        }
    },

    /** @param {Map<string, Uint8Array>} files */
    async _zip(files) {
        if (files.size > 65535) throw new Error('Too many files for one package');
        const parts = [];
        const central = [];
        let offset = 0;

        const now = new Date();
        const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
        const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

        for (const [name, bytes] of files) {
            const nameBytes = this._encode(name);
            const packed = await this._deflate(name, bytes);
            const body = packed || bytes;
            const method = packed ? 8 : 0;
            const crc = this._crc32(bytes);

            const local = new DataView(new ArrayBuffer(30));
            local.setUint32(0, 0x04034b50, true);
            local.setUint16(4, 20, true);          // version needed
            local.setUint16(6, 0x0800, true);      // names are UTF-8
            local.setUint16(8, method, true);
            local.setUint16(10, dosTime, true);
            local.setUint16(12, dosDate, true);
            local.setUint32(14, crc, true);
            local.setUint32(18, body.length, true);
            local.setUint32(22, bytes.length, true);
            local.setUint16(26, nameBytes.length, true);
            parts.push(new Uint8Array(local.buffer), nameBytes, body);

            const entry = new DataView(new ArrayBuffer(46));
            entry.setUint32(0, 0x02014b50, true);
            entry.setUint16(4, 20, true);
            entry.setUint16(6, 20, true);
            entry.setUint16(8, 0x0800, true);
            entry.setUint16(10, method, true);
            entry.setUint16(12, dosTime, true);
            entry.setUint16(14, dosDate, true);
            entry.setUint32(16, crc, true);
            entry.setUint32(20, body.length, true);
            entry.setUint32(24, bytes.length, true);
            entry.setUint16(28, nameBytes.length, true);
            entry.setUint32(42, offset, true);
            central.push(new Uint8Array(entry.buffer), nameBytes);

            offset += 30 + nameBytes.length + body.length;
            if (offset > 0xfffffff0) throw new Error('Package larger than 4 GB');
        }

        const centralSize = central.reduce((sum, part) => sum + part.length, 0);
        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, files.size, true);
        end.setUint16(10, files.size, true);
        end.setUint32(12, centralSize, true);
        end.setUint32(16, offset, true);

        return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
    },

    _saveBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    },
};
