/**
 * TalkingMaps – Story extras
 *
 * What a story can do beyond its slides, kept out of the editor and the viewer
 * so that neither has to grow for it:
 *
 *   - Languages     the same story told in more than one language
 *   - Publishing    link with preview for social networks, password, schedule
 *   - Embedding     which sites may show the story in an iframe
 *
 * Where each lives in the data (nothing here needs a database change):
 *
 *   story.settings.languages          ['en', 'fr']   languages beyond the original
 *   story.settings.default_language   'it'           what the original is written in
 *   story.settings.translations       { en: { title, description } }
 *   slide.style_overrides.translations{ en: { title, narrative } }
 *   story.settings.publish_at         ISO date, applied by the server's scheduler
 *   story.settings.unpublish_at       ISO date, same
 *   story.settings.embed_domains      ['example.org', '*.example.org']
 *
 * The password is the exception: it is set through its own endpoint and the
 * server never sends it back, only story.password_protected.
 */
const StoryExtras = {
    /** Languages offered when adding a translation; any other code can be typed. */
    COMMON_LANGUAGES: {
        it: 'Italiano', en: 'English', fr: 'Français', es: 'Español', de: 'Deutsch',
        ca: 'Català', pt: 'Português', sl: 'Slovenščina', hr: 'Hrvatski',
    },

    // ── Languages: reading ────────────────────────────────────

    /** The original language of a story. */
    defaultLanguage(story) {
        const code = story?.settings?.default_language;
        return this._isCode(code) ? code : 'it';
    },

    /** Every language a story can be read in, the original first. */
    languagesOf(story) {
        const extra = Array.isArray(story?.settings?.languages) ? story.settings.languages : [];
        const original = this.defaultLanguage(story);
        return [original, ...extra.filter(code => this._isCode(code) && code !== original)]
            .filter((code, i, all) => all.indexOf(code) === i);
    },

    languageName(code) {
        return this.COMMON_LANGUAGES[code] || String(code).toUpperCase();
    },

    _isCode(code) {
        return typeof code === 'string' && /^[a-z]{2,3}(-[a-z]{2,8})?$/i.test(code);
    },

    /**
     * Which language to open a story in: the one asked for if the story has it,
     * otherwise the reader's interface language if the story has it, otherwise
     * the original.
     */
    pickLanguage(story, wanted) {
        const available = this.languagesOf(story);
        for (const candidate of [wanted, typeof I18n !== 'undefined' ? I18n.getLang() : null]) {
            if (candidate && available.includes(String(candidate).toLowerCase())) return String(candidate).toLowerCase();
        }
        return available[0];
    },

    /**
     * A copy of the viewer's data with titles and texts in the given language.
     * A field that has no translation keeps the original, so a story translated
     * half-way reads as a mix and never shows an empty slide.
     */
    translate(data, lang) {
        const story = data.story || {};
        if (!lang || lang === this.defaultLanguage(story)) return data;
        const storyTr = story.settings?.translations?.[lang] || {};
        return {
            ...data,
            story: {
                ...story,
                title: storyTr.title || story.title,
                description: storyTr.description || story.description,
            },
            slides: (data.slides || []).map(slide => {
                const tr = slide.style_overrides?.translations?.[lang];
                if (!tr) return slide;
                return { ...slide, title: tr.title || slide.title, narrative: tr.narrative || slide.narrative };
            }),
        };
    },

    /**
     * Put the language selector in the viewer, or remove it when the story has
     * only one language. It floats over the viewer, outside the toolbar, because
     * an embedded story has no toolbar and still needs it.
     */
    mountLanguageSwitch(viewerEl, story, current, onChange) {
        document.getElementById('viewer-lang-switch')?.remove();
        const languages = this.languagesOf(story);
        if (languages.length < 2 || !viewerEl) return;

        const select = document.createElement('select');
        select.id = 'viewer-lang-switch';
        select.className = 'form-select form-select-sm';
        select.setAttribute('aria-label', 'Language');
        // Top left, under the toolbar: the bottom right corner belongs to the
        // slide arrows and the map credits, which covered it
        select.style.cssText = 'position:absolute;left:12px;top:60px;z-index:30;width:auto;max-width:160px;opacity:.95;box-shadow:0 2px 8px rgba(0,0,0,.25)';
        for (const code of languages) {
            const option = document.createElement('option');
            option.value = code;
            option.textContent = this.languageName(code);
            option.selected = code === current;
            select.appendChild(option);
        }
        select.addEventListener('change', () => onChange(select.value));
        viewerEl.appendChild(select);
    },

    // ── Embedding ─────────────────────────────────────────────

    /**
     * Whether the page framing this story is one its author allowed.
     * An empty list means any site. This runs inside the embedded page, which
     * the framing site cannot alter: it reads who its parent is from the browser.
     */
    embedAllowed(story) {
        const allowed = Array.isArray(story?.settings?.embed_domains) ? story.settings.embed_domains : [];
        if (!allowed.length) return true;
        if (window.self === window.top) return true; // opened directly, not framed

        let parent = '';
        try {
            const origins = window.location.ancestorOrigins;
            const source = (origins && origins.length) ? origins[0] : document.referrer;
            parent = source ? new URL(source).host.toLowerCase() : '';
        } catch (_) {
            parent = '';
        }
        // The browser would not say who is framing: with a restriction in place,
        // not knowing is a refusal
        if (!parent) return false;
        if (parent === window.location.host.toLowerCase()) return true;

        const bare = parent.replace(/:\d+$/, '');
        return allowed.some(rule => {
            rule = String(rule).toLowerCase();
            if (rule.startsWith('*.')) {
                const suffix = rule.slice(1); // ".example.org"
                return bare.endsWith(suffix) || bare === suffix.slice(1);
            }
            return rule === parent || rule === bare;
        });
    },

    // ── Publishing dialog ─────────────────────────────────────

    /** Address of the page social networks read (see the /s/ route in nginx). */
    previewUrl(storyId) {
        return `${window.location.origin}/s/${parseInt(storyId, 10)}`;
    },

    _toLocalInput(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (isNaN(d)) return '';
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    },

    _fromLocalInput(value) {
        if (!value) return null;
        const d = new Date(value);
        return isNaN(d) ? null : d.toISOString();
    },

    /**
     * Password, schedule, allowed embed sites and the social link, in one place.
     * @param {object} story - the editor's story object; its settings are updated in place
     */
    async openPublishing(story) {
        const t = I18n.t.bind(I18n);
        const esc = App.escHtml.bind(App);
        const settings = story.settings || (story.settings = {});
        const published = story.status === 'published';
        const reachable = published && ['public', 'unlisted'].includes(story.visibility);

        await App.modal({
            title: t('extras.publishing'),
            size: 'lg',
            body: `
                <div class="mb-4">
                    <label class="form-label"><i class="bi bi-share"></i> ${t('extras.social_link')}</label>
                    <small class="text-muted d-block mb-2">${t('extras.social_link_desc')}</small>
                    <div class="input-group">
                        <input type="text" class="form-control" id="extras-social-url" readonly value="${esc(this.previewUrl(story.id))}">
                        <button class="btn btn-outline-primary" type="button" id="extras-social-copy"><i class="bi bi-clipboard"></i></button>
                    </div>
                    ${reachable ? '' : `<small class="text-warning d-block mt-1"><i class="bi bi-exclamation-triangle"></i> ${t('extras.social_needs_public')}</small>`}
                </div>

                <div class="mb-4">
                    <label class="form-label"><i class="bi bi-lock"></i> ${t('extras.password')}</label>
                    <small class="text-muted d-block mb-2">${t('extras.password_desc')}</small>
                    <div class="input-group">
                        <input type="password" class="form-control" id="extras-password" autocomplete="new-password"
                               placeholder="${esc(story.password_protected ? t('extras.password_set_ph') : t('extras.password_new_ph'))}">
                        <button class="btn btn-outline-primary" type="button" id="extras-password-save">${t('action.save')}</button>
                        <button class="btn btn-outline-danger" type="button" id="extras-password-remove" ${story.password_protected ? '' : 'disabled'}>${t('extras.password_remove')}</button>
                    </div>
                    <small class="d-block mt-1" id="extras-password-state"></small>
                </div>

                <div class="mb-4">
                    <label class="form-label"><i class="bi bi-calendar-event"></i> ${t('extras.schedule')}</label>
                    <small class="text-muted d-block mb-2">${t('extras.schedule_desc')}</small>
                    <div class="row g-2">
                        <div class="col-md-6">
                            <label class="form-label small">${t('extras.publish_at')}</label>
                            <input type="datetime-local" class="form-control" id="extras-publish-at" value="${esc(this._toLocalInput(settings.publish_at))}">
                        </div>
                        <div class="col-md-6">
                            <label class="form-label small">${t('extras.unpublish_at')}</label>
                            <input type="datetime-local" class="form-control" id="extras-unpublish-at" value="${esc(this._toLocalInput(settings.unpublish_at))}">
                        </div>
                    </div>
                </div>

                <div class="mb-2">
                    <label class="form-label"><i class="bi bi-window-stack"></i> ${t('extras.embed_domains')}</label>
                    <small class="text-muted d-block mb-2">${t('extras.embed_domains_desc')}</small>
                    <textarea class="form-control" id="extras-embed-domains" rows="2" placeholder="example.org&#10;*.example.org"
                              style="font-family:monospace;font-size:12px">${esc((settings.embed_domains || []).join('\n'))}</textarea>
                </div>
                <div class="text-end">
                    <button class="btn btn-primary" type="button" id="extras-save">${t('extras.save_schedule')}</button>
                </div>
            `,
            confirmText: t('action.close'),
            onConfirm: () => true,
            onReady: () => {
                const byId = id => document.getElementById(id);
                const state = byId('extras-password-state');
                const showState = () => {
                    state.className = 'd-block mt-1 ' + (story.password_protected ? 'text-success' : 'text-muted');
                    state.textContent = story.password_protected ? t('extras.password_on') : t('extras.password_off');
                    byId('extras-password-remove').disabled = !story.password_protected;
                };
                showState();

                byId('extras-social-copy').addEventListener('click', () => {
                    App.copyText(byId('extras-social-url').value).then((ok) => {
                        if (ok) App.toast(t('editor.share_copied'), 'success');
                        else byId('extras-social-url').select();
                    });
                });

                byId('extras-password-save').addEventListener('click', async () => {
                    const value = byId('extras-password').value;
                    if (value.length < 4) return App.toast(t('extras.password_short'), 'warning');
                    try {
                        await Api.setStoryPassword(story.id, value);
                        story.password_protected = true;
                        byId('extras-password').value = '';
                        showState();
                        App.toast(t('extras.password_saved'), 'success');
                    } catch (err) { App.toast(err.message, 'danger'); }
                });
                byId('extras-password-remove').addEventListener('click', async () => {
                    try {
                        await Api.setStoryPassword(story.id, null);
                        story.password_protected = false;
                        showState();
                        App.toast(t('extras.password_removed'), 'success');
                    } catch (err) { App.toast(err.message, 'danger'); }
                });

                byId('extras-save').addEventListener('click', async () => {
                    const next = { ...settings };
                    const publishAt = this._fromLocalInput(byId('extras-publish-at').value);
                    const unpublishAt = this._fromLocalInput(byId('extras-unpublish-at').value);
                    if (publishAt && unpublishAt && unpublishAt <= publishAt) {
                        return App.toast(t('extras.schedule_order'), 'warning');
                    }
                    if (publishAt) next.publish_at = publishAt; else delete next.publish_at;
                    if (unpublishAt) next.unpublish_at = unpublishAt; else delete next.unpublish_at;
                    next.embed_domains = byId('extras-embed-domains').value
                        .split(/[\s,]+/).map(d => d.trim()).filter(Boolean);
                    try {
                        await Api.updateStory(story.id, { settings: next });
                        // The server normalises both lists; keep what was typed until the next load
                        Object.keys(settings).forEach(k => delete settings[k]);
                        Object.assign(settings, next);
                        App.toast(t('extras.saved'), 'success');
                    } catch (err) { App.toast(err.message, 'danger'); }
                });
            },
        });
    },

    // ── Translations dialog ───────────────────────────────────

    /**
     * Edit a story's translations.
     * @param {object} story - the editor's story object (settings updated in place)
     * @param {Array} slides - the editor's slides (style_overrides updated in place)
     */
    async openTranslations(story, slides) {
        const t = I18n.t.bind(I18n);
        const esc = App.escHtml.bind(App);
        const settings = story.settings || (story.settings = {});
        const original = this.defaultLanguage(story);
        let current = this.languagesOf(story)[1] || null;

        // Working copy: nothing is saved until "Save" is pressed
        const draft = {
            languages: this.languagesOf(story).slice(1),
            story: JSON.parse(JSON.stringify(settings.translations || {})),
            slides: Object.fromEntries(slides.map(s => [s.id, JSON.parse(JSON.stringify(s.style_overrides?.translations || {}))])),
        };

        const languageOptions = () => Object.entries(this.COMMON_LANGUAGES)
            .filter(([code]) => code !== original && !draft.languages.includes(code))
            .map(([code, name]) => `<option value="${esc(code)}">${esc(name)}</option>`).join('');

        const renderTabs = () => draft.languages.map(code => `
            <button type="button" class="btn btn-sm ${code === current ? 'btn-primary' : 'btn-outline-primary'}" data-lang="${esc(code)}">${esc(this.languageName(code))}</button>
        `).join('');

        const renderFields = () => {
            if (!current) return `<div class="text-muted p-3">${t('extras.tr_none')}</div>`;
            const storyTr = draft.story[current] || {};
            return `
                <div class="d-flex justify-content-between align-items-center mb-2">
                    <small class="text-muted">${t('extras.tr_hint')}</small>
                    <div class="btn-group btn-group-sm">
                        <button type="button" class="btn btn-outline-primary" id="tr-ai"><i class="bi bi-stars"></i> ${t('extras.tr_ai')}</button>
                        <button type="button" class="btn btn-outline-danger" id="tr-remove"><i class="bi bi-trash"></i> ${t('extras.tr_remove')}</button>
                    </div>
                </div>
                <div class="border rounded p-2 mb-2">
                    <div class="small text-muted mb-1">${t('extras.tr_story')}: ${esc(story.title || '')}</div>
                    <input type="text" class="form-control form-control-sm mb-1" data-tr="story-title" placeholder="${esc(story.title || '')}" value="${esc(storyTr.title || '')}">
                    <input type="text" class="form-control form-control-sm" data-tr="story-description" placeholder="${esc(story.description || '')}" value="${esc(storyTr.description || '')}">
                </div>
                ${slides.map((slide, i) => {
                    const tr = draft.slides[slide.id]?.[current] || {};
                    return `
                    <div class="border rounded p-2 mb-2" data-slide="${parseInt(slide.id, 10)}">
                        <div class="small text-muted mb-1">${i + 1}. ${esc(slide.title || t('editor.untitled'))}</div>
                        <input type="text" class="form-control form-control-sm mb-1" data-tr="title" placeholder="${esc(slide.title || '')}" value="${esc(tr.title || '')}">
                        <div class="form-control form-control-sm" data-tr="narrative" contenteditable="true"
                             style="min-height:70px;max-height:220px;overflow:auto">${App.sanitize(tr.narrative || '')}</div>
                    </div>`;
                }).join('')}
            `;
        };

        // Copy what is on screen into the draft, so switching language loses nothing
        const collect = () => {
            if (!current) return;
            const box = document.getElementById('tr-fields');
            if (!box) return;
            const clean = value => (value || '').trim();
            const storyTr = {
                title: clean(box.querySelector('[data-tr="story-title"]')?.value),
                description: clean(box.querySelector('[data-tr="story-description"]')?.value),
            };
            if (storyTr.title || storyTr.description) draft.story[current] = storyTr; else delete draft.story[current];
            box.querySelectorAll('[data-slide]').forEach(el => {
                const id = el.dataset.slide;
                const title = clean(el.querySelector('[data-tr="title"]').value);
                const narrativeEl = el.querySelector('[data-tr="narrative"]');
                const narrative = narrativeEl.textContent.trim() ? App.sanitize(narrativeEl.innerHTML) : '';
                draft.slides[id] = draft.slides[id] || {};
                if (title || narrative) draft.slides[id][current] = { title, narrative }; else delete draft.slides[id][current];
            });
        };

        const refresh = () => {
            document.getElementById('tr-tabs').innerHTML = renderTabs();
            document.getElementById('tr-add').innerHTML = `<option value="">${esc(t('extras.tr_add'))}</option>${languageOptions()}<option value="__other__">${esc(t('extras.tr_other'))}</option>`;
            document.getElementById('tr-fields').innerHTML = renderFields();
            wire();
        };

        const wire = () => {
            document.querySelectorAll('#tr-tabs [data-lang]').forEach(btn => btn.addEventListener('click', () => {
                collect();
                current = btn.dataset.lang;
                refresh();
            }));
            document.getElementById('tr-remove')?.addEventListener('click', () => {
                draft.languages = draft.languages.filter(code => code !== current);
                delete draft.story[current];
                Object.values(draft.slides).forEach(tr => delete tr[current]);
                current = draft.languages[0] || null;
                refresh();
            });
            document.getElementById('tr-ai')?.addEventListener('click', async (event) => {
                collect();
                const button = event.currentTarget;
                button.disabled = true;
                try {
                    await this._translateWithAI(story, slides, draft, current, (done, total) => {
                        button.innerHTML = `<span class="spinner-border spinner-border-sm"></span> ${done}/${total}`;
                    });
                    App.toast(t('extras.tr_ai_done'), 'success');
                } catch (err) {
                    App.toast(err.message, 'danger');
                }
                refresh();
            });
        };

        await App.modal({
            title: t('extras.translations'),
            size: 'lg',
            body: `
                <div class="d-flex flex-wrap gap-2 align-items-center mb-3">
                    <span class="badge bg-secondary">${esc(this.languageName(original))} · ${t('extras.tr_original')}</span>
                    <span id="tr-tabs" class="d-flex flex-wrap gap-1"></span>
                    <select class="form-select form-select-sm" id="tr-add" style="width:auto"></select>
                </div>
                <div id="tr-fields" style="max-height:55vh;overflow:auto"></div>
            `,
            confirmText: t('action.save'),
            onReady: () => {
                refresh();
                document.getElementById('tr-add').addEventListener('change', async (event) => {
                    let code = event.target.value;
                    if (code === '__other__') code = (await App.prompt(t('extras.tr_other_prompt'), '') || '').trim().toLowerCase();
                    if (!this._isCode(code) || code === original || draft.languages.includes(code)) return refresh();
                    collect();
                    draft.languages.push(code);
                    current = code;
                    refresh();
                });
            },
            onConfirm: () => { collect(); return true; },
        }).then(async (confirmed) => {
            if (!confirmed) return;
            try {
                await this._saveTranslations(story, slides, draft);
                App.toast(t('extras.saved'), 'success');
            } catch (err) {
                App.toast(err.message, 'danger');
            }
        });
    },

    /** Fill the empty fields of one language through the user's AI provider. */
    async _translateWithAI(story, slides, draft, lang, onProgress) {
        const target = this.languageName(lang);
        const jobs = [];
        const ask = async (text) => (await Api.generateText({ task: 'translate', target_language: target, prompt: text })).text || '';

        const storyTr = draft.story[lang] = draft.story[lang] || {};
        if (story.title && !storyTr.title) jobs.push(async () => { storyTr.title = (await ask(story.title)).trim(); });
        if (story.description && !storyTr.description) jobs.push(async () => { storyTr.description = (await ask(story.description)).trim(); });
        for (const slide of slides) {
            const perSlide = draft.slides[slide.id] = draft.slides[slide.id] || {};
            const tr = perSlide[lang] = perSlide[lang] || { title: '', narrative: '' };
            if (slide.title && !tr.title) jobs.push(async () => { tr.title = (await ask(slide.title)).trim(); });
            // What comes back is text from a remote model: it goes through the
            // sanitizer like anything else that becomes HTML
            if (slide.narrative && !tr.narrative) jobs.push(async () => { tr.narrative = App.sanitize(await ask(slide.narrative)); });
        }
        if (!jobs.length) return;
        for (let i = 0; i < jobs.length; i++) {
            onProgress(i + 1, jobs.length);
            await jobs[i]();
        }
    },

    async _saveTranslations(story, slides, draft) {
        const settings = story.settings || (story.settings = {});
        const next = { ...settings, languages: draft.languages, translations: draft.story };
        if (!draft.languages.length) { delete next.languages; delete next.translations; }
        await Api.updateStory(story.id, { settings: next });
        Object.keys(settings).forEach(k => delete settings[k]);
        Object.assign(settings, next);

        for (const slide of slides) {
            const before = JSON.stringify(slide.style_overrides?.translations || {});
            const translations = {};
            for (const code of draft.languages) {
                const tr = draft.slides[slide.id]?.[code];
                if (tr && (tr.title || tr.narrative)) translations[code] = tr;
            }
            if (JSON.stringify(translations) === before) continue;
            const overrides = { ...(slide.style_overrides || {}) };
            if (Object.keys(translations).length) overrides.translations = translations; else delete overrides.translations;
            await Api.updateSlide(slide.id, { style_overrides: overrides });
            slide.style_overrides = overrides;
        }
    },
};
