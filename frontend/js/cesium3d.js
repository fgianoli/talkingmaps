/**
 * TalkingMaps – Cesium 3D Viewer Module
 * Supports globe view, 3D terrain, point clouds (3D Tiles), mesh/BIM
 */
const Cesium3D = {
    _viewer: null,
    _tilesets: [],
    _entities: [],
    _active: false,

    // Imagery and terrain that need no account. Cesium's own defaults come from
    // Cesium ion, and the token bundled with the library is refused: without a
    // personal token the globe used to be a black sphere on a field of stars.
    _OPEN_IMAGERY: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    _OPEN_IMAGERY_CREDIT: 'Esri, Maxar, Earthstar Geographics',
    _OPEN_TERRAIN: 'https://elevation3d.arcgis.com/arcgis/rest/services/WorldElevation3D/Terrain3D/ImageServer',

    _terrainReady: null,
    _flightSeq: 0,

    /**
     * Initialize CesiumJS viewer
     * @param {string} containerId - DOM container ID
     * @param {object} opts - { ionToken, terrain, camera }
     */
    init(containerId, opts = {}) {
        // A token the author typed in is the only one worth using: the library
        // always carries a default, so "is there a token" was always yes.
        const ionToken = String(opts.ionToken || '').trim();
        if (ionToken) Cesium.Ion.defaultAccessToken = ionToken;

        let terrain;
        if (opts.terrain === false) {
            terrain = undefined;
        } else if (ionToken) {
            terrain = Cesium.Terrain.fromWorldTerrain();
        } else {
            terrain = new Cesium.Terrain(Cesium.ArcGISTiledElevationTerrainProvider.fromUrl(this._OPEN_TERRAIN));
        }

        // Flights wait for the terrain so they can aim at the ground, not at sea
        // level underneath it. A terrain that fails to load must not hold them up.
        this._terrainReady = new Promise(resolve => {
            if (!terrain) { resolve(false); return; }
            terrain.readyEvent.addEventListener(() => resolve(true));
            terrain.errorEvent.addEventListener((err) => {
                console.warn('Cesium terrain unavailable, using a smooth globe:', err?.message || err);
                resolve(false);
            });
            setTimeout(() => resolve(false), 6000);
        });

        const viewerOpts = {
            terrain,
            baseLayerPicker: false,
            geocoder: false,
            homeButton: false,
            sceneModePicker: false,
            selectionIndicator: true,
            timeline: false,
            animation: false,
            navigationHelpButton: false,
            fullscreenButton: false,
            infoBox: true,
            scene3DOnly: true,
            msaaSamples: 4,
        };
        if (!ionToken) {
            viewerOpts.baseLayer = new Cesium.ImageryLayer(new Cesium.UrlTemplateImageryProvider({
                url: this._OPEN_IMAGERY,
                maximumLevel: 19,
                credit: this._OPEN_IMAGERY_CREDIT,
            }));
        }

        this._viewer = new Cesium.Viewer(containerId, viewerOpts);

        // The credits stay visible: they are the attribution the imagery and
        // terrain providers ask for. viewer.css moves them clear of the slide card.

        // Enable depth testing against terrain
        this._viewer.scene.globe.depthTestAgainstTerrain = true;

        // Camera initial position
        if (opts.camera) {
            this.flyTo({ ...opts.camera, duration: opts.camera.duration ?? 0 });
        }

        this._active = true;
        return this._viewer;
    },

    getViewer() { return this._viewer; },
    isActive() { return this._active; },

    destroy() {
        this._flightSeq++;
        if (this._viewer) {
            this._viewer.destroy();
            this._viewer = null;
        }
        this._tilesets = [];
        this._entities = [];
        this._terrainReady = null;
        this._active = false;
    },

    // ── Camera ───────────────────────────
    /**
     * Move the camera.
     *
     * With `target: [lng, lat]` the camera looks AT that point from `range` metres
     * away, which is what a slide means by its map centre. `tilt` is the MapLibre
     * pitch: degrees away from straight down, so 0 is a plan view and 60 looks
     * towards the horizon. The point is placed on the terrain surface, otherwise a
     * camera aimed at sea level under a 4000 m peak ends up inside the mountain.
     *
     * With `position: [lng, lat, height]` the camera is put AT that point, as
     * before, and `pitch` is Cesium's own (negative looks down).
     */
    flyTo(opts) {
        if (!this._viewer) return;
        if (opts.target) { this._flyToTarget(opts); return; }

        const destination = opts.position
            ? Cesium.Cartesian3.fromDegrees(opts.position[0], opts.position[1], opts.position[2] || 1000)
            : Cesium.Cartesian3.fromDegrees(11.88, 45.41, 50000);

        this._flightSeq++;
        this._viewer.camera.flyTo({
            destination,
            orientation: {
                heading: Cesium.Math.toRadians(opts.heading || 0),
                pitch: Cesium.Math.toRadians(opts.pitch || -45),
                roll: 0,
            },
            duration: opts.duration ?? 2,
        });
    },

    async _flyToTarget(opts) {
        const seq = ++this._flightSeq;
        const viewer = this._viewer;
        const [lng, lat] = opts.target;
        const tilt = Math.max(0, Math.min(85, Number(opts.tilt ?? 45)));

        let height = 0;
        try {
            const hasTerrain = await this._terrainReady;
            if (hasTerrain && this._viewer === viewer) {
                const sampled = await Promise.race([
                    Cesium.sampleTerrainMostDetailed(viewer.terrainProvider, [Cesium.Cartographic.fromDegrees(lng, lat)]),
                    new Promise(resolve => setTimeout(() => resolve(null), 4000)),
                ]);
                if (sampled && isFinite(sampled[0]?.height)) height = sampled[0].height;
            }
        } catch { /* a smooth globe is still a globe */ }

        // The reader may have moved on to another slide while the height was fetched
        if (seq !== this._flightSeq || this._viewer !== viewer) return;

        const sphere = new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(lng, lat, height), 0);
        viewer.camera.flyToBoundingSphere(sphere, {
            offset: new Cesium.HeadingPitchRange(
                Cesium.Math.toRadians(opts.heading || 0),
                Cesium.Math.toRadians(-(90 - tilt)),
                Math.max(200, opts.range || 10000),
            ),
            duration: opts.duration ?? 2,
        });
    },

    // ── 3D Tiles (Point Clouds, Mesh, BIM) ──
    async addTileset(opts) {
        if (!this._viewer) return null;

        let tileset;
        if (opts.ionAssetId) {
            // Load from Cesium ion
            tileset = await Cesium.Cesium3DTileset.fromIonAssetId(opts.ionAssetId);
        } else if (opts.url) {
            // Load from URL (e.g., local 3D Tiles)
            tileset = await Cesium.Cesium3DTileset.fromUrl(opts.url, {
                maximumScreenSpaceError: opts.screenSpaceError || 16,
                maximumMemoryUsage: opts.maxMemory || 512,
            });
        }

        if (!tileset) return null;

        // Custom styling
        if (opts.style) {
            tileset.style = new Cesium.Cesium3DTileStyle(opts.style);
        }

        // Point size for point clouds
        if (opts.pointSize) {
            tileset.style = new Cesium.Cesium3DTileStyle({
                pointSize: opts.pointSize,
            });
        }

        // Color by classification/height
        if (opts.colorByHeight) {
            tileset.style = new Cesium.Cesium3DTileStyle({
                color: {
                    conditions: [
                        ['${Height} >= 100', 'color("red")'],
                        ['${Height} >= 50', 'color("orange")'],
                        ['${Height} >= 20', 'color("yellow")'],
                        ['${Height} >= 5', 'color("lime")'],
                        ['true', 'color("cyan")'],
                    ]
                },
                pointSize: opts.pointSize || 3,
            });
        }

        this._viewer.scene.primitives.add(tileset);
        this._tilesets.push({ id: opts.id || Date.now(), tileset, name: opts.name });

        // Zoom to tileset
        if (opts.zoomTo !== false) {
            this._viewer.zoomTo(tileset);
        }

        return tileset;
    },

    removeTileset(id) {
        const idx = this._tilesets.findIndex(t => t.id === id);
        if (idx === -1) return;
        this._viewer.scene.primitives.remove(this._tilesets[idx].tileset);
        this._tilesets.splice(idx, 1);
    },

    // ── GeoJSON entities ─────────────────
    async addGeoJSON(opts) {
        if (!this._viewer) return null;
        const dataSource = await Cesium.GeoJsonDataSource.load(opts.url || opts.data, {
            stroke: Cesium.Color.fromCssColorString(opts.strokeColor || '#3388ff'),
            fill: Cesium.Color.fromCssColorString(opts.fillColor || '#3388ff').withAlpha(opts.fillOpacity || 0.4),
            strokeWidth: opts.strokeWidth || 2,
            clampToGround: opts.clampToGround !== false,
        });

        this._viewer.dataSources.add(dataSource);

        // Extrude polygons if height field provided
        if (opts.extrudeField) {
            dataSource.entities.values.forEach(entity => {
                if (entity.polygon) {
                    const height = entity.properties?.[opts.extrudeField]?.getValue() || 10;
                    entity.polygon.extrudedHeight = height;
                }
            });
        }

        if (opts.zoomTo !== false) {
            this._viewer.zoomTo(dataSource);
        }

        return dataSource;
    },

    // ── Markers ──────────────────────────
    addMarker3D(opts) {
        if (!this._viewer) return null;
        const entity = this._viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(opts.lng, opts.lat, opts.height || 0),
            billboard: {
                image: opts.icon || this._createMarkerIcon(opts.color || '#e74c3c'),
                verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
                heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
                scale: opts.scale || 1,
            },
            label: opts.title ? {
                text: opts.title,
                font: '13px Inter, sans-serif',
                fillColor: Cesium.Color.WHITE,
                outlineColor: Cesium.Color.BLACK,
                outlineWidth: 2,
                style: Cesium.LabelStyle.FILL_AND_OUTLINE,
                verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
                pixelOffset: new Cesium.Cartesian2(0, -36),
                heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
            } : undefined,
            description: opts.popup_content || undefined,
        });
        this._entities.push(entity);
        return entity;
    },

    _createMarkerIcon(color) {
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 32;
        const ctx = canvas.getContext('2d');
        // Pin shape
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(12, 12, 10, Math.PI, 0);
        ctx.lineTo(12, 32);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'white';
        ctx.lineWidth = 2;
        ctx.stroke();
        // Inner circle
        ctx.fillStyle = 'white';
        ctx.beginPath();
        ctx.arc(12, 12, 4, 0, Math.PI * 2);
        ctx.fill();
        return canvas.toDataURL();
    },

    clearEntities() {
        this._entities.forEach(e => this._viewer.entities.remove(e));
        this._entities = [];
    },

    // ── Sync with 2D map ─────────────────
    syncFrom2D(mapState) {
        if (!this._viewer) return;
        this.flyTo({
            target: [mapState.center.lng, mapState.center.lat],
            range: this._zoomToHeight(mapState.zoom),
            heading: mapState.bearing || 0,
            tilt: mapState.pitch || 45,
        });
    },

    _zoomToHeight(zoom) {
        // Approximate MapLibre zoom level to Cesium camera height
        return 40000000 / Math.pow(2, zoom);
    },
};
