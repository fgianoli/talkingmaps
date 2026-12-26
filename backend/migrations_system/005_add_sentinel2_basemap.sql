-- A second satellite background next to the ESRI one: the Sentinel-2 cloudless
-- mosaic by EOX. It is one consistent image of the whole Earth at 10 m, with a
-- known date, where the ESRI imagery mixes sources and years.
--
-- The 2016 mosaic is the one released under CC BY 4.0. The later years are
-- CC BY-NC-SA 4.0, so an installation used commercially could not show them; an
-- administrator who may use them can add one from the Basemaps panel.
--
-- Skipped when a basemap with this address is already there (a fresh install
-- gets it from setup_system.sql, or an administrator added it by hand).

INSERT INTO basemaps (name, type, url, config, position)
SELECT 'Sentinel-2 cloudless 2016 (EOX)', 'xyz',
       'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg',
       '{"attribution": "<a href=\"https://s2maps.eu\">Sentinel-2 cloudless</a> by <a href=\"https://eox.at\">EOX IT Services GmbH</a> (Contains modified Copernicus Sentinel data 2016)", "maxzoom": 15}',
       (SELECT COALESCE(MAX(position), 0) + 1 FROM basemaps)
WHERE NOT EXISTS (
    SELECT 1 FROM basemaps
    WHERE url = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg'
);
