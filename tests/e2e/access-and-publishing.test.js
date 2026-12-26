#!/usr/bin/env node
/**
 * Access rules and publishing features, against a running instance.
 *
 *   TM_BASE=http://localhost:8080 TM_ADMIN_PW=... node tests/e2e/access-and-publishing.test.js
 *
 * Each block is a behaviour that was wrong, or did not exist, and can only be
 * seen by asking the server: who may register, what a changed password does to
 * the sessions already open, what a story password, a share link and a schedule
 * actually let through.
 *
 * It changes the registration settings while it runs and puts them back at the end.
 */
const BASE = process.env.TM_BASE || 'http://localhost:8080';
const ADMIN_PW = process.env.TM_ADMIN_PW;
const ADMIN_USER = process.env.TM_ADMIN_USER || 'admin';

let failed = 0;
function check(name, ok, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : ' — ' + String(detail).slice(0, 200)}`);
    if (!ok) failed++;
}

async function api(path, { method = 'GET', token, json, form, headers = {}, raw503 = false } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    let body;
    if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    let res;
    // nginx answers 503 when requests come faster than its general limit, which a
    // test on localhost does without trying. Wait and ask again; raw503 is for the
    // one block that is about the limit itself.
    for (let attempt = 0; attempt < 8; attempt++) {
        res = await fetch(BASE + path, { method, headers: h, body, redirect: 'manual' });
        if (res.status !== 503 || raw503) break;
        await res.text();
        await new Promise(r => setTimeout(r, 400));
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: res.status, headers: res.headers, text, data };
}

const tag = Date.now().toString(36);
const PW = 'correct-horse-1';
let userSeq = 0;
async function register(extra = {}) {
    const name = `e2e_${tag}_${++userSeq}`;
    const res = await api('/api/auth/register', { method: 'POST', json: { username: name, email: `${name}@example.org`, password: PW, ...extra } });
    if (res.status === 503) throw new Error('registration rate limit reached: wait a minute and run again');
    await new Promise(r => setTimeout(r, 150));
    return { name, res, token: res.data && res.data.access_token, user: res.data && res.data.user };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
    if (!ADMIN_PW) { console.error('TM_ADMIN_PW is not set'); process.exitCode = 2; return; }
    const login = await api('/api/auth/login', { method: 'POST', json: { username: ADMIN_USER, password: ADMIN_PW } });
    const admin = login.data && login.data.access_token;
    if (!admin) { console.error(`Admin login failed (${login.status}). Is the stack up, and the login limit not exhausted?`); process.exitCode = 2; return; }
    const setting = (key, value) => api(`/api/settings/${key}`, { method: 'PUT', token: admin, json: { value } });

    try {
        console.log('\n1. Who may register');
        {
            await setting('registration_mode', 'open');
            await setting('registration_default_role', 'editor');
            check('the login screen can ask how registration is set', (await api('/api/auth/registration')).data?.mode === 'open');
            check('a short password is refused', (await register({ password: 'short1' })).res.status === 400);

            await setting('registration_mode', 'closed');
            check('closed: nobody registers', (await register()).res.status === 403);
            check('closed: and the screen is told', (await api('/api/auth/registration')).data?.mode === 'closed');

            await setting('registration_mode', 'invite');
            await setting('registration_invite_code', 'benvenuti-' + tag);
            check('invite: refused without the code', (await register()).res.status === 403);
            check('invite: refused with a wrong code', (await register({ invite_code: 'nope' })).res.status === 403);
            await setting('registration_default_role', 'viewer');
            const invited = await register({ invite_code: 'benvenuti-' + tag });
            check('invite: accepted with the code', invited.res.status === 200, invited.res.text);
            check('a new account gets the configured role', invited.user?.role === 'viewer', invited.user?.role);
            check('which cannot create stories', (await api('/api/stories/', { method: 'POST', token: invited.token, json: { title: 'x' } })).status === 403);
            check('a made-up mode is refused', (await setting('registration_mode', 'whatever')).status === 400);
            check('the invite code is not public', !JSON.stringify((await api('/api/auth/registration')).data).includes('benvenuti'));
        }
        await setting('registration_mode', 'open');
        await setting('registration_default_role', 'editor');

        const A = await register();
        const B = await register();

        console.log('\n2. Sessions follow the account');
        {
            const C = await register();
            const changed = await api('/api/auth/change-password', { method: 'PUT', token: C.token, json: { current_password: PW, new_password: PW + 'x' } });
            check('changing the password answers with a new token', changed.status === 200 && !!changed.data?.access_token, changed.text);
            check('the old token stops working', (await api('/api/auth/me', { token: C.token })).status === 401);
            check('the new one works', (await api('/api/auth/me', { token: changed.data?.access_token })).status === 200);

            const D = await register();
            await api(`/api/users/${D.user.id}/toggle`, { method: 'PUT', token: admin });
            check('a disabled account is out at once', (await api('/api/auth/me', { token: D.token })).status === 401);

            const E = await register();
            const dup = await api('/api/auth/profile', { method: 'PUT', token: E.token, json: { email: `${A.name}@example.org` } });
            check('an account cannot take another account\'s email', dup.status === 409, dup.status);
            // The whole name: the search returns ten results, and a shared prefix can match more
            const found = await api('/api/users/search?q=' + A.name, { token: E.token });
            check('user search finds people', Array.isArray(found.data) && found.data.some(u => u.username === A.name));
            check('and does not hand out their email', !found.text.includes('@example.org'));
        }

        console.log('\n3. Story password');
        const story = (await api('/api/stories/', { method: 'POST', token: A.token, json: { title: `Protetta ${tag}`, description: 'descrizione di prova' } })).data;
        {
            await api('/api/slides/', { method: 'POST', token: A.token, json: { story_id: story.id, title: 'Uno', narrative: '<p>segreto</p>' } });
            await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { status: 'published', visibility: 'public' } });
            check('readable before a password is set', (await api(`/api/stories/${story.id}/full`)).status === 200);

            check('only the owner sets it', (await api(`/api/stories/${story.id}/password`, { method: 'PUT', token: B.token, json: { password: 'apriti' } })).status !== 200);
            const set = await api(`/api/stories/${story.id}/password`, { method: 'PUT', token: A.token, json: { password: 'apriti-sesamo' } });
            check('the owner sets a password', set.status === 200 && set.data?.password_protected === true, set.text);

            const anon = await api(`/api/stories/${story.id}/full`);
            check('without it: refused, and told why', anon.status === 403 && anon.data?.detail === 'password_required', anon.text);
            check('nothing of the story leaks in the refusal', !anon.text.includes('segreto'));
            const wrong = await api(`/api/stories/${story.id}/full`, { headers: { 'X-Story-Password': 'sbagliata' } });
            check('a wrong one is refused', wrong.status === 403 && wrong.data?.detail === 'password_wrong');
            const right = await api(`/api/stories/${story.id}/full`, { headers: { 'X-Story-Password': 'apriti-sesamo' } });
            check('the right one opens it', right.status === 200 && right.text.includes('segreto'));
            check('the hash is never sent', !right.text.includes('password_hash') && !right.text.includes('$2b$'));
            check('the embed route asks for it too', (await api(`/api/stories/${story.id}/embed`)).status === 403);
            check('the author reads without it', (await api(`/api/stories/${story.id}/full`, { token: A.token })).status === 200);
            const listed = (await api('/api/stories/public')).data.find(s => s.id === story.id);
            check('the public list says it is protected', listed && listed.password_protected === true);
            check('and does not carry the hash', !JSON.stringify(listed).includes('$2b$'));

            // Saving settings from the editor must not wipe, or set, the password
            await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { settings: { theme: 'dark', password_hash: 'forged' } } });
            check('saving settings keeps the password', (await api(`/api/stories/${story.id}/full`)).status === 403);
            check('and cannot forge one', (await api(`/api/stories/${story.id}/full`, { headers: { 'X-Story-Password': 'apriti-sesamo' } })).status === 200);

            const off = await api(`/api/stories/${story.id}/password`, { method: 'PUT', token: A.token, json: { password: null } });
            check('the owner removes it', off.status === 200 && (await api(`/api/stories/${story.id}/full`)).status === 200);
        }

        console.log('\n4. Share link of a story that is not public');
        {
            await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { visibility: 'private' } });
            const mine = (await api(`/api/stories/${story.id}`, { token: A.token })).data;
            check('the author gets the share token', typeof mine.share_token === 'string' && mine.share_token.length > 10);
            check('without the token: not found', (await api(`/api/stories/${story.id}/full`)).status === 404);
            check('with a wrong token: not found', (await api(`/api/stories/${story.id}/full?share=wrong`)).status === 404);
            const shared = await api(`/api/stories/${story.id}/full?share=${mine.share_token}`);
            check('with the token: the story opens', shared.status === 200 && shared.text.includes('segreto'), shared.status);
            check('the reader does not get the token back in the story', !JSON.stringify(shared.data.story).includes(mine.share_token));
            await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { status: 'draft' } });
            check('a draft is not opened by its link', (await api(`/api/stories/${story.id}/full?share=${mine.share_token}`)).status === 404);
        }

        console.log('\n5. Other people\'s stories and layers');
        {
            check('analytics of a private story', (await api(`/api/stories/${story.id}/analytics`, { token: B.token })).status === 404);
            check('its versions', (await api(`/api/stories/${story.id}/versions`, { token: B.token })).status === 404);
            check('its contributions', (await api(`/api/contributions/story/${story.id}`)).status === 404);
            check('a made-up status is refused', (await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { status: 'banana' } })).status === 400);
            check('a cover that is not an address is refused',
                (await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { cover_image: `x')"><img src=x onerror=alert(1)>` } })).status === 400);

            const layer = (await api('/api/layers/', { method: 'POST', token: A.token, json: { name: `priv_${tag}`, layer_type: 'geojson', source_config: { url: 'https://example.org/a.geojson' } } })).data;
            check('a private layer is not readable anonymously', (await api(`/api/layers/${layer.id}`)).status === 404);
            check('nor listed to another editor', !(await api('/api/layers/', { token: B.token })).data.some(l => l.id === layer.id));
            const bStory = (await api('/api/stories/', { method: 'POST', token: B.token, json: { title: 'di B' } })).data;
            check('nor attachable to their story', (await api(`/api/layers/story/${bStory.id}`, { method: 'POST', token: B.token, json: { layer_id: layer.id } })).status === 404);
            check('its owner still reads it', (await api(`/api/layers/${layer.id}`, { token: A.token })).status === 200);

            const marker = await api('/api/slides/', { method: 'POST', token: A.token, json: { story_id: story.id, title: 'm' } });
            await api(`/api/slides/${marker.data.id}/markers`, { method: 'POST', token: A.token, json: { lng: 12, lat: 42, icon: 'x"><img src=x onerror=alert(1)>', color: 'red;background:url(x)' } });
            const back = (await api(`/api/slides/${marker.data.id}`, { token: A.token })).data.markers[0];
            check('a marker icon is reduced to an icon name', back.icon === 'geo-alt-fill|medium|circle', back.icon);
            check('a marker colour to a colour', back.color === '#e74c3c', back.color);
        }

        console.log('\n6. Uploads');
        {
            const html = new FormData();
            html.append('file', new Blob(['<html><script>alert(1)</script></html>'], { type: 'image/png' }), 'page.html');
            check('a page declared as an image is refused', (await api('/api/media/upload', { method: 'POST', token: A.token, form: html })).status === 400);

            const before = Number((await api('/api/3d/quota', { token: A.token })).data.used_mb);
            const png = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')]);
            const img = new FormData();
            img.append('file', new Blob([png], { type: 'image/png' }), 'dot.png');
            const up = await api('/api/media/upload', { method: 'POST', token: A.token, form: img });
            check('a real image is accepted', up.status === 200, up.text);
            check('stored under the extension of its type', /\.png$/.test(up.data?.url || ''));
            const served = await api(up.data.url);
            check('and served back through nginx', served.status === 200 && /image\/png/.test(served.headers.get('content-type') || ''), served.status);
            check('with script disabled for uploaded files', /script-src 'none'/.test(served.headers.get('content-security-policy') || ''));

            const big = new FormData();
            big.append('file', new Blob([JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { p: 'x'.repeat(300000) }, geometry: { type: 'Point', coordinates: [1, 2] } }] })], { type: 'application/json' }), 'big.geojson');
            const lay = await api('/api/layers/upload-geojson', { method: 'POST', token: A.token, form: big });
            const during = Number((await api('/api/3d/quota', { token: A.token })).data.used_mb);
            check('a layer upload counts against the quota', lay.status === 200 && during > before + 0.2, `${before} -> ${during}`);
            await api(`/api/layers/${lay.data.id}`, { method: 'DELETE', token: A.token });
            const after = Number((await api('/api/3d/quota', { token: A.token })).data.used_mb);
            check('and deleting it gives the space back', after < during - 0.2, `${during} -> ${after}`);

            const notGeo = new FormData();
            notGeo.append('file', new Blob(['[1,2,3]'], { type: 'application/json' }), 'list.json');
            check('JSON that is not GeoJSON is refused cleanly', (await api('/api/layers/upload-geojson', { method: 'POST', token: A.token, form: notGeo })).status === 400);
        }

        console.log('\n7. Proxies');
        {
            await api('/api/layers/', { method: 'POST', token: A.token, json: { name: 'fake wms', layer_type: 'wms', source_config: { url: 'https://example.com/' } } });
            const page = await api('/api/wms-proxy/tile?url=' + encodeURIComponent('https://example.com/'));
            check('the tile proxy does not serve a web page', !/text\/html/.test(page.headers.get('content-type') || ''), page.headers.get('content-type'));
            await api('/api/layers/', { method: 'POST', token: A.token, json: { name: 'loop', layer_type: 'wms', source_config: { url: 'http://0.0.0.0:8000/health' } } });
            check('nor reach this server through 0.0.0.0', (await api('/api/wms-proxy/tile?url=' + encodeURIComponent('http://0.0.0.0:8000/health'))).status === 403);
            check('Wikipedia search checks the language code',
                (await api('/api/geodata/wikipedia/search?q=roma&lang=' + encodeURIComponent('example.com/#'), { token: A.token })).status === 400);
        }

        console.log('\n8. Link preview for social networks');
        {
            await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { status: 'published', visibility: 'public', title: `Anteprima "<b>${tag}</b>"` } });
            const page = await api(`/s/${story.id}`);
            check('/s/<id> answers with a page', page.status === 200 && /text\/html/.test(page.headers.get('content-type') || ''), page.status);
            check('carrying the title as og:title', page.text.includes('property="og:title"') && page.text.includes(tag));
            check('and the description', page.text.includes('descrizione di prova'));
            check('with the title escaped', !page.text.includes('<b>' + tag) && page.text.includes('&lt;b&gt;'));
            check('and a way on to the story', page.text.includes(`/#/view/${story.id}`));
            await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { status: 'draft' } });
            check('a draft has no preview', (await api(`/s/${story.id}`)).status === 404);
            check('nor does a made-up path', (await api('/s/abc')).status === 404);
        }

        console.log('\n9. Scheduled publishing (waits for the scheduler, up to 75 s)');
        {
            const past = new Date(Date.now() - 60000).toISOString();
            const bad = await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { settings: { publish_at: 'domani' } } });
            check('a date that is not a date is refused', bad.status === 400);
            await api(`/api/stories/${story.id}`, { method: 'PUT', token: A.token, json: { visibility: 'public', settings: { publish_at: past } } });
            let status = 'draft';
            for (let i = 0; i < 25 && status !== 'published'; i++) {
                await sleep(3000);
                status = (await api(`/api/stories/${story.id}`, { token: A.token })).data.status;
            }
            check('a draft whose moment has come is published', status === 'published', status);
            const settings = (await api(`/api/stories/${story.id}`, { token: A.token })).data.settings;
            check('and the schedule is cleared, so it happens once', !('publish_at' in settings));
        }

        console.log('\n10. Sign-in attempts');
        {
            const victim = `nobody_${tag}`;
            const statuses = [];
            for (let i = 0; i < 20; i++) {
                // A different client address each time, to get past the per-address
                // limit and reach the one that counts failures per account
                statuses.push((await api('/api/auth/login', { method: 'POST', json: { username: victim, password: 'wrong' + i }, headers: { 'X-Real-IP': `203.0.113.${i + 1}` }, raw503: true })).status);
            }
            check('guessing one account\'s password is cut off', statuses.includes(429) || statuses.includes(503), statuses.join(','));
        }

        // Tidy up what would otherwise stay public on the instance
        await api(`/api/stories/${story.id}`, { method: 'DELETE', token: A.token });
    } finally {
        await setting('registration_mode', 'open');
        await setting('registration_default_role', 'editor');
        await setting('registration_invite_code', '');
    }

    console.log(failed ? `\n${failed} FAILURE(S)` : '\nALL ACCESS AND PUBLISHING CHECKS PASSED');
    process.exitCode = failed ? 1 : 0;
})().catch(err => { console.error('THREW', err); process.exitCode = 1; });
