-- The CARTO raster basemaps stopped being free to use without a key: every tile
-- of light_all and dark_all now comes back as a grey square reading "API KEY
-- REQUIRED". Two of the four default basemaps were therefore unusable.
--
-- They are replaced in place, so slides that picked one keep a light or a dark
-- background instead of a watermark. A basemap an administrator added from
-- another CARTO address (their own key, a different style) is left alone.

UPDATE basemaps
SET name = 'Light Gray (ESRI)',
    url = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    config = '{"attribution": "&copy; Esri, HERE, Garmin, OpenStreetMap contributors", "maxzoom": 16}'
WHERE url = 'https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png';

UPDATE basemaps
SET name = 'Dark Gray (ESRI)',
    url = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    config = '{"attribution": "&copy; Esri, HERE, Garmin, OpenStreetMap contributors", "maxzoom": 16}'
WHERE url = 'https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png';
