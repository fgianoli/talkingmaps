/**
 * TalkingMaps – Story Viewer
 * Scroll-driven storytelling engine inspired by ESRI StoryMaps & Odyssey.js
 * Supports: 2D maps (MapLibre), 3D globe (Cesium), charts, dashboards,
 *           point clouds (Potree), iframes, media backgrounds
 *
 * Per-slide layout: each slide independently positions its content
 * (side-left, side-right, center, cover, full-map, full-media,
 *  text-only, text-media, separator)
 */
const StoryViewer = {
    _data: null,
    _currentSlide: 0,
    _slides: [],
    _observer: null,
    _map: null,
    _is3D: false,
    _chartInstances: [],

    // Timeline state
    _timelineInterval: null,
    _timelinePlaying: false,

    // Audio state
    _currentAudio: null,

    // Contributions (participatory maps)
    _contributions: [],
    _contributionMarkers: [],
    _contributionMode: false,  // true when user is placing a point
    _stopContributionMode: null,
    _contributionPin: null,
    // Sent by this reader in this visit and still awaiting moderation
    _pendingContributions: [],

    // Layouts that show the map (2D or 3D) — cover hides the map (fullscreen copertina)
    // image-map: navigable image (painting, floor plan) via MapLibre image source
    _mapLayouts: ['side-left', 'side-right', 'center', 'full-map', 'image-map', 'globe-3d', 'potree-3d'],
    _3dLayouts: ['globe-3d', 'potree-3d'],

    /**
     * Load and display a full story
     * @param {object} data - { story, slides, markers, layers, basemaps }
     */
    load(data) {
        // The story as it arrived, before any translation: switching language
        // starts again from this
        this._rawData = data;
        if (typeof StoryExtras !== 'undefined') {
            this._lang = StoryExtras.pickLanguage(data.story, this._lang || App._preferredLang);
            data = StoryExtras.translate(data, this._lang);
        }
        this._data = data;
        this._slides = data.slides.filter(s => s.visible !== false);
        this._currentSlide = 0;

        const viewer = document.getElementById('story-viewer');
        viewer.classList.remove('d-none');

        // Apply story theme
        const theme = data.story.settings?.theme || 'light';
        viewer.setAttribute('data-theme', theme);

        // Embed mode: hide toolbar/close button
        if (App.embedMode) {
            const toolbar = document.getElementById('viewer-toolbar');
            if (toolbar) toolbar.classList.add('d-none');
            const closeBtn = document.getElementById('viewer-close');
            if (closeBtn) closeBtn.classList.add('d-none');
        }

        // Static package: there is no application behind the viewer to close it
        // into, and its "share" link would point at a route that does not exist
        if (App.staticMode) {
            document.getElementById('viewer-close')?.classList.add('d-none');
            document.getElementById('viewer-share-btn')?.classList.add('d-none');
        }

        // Language selector, when the story is told in more than one
        if (typeof StoryExtras !== 'undefined') {
            StoryExtras.mountLanguageSwitch(viewer, this._rawData.story, this._lang, (lang) => {
                const raw = this._rawData;
                const at = this._currentSlide;
                this.destroy();
                this._lang = lang;
                this.load(raw);
                if (at > 0) setTimeout(() => this.goTo(at), 600);
            });
        }

        // Inject custom CSS if present
        this._injectCustomCSS(data.story.settings?.custom_css);

        // Title
        document.getElementById('viewer-title').textContent = data.story.title;
        document.getElementById('viewer-progress').textContent = `1 / ${this._slides.length}`;

        // Init 2D map
        this._initMap(data);

        // Build narrative
        this._buildNarrative();

        // Setup scroll observer
        this._setupScrollObserver();

        // Setup keyboard navigation
        this._setupKeyboard();

        // Setup touch swipe for mobile
        this._setupTouchSwipe();

        // Mobile swipe hint
        if ('ontouchstart' in window && !sessionStorage.getItem('tm_swipe_hint')) {
            const hint = document.createElement('div');
            hint.className = 'mobile-swipe-hint';
            hint.innerHTML = `<i class="bi bi-hand-index"></i> ${App.escHtml(I18n.t('viewer.swipe_hint'))}`;
            document.getElementById('story-viewer')?.appendChild(hint);
            sessionStorage.setItem('tm_swipe_hint', '1');
            setTimeout(() => hint.remove(), 3500);
        }

        // Button names in the reader's language, for the tooltip and for screen readers
        Object.entries({
            'viewer-close': 'viewer.btn_close', 'viewer-toggle-3d': 'viewer.btn_3d',
            'viewer-basemap-btn': 'viewer.btn_basemap', 'viewer-print-btn': 'viewer.btn_print',
            'viewer-share-btn': 'viewer.btn_share', 'viewer-prev': 'viewer.btn_prev',
            'viewer-next': 'viewer.btn_next', 'viewer-geocode-toggle': 'viewer.btn_search',
        }).forEach(([id, key]) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.title = I18n.t(key);
            el.setAttribute('aria-label', I18n.t(key));
        });

        // Navigation buttons
        document.getElementById('viewer-prev').onclick = () => this.goTo(this._currentSlide - 1);
        document.getElementById('viewer-next').onclick = () => this.goTo(this._currentSlide + 1);

        // 3D toggle
        document.getElementById('viewer-toggle-3d').onclick = () => this._toggle3D();

        // Basemap selector
        this._setupBasemapSelector(data.basemaps);

        // Share button
        document.getElementById('viewer-share-btn').onclick = () => {
            const url = window.location.origin + window.location.pathname + '#/view/' + data.story.id;
            App.copyLink(url);
        };

        // Print button
        document.getElementById('viewer-print-btn').onclick = () => this._printSlide();

        // Geocode search in viewer
        this._setupViewerGeocode();

        // Build Table of Contents (chapters)
        this._buildTOC();

        // Load contributions if participatory mode is enabled
        if (data.story.settings?.participatory_enabled) {
            this._initParticipatory(data.story);
        }

        // Build unguided navigation if enabled
        if (data.story.settings?.navigation_mode === 'unguided') {
            this._buildUnguidedNav();
        }

        // Handle hotspot links (data-tm-link clicks)
        document.getElementById('viewer-narrative').addEventListener('click', (e) => {
            const link = e.target.closest('[data-tm-link]');
            if (!link) return;
            e.preventDefault();
            const val = link.getAttribute('data-tm-link');
            if (!val) return;
            const [type, id] = val.split(':');
            if (type === 'marker') {
                const marker = (this._data.markers || []).find(m => String(m.id) === id);
                if (marker) {
                    TmMap.flyTo({
                        center: [marker.lng, marker.lat],
                        zoom: Math.max(this._map ? TmMap.getState().zoom : 14, 14),
                        duration: 1500,
                    });
                }
            } else if (type === 'layer') {
                const layer = (this._data.layers || []).find(l => l.layer_id === id);
                if (layer) {
                    TmMap.setLayerVisibility(id, true);
                    // Brief highlight pulse
                    const map = TmMap.getMap();
                    if (map && map.getLayer(id)) {
                        const origOpacity = map.getPaintProperty(id, 'fill-opacity') || map.getPaintProperty(id, 'line-opacity') || 1;
                        map.setPaintProperty(id, map.getLayer(id).type === 'line' ? 'line-opacity' : 'fill-opacity', 0.2);
                        setTimeout(() => {
                            try { map.setPaintProperty(id, map.getLayer(id).type === 'line' ? 'line-opacity' : 'fill-opacity', origOpacity); } catch {}
                        }, 800);
                    }
                }
            }
        });

        // Make map interactive: pointer events pass through empty slide areas
        this._setupMapInteractivity();

        // Load initial slide once the style is usable: the first slide may switch
        // basemap, filter a layer or start the timeline, and none of that can attach
        // to a style that has not loaded yet.
        TmMap.whenReady(() => setTimeout(() => this._onSlideEnter(0), 150));

        // Autoplay: auto-scroll slides every 8 seconds
        if (App.embedMode && App.embedOptions.autoplay) {
            this._startAutoplay();
        }
    },

    _injectCustomCSS(css) {
        this._removeCustomCSS();
        if (!css || !css.trim()) return;
        const style = document.createElement('style');
        style.id = 'tm-custom-story-css';
        style.textContent = css;
        document.head.appendChild(style);
    },

    _removeCustomCSS() {
        const existing = document.getElementById('tm-custom-story-css');
        if (existing) existing.remove();
    },

    _autoplayTimer: null,

    _startAutoplay() {
        this._stopAutoplay();
        this._autoplayTimer = setInterval(() => {
            const next = this._currentSlide + 1;
            if (next < this._slides.length) {
                this.goTo(next);
            } else {
                this.goTo(0); // loop back to start
            }
        }, 8000);
    },

    _stopAutoplay() {
        if (this._autoplayTimer) {
            clearInterval(this._autoplayTimer);
            this._autoplayTimer = null;
        }
    },

    destroy() {
        TmMap.stopAllAutoRefresh();
        TmMap.disableCompare();
        TmMap.destroy();
        Cesium3D.destroy();
        TmCharts.destroyAll();
        this._removeCustomCSS();
        this._stopAutoplay();
        if (this._observer) this._observer.disconnect();
        document.removeEventListener('keydown', this._keyHandler);
        // Remove TOC elements
        document.getElementById('viewer-toc-toggle')?.remove();
        document.getElementById('viewer-toc-panel')?.remove();
        // Cleanup timeline
        this._stopTimeline();
        this._clearTimelineFilter();
        document.getElementById('viewer-timeline-control')?.remove();
        // Cleanup audio
        if (this._currentAudio) {
            this._currentAudio.pause();
            this._currentAudio = null;
        }
        document.getElementById('viewer-audio-control')?.remove();
        // Cleanup contributions
        this._stopContributionMode?.();
        this._closeContributionForm();
        this._contributionMarkers.forEach(m => m.remove());
        this._contributionMarkers = [];
        this._contributions = [];
        this._pendingContributions = [];
        document.getElementById('tm-contribute-btn')?.remove();
        this._data = null;
        this._slides = [];
        this._chartInstances = [];
        this._chapters = [];
    },

    goTo(index) {
        if (index < 0 || index >= this._slides.length) return;
        const slideEl = document.querySelector(`[data-slide-index="${index}"]`);
        if (slideEl) slideEl.scrollIntoView({ behavior: 'smooth' });
    },

    // ── Map Init ─────────────────────────
    _initMap(data) {
        const firstSlide = this._slides[0];
        const center = firstSlide?.map_center
            ? [firstSlide.map_center.lng, firstSlide.map_center.lat]
            : [12.49, 41.89]; // Rome default

        this._map = TmMap.init('viewer-map', {
            center,
            zoom: firstSlide?.map_zoom || 5,
            bearing: firstSlide?.map_bearing || 0,
            pitch: firstSlide?.map_pitch || 0,
            basemaps: data.basemaps,
        });

        // Add story layers once the style can take them. Visibility and auto-refresh
        // have to wait too: both look the layer up by id, and until it exists they
        // would quietly do nothing.
        if (data.layers?.length) {
            TmMap.whenReady(() => {
                data.layers.forEach(l => {
                    TmMap.addLayer({
                        id: l.layer_id,
                        layer_type: l.layer_type,
                        source_config: l.source_config,
                        style_config: l.custom_style && Object.keys(l.custom_style).length ? l.custom_style : l.style_config,
                        opacity: l.opacity,
                    });
                    if (!l.visible) TmMap.setLayerVisibility(l.layer_id, false);
                    // Start auto-refresh if configured
                    if (l.source_config?.autoRefreshMinutes > 0) {
                        TmMap.startAutoRefresh(l.layer_id, l.source_config.autoRefreshMinutes);
                    }
                });
            });
        }
    },

    /**
     * Whether the narrative already opens with a heading saying the same thing as
     * the slide title, in which case the viewer should not print it a second time.
     * Compared on normalised text, so punctuation and spacing do not matter.
     */
    _narrativeRepeatsTitle(slide) {
        if (!slide.title || !slide.narrative) return false;
        const match = slide.narrative.match(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/i);
        if (!match) return false;

        // Parsed in a document of its own, which never loads or runs anything.
        // A detached <div>.innerHTML does: an <img onerror> in the heading fired
        // here, before the narrative had been through the sanitizer.
        const probe = new DOMParser().parseFromString(String(match[2]), 'text/html').body;
        const normalise = str => (str || '')
            .replace(/\s+/g, ' ')
            .replace(/[.,;:!?"'’“”]/g, '')
            .trim()
            .toLowerCase();
        return normalise(probe.textContent) === normalise(slide.title);
    },

    // ── Narrative Build (per-slide layout) ──
    _buildNarrative() {
        const container = document.getElementById('viewer-narrative');
        container.innerHTML = '';
        // Remove fixed positioning classes — we use per-slide layout now
        container.className = 'viewer-narrative-scroll';
        // The container is reused between stories and keeps its scroll offset, so a
        // new story opened after reading part of another one started at whatever
        // slide sat at that pixel position instead of at the beginning.
        container.scrollTop = 0;

        this._slides.forEach((slide, idx) => {
            const layout = slide.layout || 'side-left';
            const hasMap = this._mapLayouts.includes(layout);

            const slideEl = document.createElement('div');
            slideEl.className = `viewer-slide slide-layout-${layout}`;
            slideEl.dataset.slideIndex = idx;
            slideEl.dataset.layout = layout;
            slideEl.dataset.transition = slide.style_overrides?.transition || 'fade';

            // Content block with card style and text alignment
            const content = document.createElement('div');
            const cardStyle = slide.style_overrides?.card_style || 'card';
            const textAlign = slide.style_overrides?.text_align || 'left';
            content.className = `viewer-slide-content viewer-card-${cardStyle}`;
            if (textAlign !== 'left') content.style.textAlign = textAlign;

            // Title (sanitized). Narratives conventionally open with their own
            // heading — every built-in template writes the title into both fields —
            // so rendering this one unconditionally showed it twice. The title is
            // still what the editor list and the table of contents use.
            if (slide.title && layout !== 'full-map' && !this._narrativeRepeatsTitle(slide)) {
                const titleTag = layout === 'separator' ? 'h1' : 'h2';
                content.innerHTML += `<${titleTag}>${App.escHtml(slide.title)}</${titleTag}>`;
            }

            // Narrative HTML (sanitized via DOMPurify)
            if (slide.narrative && layout !== 'separator') {
                content.innerHTML += App.sanitize(slide.narrative);
            }

            // Process embedded elements in narrative
            this._processEmbeds(content, slide, idx);

            // Prepare word-by-word / staggered reveals (no-op for other transitions)
            TmAnimate.prepareText(content, slideEl.dataset.transition);

            // For text-media: wrap content + background media side by side
            if (layout === 'text-media' && slide.background_media) {
                const wrapper = document.createElement('div');
                wrapper.className = 'viewer-text-media-wrapper';

                const textSide = document.createElement('div');
                textSide.className = 'viewer-text-media-text';
                textSide.appendChild(content);

                const mediaSide = document.createElement('div');
                mediaSide.className = 'viewer-text-media-media';
                const bgMedia = this._sanitizeUrl(slide.background_media);
                const isVideo = /\.(mp4|webm|ogg)/i.test(bgMedia);
                if (isVideo) {
                    const vid = document.createElement('video');
                    vid.src = bgMedia; vid.autoplay = true; vid.muted = true; vid.loop = true; vid.playsInline = true;
                    vid.style.cssText = 'width:100%;height:100%;object-fit:cover;border-radius:12px';
                    mediaSide.appendChild(vid);
                } else {
                    const img = document.createElement('img');
                    img.src = bgMedia; img.alt = '';
                    img.style.cssText = 'width:100%;height:100%;object-fit:cover;border-radius:12px';
                    mediaSide.appendChild(img);
                }

                wrapper.appendChild(textSide);
                wrapper.appendChild(mediaSide);
                slideEl.appendChild(wrapper);
            } else {
                slideEl.appendChild(content);

                // Background media (for non text-media layouts)
                if (slide.background_media && layout !== 'text-media') {
                    const safeUrl = this._sanitizeUrl(slide.background_media);
                    slideEl.style.backgroundImage = `url('${safeUrl}')`;
                    slideEl.style.backgroundSize = 'cover';
                    slideEl.style.backgroundPosition = 'center';
                    if (slide.background_opacity !== null && slide.background_opacity !== undefined) {
                        const opacity = Math.max(0, Math.min(1, parseFloat(slide.background_opacity) || 1));
                        const overlay = document.createElement('div');
                        overlay.style.cssText = `position:absolute;inset:0;background:rgba(0,0,0,${1 - opacity});pointer-events:none;`;
                        slideEl.insertBefore(overlay, slideEl.firstChild);
                    }
                }
            }

            // Scroll hint on first slide.
            // Built with appendChild, not innerHTML +=: the latter re-serialises and
            // re-parses the whole slide, silently dropping every listener the embeds
            // above just attached (gallery, image comparison, express maps).
            if (idx === 0 && this._slides.length > 1) {
                const hint = document.createElement('div');
                hint.className = 'scroll-hint';
                hint.innerHTML = '<i class="bi bi-chevron-double-down"></i>';
                slideEl.appendChild(hint);
            }

            container.appendChild(slideEl);
        });
    },

    /**
     * Process embedded content markers in narrative HTML
     */
    _processEmbeds(contentEl, slide, slideIdx) {
        const overrides = slide.style_overrides || {};

        // Key figures — rendered at zero, counted up when the slide becomes active
        if (overrides.stats?.items?.length) {
            TmAnimate.renderStats(contentEl, overrides.stats);
        }

        if (overrides.chart) {
            const chartContainer = document.createElement('div');
            chartContainer.className = 'slide-chart-container';
            contentEl.appendChild(chartContainer);
            chartContainer.dataset.chartConfig = JSON.stringify(overrides.chart);
        }

        if (overrides.dashboard) {
            const dashContainer = document.createElement('div');
            dashContainer.className = 'slide-dashboard';
            contentEl.appendChild(dashContainer);
            TmCharts.renderDashboardWidgets(dashContainer, overrides.dashboard);
        }

        if (overrides.iframe) {
            const iframeContainer = document.createElement('div');
            iframeContainer.className = 'slide-iframe-container';
            // Built with the DOM: as a string, a quote in the address or in the
            // height closed the attribute and the rest became markup of this page
            const frameUrl = this._sanitizeUrl(overrides.iframe.url);
            if (frameUrl) {
                const frame = document.createElement('iframe');
                frame.src = frameUrl;
                frame.setAttribute('allow', 'fullscreen');
                frame.setAttribute('loading', 'lazy');
                frame.setAttribute('referrerpolicy', 'no-referrer');
                // The embedded page may run and submit forms; it may not navigate
                // this window or act with this site's origin
                frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-presentation');
                const frameHeight = parseInt(overrides.iframe.height, 10);
                frame.style.height = (frameHeight >= 100 && frameHeight <= 2000 ? frameHeight : 400) + 'px';
                iframeContainer.appendChild(frame);
            }
            contentEl.appendChild(iframeContainer);
        }

        if (overrides.potree) {
            const potreeContainer = document.createElement('div');
            potreeContainer.className = 'slide-potree-container';
            potreeContainer.id = `potree-${slideIdx}`;
            potreeContainer.style.cssText = `width:100%;height:${overrides.potree.height || 400}px;border-radius:var(--tm-radius-sm);overflow:hidden;margin:16px 0;`;
            contentEl.appendChild(potreeContainer);
            potreeContainer.dataset.potreeConfig = JSON.stringify(overrides.potree);
        }

        if (overrides.tileset3d) {
            const badge = document.createElement('span');
            badge.className = 'badge-3d';
            badge.textContent = '3D';
            contentEl.querySelector('h2')?.appendChild(badge);
        }

        // Gallery / Slideshow
        if (overrides.gallery && overrides.gallery.images?.length) {
            const galleryContainer = document.createElement('div');
            galleryContainer.className = 'slide-gallery-container';
            contentEl.appendChild(galleryContainer);
            TmGallery.render(galleryContainer, overrides.gallery.images, overrides.gallery);
        }

        // Before/after image comparison
        const imgCmp = overrides.image_compare;
        if (imgCmp?.before_url && imgCmp?.after_url) {
            const cmpContainer = document.createElement('div');
            cmpContainer.className = 'slide-imgcmp-container';
            contentEl.appendChild(cmpContainer);
            TmImageCompare.render(cmpContainer, {
                ...imgCmp,
                before_url: this._sanitizeUrl(imgCmp.before_url),
                after_url: this._sanitizeUrl(imgCmp.after_url),
            });
        }

        // TimelineJS
        if (overrides.timelinejs && overrides.timelinejs.events?.length) {
            const tljsContainer = document.createElement('div');
            tljsContainer.className = 'slide-timelinejs-container';
            tljsContainer.id = `timelinejs-${slideIdx}`;
            tljsContainer.style.cssText = 'width:100%;height:400px;margin:16px 0;border-radius:var(--tm-radius-sm);overflow:hidden;';
            contentEl.appendChild(tljsContainer);
            // Defer initialization to allow DOM to settle
            setTimeout(() => this._initTimelineJS(tljsContainer, overrides.timelinejs), 200);
        }

        // Express Map inline (scan for .express-map divs in narrative)
        setTimeout(() => {
            const expressMaps = contentEl.querySelectorAll('.express-map');
            expressMaps.forEach((el, i) => {
                this._initExpressMap(el, slideIdx, i);
            });
        }, 100);
    },

    /**
     * Initialize a TimelineJS instance
     */
    _initTimelineJS(container, config) {
        if (typeof TL === 'undefined') {
            console.warn('TimelineJS (TL) not loaded');
            return;
        }
        // Convert our simple format to TimelineJS format
        const tljsData = {
            events: config.events.map(evt => {
                const tljsEvt = {};
                // Parse date
                if (evt.date) {
                    const parts = evt.date.split('-');
                    tljsEvt.start_date = { year: parts[0] || '', month: parts[1] || '', day: parts[2] || '' };
                }
                // TimelineJS prints both as HTML
                tljsEvt.text = { headline: App.escHtml(evt.title || ''), text: App.sanitize(evt.text || '') };
                const mediaUrl = this._sanitizeUrl(evt.media_url);
                if (mediaUrl) {
                    tljsEvt.media = { url: mediaUrl };
                }
                // Store location as custom property for map interaction
                if (evt.location && evt.location.lat && evt.location.lng) {
                    tljsEvt._tm_location = evt.location;
                }
                return tljsEvt;
            })
        };

        try {
            // Only the options the editor offers: the object comes from the story
            const tlOptions = {};
            const givenOptions = (config.options && typeof config.options === 'object') ? config.options : {};
            for (const key of ['language', 'start_at_end', 'timenav_position', 'timenav_height', 'hash_bookmark', 'initial_zoom', 'scale_factor', 'font']) {
                const value = givenOptions[key];
                if (['string', 'number', 'boolean'].includes(typeof value)) tlOptions[key] = value;
            }
            // Dates and controls follow the reader's language unless the author chose one
            if (!tlOptions.language) tlOptions.language = I18n.getLang();
            const timeline = new TL.Timeline(container.id, tljsData, tlOptions);
            // Listen for slide changes — fly to location if available
            timeline.on('change', (data) => {
                const evtIndex = data?.unique_id ? tljsData.events.findIndex(e => e.unique_id === data.unique_id) : -1;
                // Also try by index from the current_slide
                const idx = timeline.current_id ? tljsData.events.findIndex(e => e.unique_id === timeline.current_id) : -1;
                const finalIdx = evtIndex >= 0 ? evtIndex : idx;
                if (finalIdx >= 0 && tljsData.events[finalIdx]?._tm_location) {
                    const loc = tljsData.events[finalIdx]._tm_location;
                    if (this._map) {
                        this._map.flyTo({ center: [loc.lng, loc.lat], zoom: 14, duration: 1500 });
                    }
                }
            });
        } catch (err) {
            console.error('TimelineJS init failed:', err);
        }
    },

    /**
     * Initialize an inline Express Map (mini-map)
     */
    _initExpressMap(el, slideIdx, mapIdx) {
        if (el.dataset.initialized) return;
        el.dataset.initialized = 'true';
        const lat = parseFloat(el.dataset.lat) || 0;
        const lng = parseFloat(el.dataset.lng) || 0;
        const zoom = parseFloat(el.dataset.zoom) || 10;
        const showMarker = el.dataset.marker === 'true';
        const size = el.dataset.size || 'medium';

        // Clear placeholder content
        el.innerHTML = '';
        el.classList.add(`express-map-${size}`);
        el.id = `express-map-${slideIdx}-${mapIdx}`;

        try {
            const miniMap = new maplibregl.Map({
                container: el.id,
                style: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
                center: [lng, lat],
                zoom: zoom,
                interactive: true,
                attributionControl: false,
            });
            if (showMarker) {
                new maplibregl.Marker().setLngLat([lng, lat]).addTo(miniMap);
            }
        } catch (err) {
            console.error('Express map init failed:', err);
            el.innerHTML = `<div style="padding:16px;text-align:center;color:#94a3b8"><i class="bi bi-exclamation-triangle"></i> Map failed to load</div>`;
        }
    },

    // ── Scroll Observer ──────────────────
    _setupScrollObserver() {
        if (this._observer) this._observer.disconnect();

        this._observer = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting && entry.intersectionRatio > 0.4) {
                    const idx = parseInt(entry.target.dataset.slideIndex);
                    if (idx !== this._currentSlide) {
                        this._currentSlide = idx;
                        this._onSlideEnter(idx);
                    }
                }
            });
        }, {
            root: document.getElementById('viewer-narrative'),
            threshold: [0.4, 0.6, 0.8],
        });

        document.querySelectorAll('.viewer-slide').forEach(el => {
            this._observer.observe(el);
        });
    },

    // ── Slide Transition ─────────────────
    _onSlideEnter(index) {
        const slide = this._slides[index];
        if (!slide) return;

        const layout = slide.layout || 'side-left';
        const hasMap = this._mapLayouts.includes(layout);
        const is3DLayout = this._3dLayouts.includes(layout);

        // Update progress
        document.getElementById('viewer-progress').textContent = `${index + 1} / ${this._slides.length}`;

        // Show/hide map based on layout
        const mapContainer = document.getElementById('viewer-map-container');
        if (hasMap) {
            mapContainer.classList.remove('viewer-map-hidden');
            if (this._map) setTimeout(() => this._map.resize(), 100);
        } else {
            mapContainer.classList.add('viewer-map-hidden');
        }

        // Auto-switch to 3D for globe-3d/potree-3d layouts, back to 2D for others
        if (is3DLayout && !this._is3D) {
            this._toggle3D();
        } else if (!is3DLayout && this._is3D) {
            this._toggle3D();
        }

        // Per-slide basemap
        if (hasMap && !is3DLayout) {
            if (layout === 'image-map' && slide.map_config?.image_url) {
                // Navigable image: use MapLibre image source as basemap. The corners
                // can be given per slide; the default keeps the image well away from
                // the poles and the antimeridian, where a world-spanning image source
                // is both wildly stretched and awkward for the renderer.
                TmMap.setBasemap({
                    type: 'image',
                    url: slide.map_config.image_url,
                    name: 'Navigable Image',
                    config: slide.map_config.image_coordinates
                        ? { coordinates: slide.map_config.image_coordinates }
                        : {},
                });
            } else if (slide.basemap_id === 'none' || slide.map_config?.no_basemap) {
                TmMap.setBasemap(null, true); // no background
            } else if (slide.basemap_id) {
                const basemap = (this._data.basemaps || []).find(b => b.id == slide.basemap_id);
                if (basemap) TmMap.setBasemap(basemap);
            } else {
                TmMap.setBasemap((this._data.basemaps || [])[0] || null);
            }
        }

        // Camera animation (only for map layouts)
        const slideBounds = this._slideBounds(slide);
        if (hasMap && slideBounds && !this._is3D && !is3DLayout) {
            // An extent rather than a centre and a zoom: the same area is in view
            // on a wide screen and on a phone, clear of the text card
            TmMap.fitBounds(slideBounds, this._boundsPadding(index));
        } else if (hasMap && slide.map_center) {
            if (this._is3D || is3DLayout) {
                // The slide's centre is what the camera looks at, as on the flat map
                Cesium3D.flyTo({
                    target: [slide.map_center.lng, slide.map_center.lat],
                    range: this._zoomToHeight(slide.map_zoom || 10),
                    heading: slide.map_bearing || 0,
                    tilt: slide.map_pitch || 45,
                    duration: 2.5,
                });
            } else {
                const anim = slide.map_animation || 'flyTo';
                if (anim === 'cinematic') {
                    TmMap.cinematicFlyTo({
                        center: [slide.map_center.lng, slide.map_center.lat],
                        zoom: slide.map_zoom || 10,
                        bearing: slide.map_bearing || 0,
                        pitch: slide.map_pitch || 0,
                        duration: 3000,
                    });
                } else {
                    TmMap.flyTo({
                        center: [slide.map_center.lng, slide.map_center.lat],
                        zoom: slide.map_zoom || 10,
                        bearing: slide.map_bearing || 0,
                        pitch: slide.map_pitch || 0,
                        animation: anim,
                        duration: 2000,
                    });
                }
            }
        } else if (hasMap && slide.map_bounds) {
            TmMap.fitBounds(slide.map_bounds);
        }

        // Load 3D tilesets for this slide if globe-3d layout
        if (layout === 'globe-3d' && slide.style_overrides?.tileset3d) {
            const ts = slide.style_overrides.tileset3d;
            if (ts.ionAssetId) {
                Cesium3D.addTileset({ ionAssetId: ts.ionAssetId, id: `slide-${index}-tileset` });
            } else if (ts.url) {
                Cesium3D.addTileset({ url: ts.url, id: `slide-${index}-tileset` });
            }
        }

        // Map comparison (swipe)
        const compare = slide.style_overrides?.compare;
        const compareLayers = compare?.enabled ? this._compareLayers(compare) : [];
        if (compare?.enabled && (compare.basemap_id || compareLayers.length) && hasMap && !is3DLayout) {
            // With layers on the right-hand side the background may well be the
            // slide's own: two dates of the same product over the same basemap
            const basemaps = this._data.basemaps || [];
            const basemap = (compare.basemap_id && basemaps.find(b => b.id == compare.basemap_id))
                || (compareLayers.length ? (basemaps.find(b => b.id == slide.basemap_id) || basemaps[0] || null) : null);
            if (basemap || compareLayers.length) {
                const pad = this._boundsPadding(index);
                const mapW = mapContainer.clientWidth;
                TmMap.enableCompare(basemap, {
                    startX: mapW ? (pad.left + (mapW - pad.right)) / 2 : undefined,
                    handleY: mapContainer.clientHeight ? (pad.top + (mapContainer.clientHeight - pad.bottom)) / 2 : undefined,
                    layers: compareLayers,
                    leftLabel: compare.left_label,
                    rightLabel: compare.right_label,
                });
            } else {
                TmMap.disableCompare();
            }
        } else {
            TmMap.disableCompare();
        }

        // Layer visibility + opacity for this slide
        if (this._data.layers) {
            this._data.layers.forEach(l => {
                const override = slide.layer_visibility?.[l.layer_id];
                if (override !== undefined) {
                    // Support both old boolean format and new {visible, opacity} format
                    if (typeof override === 'object') {
                        TmMap.setLayerVisibility(l.layer_id, override.visible !== false);
                        if (override.opacity !== undefined) TmMap.setLayerOpacity(l.layer_id, override.opacity);
                    } else {
                        TmMap.setLayerVisibility(l.layer_id, !!override);
                    }
                } else {
                    // Reset to default
                    TmMap.setLayerVisibility(l.layer_id, l.visible !== false);
                    TmMap.setLayerOpacity(l.layer_id, l.opacity ?? 1);
                }
            });
        }

        // Markers
        const slideMarkers = (this._data.markers || []).filter(m => m.slide_id === slide.id);
        TmMap.addMarkers(slideMarkers);

        // Re-render contribution markers (participatory)
        if (this._data.story.settings?.participatory_enabled) {
            this._renderContributionMarkers();
            this._syncContributeButton(slide);
        }

        // Drawn features (lines/polygons)
        this._renderDrawnFeatures(slide);

        // Legend
        this._renderLegend(slide);

        // Lazy render charts
        const chartEl = document.querySelector(`[data-slide-index="${index}"] .slide-chart-container`);
        if (chartEl && chartEl.dataset.chartConfig && !chartEl.dataset.rendered) {
            try {
                const config = JSON.parse(chartEl.dataset.chartConfig);
                TmCharts.renderSlideChart(chartEl, config);
                chartEl.dataset.rendered = 'true';
            } catch { /* ok */ }
        }

        // Lazy render Potree
        const potreeEl = document.querySelector(`[data-slide-index="${index}"] .slide-potree-container`);
        if (potreeEl && potreeEl.dataset.potreeConfig && !potreeEl.dataset.rendered) {
            try {
                const config = JSON.parse(potreeEl.dataset.potreeConfig);
                PotreeViewer.init(potreeEl.id, config);
                potreeEl.dataset.rendered = 'true';
            } catch { /* ok */ }
        }

        // Animate slide content entrance
        const slideEl = document.querySelector(`[data-slide-index="${index}"]`);
        if (slideEl) {
            const content = slideEl.querySelector('.viewer-slide-content');
            if (content) {
                content.classList.remove('slide-animate-in');
                void content.offsetWidth; // force reflow
                content.classList.add('slide-animate-in');
            }
            // Count up any key figures on this slide
            TmAnimate.runStats(slideEl);
        }

        // Highlight active slide
        document.querySelectorAll('.viewer-slide').forEach((el, i) => {
            el.classList.toggle('active', i === index);
        });

        // Update TOC highlight
        this._updateTOCHighlight(index);

        // Update unguided nav
        this._updateUnguidedNav(index);

        // ── Timeline ──
        this._stopTimeline();
        this._clearTimelineFilter();
        document.getElementById('viewer-timeline-control')?.remove();
        const timeline = slide.map_config?.timeline;
        if (timeline?.enabled && timeline.layer_id && timeline.date_field && hasMap) {
            this._initTimeline(slide, timeline);
        }

        // ── Audio ──
        if (this._currentAudio) {
            this._currentAudio.pause();
            this._currentAudio = null;
        }
        document.getElementById('viewer-audio-control')?.remove();
        if (slide.audio_url) {
            this._initSlideAudio(slide, index);
        }

        // Auto-hide toolbar after a few seconds
        this._autoHideToolbar();
    },

    _initParticipatory(story) {
        // Add "Contribute" floating button to viewer
        const viewer = document.getElementById('story-viewer');

        // Remove old elements
        document.getElementById('tm-contribute-btn')?.remove();
        this._closeContributionForm();
        this._pendingContributions = [];

        // Static package: no server to post to. Show the contributions that were
        // approved when the story was exported and offer nothing else.
        if (App.staticMode) {
            this._contributions = (window.TM_STATIC && window.TM_STATIC.contributions) || [];
            this._renderContributionMarkers();
            return;
        }

        const btn = document.createElement('button');
        btn.id = 'tm-contribute-btn';
        btn.className = 'tm-contribute-btn';
        btn.innerHTML = '<i class="bi bi-plus-circle"></i> ' + I18n.t('contrib.add');
        btn.title = I18n.t('contrib.add_tooltip');

        // Only show if user is logged in
        if (!Api.isLoggedIn()) {
            btn.innerHTML = '<i class="bi bi-box-arrow-in-right"></i> ' + I18n.t('contrib.login_required');
            if (App.embedMode) {
                // Inside someone else's page there is no login screen to go to
                btn.classList.add('disabled');
                btn.onclick = () => App.toast(I18n.t('contrib.login_required'), 'warning');
            } else {
                // The button says "log in to contribute" and used to answer with a
                // toast saying the same thing. Now it goes to the login screen, and
                // the story is reopened once the reader is in.
                btn.onclick = () => {
                    try { sessionStorage.setItem('tm_return_to_story', String(story.id)); } catch { /* private mode */ }
                    this.destroy();
                    App.showLogin();
                };
            }
        } else {
            btn.onclick = () => this._startContributionMode();
        }

        viewer.appendChild(btn);

        // Load and display existing approved contributions
        this._loadContributions(story.id);
    },

    async _loadContributions(storyId) {
        try {
            this._contributions = await Api.listContributions(storyId);
            this._renderContributionMarkers();
        } catch (e) {
            console.warn('Failed to load contributions:', e);
        }
    },

    _renderContributionMarkers() {
        // Remove old contribution markers
        this._contributionMarkers.forEach(m => m.remove());
        this._contributionMarkers = [];

        const all = [...this._contributions, ...this._pendingContributions];
        if (!this._map || !all.length) return;

        all.forEach(c => {
            // Test for a usable number, not for truthiness: a point on the
            // Greenwich meridian or the equator has a legitimate 0 here.
            const lng = Number(c.lng), lat = Number(c.lat);
            if (!isFinite(lng) || !isFinite(lat)) return;

            const el = document.createElement('div');
            el.className = 'tm-contribution-marker';
            el.innerHTML = '<i class="bi bi-geo-alt-fill"></i>';
            if (c.status === 'pending') el.classList.add('tm-contribution-pending');
            if (c.category) {
                el.dataset.category = c.category;
                el.title = c.category;
                // Categories are free text chosen by the story's author, so the colour
                // comes from the category's position in that story's own list rather
                // than from any fixed set of names.
                const cats = this._data?.story?.settings?.participatory_categories || [];
                const i = cats.indexOf(c.category);
                if (i >= 0) el.classList.add('tm-cat-' + (i % 6));
            }

            const marker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
                .setLngLat([lng, lat])
                .setPopup(new maplibregl.Popup({ maxWidth: '320px', offset: 30 })
                    .setHTML(this._buildContributionPopup(c)))
                .addTo(this._map);

            this._contributionMarkers.push(marker);
        });
    },

    _buildContributionPopup(c) {
        let html = '<div class="tm-contribution-popup">';
        if (c.status === 'pending') {
            html += `<div class="contrib-pending"><i class="bi bi-hourglass-split"></i> ${App.escHtml(I18n.t('contrib.pending_note'))}</div>`;
        }
        // A contribution is plain text written by a visitor: escaped, not "cleaned".
        // The sanitizer left links, images and forms standing for every reader.
        html += `<h4>${App.escHtml(c.title)}</h4>`;
        if (c.author_display_name || c.author_name) {
            html += `<div class="contrib-author"><i class="bi bi-person"></i> ${App.escHtml(c.author_display_name || c.author_name)}</div>`;
        }
        if (c.description) {
            html += `<p>${App.escHtml(c.description)}</p>`;
        }
        if (c.media_url) {
            // This string goes straight to Popup.setHTML(), which does not sanitise,
            // so every URL that lands in an attribute is escaped here. The full-size
            // image opens through a plain link rather than an inline onclick: the URL
            // carries a user-chosen file extension, and spliced into a JS string that
            // was a way to run script in every reader's browser.
            const src = App.escHtml(c.thumbnail_url || c.media_url);
            const full = App.escHtml(c.media_url);
            if (c.media_type === 'image') {
                html += `<a href="${full}" target="_blank" rel="noopener noreferrer">` +
                        `<img src="${src}" alt="" class="contrib-media-img"></a>`;
            } else if (c.media_type === 'video') {
                html += `<video src="${full}" controls class="contrib-media-video"></video>`;
            } else if (c.media_type === 'audio') {
                html += `<audio src="${full}" controls class="contrib-media-audio"></audio>`;
            }
        }
        if (c.category) {
            html += `<span class="contrib-category"><i class="bi bi-tag"></i> ${App.escHtml(c.category)}</span>`;
        }
        html += `<div class="contrib-date"><i class="bi bi-clock"></i> ${new Date(c.created_at).toLocaleDateString()}</div>`;
        html += '</div>';
        return html;
    },

    _startContributionMode() {
        if (this._contributionMode) return;

        // On a text-only or cover slide the map is behind an opaque panel, so
        // "click on the map" would ask for something the reader cannot do.
        if (!this._map || !this._slideHasMap(this._slides?.[this._currentSlide])) {
            App.toast(I18n.t('contrib.needs_map'), 'warning');
            return;
        }

        this._closeContributionForm();
        this._contributionMode = true;

        const viewer = document.getElementById('story-viewer');
        const mapContainer = document.getElementById('viewer-map-container');
        // The narrative layer sits above the map and, on touch screens, takes the
        // gestures so the story can be scrolled. While a point is being placed the
        // map has to receive them instead, on every kind of device.
        viewer?.classList.add('tm-placing');
        mapContainer?.classList.add('contribution-placing');

        // A banner rather than a toast: it stays for as long as the mode is armed
        // and carries the way out, which a toast that fades after a few seconds
        // left the reader to guess.
        const banner = document.createElement('div');
        banner.id = 'tm-contribution-banner';
        banner.className = 'tm-contribution-banner';
        banner.innerHTML = `<i class="bi bi-geo-alt-fill"></i><span>${App.escHtml(I18n.t('contrib.click_map'))}</span>` +
            `<button type="button" class="tm-contribution-banner-cancel">${App.escHtml(I18n.t('contrib.cancel'))}</button>`;
        viewer?.appendChild(banner);

        // One exit path for every outcome, so no listener outlives the mode
        const stop = () => {
            this._contributionMode = false;
            this._stopContributionMode = null;
            viewer?.classList.remove('tm-placing');
            mapContainer?.classList.remove('contribution-placing');
            banner.remove();
            this._map?.off('click', clickHandler);
        };
        this._stopContributionMode = stop;

        const clickHandler = (e) => {
            stop();
            this._showContributionForm(e.lngLat.lng, e.lngLat.lat);
        };

        banner.querySelector('button').addEventListener('click', stop);
        this._map.on('click', clickHandler);
    },

    /** Does this slide actually show the map? */
    _slideHasMap(slide) {
        return !!slide && this._mapLayouts.includes(slide.layout || 'side-left');
    },

    /** Hide the contribute button on slides with no reachable map. */
    _syncContributeButton(slide) {
        const btn = document.getElementById('tm-contribute-btn');
        const hasMap = this._slideHasMap(slide);
        if (btn) btn.style.display = hasMap ? '' : 'none';
        // Scrolling away to a slide without a map while still choosing the spot
        // would leave the mode armed on a map nobody can see.
        if (!hasMap && this._stopContributionMode) this._stopContributionMode();
    },

    _closeContributionForm() {
        this._contributionPin?.remove();
        this._contributionPin = null;
        document.getElementById('tm-contribution-panel')?.remove();
    },

    /**
     * The form for a new contribution, with a pin on the chosen spot.
     *
     * The form is a panel of the viewer, not a popup of the map: a popup lives
     * inside the map, underneath the narrative layer, so it could open behind the
     * slide's text card where its fields cannot be reached. The pin stays
     * draggable until the contribution is sent, so a slightly-off click is
     * corrected by moving it rather than by starting over.
     */
    _showContributionForm(lng, lat) {
        const storyId = this._data.story.id;
        const categories = this._data.story.settings?.participatory_categories || [];
        this._closeContributionForm();

        const pinEl = document.createElement('div');
        pinEl.className = 'tm-contribution-marker tm-contribution-draft';
        pinEl.innerHTML = '<i class="bi bi-geo-alt-fill"></i>';
        const pin = new maplibregl.Marker({ element: pinEl, draggable: true, anchor: 'bottom' })
            .setLngLat([lng, lat])
            .addTo(this._map);
        this._contributionPin = pin;
        const position = () => {
            const ll = pin.getLngLat?.();
            return ll ? { lng: ll.lng, lat: ll.lat } : { lng, lat };
        };

        let categoryOptions = '';
        if (categories.length > 0) {
            categoryOptions = `
                <div class="mb-2">
                    <label class="form-label" for="contrib-category">${I18n.t('contrib.category')}</label>
                    <select id="contrib-category" class="form-select form-select-sm">
                        <option value="">—</option>
                        ${categories.map(c => `<option value="${App.escHtml(c)}">${App.escHtml(c)}</option>`).join('')}
                    </select>
                </div>`;
        }

        const panel = document.createElement('div');
        panel.id = 'tm-contribution-panel';
        panel.className = 'tm-contribution-panel';
        panel.innerHTML = `
            <form class="tm-contribution-form" novalidate>
                <h5><i class="bi bi-plus-circle"></i> ${I18n.t('contrib.new')}</h5>
                <div class="mb-2">
                    <label class="form-label" for="contrib-title">${I18n.t('contrib.title')} *</label>
                    <input type="text" id="contrib-title" class="form-control form-control-sm" maxlength="200" required>
                </div>
                <div class="mb-2">
                    <label class="form-label" for="contrib-description">${I18n.t('contrib.description')}</label>
                    <textarea id="contrib-description" class="form-control form-control-sm" rows="3"></textarea>
                </div>
                ${categoryOptions}
                <div class="mb-2">
                    <label class="form-label" for="contrib-file">${I18n.t('contrib.media')}</label>
                    <input type="file" id="contrib-file" class="form-control form-control-sm" accept="image/*,video/mp4,video/webm,audio/*">
                    <small class="text-muted">${I18n.t('contrib.media_hint')}</small>
                </div>
                <div class="tm-contribution-where">
                    <i class="bi bi-geo-alt"></i> <span id="contrib-coords"></span>
                    <span class="tm-contribution-where-hint">${I18n.t('contrib.drag_hint')}</span>
                </div>
                <div class="d-flex gap-2">
                    <button type="submit" id="contrib-submit" class="btn btn-sm btn-primary flex-grow-1">
                        <i class="bi bi-send"></i> ${I18n.t('contrib.submit')}
                    </button>
                    <button type="button" id="contrib-cancel" class="btn btn-sm btn-outline-secondary">
                        ${I18n.t('contrib.cancel')}
                    </button>
                </div>
            </form>
        `;
        document.getElementById('story-viewer').appendChild(panel);

        const coordsEl = panel.querySelector('#contrib-coords');
        const showCoords = () => {
            const p = position();
            coordsEl.textContent = `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
        };
        showCoords();
        pin.on?.('drag', showCoords);

        const submitBtn = panel.querySelector('#contrib-submit');
        const submitLabel = submitBtn.innerHTML;

        panel.querySelector('#contrib-cancel').addEventListener('click', () => this._closeContributionForm());
        panel.querySelector('form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const titleEl = panel.querySelector('#contrib-title');
            const title = titleEl.value.trim();
            if (!title) {
                App.toast(I18n.t('contrib.title_required'), 'warning');
                titleEl.focus();
                return;
            }

            const p = position();
            const data = {
                title,
                description: panel.querySelector('#contrib-description').value.trim() || null,
                category: panel.querySelector('#contrib-category')?.value || null,
                lng: p.lng,
                lat: p.lat,
            };
            const file = panel.querySelector('#contrib-file').files?.[0] || null;

            submitBtn.disabled = true;
            submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';

            try {
                const created = await Api.createContribution(storyId, data, file);
                this._closeContributionForm();
                App.toast(I18n.t('contrib.success'), 'success');
                // A contribution waits for moderation, so the public list will not
                // return it. Without a trace on the map it looked as though nothing
                // had been sent, and readers sent the same point again.
                this._pendingContributions.push({ ...data, ...(created || {}), status: 'pending' });
                this._loadContributions(storyId);
            } catch (err) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = submitLabel;
                App.toast(err.message || I18n.t('contrib.error'), 'danger');
            }
        });

        panel.querySelector('#contrib-title').focus();
    },

    // ═══════════════════════════════════════
    //  TEMPORAL PLAYBACK
    //  A slide can animate one of its layers through time by filtering it on a
    //  date field. Configured per slide in map_config.timeline.
    // ═══════════════════════════════════════

    _timelineLayerId: null,
    _timelineIndex: 0,

    _stopTimeline() {
        if (this._timelineInterval) {
            clearInterval(this._timelineInterval);
            this._timelineInterval = null;
        }
        this._timelinePlaying = false;
    },

    /** Stop playback and give the layer its original filter back. */
    _clearTimelineFilter() {
        if (!this._timelineLayerId) return;
        TmMap.clearLayerTimeFilter(this._timelineLayerId);
        this._timelineLayerId = null;
    },

    /**
     * Turn the configured start/end into a list of playback steps.
     * Two domains are supported: plain numbers (typically years) and dates.
     * @returns {{values: Array, labels: string[], numeric: boolean}|null}
     */
    _buildTimelineSteps(start, end) {
        const rawStart = String(start ?? '').trim();
        const rawEnd = String(end ?? '').trim();
        if (!rawStart || !rawEnd) return null;

        const isPlainNumber = v => /^-?\d+(\.\d+)?$/.test(v);

        // ── Numeric domain (years, counts, any ordinal number) ──
        if (isPlainNumber(rawStart) && isPlainNumber(rawEnd)) {
            let a = parseFloat(rawStart);
            let b = parseFloat(rawEnd);
            if (a > b) [a, b] = [b, a];

            const wholeNumbers = Number.isInteger(a) && Number.isInteger(b);
            const span = b - a;
            let stepCount;
            if (wholeNumbers && span <= 200) stepCount = span;
            else stepCount = 100;

            const values = [];
            for (let i = 0; i <= stepCount; i++) {
                const v = stepCount === 0 ? a : a + (span * i) / stepCount;
                values.push(wholeNumbers ? Math.round(v) : v);
            }
            return {
                values,
                labels: values.map(v => (wholeNumbers ? String(v) : v.toFixed(2))),
                numeric: true,
            };
        }

        // ── Date domain ──
        const t0 = Date.parse(rawStart);
        const t1 = Date.parse(rawEnd);
        if (!isFinite(t0) || !isFinite(t1)) return null;

        const from = Math.min(t0, t1);
        const to = Math.max(t0, t1);
        const stepCount = 60;
        // Sub-day ranges need the time of day to be part of the comparison
        const withTime = (to - from) < 2 * 24 * 3600 * 1000;

        const values = [];
        const labels = [];
        for (let i = 0; i <= stepCount; i++) {
            const ms = stepCount === 0 ? from : from + ((to - from) * i) / stepCount;
            const iso = new Date(ms).toISOString();
            values.push(withTime ? iso.slice(0, 19) : iso.slice(0, 10));
            labels.push(withTime
                ? new Date(ms).toLocaleString(I18n.getLang())
                : new Date(ms).toLocaleDateString(I18n.getLang()));
        }
        return { values, labels, numeric: false };
    },

    /**
     * Build the playback control for a slide and start it.
     * Features are shown cumulatively: everything up to the cursor is visible.
     * @param {object} slide
     * @param {object} timeline - {layer_id, date_field, start, end, speed}
     */
    _initTimeline(slide, timeline) {
        const steps = this._buildTimelineSteps(timeline.start, timeline.end);
        if (!steps) {
            console.warn('StoryViewer: timeline start/end are neither numbers nor dates —',
                JSON.stringify(timeline.start), JSON.stringify(timeline.end));
            return;
        }

        const layerId = timeline.layer_id;
        const field = timeline.date_field;
        const last = steps.values.length - 1;

        const filterFor = (i) => {
            const cursor = steps.values[i];
            if (steps.numeric) {
                // Values that aren't numbers fall back to a sentinel no cursor can reach
                return ['all', ['has', field], ['<=', ['to-number', ['get', field], 1e15], cursor]];
            }
            // Dates compare lexicographically, which is correct for ISO stamps — but only
            // over as many characters as the cursor has, so a cursor of "2020-05-01" still
            // matches a feature stamped "2020-05-01T09:30:00Z" on that same day.
            return ['all', ['has', field],
                ['<=', ['slice', ['to-string', ['get', field]], 0, cursor.length], cursor]];
        };

        const speeds = { slow: 1600, medium: 900, fast: 400 };
        const interval = speeds[timeline.speed] || speeds.medium;

        // ── Control ──
        const control = document.createElement('div');
        control.className = 'timeline-control';
        control.id = 'viewer-timeline-control';

        const btn = document.createElement('button');
        btn.type = 'button';

        const range = document.createElement('input');
        range.type = 'range';
        range.min = '0';
        range.max = String(last);
        range.step = '1';
        range.value = '0';
        range.setAttribute('aria-label', I18n.t('viewer.timeline_scrub'));

        const label = document.createElement('span');
        label.className = 'timeline-label';

        control.append(btn, range, label);
        document.getElementById('story-viewer').appendChild(control);

        // ── Behaviour ──
        this._timelineLayerId = layerId;
        this._timelineIndex = 0;

        const setButton = (state) => {
            const icons = { playing: 'pause-fill', paused: 'play-fill', ended: 'arrow-counterclockwise' };
            const titles = {
                playing: I18n.t('viewer.timeline_pause'),
                paused: I18n.t('viewer.timeline_play'),
                ended: I18n.t('viewer.timeline_replay'),
            };
            btn.innerHTML = `<i class="bi bi-${icons[state]}"></i>`;
            btn.title = titles[state];
            btn.setAttribute('aria-label', titles[state]);
        };

        const apply = (i) => {
            this._timelineIndex = i;
            range.value = String(i);
            label.textContent = steps.labels[i];
            TmMap.setLayerTimeFilter(layerId, filterFor(i));
        };

        const pause = () => {
            this._stopTimeline();
            setButton(this._timelineIndex >= last ? 'ended' : 'paused');
        };

        const play = () => {
            this._stopTimeline();
            if (this._timelineIndex >= last) apply(0); // replay from the start
            this._timelinePlaying = true;
            setButton('playing');
            this._timelineInterval = setInterval(() => {
                if (this._timelineIndex >= last) { pause(); return; }
                apply(this._timelineIndex + 1);
            }, interval);
        };

        btn.addEventListener('click', () => (this._timelinePlaying ? pause() : play()));
        range.addEventListener('input', () => {
            // Move the cursor before deciding the button state, so scrubbing to the
            // far end offers "replay" rather than "play"
            this._stopTimeline();
            apply(parseInt(range.value, 10) || 0);
            setButton(this._timelineIndex >= last ? 'ended' : 'paused');
        });

        apply(0);
        play();
    },

    // ═══════════════════════════════════════
    //  SLIDE AUDIO
    // ═══════════════════════════════════════

    /**
     * Attach the narration track configured on a slide, with a small transport
     * control inside the slide card. Autoplay is attempted when requested but
     * browsers routinely block it, so the control is always there to fall back on.
     */
    _initSlideAudio(slide, index) {
        const url = this._sanitizeUrl(slide.audio_url);
        if (!url) return;

        const audio = new Audio(url);
        audio.preload = 'metadata';
        this._currentAudio = audio;

        const slideEl = document.querySelector(`[data-slide-index="${index}"]`);
        const host = slideEl?.querySelector('.viewer-slide-content') || document.getElementById('story-viewer');
        if (!host) return;

        const control = document.createElement('div');
        control.className = 'slide-audio-control';
        control.id = 'viewer-audio-control';

        const btn = document.createElement('button');
        btn.type = 'button';

        const seek = document.createElement('input');
        seek.type = 'range';
        seek.min = '0';
        seek.max = '1000';
        seek.step = '1';
        seek.value = '0';
        seek.setAttribute('aria-label', I18n.t('viewer.audio_seek'));

        const time = document.createElement('span');
        time.className = 'slide-audio-time';
        time.textContent = '0:00';

        control.append(btn, seek, time);
        host.appendChild(control);

        const fmt = (secs) => {
            if (!isFinite(secs) || secs < 0) return '0:00';
            const m = Math.floor(secs / 60);
            const s = Math.floor(secs % 60);
            return `${m}:${String(s).padStart(2, '0')}`;
        };

        const setButton = () => {
            const playing = !audio.paused && !audio.ended;
            btn.innerHTML = `<i class="bi bi-${playing ? 'pause-fill' : 'play-fill'}"></i>`;
            const title = I18n.t(playing ? 'viewer.audio_pause' : 'viewer.audio_play');
            btn.title = title;
            btn.setAttribute('aria-label', title);
        };

        btn.addEventListener('click', () => {
            if (audio.paused) audio.play().catch(() => setButton());
            else audio.pause();
        });

        seek.addEventListener('input', () => {
            if (!isFinite(audio.duration)) return;
            audio.currentTime = (parseInt(seek.value, 10) / 1000) * audio.duration;
        });

        audio.addEventListener('timeupdate', () => {
            time.textContent = fmt(audio.currentTime);
            if (isFinite(audio.duration) && audio.duration > 0) {
                seek.value = String(Math.round((audio.currentTime / audio.duration) * 1000));
            }
        });
        audio.addEventListener('play', setButton);
        audio.addEventListener('pause', setButton);
        audio.addEventListener('ended', setButton);
        audio.addEventListener('error', () => {
            control.innerHTML = `<span class="slide-audio-time">${I18n.t('viewer.audio_error')}</span>`;
        });

        setButton();

        if (slide.audio_autoplay) {
            // Rejected when the browser has no user gesture to go on — the button covers it
            audio.play().catch(() => setButton());
        }
    },

    _autoHideToolbar() {
        const toolbar = document.getElementById('viewer-toolbar');
        const viewer = document.getElementById('story-viewer');
        // Never under the pointer, nor while someone types in it or walks it by keyboard
        const inUse = () => toolbar.matches(':hover') || !!toolbar.querySelector(':focus-visible');
        const arm = () => {
            clearTimeout(this._toolbarTimer);
            this._toolbarTimer = setTimeout(() => {
                if (inUse()) arm();
                else toolbar.classList.add('hidden');
            }, 4000);
        };
        const wake = () => { toolbar.classList.remove('hidden'); arm(); };
        wake();
        // A phone has no pointer to move: a touch or a key brings the toolbar back too
        viewer.onmousemove = wake;
        if (this._toolbarWake) {
            ['touchstart', 'keydown', 'focusin'].forEach(n => viewer.removeEventListener(n, this._toolbarWake));
        }
        this._toolbarWake = wake;
        ['touchstart', 'keydown', 'focusin'].forEach(n => viewer.addEventListener(n, wake, { passive: true }));
    },

    /**
     * The extent a slide asks to show, as [[west, south], [east, north]], or null.
     * Written in map_config.bounds as [west, south, east, north].
     */
    _slideBounds(slide) {
        const b = slide?.map_config?.bounds;
        if (!Array.isArray(b) || b.length !== 4) return null;
        const [w, s, e, n] = b.map(Number);
        if (![w, s, e, n].every(Number.isFinite) || w >= e || s >= n) return null;
        if (w < -180 || e > 180 || s < -90 || n > 90) return null;
        return [[w, s], [e, n]];
    },

    /**
     * Room to leave around an extent so the text card does not sit on it. Beside
     * the map on a wide screen, the card takes a strip on its side; on a narrow
     * one it spans the width and scrolls over the lower part of the map.
     */
    _boundsPadding(index) {
        const base = 36;
        const pad = { top: base + 48, right: base, bottom: base, left: base };
        const mapEl = document.getElementById('viewer-map-container');
        const slideEl = document.querySelector(`.viewer-slide[data-slide-index="${index}"]`);
        const card = slideEl?.querySelector('.viewer-slide-content');
        if (!mapEl || !card) return pad;
        const mapW = mapEl.clientWidth, mapH = mapEl.clientHeight;
        const cardW = card.offsetWidth, cardH = card.offsetHeight;
        if (!mapW || !mapH || !cardW) return pad;
        const layout = slideEl.dataset.layout;
        if (cardW > mapW * 0.7) {
            pad.bottom = Math.round(Math.min(cardH + base, mapH * 0.5));
        } else if (layout === 'side-left') {
            pad.left = cardW + base + 24;
        } else if (layout === 'side-right') {
            pad.right = cardW + base + 24;
        }
        // Never more padding than map: MapLibre refuses the move altogether
        if (pad.left + pad.right > mapW * 0.8) { pad.left = base; pad.right = base; }
        if (pad.top + pad.bottom > mapH * 0.8) { pad.top = base; pad.bottom = base; }
        return pad;
    },

    /**
     * The story layers a comparison draws on its right-hand side. The slide lists
     * them the way it lists its own visible layers: {layerId: true | {visible, opacity}}.
     */
    _compareLayers(compare) {
        const wanted = compare?.layer_visibility;
        if (!wanted || typeof wanted !== 'object') return [];
        return (this._data.layers || [])
            .filter(l => {
                const v = wanted[l.layer_id];
                return typeof v === 'object' && v !== null ? v.visible !== false : !!v;
            })
            .map(l => {
                const v = wanted[l.layer_id];
                const style = l.custom_style && Object.keys(l.custom_style).length ? l.custom_style : l.style_config;
                return {
                    id: l.layer_id,
                    layer_type: l.layer_type,
                    source_config: l.source_config || {},
                    style_config: style || {},
                    opacity: (typeof v === 'object' && v !== null && v.opacity !== undefined) ? v.opacity : l.opacity,
                };
            });
    },

    // ── Legend ─────────────────────────────
    /** A colour is written into a style attribute: only what looks like one gets there. */
    _legendColor(c) {
        const s = String(c ?? '').trim();
        return /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|[a-z]+)$/i.test(s) ? s : '#4f6df5';
    },

    /**
     * The legend an author wrote for a slide, as markup. An image layer (a
     * satellite composite, a coloured raster) has no symbols the viewer could
     * read a legend from, so the slide carries one: a title, classes with a
     * colour each, and for continuous data a colour ramp with its ticks.
     *
     *   legend: { title, items: [{label, color, type: 'fill'|'line'|'circle'}],
     *             ramp: { colors: [...], ticks: [{label, at: 0..100}] }, note }
     */
    _customLegendHtml(legend) {
        const parts = [];
        const ramp = legend.ramp;
        if (ramp && Array.isArray(ramp.colors) && ramp.colors.length > 1) {
            const stops = ramp.colors.map(c => this._legendColor(c)).join(',');
            const ticks = (Array.isArray(ramp.ticks) ? ramp.ticks : []).map(t => {
                const at = Math.max(0, Math.min(100, Number(t?.at) || 0));
                return `<span class="legend-ramp-tick" style="left:${at}%">${App.escHtml(String(t?.label ?? ''))}</span>`;
            }).join('');
            parts.push(`<div class="legend-ramp">
                <div class="legend-ramp-bar" style="background:linear-gradient(to right,${stops})"></div>
                <div class="legend-ramp-ticks">${ticks}</div>
            </div>`);
        }
        (Array.isArray(legend.items) ? legend.items : []).forEach(it => {
            if (!it || !it.label) return;
            const swatchClass = it.type === 'line' ? 'legend-swatch line' : 'legend-swatch';
            parts.push(`<div class="legend-item">
                <div class="${swatchClass}" style="background:${this._legendColor(it.color)}${it.type === 'circle' ? ';border-radius:50%' : ''}"></div>
                <span class="legend-label">${App.escHtml(String(it.label))}</span>
            </div>`);
        });
        if (legend.note) parts.push(`<div class="legend-note">${App.escHtml(String(legend.note))}</div>`);
        return parts.join('');
    },

    _renderLegend(slide) {
        document.getElementById('viewer-legend')?.remove();
        const layout = slide.layout || 'side-left';
        const hasMap = this._mapLayouts.includes(layout);
        if (!hasMap) return;

        // A legend written for the slide replaces the one worked out from the
        // layers. An empty one is a way of saying "no legend here".
        const custom = slide.style_overrides?.legend;
        if (custom && typeof custom === 'object') {
            const body = this._customLegendHtml(custom);
            if (!body) return;
            const el = document.createElement('div');
            el.id = 'viewer-legend';
            el.className = 'viewer-legend viewer-legend-custom';
            el.dataset.layout = layout;
            el.innerHTML = `<h4><i class="bi bi-list-ul"></i> ${App.escHtml(String(custom.title || I18n.t('viewer.legend')))}</h4>${body}`;
            document.getElementById('story-viewer').appendChild(el);
            return;
        }

        const items = [];

        // Visible layers
        if (this._data.layers) {
            this._data.layers.forEach(l => {
                // Either a plain boolean or {visible, opacity}: the object form is
                // always truthy, so hidden layers were listed all the same
                const vis = slide.layer_visibility?.[l.layer_id];
                const isVis = vis === undefined ? l.visible !== false
                    : (typeof vis === 'object' && vis !== null ? vis.visible !== false : !!vis);
                if (!isVis) return;
                // An image layer has no symbols to explain
                if (['xyz', 'wms', 'wmts', 'cog', 'hillshade'].includes(l.layer_type)) return;
                if (l.layer_type === 'pmtiles' && !l.source_config?.sourceLayer) return;
                const style = l.custom_style && Object.keys(l.custom_style).length ? l.custom_style : l.style_config;
                const color = style?.paint?.['fill-color'] || style?.paint?.['line-color'] || style?.paint?.['circle-color'] || '#4f6df5';
                const type = style?.type || l.layer_type || 'fill';
                // A colour driven by the data is a list of classes, not one colour.
                // It used to be written into the swatch as it was — an expression
                // is not a CSS colour, so the swatch came out blank.
                const classes = this._legendClasses(color);
                if (classes) {
                    items.push({ label: l.layer_name, heading: true });
                    classes.forEach(c => items.push({ ...c, type, indent: true }));
                } else {
                    items.push({ label: l.layer_name, color: typeof color === 'string' ? color : '#4f6df5', type });
                }
            });
        }

        // Contributions from readers, one entry per category in use
        if (this._data.story.settings?.participatory_enabled && this._contributions.length) {
            const palette = ['#e0a30c', '#1f9d61', '#d1533a', '#2f6fd0', '#8a4fbd', '#0f8f9e'];
            const cats = this._data.story.settings.participatory_categories || [];
            const used = new Set(this._contributions.map(c => c.category).filter(Boolean));
            cats.forEach((cat, i) => {
                if (used.has(cat)) items.push({ label: cat, color: palette[i % 6], type: 'circle' });
            });
        }

        // Drawn features
        const drawn = slide.style_overrides?.drawn_features;
        if (drawn?.features?.length) {
            const hasLines = drawn.features.some(f => f.geometry?.type === 'LineString');
            const hasPolys = drawn.features.some(f => f.geometry?.type === 'Polygon');
            if (hasLines) items.push({ label: I18n.t('viewer.legend_lines'), color: '#4f6df5', type: 'line' });
            if (hasPolys) items.push({ label: I18n.t('viewer.legend_areas'), color: '#4f6df5', type: 'fill' });
        }

        // Markers
        const slideMarkers = (this._data.markers || []).filter(m => m.slide_id === slide.id);
        if (slideMarkers.length > 0) {
            const colors = [...new Set(slideMarkers.map(m => m.color || '#e74c3c'))];
            colors.forEach(c => {
                const markersOfColor = slideMarkers.filter(m => (m.color || '#e74c3c') === c);
                const label = (markersOfColor.length === 1 && markersOfColor[0].title) || `${I18n.t('viewer.legend_markers')} (${markersOfColor.length})`;
                items.push({ label, color: c, type: 'circle' });
            });
        }

        if (items.length === 0) return;

        const legend = document.createElement('div');
        legend.id = 'viewer-legend';
        legend.className = 'viewer-legend';
        // Lets the stylesheet keep it clear of a text card on the same side
        legend.dataset.layout = layout;
        // Labels are layer names, marker titles and category names: all written by
        // people, so all escaped. The colour goes into a style attribute and is
        // only accepted when it looks like one.
        const safeColor = c => (/^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|[a-z]+)$/i.test(String(c).trim()) ? String(c).trim() : '#4f6df5');
        legend.innerHTML = `<h4><i class="bi bi-list-ul"></i> ${App.escHtml(I18n.t('viewer.legend'))}</h4>` +
            items.map(it => {
                if (it.heading) return `<div class="legend-heading">${App.escHtml(it.label)}</div>`;
                const swatchClass = it.type === 'line' ? 'legend-swatch line' : 'legend-swatch';
                return `<div class="legend-item${it.indent ? ' legend-item-class' : ''}">
                    <div class="${swatchClass}" style="background:${safeColor(it.color)}${it.type === 'circle' ? ';border-radius:50%' : ''}"></div>
                    <span class="legend-label">${App.escHtml(it.label)}</span>
                </div>`;
            }).join('');

        document.getElementById('story-viewer').appendChild(legend);
    },

    /**
     * Turn a data-driven colour expression into legend classes.
     * Understands the three forms the symbology editor writes: step (graduated),
     * match (categorised) and interpolate (continuous ramp).
     * @returns {Array<{label: string, color: string}>|null} null for a plain colour
     */
    _legendClasses(expr) {
        if (!Array.isArray(expr)) return null;
        const fmt = v => (typeof v === 'number' ? v.toLocaleString(I18n.getLang()) : String(v));
        const isColor = v => typeof v === 'string';
        const op = expr[0];

        if (op === 'step' && expr.length >= 5) {
            // ['step', input, c0, t1, c1, t2, c2, ...]
            const out = [];
            const stops = [];
            for (let i = 3; i + 1 < expr.length; i += 2) stops.push([expr[i], expr[i + 1]]);
            if (!isColor(expr[2]) || !stops.every(([, c]) => isColor(c))) return null;
            out.push({ label: `< ${fmt(stops[0][0])}`, color: expr[2] });
            stops.forEach(([t, c], i) => {
                const next = stops[i + 1];
                out.push({ label: next ? `${fmt(t)} – ${fmt(next[0])}` : `≥ ${fmt(t)}`, color: c });
            });
            return out;
        }

        if (op === 'match' && expr.length >= 5) {
            // ['match', input, v1, c1, v2, c2, ..., fallback]
            const out = [];
            for (let i = 2; i + 1 < expr.length - 1; i += 2) {
                if (!isColor(expr[i + 1])) return null;
                const label = Array.isArray(expr[i]) ? expr[i].map(fmt).join(', ') : fmt(expr[i]);
                out.push({ label, color: expr[i + 1] });
            }
            return out.length ? out : null;
        }

        if (op === 'interpolate' && expr.length >= 7) {
            // ['interpolate', [type], input, s1, c1, s2, c2, ...]
            const out = [];
            for (let i = 3; i + 1 < expr.length; i += 2) {
                if (!isColor(expr[i + 1])) return null;
                out.push({ label: fmt(expr[i]), color: expr[i + 1] });
            }
            return out.length ? out : null;
        }

        return null;
    },

    // ── Drawn Features ────────────────────
    _drawnSourceAdded: false,

    _renderDrawnFeatures(slide) {
        const map = TmMap.getMap();
        if (!map) return;
        const geojson = slide.style_overrides?.drawn_features;

        if (this._drawnSourceAdded) {
            const src = map.getSource('viewer-drawn');
            if (src) {
                src.setData(geojson || { type: 'FeatureCollection', features: [] });
                return;
            }
        }

        if (!geojson?.features?.length) return;

        map.addSource('viewer-drawn', { type: 'geojson', data: geojson });
        map.addLayer({ id: 'viewer-drawn-fill', type: 'fill', source: 'viewer-drawn',
            filter: ['==', '$type', 'Polygon'],
            paint: {
                'fill-color': ['coalesce', ['get', 'color'], '#4f6df5'],
                'fill-opacity': ['coalesce', ['get', 'fill_opacity'], 0.2],
            } });
        map.addLayer({ id: 'viewer-drawn-line', type: 'line', source: 'viewer-drawn',
            filter: ['any', ['==', '$type', 'LineString'], ['==', '$type', 'Polygon']],
            paint: {
                'line-color': ['coalesce', ['get', 'color'], '#4f6df5'],
                'line-width': ['coalesce', ['get', 'stroke_width'], 3],
            } });
        this._drawnSourceAdded = true;

        // Click popup for drawn features
        map.on('click', 'viewer-drawn-fill', (e) => this._showDrawnPopup(e));
        map.on('click', 'viewer-drawn-line', (e) => this._showDrawnPopup(e));
        map.on('mouseenter', 'viewer-drawn-fill', () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'viewer-drawn-fill', () => { map.getCanvas().style.cursor = ''; });
        map.on('mouseenter', 'viewer-drawn-line', () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'viewer-drawn-line', () => { map.getCanvas().style.cursor = ''; });
    },

    _showDrawnPopup(e) {
        const map = TmMap.getMap();
        if (!map || !e.features?.length) return;
        const props = e.features[0].properties || {};
        if (!props.title && !props.popup_content) return;

        const html = `
            ${props.title ? `<strong style="font-size:15px">${App.escHtml(props.title)}</strong>` : ''}
            ${props.popup_content ? `<div class="marker-popup-content">${App.sanitize(props.popup_content)}</div>` : ''}
        `;
        new maplibregl.Popup({ maxWidth: '340px' })
            .setLngLat(e.lngLat)
            .setHTML(html)
            .addTo(map);
    },

    /** Validate URL: only allow relative paths or https: URLs */
    /**
     * An address safe to load: a path on this site or an http(s) URL, else ''.
     * The value is returned as the browser normalises it, so it carries no raw
     * quote or angle bracket; set it through a DOM property all the same.
     */
    _sanitizeUrl(url) {
        if (!url) return '';
        const s = String(url).trim();
        try {
            // "//host" is another site, not a path on this one
            const u = new URL(s, window.location.href);
            const local = s.startsWith('/') && !s.startsWith('//');
            if (local || /^https?:\/\//i.test(s)) {
                if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
            }
        } catch { /* invalid URL */ }
        return '';
    },

    // ── 3D Toggle ────────────────────────
    _toggle3D() {
        if (typeof Cesium === 'undefined') {
            App.toast(I18n.t('viewer.cesium_missing'), 'warning');
            return;
        }

        this._is3D = !this._is3D;
        const mapEl = document.getElementById('viewer-map');
        const cesiumEl = document.getElementById('viewer-cesium');
        const btn = document.getElementById('viewer-toggle-3d');

        if (this._is3D) {
            mapEl.style.display = 'none';
            cesiumEl.classList.remove('d-none');
            cesiumEl.style.display = 'block';
            btn.classList.add('active');

            if (!Cesium3D.isActive()) {
                try {
                    const state = TmMap.getState();
                    const settings = this._data.story.settings || {};
                    Cesium3D.init('viewer-cesium', {
                        ionToken: settings.cesium_ion_token || '',
                        camera: {
                            target: [state.center.lng, state.center.lat],
                            range: this._zoomToHeight(state.zoom),
                            heading: state.bearing || 0,
                            tilt: state.pitch || 45,
                        },
                    });

                    const slide = this._slides[this._currentSlide];
                    const slideMarkers = (this._data.markers || []).filter(m => m.slide_id === slide?.id);
                    slideMarkers.forEach(m => Cesium3D.addMarker3D(m));

                    if (settings.tilesets) {
                        settings.tilesets.forEach(t => Cesium3D.addTileset(t));
                    }
                } catch (err) {
                    console.error('Cesium 3D init error:', err);
                    App.toast(I18n.t('viewer.cesium_error'), 'danger');
                    // Revert to 2D
                    this._is3D = false;
                    mapEl.style.display = 'block';
                    cesiumEl.style.display = 'none';
                    btn.classList.remove('active');
                }
            } else {
                Cesium3D.syncFrom2D(TmMap.getState());
            }
        } else {
            mapEl.style.display = 'block';
            cesiumEl.style.display = 'none';
            btn.classList.remove('active');
        }
    },

    _zoomToHeight(zoom) {
        return 40000000 / Math.pow(2, zoom || 10);
    },

    // ── Basemap Selector ─────────────────
    /**
     * A picture of what a basemap looks like: the one its administrator set, or
     * for tiled basemaps the tile over the place the story opens on. Null when
     * neither can be had (a WMS, a vector style), and the menu shows an icon.
     */
    _basemapThumb(basemap) {
        if (basemap?.thumbnail) return String(basemap.thumbnail);
        const url = String(basemap?.url || '');
        if (!/^https?:\/\//i.test(url) || !url.includes('{z}') || !url.includes('{x}') || !url.includes('{y}')) return null;
        const first = this._slides?.[0];
        const lng = Number(first?.map_center?.lng ?? 12.49);
        const lat = Math.max(-85, Math.min(85, Number(first?.map_center?.lat ?? 41.89)));
        const z = 6;
        const n = 2 ** z;
        const x = Math.min(n - 1, Math.max(0, Math.floor((lng + 180) / 360 * n)));
        const rad = lat * Math.PI / 180;
        const y = Math.min(n - 1, Math.max(0, Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n)));
        const tile = url.replace('{z}', z).replace('{x}', x).replace('{y}', y)
            .replace('{s}', 'a').replace('{r}', '').replace('{ratio}', '');
        // Anything still in braces (a bounding box, a key) cannot be filled in here
        return tile.includes('{') ? null : tile;
    },

    _setupBasemapSelector(basemaps) {
        const selector = document.getElementById('viewer-basemap-selector');
        const btn = document.getElementById('viewer-basemap-btn');

        if (!basemaps || basemaps.length === 0) {
            btn.style.display = 'none';
            return;
        }

        const placeholder = `<div class="basemap-thumb-empty"><i class="bi bi-map"></i></div>`;
        selector.innerHTML = basemaps.map((b, i) => {
            const thumb = this._basemapThumb(b);
            return `
            <div class="basemap-option ${i === 0 ? 'active' : ''}" data-index="${i}" title="${App.escHtml(b.name)}">
                ${thumb ? `<img src="${App.escHtml(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : placeholder}
                <span>${App.escHtml(b.name)}</span>
            </div>`;
        }).join('');
        // A preview that does not arrive gives way to the plain icon
        selector.querySelectorAll('img').forEach(img => {
            img.addEventListener('error', () => { img.outerHTML = placeholder; }, { once: true });
        });

        btn.onclick = () => selector.classList.toggle('d-none');

        selector.addEventListener('click', (e) => {
            const opt = e.target.closest('.basemap-option');
            if (!opt) return;
            const idx = parseInt(opt.dataset.index);
            TmMap.setBasemap(basemaps[idx]);
            selector.querySelectorAll('.basemap-option').forEach(o => o.classList.remove('active'));
            opt.classList.add('active');
            selector.classList.add('d-none');
        });
    },

    // ── Keyboard ─────────────────────────
    _setupKeyboard() {
        this._keyHandler = (e) => {
            // These are shortcuts for reading, not for writing. Without this guard a
            // space typed into the contribution form or the place search jumped to
            // the next slide, an "f" went fullscreen and the arrows left the field.
            const t = e.target;
            const typing = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''));
            if (typing && e.key !== 'Escape') return;
            if (e.ctrlKey || e.metaKey || e.altKey) return;

            if (e.key === 'Escape' && (this._stopContributionMode || document.getElementById('tm-contribution-panel'))) {
                // Escape backs out of the contribution first; closing the whole
                // story on the same key threw away whatever had been typed.
                this._stopContributionMode?.();
                this._closeContributionForm();
                return;
            }

            if (e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === ' ') {
                e.preventDefault();
                this.goTo(this._currentSlide + 1);
            } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
                e.preventDefault();
                this.goTo(this._currentSlide - 1);
            } else if (e.key === 'Escape') {
                document.getElementById('viewer-close')?.click();
            } else if (e.key === 'f' || e.key === 'F') {
                document.getElementById('story-viewer')?.requestFullscreen?.();
            }
        };
        document.addEventListener('keydown', this._keyHandler);
    },

    // ── Touch Swipe ─────────────────────
    _setupTouchSwipe() {
        const viewer = document.getElementById('story-viewer');
        if (!viewer) return;

        let touchStartX = 0;
        let touchStartY = 0;
        let touchStartTime = 0;

        viewer.addEventListener('touchstart', (e) => {
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            touchStartTime = Date.now();
        }, { passive: true });

        viewer.addEventListener('touchend', (e) => {
            // The finger was moving the divider of a comparison, not the story
            if (this._compareTouch) return;
            const dx = e.changedTouches[0].clientX - touchStartX;
            const dy = e.changedTouches[0].clientY - touchStartY;
            const dt = Date.now() - touchStartTime;

            // Only trigger on horizontal swipes that are fast enough and long enough
            // Ignore if vertical movement is greater (user is scrolling map)
            if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 500) {
                if (dx < 0) {
                    // Swipe left = next slide
                    this.goTo(this._currentSlide + 1);
                } else {
                    // Swipe right = previous slide
                    this.goTo(this._currentSlide - 1);
                }
            }
        }, { passive: true });
    },

    // ── Map Interactivity ────────────────
    /**
     * The narrative layer covers the whole viewer, map included. With a mouse it
     * simply lets pointer events through wherever there is no text (see
     * .viewer-narrative-scroll in viewer.css), so the map underneath is panned,
     * zoomed and clicked directly.
     *
     * On a touch screen the layer keeps the gestures, because that is how a reader
     * scrolls the story. A tap is not a scroll, though, and it used to die there:
     * no marker popup ever opened on a phone. So a tap that lands on the bare
     * layer is handed to whatever sits underneath it.
     *
     * This replaces an earlier trick that switched the layer's pointer-events off
     * on pointerdown. By then the press had already been delivered to the layer, so
     * the map saw a release with no press: no drag, and a click whose target was
     * neither element. Nothing on the map could be clicked at all.
     */
    _setupMapInteractivity() {
        const narrative = document.getElementById('viewer-narrative');
        if (!narrative || narrative.dataset.tapForwarding) return;
        narrative.dataset.tapForwarding = '1';

        narrative.addEventListener('click', (e) => {
            if (e.target !== narrative || !e.isTrusted) return;
            const slide = this._slides[this._currentSlide];
            if (!this._slideHasMap(slide)) return;

            const previous = narrative.style.pointerEvents;
            narrative.style.pointerEvents = 'none';
            const below = document.elementFromPoint(e.clientX, e.clientY);
            narrative.style.pointerEvents = previous;
            if (!below || below === narrative || !below.closest('#viewer-map-container')) return;

            // MapLibre only reports a click that follows a press at the same spot
            const init = { bubbles: true, cancelable: true, view: window, clientX: e.clientX, clientY: e.clientY, button: 0 };
            ['mousedown', 'mouseup', 'click'].forEach(type => below.dispatchEvent(new MouseEvent(type, init)));
        });

        // The divider of a comparison lies under this layer too. A finger put on
        // it used to scroll the story, or turn the page when it moved sideways:
        // on a phone the comparison could be looked at and never moved.
        let draggingDivider = false;
        narrative.addEventListener('touchstart', (e) => {
            if (e.touches.length !== 1) return;
            // On the text a touch is a scroll, wherever the divider runs behind it
            if (e.target.closest?.('.viewer-slide-content')) return;
            const t = e.touches[0];
            if (!TmMap.compareHit(t.clientX, t.clientY)) return;
            draggingDivider = true;
            this._compareTouch = true;
            e.preventDefault();
        }, { passive: false });
        narrative.addEventListener('touchmove', (e) => {
            if (!draggingDivider || !e.touches.length) return;
            e.preventDefault();
            TmMap.compareMoveTo(e.touches[0].clientX);
        }, { passive: false });
        const endDividerDrag = () => {
            if (!draggingDivider) return;
            draggingDivider = false;
            // Cleared after this event has finished bubbling: the swipe handler
            // on the viewer must still see that the gesture was not a page turn
            setTimeout(() => { this._compareTouch = false; }, 0);
        };
        narrative.addEventListener('touchend', endDividerDrag);
        narrative.addEventListener('touchcancel', endDividerDrag);
    },

    // ── Geocode Search ──────────────────
    _viewerGeocodeDebounce: null,

    _setupViewerGeocode() {
        const toggle = document.getElementById('viewer-geocode-toggle');
        const inputWrap = document.getElementById('viewer-geocode-input');
        const searchInput = document.getElementById('viewer-geocode-search');
        const resultsEl = document.getElementById('viewer-geocode-results');
        if (!toggle || !inputWrap || !searchInput) return;

        // Update placeholder and title from i18n
        toggle.title = I18n.t('editor.geocode');
        searchInput.placeholder = I18n.t('editor.geocode_ph');

        toggle.onclick = () => {
            if (inputWrap.style.display === 'none') {
                inputWrap.style.display = 'block';
                searchInput.focus();
            } else {
                inputWrap.style.display = 'none';
                searchInput.value = '';
                resultsEl.innerHTML = '';
            }
        };

        searchInput.addEventListener('input', (e) => {
            clearTimeout(this._viewerGeocodeDebounce);
            const query = e.target.value.trim();
            if (query.length < 2) { resultsEl.innerHTML = ''; return; }
            this._viewerGeocodeDebounce = setTimeout(() => this._viewerGeocodeSearch(query), 300);
        });

        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                inputWrap.style.display = 'none';
                searchInput.value = '';
                resultsEl.innerHTML = '';
                e.stopPropagation(); // prevent viewer close
            }
        });

        document.addEventListener('click', (e) => {
            const wrapper = document.getElementById('viewer-geocode-wrapper');
            if (wrapper && !wrapper.contains(e.target)) {
                inputWrap.style.display = 'none';
                searchInput.value = '';
                resultsEl.innerHTML = '';
            }
        });
    },

    async _viewerGeocodeSearch(query) {
        const resultsEl = document.getElementById('viewer-geocode-results');
        const lang = I18n.getLang();
        try {
            const res = await fetch(
                `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(query)}`,
                {
                    headers: {
                        'Accept-Language': lang,
                        'User-Agent': 'TalkingMaps/2.0 (storymap viewer)',
                    },
                }
            );
            const data = await res.json();
            if (!data.length) {
                resultsEl.innerHTML = `<div class="viewer-geocode-result"><small>${I18n.t('editor.geocode_no_results')}</small></div>`;
                return;
            }
            resultsEl.innerHTML = '';
            data.forEach(item => {
                const el = document.createElement('div');
                el.className = 'viewer-geocode-result';
                el.dataset.lat = parseFloat(item.lat) || 0;
                el.dataset.lon = parseFloat(item.lon) || 0;
                const span = document.createElement('span');
                span.textContent = (item.display_name || '').split(',').slice(0, 2).join(',');
                const small = document.createElement('small');
                small.textContent = (item.display_name || '').split(',').slice(1, 3).join(',');
                el.appendChild(span);
                el.appendChild(small);
                resultsEl.appendChild(el);
            });

            resultsEl.querySelectorAll('.viewer-geocode-result').forEach(el => {
                el.addEventListener('click', () => {
                    const lat = parseFloat(el.dataset.lat);
                    const lon = parseFloat(el.dataset.lon);
                    TmMap.flyTo({ center: [lon, lat], zoom: 14, duration: 1500 });
                    document.getElementById('viewer-geocode-input').style.display = 'none';
                    document.getElementById('viewer-geocode-search').value = '';
                    resultsEl.innerHTML = '';
                });
            });
        } catch { /* silently fail */ }
    },

    // ── Table of Contents (Chapters) ────
    _chapters: [],

    _buildTOC() {
        // Build chapters array from slides
        const chapters = [];
        const ungrouped = [];
        let currentChapter = null;

        this._slides.forEach((slide, idx) => {
            const chapterName = slide.style_overrides?.chapter;
            if (chapterName) {
                if (chapterName !== currentChapter) {
                    chapters.push({ name: chapterName, slides: [] });
                    currentChapter = chapterName;
                }
                chapters[chapters.length - 1].slides.push({ index: idx, title: slide.title || I18n.t('editor.untitled') });
            } else {
                ungrouped.push({ index: idx, title: slide.title || I18n.t('editor.untitled') });
                currentChapter = null;
            }
        });

        this._chapters = chapters;

        // Only show TOC if there are chapters
        if (chapters.length === 0) return;

        const viewer = document.getElementById('story-viewer');

        // Create TOC toggle button
        const tocBtn = document.createElement('button');
        tocBtn.className = 'viewer-toc-btn';
        tocBtn.id = 'viewer-toc-toggle';
        tocBtn.title = I18n.t('viewer.toc');
        tocBtn.innerHTML = '<i class="bi bi-list-ul"></i>';
        viewer.appendChild(tocBtn);

        // Create TOC panel
        const tocPanel = document.createElement('div');
        tocPanel.className = 'viewer-toc-panel';
        tocPanel.id = 'viewer-toc-panel';

        let panelHTML = `<button class="viewer-toc-close" id="viewer-toc-close"><i class="bi bi-x-lg"></i></button>`;
        panelHTML += `<div class="viewer-toc-title">${I18n.t('viewer.toc_title')}</div>`;

        chapters.forEach((ch) => {
            panelHTML += `<div class="toc-chapter-title">${App.escHtml(ch.name)}</div>`;
            ch.slides.forEach(s => {
                panelHTML += `<div class="toc-slide-item" data-toc-slide="${parseInt(s.index, 10)}">${App.escHtml(s.title)}</div>`;
            });
        });

        if (ungrouped.length > 0) {
            panelHTML += `<div class="toc-ungrouped-title">${I18n.t('editor.no_chapter')}</div>`;
            ungrouped.forEach(s => {
                panelHTML += `<div class="toc-slide-item" data-toc-slide="${parseInt(s.index, 10)}">${App.escHtml(s.title)}</div>`;
            });
        }

        tocPanel.innerHTML = panelHTML;
        viewer.appendChild(tocPanel);

        // Toggle panel
        tocBtn.addEventListener('click', () => {
            tocPanel.classList.toggle('open');
        });

        // Close button
        document.getElementById('viewer-toc-close').addEventListener('click', () => {
            tocPanel.classList.remove('open');
        });

        // Click slide items to navigate
        tocPanel.querySelectorAll('.toc-slide-item').forEach(item => {
            item.addEventListener('click', () => {
                const idx = parseInt(item.dataset.tocSlide);
                this.goTo(idx);
                tocPanel.classList.remove('open');
            });
        });
    },

    _updateTOCHighlight(index) {
        const panel = document.getElementById('viewer-toc-panel');
        if (!panel) return;
        panel.querySelectorAll('.toc-slide-item').forEach(item => {
            item.classList.toggle('active', parseInt(item.dataset.tocSlide) === index);
        });
    },

    _buildUnguidedNav() {
        const existing = document.getElementById('viewer-unguided-nav');
        if (existing) existing.remove();

        const nav = document.createElement('div');
        nav.id = 'viewer-unguided-nav';
        nav.style.cssText = 'position:fixed;bottom:0;left:0;right:0;z-index:50;background:rgba(0,0,0,0.85);padding:8px 16px;display:flex;gap:8px;overflow-x:auto;backdrop-filter:blur(8px);';

        this._slides.forEach((slide, i) => {
            const btn = document.createElement('button');
            btn.className = 'btn btn-sm ' + (i === this._currentSlide ? 'btn-primary' : 'btn-outline-light');
            btn.style.cssText = 'white-space:nowrap;min-width:fit-content;font-size:12px;';
            btn.textContent = slide.title || `Slide ${i + 1}`;
            btn.addEventListener('click', () => this.goTo(i));
            nav.appendChild(btn);
        });

        document.getElementById('story-viewer').appendChild(nav);
    },

    _updateUnguidedNav(index) {
        const unguidedNav = document.getElementById('viewer-unguided-nav');
        if (unguidedNav) {
            unguidedNav.querySelectorAll('button').forEach((btn, i) => {
                btn.className = 'btn btn-sm ' + (i === index ? 'btn-primary' : 'btn-outline-light');
                btn.style.cssText = 'white-space:nowrap;min-width:fit-content;font-size:12px;';
            });
        }
    },

    _printSlide() {
        const slide = this._slides[this._currentSlide];
        if (!slide) return;

        const map = TmMap.getMap();
        let mapImage = '';
        try {
            mapImage = map?.getCanvas()?.toDataURL('image/png') || '';
        } catch {}

        const printWin = window.open('', '_blank');
        printWin.document.write(`
            <!DOCTYPE html>
            <html>
            <head>
                <title>${App.escHtml(this._data.story.title)} - ${App.escHtml(slide.title || 'Slide')}</title>
                <style>
                    @page { size: A4 landscape; margin: 15mm; }
                    body { font-family: 'Ubuntu', Arial, sans-serif; margin: 0; padding: 20px; color: #333; }
                    .print-header { border-bottom: 2px solid #4f6df5; padding-bottom: 12px; margin-bottom: 20px; }
                    .print-header h1 { margin: 0; font-size: 24px; color: #1a1a2e; }
                    .print-header h2 { margin: 4px 0 0; font-size: 16px; color: #666; font-weight: normal; }
                    .print-content { display: flex; gap: 24px; }
                    .print-map { flex: 1; }
                    .print-map img { width: 100%; border: 1px solid #ddd; border-radius: 4px; }
                    .print-narrative { flex: 1; font-size: 14px; line-height: 1.6; }
                    .print-narrative h1, .print-narrative h2, .print-narrative h3 { color: #1a1a2e; }
                    .print-footer { margin-top: 24px; padding-top: 12px; border-top: 1px solid #ddd; font-size: 11px; color: #999; text-align: center; }
                    @media print { body { padding: 0; } }
                </style>
            </head>
            <body>
                <div class="print-header">
                    <h1>${App.escHtml(this._data.story.title || 'TalkingMaps')}</h1>
                    <h2>${App.escHtml(slide.title || '')}</h2>
                </div>
                <div class="print-content">
                    ${mapImage ? `<div class="print-map"><img src="${mapImage}"></div>` : ''}
                    <div class="print-narrative">${App.sanitize(slide.narrative || '')}</div>
                </div>
                <div class="print-footer">
                    Generated with TalkingMaps &mdash; ${new Date().toLocaleDateString()}
                </div>
            </body>
            </html>
        `);
        printWin.document.close();
        setTimeout(() => printWin.print(), 500);
    },
};
