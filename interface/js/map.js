/**
 * Map module - Mapbox GL JS initialization, native GeoJSON layers, camera control.
 * Renders one circle per artwork at its estimated location using addSource/addLayer.
 * Depends on: accessibility.js
 */
window.UrbanArt = window.UrbanArt || {};

(function (UA) {
  'use strict';

  function escapeHtml(str) {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // Delegates to UA.App.cropUrl at runtime (app.js loads after map.js)
  function cropUrl(panoramaId, detectionId) {
    return 'crops/' + panoramaId + '_' + detectionId + '.jpg';
  }

  var MAPBOX_TOKEN = 'YOUR_MAPBOX_PUBLIC_TOKEN';
  window.MAPBOX_TOKEN = MAPBOX_TOKEN;
  var SOURCE_ID = 'pano-markers';
  var FLAT_SOURCE_ID = 'pano-markers-flat'; // Non-clustered source for search mode
  var CLUSTER_MAX_ZOOM = 13;  // Points unclustered at zoom 14+
  var CLUSTER_RADIUS = 80;    // Pixels to cluster within — keeps visible markers to ~50 at mid-zoom


  var map = null;
  var _initialView = null;    // { center, zoom } captured after first fitMapToMarkers
  var _navControl = null;     // Mapbox NavigationControl instance
  var artworkCoords = {};     // { artworkId: [lng, lat] }
  var artworkMeta = {};       // { artworkId: { name, neighborhood } }
  var _fullGeojson = null;  // Full GeoJSON for all artworks
  var _allArtworks = [];    // Full artwork list for spotlight lookups
  var _flatMode = false;    // Whether we're in flat (unclustered search) mode
  var _lastVisibleSet = null; // Last filter set — reapplied after zoom to restore dimming
  var viewportChangeTimeout = null;
  var mapIsMoving = false;
  var suppressAnnouncements = false;
  var hoverPopup = null;
  var hoverTimer = null;
  var _hoveredArtworkId = null;
  var hoverImageCache = {};    // { imgSrc: objectURL }
  var hoverImageKeys = [];     // insertion-order keys for LRU eviction
  var HOVER_CACHE_MAX = 100;
  var _clutterLayerIds = []; // IDs of Mapbox POI/transit layers that were hidden on load
  var _poisVisible = false;  // Current POI visibility state

  var CLUTTER_PREFIXES = ['poi', 'transit', 'airport', 'parking', 'pitch', 'golf',
    'ferry', 'waterway-label', 'natural-point', 'traffic', 'housenum'];

  function hideClutterLayers(showPOIs) {
    _clutterLayerIds = [];
    map.getStyle().layers.forEach(function (layer) {
      var id = layer.id;
      var isClutter = CLUTTER_PREFIXES.some(function (prefix) {
        return id.indexOf(prefix) === 0;
      });
      if (isClutter) {
        _clutterLayerIds.push(id);
        if (!showPOIs) map.setLayoutProperty(id, 'visibility', 'none');
      }
    });
  }

  // Numeric IDs required by setFeatureState
  var _idCounter = 0;
  var _artworkToNumericId = {};

  function numericId(artworkId) {
    if (_artworkToNumericId[artworkId] === undefined) {
      _artworkToNumericId[artworkId] = ++_idCounter;
    }
    return _artworkToNumericId[artworkId];
  }

  // Design tokens — read from CSS custom properties where possible, with
  // hardcoded fallbacks for values that have no CSS equivalent (cluster ramps, etc.).
  function cssVar(name) {
    return getComputedStyle(document.body).getPropertyValue(name).trim();
  }

  var COLORS = {
    // Neutral (no CSS theme swap needed)
    white:           '#FFFFFF',
    black:           '#000000',
    dark:            '#1A1A1A',

    // Category defaults (no CSS var)
    categoryDefault:     '#888888',
    categoryDefaultDark: '#AAAAAA',

    // Cluster ramps (no CSS var)
    clusterLight: ['#A6A6A6', '#898989', '#717171', '#555555', '#3D3D3D'],
    clusterDark:  ['#7D7D7D', '#969696', '#B0B0B0', '#CACACA', '#E1E1E1'],

    // Tour route halo (no CSS var)
    haloLight:       '#FFFFFF',
    haloDark:        '#1A1A1A'
  };

  // Reads theme-aware colors from CSS custom properties.
  // Called on init and on every theme change so dark-mode overrides are picked up.
  function syncColorsFromCSS() {
    COLORS.mural     = cssVar('--color-mural')     || '#C1292E';
    COLORS.mosaic    = cssVar('--color-mosaic')     || '#2563EB';
    COLORS.sculpture = cssVar('--color-sculpture')  || '#1E7E6E';
    COLORS.graffiti  = cssVar('--color-graffiti')   || '#7A5200';
    COLORS.focus     = cssVar('--color-focus')       || '#5F22EC';
    COLORS.focusArrow = COLORS.focus;
    COLORS.start     = cssVar('--color-start')       || '#047857';
    COLORS.end       = cssVar('--color-end')         || '#B91C1C';
  }

  function generateCategoryIcons(isDark) {
    var size = 40; // icon pixel size
    var shapes = {
      mural:     'circle',
      mosaic:    'triangle',
      sculpture: 'square',
      graffiti:  'diamond'
    };
    var colors = {
      mural:     COLORS.mural,
      mosaic:    COLORS.mosaic,
      sculpture: COLORS.sculpture,
      graffiti:  COLORS.graffiti
    };
    var strokeColor = (isDark ? COLORS.black : COLORS.white) + '60';

    Object.keys(shapes).forEach(function (cat) {
      var canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      var ctx = canvas.getContext('2d');
      var half = size / 2;
      var pad = 4; // stroke padding

      ctx.fillStyle = colors[cat];

      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 6; // Visual thickness of the outline
      ctx.lineJoin = 'round'; // Makes triangle/square corners look better

      if (shapes[cat] === 'circle') {
        ctx.beginPath();
        ctx.arc(half, half, half - pad, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else if (shapes[cat] === 'diamond') {
        ctx.beginPath();
        ctx.moveTo(half, pad);
        ctx.lineTo(size - pad, half);
        ctx.lineTo(half, size - pad);
        ctx.lineTo(pad, half);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (shapes[cat] === 'square') {
        var r = 3; // corner radius
        var x = pad, y = pad, w = size - pad * 2, h = size - pad * 2;
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + w - r, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + r);
        ctx.lineTo(x + w, y + h - r);
        ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
        ctx.lineTo(x + r, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - r);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (shapes[cat] === 'triangle') {
        ctx.beginPath();
        ctx.moveTo(half, pad);
        ctx.lineTo(size - pad, size - pad);
        ctx.lineTo(pad, size - pad);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }

      var imgData = ctx.getImageData(0, 0, size, size);
      var imgName = 'cat-' + cat;
      if (map.hasImage(imgName)) map.removeImage(imgName);
      map.addImage(imgName, imgData, { pixelRatio: 2 });
    });

    // Generate highlight ring icon for active/hover markers
    var ringSize = 48;
    var ringCanvas = document.createElement('canvas');
    ringCanvas.width = ringSize;
    ringCanvas.height = ringSize;
    var rctx = ringCanvas.getContext('2d');
    rctx.strokeStyle = COLORS.focus || '#5F22EC';
    rctx.lineWidth = 4;
    rctx.beginPath();
    rctx.arc(ringSize / 2, ringSize / 2, ringSize / 2 - 3, 0, Math.PI * 2);
    rctx.stroke();
    var ringImg = rctx.getImageData(0, 0, ringSize, ringSize);
    if (map.hasImage('highlight-ring')) map.removeImage('highlight-ring');
    map.addImage('highlight-ring', ringImg, { pixelRatio: 2 });
  }

  function init() {
    mapboxgl.accessToken = MAPBOX_TOKEN;

    syncColorsFromCSS();

    var savedTheme = localStorage.getItem('urbanart_theme');
    var initialStyle = savedTheme === 'dark'
      ? 'mapbox://styles/mapbox/dark-v11'
      : 'mapbox://styles/mapbox/light-v11';

    map = new mapboxgl.Map({
      container: 'map',
      style: initialStyle,
      center: [-122.335, 47.608],
      zoom: 12,
      attributionControl: false
    });

    map.addControl(new mapboxgl.AttributionControl({ compact: true }), 'bottom-right');


    map.on('load', function () {
      hideClutterLayers(false);

      // Set up sources and layers with empty data; populated later via addArtworks()
      addMarkers([]);
      dispatchZoomChanged();

      // Move Mapbox attribution links to end of tab order within the map container.
      // Mapbox injects them early in the DOM; moving the control element to the end
      // ensures keyboard users reach them only after the zoom/cluster buttons.
      var mapContainer = document.getElementById('map-container');
      var attrib = mapContainer && mapContainer.querySelector('.mapboxgl-ctrl-bottom-right');
      if (attrib) mapContainer.appendChild(attrib);

      // Remove Mapbox's internal aria roles that cause redundant screen reader output
      var mapDiv = document.getElementById('map');
      if (mapDiv) {
        mapDiv.querySelectorAll('[role="region"]').forEach(function (el) {
          el.removeAttribute('role');
          el.removeAttribute('aria-label');
        });
        // Also silence the canvas element itself
        var canvas = map.getCanvas();
        if (canvas) canvas.setAttribute('aria-hidden', 'true');
      }
    });

    map.on('movestart', function () {
      mapIsMoving = true;
    });

    function dispatchZoomChanged() {
      var rawZoom = map.getZoom();
      var zoom = Math.round(rawZoom);
document.dispatchEvent(new CustomEvent('mapZoomChanged', { detail: { zoom: zoom, rawZoom: rawZoom } }));
    }

    map.on('zoomend', function () {
      UA.Logger.log('map_zoom', { zoom: Math.round(map.getZoom()) });
      dispatchZoomChanged();
    });

    map.on('moveend', function () {
      mapIsMoving = false;

      var center = map.getCenter();
      UA.Logger.log('map_move', {
        center: { lat: center.lat, lng: center.lng },
        zoom: Math.round(map.getZoom())
      });

      scheduleViewportChanged();
    });
  }

  function scheduleViewportChanged() {
    clearTimeout(viewportChangeTimeout);
    viewportChangeTimeout = setTimeout(dispatchViewportChanged, 150);
  }

  function dispatchViewportChanged() {
    if (!map) return;

    // getBounds() respects camera padding (set when detail panel is open), which
    // shrinks the reported bounds and misses markers on the right side of the canvas.
    // Instead, unproject the four canvas corners to get the true full-canvas bounds.
    var canvas = map.getCanvas();
    var w = canvas.width / window.devicePixelRatio;
    var h = canvas.height / window.devicePixelRatio;
    var tl = map.unproject([0, 0]);
    var tr = map.unproject([w, 0]);
    var bl = map.unproject([0, h]);
    var br = map.unproject([w, h]);
    var west  = Math.min(tl.lng, bl.lng);
    var east  = Math.max(tr.lng, br.lng);
    var north = Math.max(tl.lat, tr.lat);
    var south = Math.min(bl.lat, br.lat);

    var artworkIds = Object.keys(artworkCoords);
    var visibleArtworkIds = null;
    if (artworkIds.length > 0) {
      var eps = 0.00001; // ~1m tolerance for points exactly on the boundary
      // Normalize bounds to [-180, 180] range for comparison with stored coords
      var normWest = ((west + 180) % 360 + 360) % 360 - 180;
      var normEast = ((east + 180) % 360 + 360) % 360 - 180;
      var wraps = normWest > normEast; // view crosses the antimeridian
      visibleArtworkIds = artworkIds.filter(function (aid) {
        var c = artworkCoords[aid];
        var lng = c[0];
        var lat = c[1];
        if (lat < south - eps || lat > north + eps) return false;
        if (wraps) {
          return lng >= normWest - eps || lng <= normEast + eps;
        }
        return lng >= normWest - eps && lng <= normEast + eps;
      });
    }

    document.dispatchEvent(
      new CustomEvent('viewportChanged', {
        detail: { visibleArtworkIds: visibleArtworkIds }
      })
    );

  }

  /**
   * Build a GeoJSON FeatureCollection with one feature per artwork,
   * positioned at each artwork's estimated coordinates.
   */
  function buildGeoJSON(artworks) {
    var features = [];

    artworks.forEach(function (artwork) {
      var lng = artwork.coordinates.lng;
      var lat = artwork.coordinates.lat;

      // Store per-artwork coords and meta for viewport sync and announcements
      artworkCoords[artwork.id] = [lng, lat];
      artworkMeta[artwork.id] = { name: artwork.name, neighborhood: artwork.neighborhood };

      features.push({
        type: 'Feature',
        id: numericId(artwork.id),
        geometry: {
          type: 'Point',
          coordinates: [lng, lat]
        },
        properties: {
          artworkId: artwork.id,
          panoramaId: artwork.panoramaId,
          detectionId: artwork.detectionId,
          category: artwork.category,
          count: 1,
          description: artwork.description || '',
          name: artwork.name || '',
          heading: artwork.heading || 0,
          pitch: artwork.pitch || 0,
          fovHorizontal: artwork.fovHorizontal || 90,
          fovVertical: artwork.fovVertical || 90,
          panoLat: artwork.panoCoordinates.lat,
          panoLng: artwork.panoCoordinates.lng,
          label: artwork.name || artwork.category,
          distanceFromCamera: artwork.distanceFromCamera || 0
        }
      });
    });

    return { type: 'FeatureCollection', features: features };
  }

  /**
   * Add GeoJSON source and native circle/symbol layers.
   */
  function addMarkers(artworks) {
    var geojson = buildGeoJSON(artworks);
    // Only update the cached GeoJSON if we have real data — don't overwrite
    // a previously loaded dataset with an empty placeholder.
    if (artworks.length > 0) {
      _fullGeojson = geojson;
    }

    if (!map.getSource(SOURCE_ID)) {
      map.addSource(SOURCE_ID, {
        type: 'geojson',
        data: geojson,
        cluster: true,
        clusterMaxZoom: CLUSTER_MAX_ZOOM,
        clusterRadius: CLUSTER_RADIUS,
        // Sum total artwork count across clustered features
        clusterProperties: {
          sum_count: ['+', ['get', 'count']]
        }
      });
    } else {
      map.getSource(SOURCE_ID).setData(geojson);
    }

    // Flat (non-clustered) source — populated when flat mode is active
    if (!map.getSource(FLAT_SOURCE_ID)) {
      map.addSource(FLAT_SOURCE_ID, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });
    }

    var isDark = localStorage.getItem('urbanart_theme') === 'dark';
    syncColorsFromCSS();
    generateCategoryIcons(isDark);
    var markerStroke = isDark ? COLORS.black : COLORS.white;

    if (!map.getLayer('pano-markers-circle')) {
      map.addLayer({
        id: 'pano-markers-circle',
        type: 'symbol',
        source: SOURCE_ID,
        filter: ['!', ['has', 'point_count']],
        layout: {
          'icon-image': ['concat', 'cat-', ['get', 'category']],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 8, 0.2, 11, 0.4, 14, 0.8, 16, 1.2],
          'icon-allow-overlap': true,
          'icon-padding': 2
        },
        paint: {
          'icon-opacity': 1,
          'icon-opacity-transition': { duration: 300, delay: 0 }
        }
      });
    }

    // Apply the same paint to the flat search markers
    if (!map.getLayer('flat-markers-circle')) {
      map.addLayer({
        id: 'flat-markers-circle',
        type: 'symbol',
        source: FLAT_SOURCE_ID,
        layout: {
          visibility: 'none',
          'icon-image': ['concat', 'cat-', ['get', 'category']],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 8, 0.2, 11, 0.4, 14, 0.8, 16, 1.2],
          'icon-allow-overlap': true
        },
        paint: {
          'icon-halo-color': markerStroke,
          'icon-halo-width': [
            'interpolate', ['linear'], ['zoom'], 8, 2, 12, 4, 16, 8
          ],
          'icon-opacity': ['case', ['boolean', ['feature-state', 'dimmed'], false], 0, 1],
          'icon-opacity-transition': { duration: 300, delay: 0 }
        }
      });
    }


    // Cluster Layer 1: Cluster background circle
    // Sized/colored by sum_count (total artworks), not raw pano count
    // Light mode default: dark clusters, white stroke — overridden by applyMapTheme()
    if (!map.getLayer('pano-clusters-circle')) {
      map.addLayer({
        id: 'pano-clusters-circle',
        type: 'circle',
        source: SOURCE_ID,
        filter: ['has', 'point_count'],
        paint: {
          'circle-color': [
            'step', ['get', 'sum_count'],
            COLORS.clusterLight[0],       // 1–9 artworks
            10,  COLORS.clusterLight[1],  // 10–39 artworks
            40,  COLORS.clusterLight[2],  // 40–399 artworks
            400, COLORS.clusterLight[3],  // 400–999 artworks
            1000,COLORS.clusterLight[4]   // 1000+ artworks
          ],
          'circle-radius': [
            'interpolate', ['linear'], ['zoom'],
            8,  ['step', ['get', 'sum_count'], 22, 10, 30, 40, 38, 400, 43, 1000, 52],
            14, ['step', ['get', 'sum_count'], 14, 10, 18, 40, 22, 400, 25, 1000, 32]
          ],
          'circle-stroke-width': 3,
          'circle-stroke-color': COLORS.white,
          'circle-radius-transition': { duration: 300, delay: 0 },
          'circle-opacity-transition': { duration: 300, delay: 0 },
          'circle-stroke-opacity-transition': { duration: 300, delay: 0 }
        }
      });
    }

    // Cluster Layer 2: Cluster count label
    if (!map.getLayer('pano-clusters-count')) {
      map.addLayer({
        id: 'pano-clusters-count',
        type: 'symbol',
        source: SOURCE_ID,
        filter: ['has', 'point_count'],
        layout: {
          'text-field': ['get', 'sum_count'],
          'text-font': ['DIN Pro Bold', 'Arial Unicode MS Bold'],
          'text-size': 16,
          'text-allow-overlap': true,
          'icon-allow-overlap': true
        },
        paint: {
          'text-color': COLORS.white
        }
      });
    }

    // Count badges (cluster mode) — unclustered only, hidden in flat mode
    if (!map.getLayer('pano-markers-count')) {
      map.addLayer({
        id: 'pano-markers-count',
        type: 'symbol',
        source: SOURCE_ID,
        filter: ['all', ['!', ['has', 'point_count']], ['>', ['get', 'count'], 1]],
        layout: {
          'text-field': ['to-string', ['get', 'count']],
          'text-font': ['DIN Pro Bold', 'Arial Unicode MS Bold'],
          'text-size': 11,
          'text-offset': [0.8, -0.8],
          'text-allow-overlap': true,
          'icon-allow-overlap': true
        },
        paint: {
          'text-color': COLORS.white,
          'text-halo-color': COLORS.dark,
          'text-halo-width': 5
        }
      });
    }

    // Layer 4: Accessible label layer — invisible text used by screen readers
    if (!map.getLayer('pano-markers-label')) {
      map.addLayer({
        id: 'pano-markers-label',
        type: 'symbol',
        source: SOURCE_ID,
        filter: ['!', ['has', 'point_count']],
        layout: {
          'text-field': ['get', 'label'],
          'text-font': ['DIN Pro Regular', 'Arial Unicode MS Regular'],
          'text-size': 0.1,
          'text-allow-overlap': false
        },
        paint: {
          'text-color': 'rgba(0,0,0,0)',
          'text-opacity': 0
        }
      });
    }

    // ── Flat (search-mode) layers ────────────────────────────────────────────
    // These mirror the clustered layers but draw from the non-clustered flat source.
    // They are hidden by default and activated when a search yields ≤ SEARCH_UNCLUSTER_THRESHOLD results.

    // Flat main circles — dimmed = not in search match set
    if (!map.getLayer('flat-markers-circle')) {
      map.addLayer({
        id: 'flat-markers-circle',
        type: 'symbol',
        source: FLAT_SOURCE_ID,
        layout: {
          visibility: 'none',
          'icon-image': ['concat', 'cat-', ['get', 'category']],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 8, 0.2, 11, 0.4, 14, 0.8, 16, 1.2],
          'icon-allow-overlap': true
        },
        paint: {
          'icon-opacity': [
            'case',
            ['boolean', ['feature-state', 'dimmed'], false],
            0,
            1
          ]
        }
      });
    }

    // Flat count badges
    if (!map.getLayer('flat-markers-count')) {
      map.addLayer({
        id: 'flat-markers-count',
        type: 'symbol',
        source: FLAT_SOURCE_ID,
        filter: ['>', ['get', 'count'], 1],
        layout: {
          visibility: 'none',
          'text-field': ['to-string', ['get', 'count']],
          'text-font': ['DIN Pro Bold', 'Arial Unicode MS Bold'],
          'text-size': 11,
          'text-offset': [0.8, -0.8],
          'text-allow-overlap': true,
          'icon-allow-overlap': true
        },
        paint: {
          'text-color': COLORS.white,
          'text-halo-color': COLORS.dark,
          'text-halo-width': 5,
          'text-opacity': [
            'case',
            ['boolean', ['feature-state', 'dimmed'], false],
            0,
            1
          ]
        }
      });
    }

    // ── Highlight source & layers — separate source so highlighted markers render on top ──
    var HIGHLIGHT_SOURCE = 'highlight-markers';
    if (!map.getSource(HIGHLIGHT_SOURCE)) {
      map.addSource(HIGHLIGHT_SOURCE, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });
    }

    // Ring layer — renders the highlight ring behind the icon
    if (!map.getLayer('highlight-ring-layer')) {
      map.addLayer({
        id: 'highlight-ring-layer',
        type: 'symbol',
        source: HIGHLIGHT_SOURCE,
        layout: {
          'icon-image': 'highlight-ring',
          'icon-size': ['interpolate', ['linear'], ['zoom'], 8, 0.3, 11, 0.5, 14, 1, 16, 1.5],
          'icon-allow-overlap': true
        },
        paint: {
          'icon-opacity': 1,
          'icon-opacity-transition': { duration: 250, delay: 0 }
        }
      });
    }

    // Icon layer — duplicates the category marker icon on top
    if (!map.getLayer('highlight-icon-layer')) {
      map.addLayer({
        id: 'highlight-icon-layer',
        type: 'symbol',
        source: HIGHLIGHT_SOURCE,
        layout: {
          'icon-image': ['concat', 'cat-', ['get', 'category']],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 8, 0.2, 11, 0.4, 14, 0.8, 16, 1.2],
          'icon-allow-overlap': true
        },
        paint: {
          'icon-opacity': 1,
          'icon-opacity-transition': { duration: 250, delay: 0 }
        }
      });
    }
    // ─────────────────────────────────────────────────────────────────────────

    bindMapEvents();

    // Apply theme colors immediately after layers are created
    var isDark = localStorage.getItem('urbanart_theme') === 'dark';
    UA.Map.applyMapTheme(isDark);

    // Start in flat mode if clustering is disabled (the default)
    if (!_clusteringEnabled && !_flatMode) {
      _setFlatMode(true);
    }
  }

  /**
   * Minimum hit-test radius in CSS px around the cursor.
   * At low zoom the icons shrink to ~4 px, making hover nearly impossible.
   * We always query at least this radius so the target feels ~20 px wide.
   */
  var HOVER_HIT_RADIUS = 12;
  var _hoverLayers = ['pano-markers-circle', 'flat-markers-circle'];

  function onMapMouseMove(e) {
    // Build a tolerance box around the cursor
    var r = HOVER_HIT_RADIUS;
    var box = [[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]];
    var features = map.queryRenderedFeatures(box, { layers: _hoverLayers });

    // Filter out invisible artworks
    if (features.length && _lastVisibleSet) {
      features = features.filter(function (f) {
        return _lastVisibleSet.has(f.properties.artworkId);
      });
    }

    if (!features.length) {
      // No marker under cursor — clear hover state
      if (_hoveredArtworkId) {
        _hoveredArtworkId = null;
        map.getCanvas().style.cursor = '';
        clearTimeout(hoverTimer);
        hoverTimer = null;
        if (hoverPopup) {
          hoverPopup.remove();
          hoverPopup = null;
        }
      }
      return;
    }

    // Pick the closest feature to the cursor
    var feature = features[0];
    if (features.length > 1) {
      var minDist = Infinity;
      for (var i = 0; i < features.length; i++) {
        var pt = map.project(features[i].geometry.coordinates);
        var dx = pt.x - e.point.x;
        var dy = pt.y - e.point.y;
        var d = dx * dx + dy * dy;
        if (d < minDist) { minDist = d; feature = features[i]; }
      }
    }

    var props = feature.properties;
    map.getCanvas().style.cursor = 'pointer';

    // Same feature as before — no need to update popup
    if (_hoveredArtworkId === props.artworkId) return;

    _hoveredArtworkId = props.artworkId;
    // marker_hover removed — too noisy for research logs (fires on every mousemove)

    var coords = feature.geometry.coordinates.slice();
    // Normalize longitude for maps panned beyond ±180°
    while (Math.abs(coords[0] - e.lngLat.lng) > 180) {
      coords[0] += coords[0] < e.lngLat.lng ? 360 : -360;
    }
    var imgSrc = cropUrl(props.panoramaId, props.detectionId);
    var desc = escapeHtml(props.description || '');
    var title = escapeHtml(props.name || '');
    if (hoverPopup) hoverPopup.remove();
    clearTimeout(hoverTimer);

    hoverTimer = setTimeout(function () {
      showPopupAt(coords, imgSrc, title, desc);
    }, 200);
  }

  function prefetchHoverImage(imgSrc) {
    if (hoverImageCache[imgSrc]) return;
    fetch(imgSrc)
      .then(function (r) { return r.ok ? r.blob() : null; })
      .then(function (blob) {
        if (!blob) return;
        // Evict oldest entry when cache is full
        if (hoverImageKeys.length >= HOVER_CACHE_MAX) {
          var oldest = hoverImageKeys.shift();
          URL.revokeObjectURL(hoverImageCache[oldest]);
          delete hoverImageCache[oldest];
        }
        hoverImageCache[imgSrc] = URL.createObjectURL(blob);
        hoverImageKeys.push(imgSrc);
      })
      .catch(function () {});
  }

  /** Extract popup-ready data from an artwork object */
  function artworkPopupData(artwork) {
    return {
      coords: [artwork.coordinates.lng, artwork.coordinates.lat],
      imgSrc: cropUrl(artwork.panoramaId, artwork.detectionId),
      title: escapeHtml(artwork.name || ''),
      desc: escapeHtml(artwork.description || '')
    };
  }

  function popupHTML(imgSrc, title, desc) {
    var displaySrc = hoverImageCache[imgSrc] || imgSrc;
    return '<img class="hover-popup__image" src="' + displaySrc + '" alt="' + (desc || '') + '" ' +
      'onerror="this.style.display=\'none\'">' +
      (title ? '<div class="hover-popup__title">' + title + '</div>' : '');
  }

  function showPopupAt(coords, imgSrc, title, desc) {
    // Compute icon radius in CSS px at the current zoom, then offset popup just above it
    // icon-size: zoom 8→0.2, 11→0.4, 14→0.8, 16→1.2; base icon = 20 CSS px
    var zoom = map.getZoom();
    var t = Math.max(0, Math.min(1, (zoom - 8) / 8)); // 0 at zoom 8, 1 at zoom 16
    var iconSize = 0.2 + t * 1.0; // linear approx of icon-size
    var iconRadius = iconSize * 10; // half of 20 CSS px base
    var popupOffset = Math.round(iconRadius);

    // Let Mapbox auto-position the popup. Provide per-anchor offsets so the
    // popup clears the marker icon whether it renders above or below.
    hoverPopup = new mapboxgl.Popup({
      closeButton: false,
      closeOnClick: false,
      className: 'hover-popup',
      offset: {
        'top':    [0,  popupOffset],
        'bottom': [0, -popupOffset],
        'left':   [popupOffset,  0],
        'right':  [-popupOffset, 0],
        'top-left':     [popupOffset,  popupOffset],
        'top-right':    [-popupOffset, popupOffset],
        'bottom-left':  [popupOffset, -popupOffset],
        'bottom-right': [-popupOffset,-popupOffset]
      },
      maxWidth: '220px'
    })
      .setLngLat(coords)
      .setHTML(popupHTML(imgSrc, title, desc))
      .addTo(map);

    prefetchHoverImage(imgSrc);
  }

  var _spotlightPopups = [];

  function clearSpotlight() {
    _spotlightPopups.forEach(function (p) { p.remove(); });
    _spotlightPopups = [];
  }

  function pinPopup(onSelect) {
    if (!map || _allArtworks.length === 0) return;

    clearSpotlight();
    if (hoverPopup) { hoverPopup.remove(); hoverPopup = null; }
    clearTimeout(hoverTimer);

    // Pool: interestingness >= 4 AND confidence >= 0.95
    var pool = _allArtworks.filter(function (a) {
      return a.interestingness >= 4 && a.confidence >= 0.95;
    });
    if (pool.length === 0) return;

    // Fisher-Yates shuffle
    var shuffled = pool.slice();
    for (var i = shuffled.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = shuffled[i]; shuffled[i] = shuffled[j]; shuffled[j] = tmp;
    }

    // Pick first randomly, then find a second at least 1 mile (~1609m) away
    var ONE_MILE_M = 1609;
    var first = shuffled[0];
    var second = null;
    var furthest = null;
    var furthestDist = -1;
    for (var k = 1; k < shuffled.length; k++) {
      var candidate = shuffled[k];
      var dlat = (candidate.coordinates.lat - first.coordinates.lat) * Math.PI / 180;
      var dlng = (candidate.coordinates.lng - first.coordinates.lng) * Math.PI / 180;
      var a = Math.sin(dlat / 2) * Math.sin(dlat / 2) +
        Math.cos(first.coordinates.lat * Math.PI / 180) * Math.cos(candidate.coordinates.lat * Math.PI / 180) *
        Math.sin(dlng / 2) * Math.sin(dlng / 2);
      var distM = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      if (distM >= ONE_MILE_M) { second = candidate; break; }
      if (distM > furthestDist) { furthestDist = distM; furthest = candidate; }
    }
    if (!second) second = furthest || shuffled[1];
    var picks = second ? [first, second] : [first];

    var view = _initialView || { center: [-122.335, 47.608], zoom: 12 };
    map.flyTo({ center: view.center, zoom: view.zoom, duration: 800, padding: { top: 0, bottom: 0, left: 0, right: 0 } });

    // Wait for fly to finish before adding popups so they appear within the viewport
    map.once('moveend', function () {
      picks.forEach(function (artwork) {
      var d = artworkPopupData(artwork);
      var coords = d.coords;
      var imgSrc = d.imgSrc;
      var title = d.title;
      var desc = d.desc;

      var popup = new mapboxgl.Popup({
        closeButton: false,
        closeOnClick: false,
        className: 'hover-popup hover-popup--spotlight',
        offset: 15,
        maxWidth: '220px'
      })
        .setLngLat(coords)
        .setHTML(popupHTML(imgSrc, title, desc))
        .addTo(map);

      // Make popup tabbable and clickable for keyboard/screen reader users
      var popupEl = popup.getElement();
      popupEl.setAttribute('tabindex', '0');
      popupEl.setAttribute('role', 'button');
      popupEl.setAttribute('aria-label', (artwork.name || 'Artwork') +
        (artwork.neighborhood && artwork.neighborhood !== 'Unknown' ? ', ' + artwork.neighborhood : '') +
        '. Press Enter to view details.');
      popupEl.addEventListener('click', function () {
        if (onSelect) onSelect(artwork.id);
      });
      popupEl.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (onSelect) onSelect(artwork.id);
        }
      });

      _spotlightPopups.push(popup);
      prefetchHoverImage(imgSrc);
      });

      // Focus the first spotlight popup so keyboard/screen reader users
      // can immediately Enter to view details without tabbing through the UI.
      if (_spotlightPopups.length > 0) {
        var firstEl = _spotlightPopups[0].getElement();
        if (firstEl) firstEl.focus();
      }

      UA.Accessibility.announce(picks.length + ' spotlight artworks shown. Press Enter to view details.');
    });
  }

  // onMarkerMouseLeave is no longer needed — onMapMouseMove handles clearing

  /**
   * Map-level click, cursor, and hover popup handlers for the marker layer.
   */
  function bindMapEvents() {
    // Click on a cluster: zoom in to expand it
    map.on('click', 'pano-clusters-circle', function (e) {
      if (!e.features || e.features.length === 0) return;
      var clusterId = e.features[0].properties.cluster_id;
      var coords = e.features[0].geometry.coordinates;
      map.getSource(SOURCE_ID).getClusterExpansionZoom(clusterId, function (err, zoom) {
        if (err) return;
        map.easeTo({ center: coords, zoom: zoom + 0.5, duration: 500 });
      });
    });

    map.on('mouseenter', 'pano-clusters-circle', function () {
      map.getCanvas().style.cursor = 'pointer';
    });

    map.on('mouseleave', 'pano-clusters-circle', function () {
      map.getCanvas().style.cursor = '';
    });

    function onMarkerClick(e) {
      if (pickingCallback) return;
      if (e.features && e.features.length > 0) {
        // When multiple features overlap, prefer the one currently hovered
        var feature = e.features[0];
        if (_hoveredArtworkId && e.features.length > 1) {
          for (var i = 0; i < e.features.length; i++) {
            if (e.features[i].properties.artworkId === _hoveredArtworkId) {
              feature = e.features[i];
              break;
            }
          }
        }
        var props = feature.properties;
        if (_lastVisibleSet && !_lastVisibleSet.has(props.artworkId)) return;
        UA.Logger.log('marker_click', { artworkId: props.artworkId, panoramaId: props.panoramaId, source: 'map' });
        dispatchArtworkSelected(props.artworkId, props.panoramaId);
      }
    }

    // Bind click to both clustered and flat marker layers
    ['pano-markers-circle', 'flat-markers-circle'].forEach(function (layerId) {
      map.on('click', layerId, onMarkerClick);
    });

    // Use a single map-level mousemove with queryRenderedFeatures for reliable
    // hover hit-testing at all zoom levels (icons shrink to ~4px at low zoom)
    map.on('mousemove', onMapMouseMove);

    // Picking mode: intercept general map clicks
    map.on('click', function (e) {
      if (pickingCallback) {
        var cb = pickingCallback;
        pickingCallback = null;
        map.getContainer().classList.remove('map--picking');
        cb({ lng: e.lngLat.lng, lat: e.lngLat.lat });
      }
    });

    addNavControl();
  }

  function addNavControl() {
    if (_navControl) {
      try { map.removeControl(_navControl); } catch (e) {}
    }
    _navControl = new mapboxgl.NavigationControl();
    map.addControl(_navControl, 'top-right');
  }

  /**
   * Populate the map with artwork data after initial load.
   * Called by app.js once artworks-flat.json has been fetched and parsed.
   * Safe to call before or after map 'load' fires.
   */
  function addArtworks(artworks) {
    _allArtworks = artworks;
    var geojson = buildGeoJSON(artworks);
    _fullGeojson = geojson;

    if (map.getSource(SOURCE_ID)) {
      // Map already loaded — set data immediately
      map.getSource(SOURCE_ID).setData(geojson);
      fitMapToMarkers(artworks);
    } else {
      // Map not loaded yet — set data once it is
      map.once('load', function () {
        if (map.getSource(SOURCE_ID)) {
          map.getSource(SOURCE_ID).setData(geojson);
        }
        fitMapToMarkers(artworks);
      });
    }
  }

  function dispatchArtworkSelected(artworkId, panoramaId) {
    document.dispatchEvent(
      new CustomEvent('artworkSelected', {
        detail: { artworkId: artworkId, panoramaId: panoramaId }
      })
    );
  }

  /**
   * Update the highlight source with features for active and/or hovered artwork.
   */
  var _activeArtworkId = null;
  var _hoverArtworkId = null;

  function _updateHighlightSource() {
    var src = map.getSource('highlight-markers');
    if (!src) return;
    var features = [];
    var ids = [];
    if (_activeArtworkId) ids.push(_activeArtworkId);
    if (_hoverArtworkId && _hoverArtworkId !== _activeArtworkId) ids.push(_hoverArtworkId);

    ids.forEach(function (id) {
      var coords = artworkCoords[id];
      if (!coords) return;
      var artwork = _allArtworks.find(function (a) { return a.id === id; });
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: coords },
        properties: {
          artworkId: id,
          category: artwork ? artwork.category : 'mural'
        }
      });
    });

    src.setData({ type: 'FeatureCollection', features: features });
  }

  function setActiveMarker(artworkId) {
    _activeArtworkId = artworkId;
    _updateHighlightSource();
  }
  function hoverMarker(artworkId) {
    _hoverArtworkId = artworkId;
    _updateHighlightSource();
  }
  function unhoverMarker() {
    _hoverArtworkId = null;
    _updateHighlightSource();
  }

  /**
   * Update which markers are highlighted vs dimmed.
   * @param {string[]|null} visibleArtworkIds - IDs of artworks that should be bright (null = all)
   */
  function updateVisibleMarkers(visibleArtworkIds) {
    if (!map.getSource(SOURCE_ID)) return;
    _lastVisibleSet = visibleArtworkIds ? new Set(visibleArtworkIds) : null;
    _applyMarkerVisibility();
  }

  function _applyMarkerVisibility() {
    if (!_fullGeojson) return;

    // Respect user's explicit unclustering preference
    if (!_clusteringEnabled && !_flatMode) {
      _setFlatMode(true);
      return; // _setFlatMode calls _applyMarkerVisibility again
    }

    var visibleSet = _lastVisibleSet;

    if (_flatMode) {
      _updateFlatSource(visibleSet);
    } else {
      // Cluster mode: filter source to matched features (correct cluster counts).
      var features = visibleSet
        ? _fullGeojson.features.filter(function (f) { return visibleSet.has(f.properties.artworkId); })
        : _fullGeojson.features;
      map.getSource(SOURCE_ID).setData({ type: 'FeatureCollection', features: features });
      // At high zoom (individual markers), show unmatched artworks dimmed via flat source.
      if (visibleSet && map.getSource(FLAT_SOURCE_ID)) {
        var dimFeatures = _fullGeojson.features.filter(function (f) {
          return !visibleSet.has(f.properties.artworkId);
        });
        map.getSource(FLAT_SOURCE_ID).setData({ type: 'FeatureCollection', features: dimFeatures });
      } else if (map.getSource(FLAT_SOURCE_ID)) {
        map.getSource(FLAT_SOURCE_ID).setData({ type: 'FeatureCollection', features: [] });
      }
    }
  }

  /**
   * Switch between clustered and flat display modes.
   */
  function _setFlatMode(enable) {
    if (_flatMode === enable) return;
    _flatMode = enable;
    var clusteredVis = enable ? 'none' : 'visible';
    var flatVis      = enable ? 'visible' : 'none';

    ['pano-clusters-circle', 'pano-clusters-count',
     'pano-markers-circle',
     'pano-markers-count', 'pano-markers-label'].forEach(function (id) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', clusteredVis);
    });

    ['flat-markers-circle', 'flat-markers-count'].forEach(function (id) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', flatVis);
    });

    _applyMarkerVisibility();
  }

  /**
   * Update the flat source to show all artworks, with matching ones bright and others dimmed.
   * Feature state 'dimmed' is set on the flat source features.
   */
  function _updateFlatSource(visibleSet) {
    if (!_fullGeojson) return;
    // Populate flat source with all artworks
    map.getSource(FLAT_SOURCE_ID).setData(_fullGeojson);
    // Set feature state: dim artworks not in visibleSet
    _fullGeojson.features.forEach(function (f) {
      var aid = f.properties.artworkId;
      var dimmed = visibleSet ? !visibleSet.has(aid) : false;
      map.setFeatureState(
        { source: FLAT_SOURCE_ID, id: f.id },
        { dimmed: dimmed }
      );
    });
  }



  function flyTo(coordinates, padding) {
    if (!map) return;
    map.flyTo({
      center: [coordinates.lng, coordinates.lat],
      zoom: coordinates.zoom !== undefined ? coordinates.zoom : Math.max(map.getZoom(), 14),
      duration: 1000,
      padding: padding || { top: 0, bottom: 0, left: 0, right: 0 }
    });
  }

  function fitMapToMarkers(artworks) {
    if (!artworks || artworks.length === 0) return;
    var bounds = new mapboxgl.LngLatBounds();
    artworks.forEach(function (artwork) {
      bounds.extend([artwork.coordinates.lng, artwork.coordinates.lat]);
    });
    map.fitBounds(bounds, { padding: 60, maxZoom: 15 });
    map.once('moveend', function () {
      if (!_initialView) {
        _initialView = { center: map.getCenter(), zoom: map.getZoom() };
      }
    });
  }

  function getBounds() {
    if (!map) return null;
    var b = map.getBounds();
    return {
      south: b.getSouth(),
      north: b.getNorth(),
      west: b.getWest(),
      east: b.getEast()
    };
  }

  // ===== Tour Layer API =====

  var tourEndpointMarkers = []; // DOM markers for start/end
  var pickingCallback = null;   // callback for map click picking

  function getCenter() {
    if (!map) return null;
    var c = map.getCenter();
    return { lng: c.lng, lat: c.lat };
  }

  function setTourRoute(routeGeoJSON) {
    if (!map) return;
    var sourceId = 'tour-route';
    var lineLayerId = 'tour-route-line';
    var arrowLayerId = 'tour-route-arrows';

    if (map.getSource(sourceId)) {
      map.getSource(sourceId).setData(routeGeoJSON);
    } else {
      map.addSource(sourceId, { type: 'geojson', data: routeGeoJSON });

      // Route line layer
      map.addLayer({
        id: lineLayerId,
        type: 'line',
        source: sourceId,
        layout: {
          'line-join': 'round',
          'line-cap': 'round'
        },
        paint: {
          'line-color': COLORS.focus,
          'line-width': 4,
          'line-opacity': 0.8
        }
      }, 'highlight-ring-layer');

      // Directional arrows layer
      map.addLayer({
        id: arrowLayerId,
        type: 'symbol',
        source: sourceId,
        layout: {
          'symbol-placement': 'line',
          'symbol-spacing': 80,
          'text-field': '\u25B6',
          'text-size': 12,
          'text-rotation-alignment': 'map',
          'text-keep-upright': false,
          'text-allow-overlap': true,
          'icon-allow-overlap': true
        },
        paint: {
          'text-color': COLORS.focusArrow,
          'text-halo-color': COLORS.haloLight,
          'text-halo-width': 1.5
        }
      }, 'highlight-ring-layer');

      // Apply current theme to newly added tour route layers
      UA.Map.applyMapTheme(localStorage.getItem('urbanart_theme') === 'dark');
    }
  }

  function _generateStopIcon(name, fillColor, strokeColor) {
    if (!map) return;
    var imgSize = 60;
    var canvas = document.createElement('canvas');
    canvas.width = imgSize;
    canvas.height = imgSize;
    var ctx = canvas.getContext('2d');
    var half = imgSize / 2;
    ctx.beginPath();
    ctx.arc(half, half, half - 2, 0, Math.PI * 2);
    ctx.fillStyle = strokeColor;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(half, half, half - 6, 0, Math.PI * 2);
    ctx.fillStyle = fillColor;
    ctx.fill();
    var imgData = ctx.getImageData(0, 0, imgSize, imgSize);
    if (map.hasImage(name)) {
      map.removeImage(name);
    }
    map.addImage(name, imgData, { pixelRatio: 2 });
  }

  function _updateTourStopIcon(fillColor, strokeColor) {
    _generateStopIcon('tour-stop-icon', fillColor, strokeColor);
  }

  function setTourStops(stopsGeoJSON) {
    if (!map) return;
    var sourceId = 'tour-stops';
    var circleLayerId = 'tour-stops-circle';

    // Build artworkId → featureId lookup for highlightTourStop
    _tourStopIdMap = {};
    if (stopsGeoJSON && stopsGeoJSON.features) {
      stopsGeoJSON.features.forEach(function (f) {
        if (f.properties && f.properties.artworkId != null) {
          _tourStopIdMap[f.properties.artworkId] = f.id;
        }
      });
    }

    if (map.getSource(sourceId)) {
      map.getSource(sourceId).setData(stopsGeoJSON);
    } else {
      map.addSource(sourceId, { type: 'geojson', data: stopsGeoJSON });

      // Generate circle icon so circle + label live in one symbol layer.
      // This ensures overlapping stops stack correctly (no bleed-through of labels).
      _updateTourStopIcon(COLORS.focus, COLORS.haloLight);

      // Generate selected-state icon (inverted: white in dark, black in light)
      var isDarkNow = document.body.classList.contains('dark-mode');
      _generateStopIcon('tour-stop-icon-selected',
        isDarkNow ? COLORS.white : COLORS.black,
        isDarkNow ? COLORS.haloDark : COLORS.haloLight);

      // Base layer — all tour stops
      map.addLayer({
        id: circleLayerId,
        type: 'symbol',
        source: sourceId,
        layout: {
          'icon-image': 'tour-stop-icon',
          'icon-size': 1,
          'icon-allow-overlap': true,
          'text-field': ['to-string', ['get', 'stopNumber']],
          'text-font': ['DIN Pro Bold', 'Arial Unicode MS Bold'],
          'text-size': 13,
          'text-allow-overlap': true,
          'symbol-sort-key': ['get', 'stopNumber']
        },
        paint: {
          'text-color': COLORS.white,
          'icon-opacity': ['case', ['boolean', ['feature-state', 'selected'], false], 0, 1],
          'text-opacity': ['case', ['boolean', ['feature-state', 'selected'], false], 0, 1]
        }
      });

      // Selected layer — renders on top with inverted icon
      map.addLayer({
        id: 'tour-stops-selected',
        type: 'symbol',
        source: sourceId,
        layout: {
          'icon-image': 'tour-stop-icon-selected',
          'icon-size': 1,
          'icon-allow-overlap': true,
          'text-field': ['to-string', ['get', 'stopNumber']],
          'text-font': ['DIN Pro Bold', 'Arial Unicode MS Bold'],
          'text-size': 13,
          'text-allow-overlap': true,
          'symbol-sort-key': ['get', 'stopNumber']
        },
        paint: {
          'text-color': isDarkNow ? COLORS.black : COLORS.white,
          'icon-halo-color': COLORS.focus,
          'icon-halo-width': 4,
          'icon-opacity': ['case', ['boolean', ['feature-state', 'selected'], false], 1, 0],
          'text-opacity': ['case', ['boolean', ['feature-state', 'selected'], false], 1, 0]
        }
      });

      // Apply current theme to newly added tour stop layers
      UA.Map.applyMapTheme(isDarkNow);
    }
  }

  var _highlightedTourStopId = null;
  var _tourStopIdMap = {}; // { artworkId: featureId }

  function highlightTourStop(artworkId) {
    if (!map || !map.getSource('tour-stops')) return;
    // Clear previous highlight
    if (_highlightedTourStopId !== null) {
      map.setFeatureState({ source: 'tour-stops', id: _highlightedTourStopId }, { selected: false });
    }
    _highlightedTourStopId = null;
    if (artworkId && _tourStopIdMap[artworkId] !== undefined) {
      _highlightedTourStopId = _tourStopIdMap[artworkId];
      map.setFeatureState({ source: 'tour-stops', id: _highlightedTourStopId }, { selected: true });
    }
  }

  function setTourEndpointMarkers(startCoord, endCoord) {
    clearTourEndpointMarkers();
    if (!map) return;

    if (startCoord) {
      tourEndpointMarkers.push(
        new mapboxgl.Marker({ element: _makeEndpointEl('S', 'start'), anchor: 'bottom-left' })
          .setLngLat([startCoord.lng, startCoord.lat])
          .addTo(map)
      );
    }

    if (endCoord) {
      tourEndpointMarkers.push(
        new mapboxgl.Marker({ element: _makeEndpointEl('E', 'end'), anchor: 'bottom-left' })
          .setLngLat([endCoord.lng, endCoord.lat])
          .addTo(map)
      );
    }
  }

  function clearTourEndpointMarkers() {
    tourEndpointMarkers.forEach(function (m) { m.remove(); });
    tourEndpointMarkers = [];
  }

  function _makeEndpointEl(label, type) {
    var el = document.createElement('div');
    el.className = 'tour-endpoint-marker tour-endpoint-marker--' + type;
    var span = document.createElement('span');
    span.className = 'tour-endpoint-marker__label';
    span.textContent = label;
    el.appendChild(span);
    return el;
  }

  function _setLiveMarker(markerRef, coord, label, type) {
    if (markerRef.m) { markerRef.m.remove(); markerRef.m = null; }
    if (!coord || !map) return;
    markerRef.m = new mapboxgl.Marker({ element: _makeEndpointEl(label, type), anchor: 'bottom-left' })
      .setLngLat([coord.lng, coord.lat])
      .addTo(map);
  }

  var _startRef = { m: null };
  var _endRef = { m: null };

  function setStartMarker(coord) { _setLiveMarker(_startRef, coord, 'S', 'start'); }
  function setEndMarker(coord) { _setLiveMarker(_endRef, coord, 'E', 'end'); }

  var tourLayerIds = ['tour-route-line', 'tour-route-arrows', 'tour-stops-circle', 'tour-stops-selected'];

  function setTourLayersVisible(visible) {
    if (!map) return;
    var visibility = visible ? 'visible' : 'none';
    tourLayerIds.forEach(function (id) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
    });
    tourEndpointMarkers.forEach(function (m) {
      m.getElement().style.display = visible ? '' : 'none';
    });
    dimMarkers(visible);
  }

  /**
   * Dim non-tour artwork markers so the tour route stands out.
   */
  // Data-driven expression: dimmed features → 0, others → 1
  var ICON_OPACITY_EXPR = ['case', ['boolean', ['feature-state', 'dimmed'], false], 0, 1];

  function dimMarkers(dim) {
    if (!map) return;

    var opacity = dim ? 0.1 : 1;
    // When not dimming for tours, restore the data-driven expression
    // so that filter-based dimming still works via feature-state
    var iconOpacity = dim ? opacity : ICON_OPACITY_EXPR;

    // Helper to safely set paint properties if layer exists
    var safePaint = function(id, prop, val) {
      if (map.getLayer(id)) map.setPaintProperty(id, prop, val);
    };

    // 1. Handle Clustered Layers (pano-*)
    // Note: pano-markers-circle is a SYMBOL layer, so use icon-opacity
    safePaint('pano-markers-circle', 'icon-opacity', iconOpacity);

    // Highlight layers (separate source, always on top)
    safePaint('highlight-ring-layer', 'icon-opacity', opacity);
    safePaint('highlight-icon-layer', 'icon-opacity', opacity);

    if (map.getLayer('pano-markers-count')) {
      safePaint('pano-markers-count', 'text-opacity', opacity);
      var isDark = document.body.classList.contains('dark-mode');
      var haloColor = dim
        ? (isDark ? 'rgba(0,0,0,0.1)' : 'rgba(255,255,255,0.1)')
        : (isDark ? COLORS.black : COLORS.white);
      safePaint('pano-markers-count', 'text-halo-color', haloColor);
    }

    // Clusters are CIRCLE layers
    safePaint('pano-clusters-circle', 'circle-opacity', opacity);
    safePaint('pano-clusters-circle', 'circle-stroke-opacity', opacity);
    safePaint('pano-clusters-count', 'text-opacity', opacity);

    // 2. Handle Flat/Search Layers (flat-*)
    // These are also SYMBOL layers
    safePaint('flat-markers-circle', 'icon-opacity', iconOpacity);
    safePaint('flat-markers-count', 'text-opacity', opacity);
  }

  /**
   * Enter picking mode — next click on map calls callback with {lng, lat}.
   */
  function startPicking(callback) {
    pickingCallback = callback;
    map.getContainer().classList.add('map--picking');
  }

  function cancelPicking() {
    pickingCallback = null;
    if (map) map.getContainer().classList.remove('map--picking');
  }

  function clearTourLayers() {
    if (!map) return;
    var layers = ['tour-stops-selected', 'tour-stops-circle', 'tour-route-arrows', 'tour-route-line'];
    var sources = ['tour-stops', 'tour-route'];

    layers.forEach(function (id) {
      if (map.getLayer(id)) map.removeLayer(id);
    });
    sources.forEach(function (id) {
      if (map.getSource(id)) map.removeSource(id);
    });

    clearTourEndpointMarkers();
    setStartMarker(null);
    setEndMarker(null);
    dimMarkers(false);
  }

  var _clusteringEnabled = false;

  function setClusteringEnabled(enabled) {
    if (_clusteringEnabled === enabled) return;
    _clusteringEnabled = enabled;
    _setFlatMode(!enabled);
  }

  function fitToCoordinates(coordsArray) {
    if (!map || !coordsArray || coordsArray.length === 0) return;
    var bounds = new mapboxgl.LngLatBounds();
    coordsArray.forEach(function (coord) {
      bounds.extend(coord);
    });
    map.fitBounds(bounds, { padding: 80, maxZoom: 16 });
  }

  UA.Map = {
    init: init,
    addArtworks: addArtworks,
    setActiveMarker: setActiveMarker,
    highlightTourStop: highlightTourStop,
    updateVisibleMarkers: updateVisibleMarkers,
    flyTo: flyTo,
    fitMapToMarkers: fitMapToMarkers,
    getBounds: getBounds,
    getCenter: getCenter,
    setTourRoute: setTourRoute,
    setTourStops: setTourStops,
    setTourEndpointMarkers: setTourEndpointMarkers,
    setStartMarker: setStartMarker,
    setEndMarker: setEndMarker,
    clearTourLayers: clearTourLayers,
    setTourLayersVisible: setTourLayersVisible,
    dimMarkers: dimMarkers,
    startPicking: startPicking,
    cancelPicking: cancelPicking,
    fitToCoordinates: fitToCoordinates,
    setClusteringEnabled: setClusteringEnabled,
    hoverMarker: hoverMarker,
    unhoverMarker: unhoverMarker,
    pinPopup: pinPopup,
    clearSpotlight: clearSpotlight,
    getView: function () {
      if (!map) return null;
      var c = map.getCenter();
      return { center: [c.lng, c.lat], zoom: map.getZoom() };
    },
    restoreView: function (savedView) {
      if (!map || !savedView) return;
      map.flyTo({ center: savedView.center, zoom: savedView.zoom, duration: 800, padding: { top: 0, bottom: 0, left: 0, right: 0 } });
    },
    zoomToInitialView: function () {
      var view = _initialView || { center: [-122.335, 47.608], zoom: 12 };
      map.flyTo({ center: view.center, zoom: view.zoom, duration: 800, padding: { top: 0, bottom: 0, left: 0, right: 0 } });
    },
    setSuppressAnnouncements: function (val) { suppressAnnouncements = val; },

    setStyle: function (styleUrl, isDark) {
      if (!map) return;
      map.setStyle(styleUrl);
      map.once('style.load', function () {
        hideClutterLayers(_poisVisible);

        // Reset _flatMode so addMarkers' end-of-init check can re-apply it
        var wasFlatMode = _flatMode;
        _flatMode = false;

        if (_allArtworks.length > 0) addMarkers(_allArtworks);

        // Re-apply flat mode if it was active before the style swap
        if (wasFlatMode && !_flatMode) {
          _setFlatMode(true);
        }

        UA.Map.applyMapTheme(isDark);
        addNavControl();
      });
    },

    applyMapTheme: function (isDark) {
      if (!map) return;

      // Re-read CSS custom properties so category/focus/start/end colors
      // reflect the current theme (light vs dark body class).
      syncColorsFromCSS();

      // Light: dark clusters, white outline, white text; black active ring; white marker outline
      // Dark:  light clusters, black outline, black text; white active ring; black marker outline
      var markerStroke  = isDark ? COLORS.black : COLORS.white;
      var clusterStroke = isDark ? COLORS.black : COLORS.white;
      var clusterText   = isDark ? COLORS.black : COLORS.white;
      var clusterRamp   = isDark ? COLORS.clusterDark : COLORS.clusterLight;
      var clusterColor  = ['step', ['get', 'sum_count'],
        clusterRamp[0], 10, clusterRamp[1], 40, clusterRamp[2], 400, clusterRamp[3], 1000, clusterRamp[4]
      ];

      // Cluster properties
      if (map.getLayer('pano-clusters-circle')) {
        map.setPaintProperty('pano-clusters-circle', 'circle-color', clusterColor);
        map.setPaintProperty('pano-clusters-circle', 'circle-stroke-color', clusterStroke);
      }
      if (map.getLayer('pano-clusters-count')) {
        map.setPaintProperty('pano-clusters-count', 'text-color', clusterText);
      }

      // Marker Outlines (Halos)
      ['pano-markers-circle', 'flat-markers-circle'].forEach(function(id) {
        if (map.getLayer(id)) {
          map.setPaintProperty(id, 'icon-halo-color', markerStroke);
        }
      });

      // Tour route & stop accent colors
      var tourAccent  = COLORS.focus;
      var arrowAccent = COLORS.focusArrow;
      var haloColor   = isDark ? COLORS.haloDark       : COLORS.haloLight;
      if (map.getLayer('tour-route-line')) {
        map.setPaintProperty('tour-route-line', 'line-color', tourAccent);
      }
      if (map.getLayer('tour-route-arrows')) {
        map.setPaintProperty('tour-route-arrows', 'text-color', arrowAccent);
        map.setPaintProperty('tour-route-arrows', 'text-halo-color', haloColor);
      }
      if (map.getLayer('tour-stops-circle')) {
        _updateTourStopIcon(tourAccent, haloColor);
        map.setPaintProperty('tour-stops-circle', 'text-color', isDark ? COLORS.black : COLORS.white);
      }
      if (map.getLayer('tour-stops-selected')) {
        var selectedFill = isDark ? COLORS.white : COLORS.black;
        var selectedStroke = isDark ? COLORS.haloDark : COLORS.haloLight;
        _generateStopIcon('tour-stop-icon-selected', selectedFill, selectedStroke);
        map.setPaintProperty('tour-stops-selected', 'text-color', isDark ? COLORS.black : COLORS.white);
        map.setPaintProperty('tour-stops-selected', 'icon-halo-color', tourAccent);
      }

      // Regenerate shaped category icons for new theme
      generateCategoryIcons(isDark);
    },

    showHoverPopup: function (artworkId) {
      var artwork = _allArtworks.find(function(a) { return a.id === artworkId; });
      if (!artwork || !map) return;
      var d = artworkPopupData(artwork);
      if (hoverPopup) hoverPopup.remove();
      showPopupAt(d.coords, d.imgSrc, d.title, d.desc);
    },

    hideHoverPopup: function () {
      if (hoverPopup) {
        hoverPopup.remove();
        hoverPopup = null;
      }
    },

    togglePOIs: function (show) {
      if (!map) return;
      _poisVisible = show;
      var visibility = show ? 'visible' : 'none';
      _clutterLayerIds.forEach(function (id) {
        if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
      });
    }
  };

})(window.UrbanArt);
