/**
 * Tour Planner module - generates optimized walking art tours.
 * Uses Mapbox Optimization API (traveling salesman) for waypoint ordering
 * and client-side keyword matching for theme relevance scoring.
 * Depends on: logger.js, accessibility.js, map.js
 */
window.UrbanArt = window.UrbanArt || {};

(function (UA) {
  'use strict';

  // ---------- Constants ----------
  var DEFAULT_WALK_SPEED = 80;   // meters per minute (~3 mph, ~20 min/mile)
  function walkSpeed() {
    return (UA.App && UA.App.getWalkSpeed && UA.App.getWalkSpeed()) || DEFAULT_WALK_SPEED;
  }
  var MAX_WAYPOINTS = 10;           // Optimization API allows 12 coords total; reserve 2 for origin+destination
  var AVG_STOP_TIME_MIN = 2;        // estimated viewing time per artwork
  var ROAD_DETOUR_FACTOR = 1.3;     // straight-line to walking distance multiplier
  var GEOCODE_DEBOUNCE_MS = 300;
  var GEOCODE_MIN_CHARS = 1;
  var GEOCODE_LIMIT = 5;

  // ---------- State ----------
  var tourState = {
    active: false,
    loading: false,
    stops: [],
    routeGeometry: null,
    totalDuration: 0,
    totalDistance: 0,
    legDurations: [],
    legDistances: [],
    origin: null,
    destination: null,
    isRoundTrip: true,
    startLabel: '',
    endLabel: ''
  };

  var startLocation = null;  // { lng, lat } or null (= map center)
  var endLocation = null;    // { lng, lat } or null (= round trip back to start)
  var currentPicking = null; // 'start' | 'end' | null

  // Geocoding autocomplete state
  var geocodeTimers = { start: null, end: null };
  var activeDropdown = null;   // 'start' | 'end' | null
  var highlightedIdx = { start: -1, end: -1 };
  var currentResults = { start: [], end: [] };
  var sessionToken = generateSessionToken();

  var selectedNeighborhood = null;  // { name, center: {lat,lng} } or null
  var neighborhoods = {};           // populated via onNeighborhoodsReady

  // Mini-map state (the map view is currently commented out in index.html)
  var miniMap = null;
  var miniMapMarkers = {};
  var miniMapInited = false;
  var activeNeighborhoodView = 'list';

  var elements = {};

  // ---------- Initialization ----------
  function init() {
    cacheElements();
    bindEvents();
  }

  function cacheElements() {
    elements.tourForm = document.getElementById('tour-form');
    elements.durationInput = document.getElementById('tour-duration');
    elements.distanceInput = document.getElementById('tour-distance');
    elements.stopsInput = document.getElementById('tour-stops');
    elements.themeInput = document.getElementById('tour-theme');
    elements.generateBtn = document.getElementById('tour-generate-btn');
    elements.tourResults = document.getElementById('tour-results');
    elements.tourSidebarContent = document.querySelector('#panel-tour > .sidebar-content');
    elements.tourItinerary = document.getElementById('tour-itinerary');
    elements.tourSummary = document.getElementById('tour-summary');
    elements.tourSaveBtn = document.getElementById('tour-save-btn');
    elements.tourClearBtn = document.getElementById('tour-clear-btn');
    elements.tourError = document.getElementById('tour-error');
    elements.tourCategoryCheckboxes = document.querySelectorAll(
      '#tour-dialog input[name="tour-category"]'
    );
    elements.startInput = document.getElementById('tour-start-input');
    elements.startResults = document.getElementById('tour-start-results');
    elements.startPickBtn = document.getElementById('tour-start-pick');
    elements.startClearBtn = document.getElementById('tour-start-clear');
    elements.endInput = document.getElementById('tour-end-input');
    elements.endResults = document.getElementById('tour-end-results');
    elements.endPickBtn = document.getElementById('tour-end-pick');
    elements.endClearBtn = document.getElementById('tour-end-clear');
    elements.neighborhoodExplorer = document.getElementById('neighborhood-explorer');
    elements.neighborhoodSelect = document.getElementById('tour-neighborhood-select');
    elements.viewListBtn = document.getElementById('neighborhood-view-list-btn');
    elements.viewMapBtn  = document.getElementById('neighborhood-view-map-btn');
    elements.neighborhoodListView = document.getElementById('neighborhood-list-view');
    elements.neighborhoodMapView  = document.getElementById('neighborhood-map-view');
    elements.miniMapContainer     = document.getElementById('neighborhood-mini-map');
    elements.tourSections = elements.tourForm.querySelectorAll('.tour-section');
    elements.tourPanelTitle = document.getElementById('tour-panel-title');
    elements.tourNewBtn = document.getElementById('tour-new-btn');
    elements.tourResultsActions = document.getElementById('tour-results-actions');
    elements.tourBookmarkBtn = document.getElementById('tour-bookmark-btn');
  }

  function bindEvents() {
    elements.tourForm.addEventListener('submit', function (e) {
      e.preventDefault();
      generateTour();
    });

    elements.tourClearBtn.addEventListener('click', clearTour);
    elements.tourNewBtn.addEventListener('click', clearTour);

    // Section headings toggle collapse
    for (var s = 0; s < elements.tourSections.length; s++) {
      (function (section) {
        var btn = section.querySelector('.tour-section__heading-btn');
        if (btn) {
          btn.addEventListener('click', function () {
            toggleSection(section, btn);
          });
        }
      })(elements.tourSections[s]);
    }

    // Neighborhood view toggle (List / Map) — buttons currently commented out in index.html
    if (elements.viewListBtn) {
      elements.viewListBtn.addEventListener('click', function () { setNeighborhoodView('list'); });
    }
    if (elements.viewMapBtn) {
      elements.viewMapBtn.addEventListener('click', function () { setNeighborhoodView('map'); });
    }

    // Resize mini-map when the neighborhood section is expanded after being collapsed
    var nbHeadingBtn = elements.neighborhoodExplorer &&
      elements.neighborhoodExplorer.querySelector('.tour-section__heading-btn');
    if (nbHeadingBtn) {
      nbHeadingBtn.addEventListener('click', function () {
        if (!elements.neighborhoodExplorer.classList.contains('is-collapsed') &&
            activeNeighborhoodView === 'map' && miniMapInited) {
          setTimeout(function () { miniMap.resize(); }, 0);
        }
      });
    }

    // Duration and distance are mutually exclusive; stops is independent
    elements.durationInput.addEventListener('input', function () {
      if (elements.durationInput.value) {
        elements.distanceInput.value = '';
      }
    });
    elements.distanceInput.addEventListener('input', function () {
      if (elements.distanceInput.value) {
        elements.durationInput.value = '';
      }
    });

    function saveTourFromBookmark() {
      if (!tourState.active) return;
      var tourData = {
        name: elements.endInput.value
          ? (elements.startInput.value || 'Start') + ' to ' + elements.endInput.value
          : (elements.startInput.value || 'Start') + ' loop',
        stops: tourState.stops.length,
        duration: tourState.totalDuration,
        distance: formatDistance(tourState.totalDistance),
        totalDistance: tourState.totalDistance,
        stopNames: tourState.stops.map(function (s) { return s.name; }),
        artworkIds: tourState.stops.map(function (s) { return s.id; }),
        routeGeometry: tourState.routeGeometry,
        legDurations: tourState.legDurations,
        legDistances: tourState.legDistances,
        origin: tourState.origin,
        destination: tourState.destination,
        isRoundTrip: tourState.isRoundTrip,
        startLabel: tourState.startLabel,
        endLabel: tourState.endLabel,
        savedAt: new Date().toISOString()
      };
      UA.App.saveTour(tourData);
      markTourSaved();
      UA.Accessibility.announce('Tour saved to your profile.');
      UA.Logger.log('tour_save', { stopCount: tourState.stops.length });
    }

    elements.tourBookmarkBtn.addEventListener('click', saveTourFromBookmark);

    // The Save Tour button under the results does the same as the bookmark icon
    elements.tourSaveBtn.addEventListener('click', function () {
      saveTourFromBookmark();
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && currentPicking) {
        cancelPicking();
      }
    });

    // Sync distance unit label when setting changes
    document.addEventListener('distanceUnitChanged', function (e) {
      updateDistanceUnitLabels(e.detail.unit);
      updateDistancePlaceholder();
    });
    updateDistanceUnitLabels(UA.App && UA.App.getDistanceUnit ? UA.App.getDistanceUnit() : 'miles');

    // Geocoding autocomplete for start and end inputs
    bindLocationInput('start');
    bindLocationInput('end');

    // Pick / clear buttons for start and end
    ['start', 'end'].forEach(function (which) {
      var pickBtn = which === 'start' ? elements.startPickBtn : elements.endPickBtn;
      var clearBtn = getClearBtn(which);
      pickBtn.addEventListener('click', function () {
        if (currentPicking === which) cancelPicking();
        else startPickingLocation(which);
      });
      clearBtn.addEventListener('click', function () {
        clearLocationField(which);
      });
    });

    // Close suggestions when clicking outside
    document.addEventListener('click', function (e) {
      if (activeDropdown) {
        var wrapper = (activeDropdown === 'start' ? elements.startInput : elements.endInput)
          .closest('.tour-form__search-wrapper');
        if (!wrapper.contains(e.target)) {
          closeSuggestions(activeDropdown);
        }
      }
    });
  }

  // ---------- Geocoding Autocomplete ----------
  function getInputEl(which) {
    return which === 'start' ? elements.startInput : elements.endInput;
  }

  function getResultsEl(which) {
    return which === 'start' ? elements.startResults : elements.endResults;
  }

  function getClearBtn(which) {
    return which === 'start' ? elements.startClearBtn : elements.endClearBtn;
  }

  function setLocationVar(which, coord) {
    if (which === 'start') startLocation = coord;
    else endLocation = coord;
  }

  function getLocationVar(which) {
    return which === 'start' ? startLocation : endLocation;
  }

  function bindLocationInput(which) {
    var input = getInputEl(which);
    var resultsEl = getResultsEl(which);

    input.addEventListener('input', function () {
      var val = input.value.trim();
      clearTimeout(geocodeTimers[which]);

      if (val.length < GEOCODE_MIN_CHARS) {
        closeSuggestions(which);
        setLocationVar(which, null);
        input.classList.remove('is-set');
        if (val.length === 0) UA.setVisible(getClearBtn(which), false);
        return;
      }

      // User is editing — unconfirm the selection
      setLocationVar(which, null);
      input.classList.remove('is-set');

      geocodeTimers[which] = setTimeout(function () {
        input.setAttribute('aria-busy', 'true');
        searchSuggest(val).then(function (results) {
          currentResults[which] = results;
          renderSuggestions(results, which);
        }).catch(function () {
          closeSuggestions(which);
        }).then(function () {
          input.removeAttribute('aria-busy');
        });
      }, GEOCODE_DEBOUNCE_MS);
    });

    input.addEventListener('keydown', function (e) {
      var results = currentResults[which];
      if (!results.length || activeDropdown !== which) {
        // Let Enter submit the form normally if no dropdown is open
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        highlightedIdx[which] = Math.min(highlightedIdx[which] + 1, results.length - 1);
        updateHighlight(which);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        highlightedIdx[which] = Math.max(highlightedIdx[which] - 1, 0);
        updateHighlight(which);
      } else if (e.key === 'Enter' && highlightedIdx[which] >= 0) {
        e.preventDefault();
        selectSuggestion(results[highlightedIdx[which]], which);
      } else if (e.key === 'Escape') {
        closeSuggestions(which);
      } else if (e.key === 'Tab') {
        closeSuggestions(which);
      }
    });

    input.addEventListener('focus', function () {
      // Reopen if there are cached results and no confirmed location
      var loc = getLocationVar(which);
      if (!loc && currentResults[which].length > 0 && input.value.trim().length >= GEOCODE_MIN_CHARS) {
        renderSuggestions(currentResults[which], which);
      }
    });
  }

  function generateSessionToken() {
    // Simple UUID-like token for Mapbox Search Box session billing
    return 'xxxx-xxxx-xxxx'.replace(/x/g, function () {
      return Math.floor(Math.random() * 16).toString(16);
    });
  }

  function searchSuggest(query) {
    var center = UA.Map.getCenter();
    var proximity = center ? center.lng + ',' + center.lat : '';
    var url = 'https://api.mapbox.com/search/searchbox/v1/suggest' +
      '?q=' + encodeURIComponent(query) +
      '&access_token=' + encodeURIComponent(window.MAPBOX_TOKEN) +
      '&limit=' + GEOCODE_LIMIT +
      '&language=en' +
      '&session_token=' + sessionToken +
      (proximity ? '&proximity=' + proximity : '') +
      '&types=poi,address,place,locality,neighborhood,street';

    return fetch(url)
      .then(function (resp) {
        if (!resp.ok) throw new Error('Search failed');
        return resp.json();
      })
      .then(function (data) {
        return (data.suggestions || []).map(function (s) {
          return {
            mapboxId: s.mapbox_id,
            name: s.name || s.full_address || '',
            context: s.place_formatted || ''
          };
        });
      });
  }

  function searchRetrieve(mapboxId) {
    var url = 'https://api.mapbox.com/search/searchbox/v1/retrieve/' +
      encodeURIComponent(mapboxId) +
      '?access_token=' + encodeURIComponent(window.MAPBOX_TOKEN) +
      '&session_token=' + sessionToken;

    return fetch(url)
      .then(function (resp) {
        if (!resp.ok) throw new Error('Retrieve failed');
        return resp.json();
      })
      .then(function (data) {
        if (!data.features || data.features.length === 0) {
          throw new Error('No feature returned');
        }
        var f = data.features[0];
        return {
          lng: f.geometry.coordinates[0],
          lat: f.geometry.coordinates[1]
        };
      });
  }

  function renderSuggestions(results, which) {
    var resultsEl = getResultsEl(which);
    var input = getInputEl(which);
    resultsEl.innerHTML = '';
    highlightedIdx[which] = -1;
    input.setAttribute('aria-activedescendant', '');

    if (results.length === 0) {
      closeSuggestions(which);
      return;
    }

    var fragment = document.createDocumentFragment();
    for (var i = 0; i < results.length; i++) {
      var li = document.createElement('li');
      li.id = 'tour-' + which + '-option-' + i;
      li.className = 'tour-form__suggestion';
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', 'false');
      li.dataset.index = i;

      var nameSpan = document.createElement('span');
      nameSpan.className = 'tour-form__suggestion-name';
      nameSpan.textContent = results[i].name;

      li.appendChild(nameSpan);

      // Show context (city, region, country) below the name
      if (results[i].context) {
        var ctxSpan = document.createElement('span');
        ctxSpan.className = 'tour-form__suggestion-context';
        ctxSpan.textContent = results[i].context;
        li.appendChild(ctxSpan);
      }

      (function (idx) {
        li.addEventListener('mousedown', function (e) {
          // mousedown instead of click to fire before blur
          e.preventDefault();
          selectSuggestion(results[idx], which);
        });
      })(i);

      fragment.appendChild(li);
    }

    resultsEl.appendChild(fragment);
    UA.setVisible(resultsEl, true);
    input.setAttribute('aria-expanded', 'true');
    activeDropdown = which;
  }

  function updateHighlight(which) {
    var resultsEl = getResultsEl(which);
    var input = getInputEl(which);
    var items = resultsEl.querySelectorAll('.tour-form__suggestion');
    for (var i = 0; i < items.length; i++) {
      items[i].setAttribute('aria-selected', i === highlightedIdx[which] ? 'true' : 'false');
    }
    // Point aria-activedescendant at the highlighted option
    if (highlightedIdx[which] >= 0 && items[highlightedIdx[which]]) {
      var item = items[highlightedIdx[which]];
      input.setAttribute('aria-activedescendant', item.id);
      item.scrollIntoView({ block: 'nearest' });
      var nameEl = item.querySelector('.tour-form__suggestion-name');
      if (nameEl) {
        UA.Accessibility.announce(nameEl.textContent + ', ' + (highlightedIdx[which] + 1) + ' of ' + items.length);
      }
    } else {
      input.setAttribute('aria-activedescendant', '');
    }
  }

  function selectSuggestion(result, which) {
    var input = getInputEl(which);

    // Drop any suggestion lookup still pending, or it would reopen the list
    clearTimeout(geocodeTimers[which]);

    // Show the name immediately while we fetch coordinates
    input.value = result.name;
    input.classList.add('is-set');
    UA.setVisible(getClearBtn(which), true);
    closeSuggestions(which);

    // Retrieve coordinates from Mapbox
    searchRetrieve(result.mapboxId)
      .then(function (coord) {
        setLocationVar(which, coord);
        // Rotate session token after a complete suggest+retrieve cycle
        sessionToken = generateSessionToken();
        updateDistancePlaceholder();
        UA.Map[which === 'start' ? 'setStartMarker' : 'setEndMarker'](coord);

        UA.Accessibility.announce(
          (which === 'start' ? 'Start' : 'End') + ' location set to ' + result.name
        );
      })
      .catch(function () {
        // Retrieve failed — reset the field
        input.value = '';
        input.classList.remove('is-set');
        UA.setVisible(getClearBtn(which), false);
        setLocationVar(which, null);
        UA.Accessibility.announceAlert('Could not find that location. Please try again.');
      });
  }

  function closeSuggestions(which) {
    var resultsEl = getResultsEl(which);
    var input = getInputEl(which);
    UA.setVisible(resultsEl, false);
    resultsEl.innerHTML = '';
    highlightedIdx[which] = -1;
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-activedescendant', '');
    if (activeDropdown === which) activeDropdown = null;
  }

  function clearLocationField(which) {
    setLocationVar(which, null);
    var input = getInputEl(which);
    input.value = '';
    input.classList.remove('is-set');
    UA.setVisible(getClearBtn(which), false);
    closeSuggestions(which);
    currentResults[which] = [];
    updateDistancePlaceholder();
    UA.Map[which === 'start' ? 'setStartMarker' : 'setEndMarker'](null);
  }

  function updateDistanceUnitLabels(unit) {
    var unitSpan = document.querySelector('.tour-form__unit');
    if (unitSpan) unitSpan.textContent = unit;
    var srLabel = document.getElementById('distance-duration-hint');
    if (srLabel) {
      srLabel.textContent = unit === 'kilometers'
        ? 'Fill in one of the two fields. Duration is in minutes (5 to 180). Distance is in kilometers (0.1 to 16).'
        : 'Fill in one of the two fields. Duration is in minutes (5 to 180). Distance is in miles (0.1 to 10).';
    }
    var distLabel = document.querySelector('label[for="tour-distance"]');
    if (distLabel) {
      distLabel.textContent = unit === 'kilometers' ? 'Distance (km, 0.1 to 16)' : 'Distance (miles, 0.1 to 10)';
    }
    var walkLabel = document.querySelector('label[for="walk-speed-input"]');
    if (walkLabel) {
      walkLabel.textContent = unit === 'kilometers' ? 'Walking speed (minutes / km)' : 'Walking speed (minutes / mi)';
    }
    var walkInput = document.getElementById('walk-speed-input');
    if (walkInput && !walkInput.value) {
      walkInput.placeholder = unit === 'kilometers' ? 'Default (12.5)' : 'Default (20)';
    }
  }

  function updateDistancePlaceholder() {
    if (!elements.distanceInput) return;
    var distUnit = UA.App && UA.App.getDistanceUnit ? UA.App.getDistanceUnit() : 'miles';
    if (startLocation && endLocation) {
      var distM = haversineDistance(
        startLocation.lat, startLocation.lng,
        endLocation.lat, endLocation.lng
      ) * ROAD_DETOUR_FACTOR;
      var distFormatted = distUnit === 'kilometers'
        ? (distM / 1000).toFixed(1) + ' km'
        : (distM / 1609.34).toFixed(1) + ' mi';
      elements.distanceInput.placeholder = 'at least ' + distFormatted;
    } else {
      elements.distanceInput.placeholder = distUnit === 'kilometers' ? 'e.g., 2.5' : 'e.g., 1.5';
    }

  }

  // ---------- Location Picking ----------
  function startPickingLocation(which) {
    cancelPicking();
    currentPicking = which;
    var btn = which === 'start' ? elements.startPickBtn : elements.endPickBtn;
    btn.classList.add('is-picking');
    UA.Accessibility.announce('Click on the map to set your ' + which + ' location.');

    UA.Map.startPicking(function (coord) {
      setLocationVar(which, coord);
      var input = getInputEl(which);
      input.value = coord.lat.toFixed(4) + ', ' + coord.lng.toFixed(4);
      input.classList.add('is-set');
      UA.setVisible(getClearBtn(which), true);
      closeSuggestions(which);
      resetPickingUI();
      updateDistancePlaceholder();
      UA.Map[which === 'start' ? 'setStartMarker' : 'setEndMarker'](coord);
      UA.Accessibility.announce(
        (which === 'start' ? 'Start' : 'End') + ' location set.'
      );
    });
  }

  function cancelPicking() {
    if (!currentPicking) return;
    UA.Map.cancelPicking();
    resetPickingUI();
  }

  function resetPickingUI() {
    elements.startPickBtn.classList.remove('is-picking');
    elements.endPickBtn.classList.remove('is-picking');
    currentPicking = null;
  }

  // ---------- Scoring ----------
  function scoreArtwork(artwork, activeCategories, theme) {
    if (!activeCategories.has(artwork.category)) return -1;

    var score = 0;

    // Confidence: 0-0.3
    score += artwork.confidence * 0.3;

    // Theme match: 0-0.4
    var keywords = theme ? theme.split(/[\s,]+/).filter(Boolean) : [];
    if (keywords.length) {
      var desc = (artwork.description || '').toLowerCase();
      var name = (artwork.name || '').toLowerCase();
      var matchCount = 0;
      for (var k = 0; k < keywords.length; k++) {
        if (desc.indexOf(keywords[k]) !== -1 || name.indexOf(keywords[k]) !== -1) {
          matchCount++;
        }
      }
      score += (matchCount / keywords.length) * 0.4;
    } else {
      score += 0.4;
    }

    // Interestingness (1-5; unrated artworks default to 1 in app.js): 0-0.3
    if (artwork.interestingness) {
      score += (artwork.interestingness / 5) * 0.3;
    }

    return score;
  }

  // ---------- Selection ----------
  /**
   * Estimate total walking distance (meters) for a set of stops using
   * nearest-neighbor ordering: origin → stop1 → … → stopN → destination.
   */
  function estimateTourDistance(origin, stops, destination) {
    if (stops.length === 0) return 0;

    var remaining = stops.slice();
    var current = origin;
    var totalM = 0;

    while (remaining.length > 0) {
      var bestIdx = 0;
      var bestDist = Infinity;
      for (var i = 0; i < remaining.length; i++) {
        var d = haversineDistance(
          current.lat, current.lng,
          remaining[i].coordinates.lat, remaining[i].coordinates.lng
        );
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      totalM += bestDist * ROAD_DETOUR_FACTOR;
      current = remaining[bestIdx].coordinates;
      remaining.splice(bestIdx, 1);
    }

    var dEnd = haversineDistance(current.lat, current.lng, destination.lat, destination.lng);
    totalM += dEnd * ROAD_DETOUR_FACTOR;
    return totalM;
  }

  /** Estimate total tour time (minutes) = walking time + viewing time per stop. */
  function estimateTourTime(origin, stops, destination) {
    var distM = estimateTourDistance(origin, stops, destination);
    return (distM / walkSpeed()) + (stops.length * AVG_STOP_TIME_MIN);
  }

  function selectArtworks(artworks, options) {
    var origin = options.origin || UA.Map.getCenter();
    if (!origin) return [];
    var destination = options.destination || origin;

    var timeBudgetMin = options.duration;
    var distBudgetM = options.distanceBudgetM;  // null when user specified time
    var activeCategories = options.categories;
    var theme = options.theme;
    var stopCap = options.maxStops || MAX_WAYPOINTS;
    var exactStops = !!options.maxStops; // user explicitly requested this many stops

    var useDistanceBudget = !!distBudgetM;
    var baseWalkM = haversineDistance(origin.lat, origin.lng, destination.lat, destination.lng) * ROAD_DETOUR_FACTOR;
    var baseWalkMin = baseWalkM / walkSpeed();

    // Use 80% of the user's budget for greedy selection. The nearest-neighbor
    // estimator over-estimates vs. the Mapbox-optimized route, so this headroom
    // prevents initial over-selection. The post-trim step below enforces the
    // hard cap on the real route.
    var SELECTION_FACTOR = 0.8;
    var effectiveTimeBudget = Math.max(timeBudgetMin * SELECTION_FACTOR, baseWalkMin);
    var effectiveDistBudget = useDistanceBudget ? distBudgetM * SELECTION_FACTOR : null;

    // Score all artworks
    var scored = [];
    for (var i = 0; i < artworks.length; i++) {
      var artwork = artworks[i];
      var s = scoreArtwork(artwork, activeCategories, theme);
      if (s < 0) continue;
      var dist = haversineDistance(
        origin.lat, origin.lng,
        artwork.coordinates.lat, artwork.coordinates.lng
      );
      scored.push({ artwork: artwork, score: s, distFromOrigin: dist });
    }

    // Sort by score descending, distance as tiebreaker (closer is better)
    scored.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return a.distFromOrigin - b.distFromOrigin;
    });

    // Spatial filter: corridor for one-way, radius for round-trip
    var isOneWay = destination && (origin.lat !== destination.lat || origin.lng !== destination.lng);
    var maxRadiusM;   // used for round-trip
    var corridorWidthM; // used for one-way

    if (isOneWay) {
      corridorWidthM = useDistanceBudget
        ? (distBudgetM - baseWalkM) / 2
        : ((timeBudgetMin - baseWalkMin) * walkSpeed()) / 2;
      corridorWidthM = Math.max(corridorWidthM, 400);
    } else {
      maxRadiusM = useDistanceBudget
        ? distBudgetM / 2 / ROAD_DETOUR_FACTOR
        : (timeBudgetMin / 2) * walkSpeed() / ROAD_DETOUR_FACTOR;
    }

    // Filter by spatial constraint + deduplicate by panoramaId
    var seenPano = {};
    var candidates = [];
    for (var j = 0; j < scored.length; j++) {
      var item = scored[j];

      if (isOneWay) {
        // Reject artworks too far from the origin→destination line segment
        var segDist = pointToSegmentDistance(
          item.artwork.coordinates.lat, item.artwork.coordinates.lng,
          origin.lat, origin.lng,
          destination.lat, destination.lng
        );
        if (segDist > corridorWidthM) continue;
      } else {
        // Round-trip: reject artworks too far from origin
        if (item.distFromOrigin > maxRadiusM) continue;
      }

      if (seenPano[item.artwork.panoramaId]) continue;
      seenPano[item.artwork.panoramaId] = true;
      candidates.push(item);
    }

    // Minimum spacing between stops: 80m (~0.05 miles), waived if both stops are
    // high-quality (interestingness >= 4 AND confidence >= 0.95).
    var MIN_SPACING_M = 80;

    function isGreat(artwork) {
      return artwork.interestingness >= 4 && artwork.confidence >= 0.95;
    }

    function tooClose(candidate, existing) {
      for (var s = 0; s < existing.length; s++) {
        var d = haversineDistance(
          candidate.coordinates.lat, candidate.coordinates.lng,
          existing[s].coordinates.lat, existing[s].coordinates.lng
        );
        if (d < MIN_SPACING_M && !(isGreat(candidate) && isGreat(existing[s]))) {
          return true;
        }
      }
      return false;
    }

    // Greedily add stops while staying within budget.
    // With an explicit stop count, skip the budget check here; the post-trim
    // in generateTour still enforces any time/distance limit.
    var selected = [];
    for (var c = 0; c < candidates.length && selected.length < stopCap; c++) {
      if (tooClose(candidates[c].artwork, selected)) continue;
      var trial = selected.concat([candidates[c].artwork]);

      if (!exactStops) {
        if (useDistanceBudget) {
          var estDist = estimateTourDistance(origin, trial, destination);
          if (estDist > effectiveDistBudget) continue;
        } else {
          var estTime = estimateTourTime(origin, trial, destination);
          if (estTime > effectiveTimeBudget) continue;
        }
      }

      selected = trial;
    }

    return selected;
  }

  // ---------- API ----------
  function optimizeRoute(origin, artworks, destination, isRoundTrip) {
    var coords = [origin.lng + ',' + origin.lat];
    for (var i = 0; i < artworks.length; i++) {
      coords.push(artworks[i].coordinates.lng + ',' + artworks[i].coordinates.lat);
    }

    // For one-way trips, append the distinct destination
    if (!isRoundTrip) {
      coords.push(destination.lng + ',' + destination.lat);
    }
    var coordStr = coords.join(';');

    var url = 'https://api.mapbox.com/optimized-trips/v1/mapbox/walking/' +
      coordStr +
      '?access_token=' + encodeURIComponent(window.MAPBOX_TOKEN) +
      '&geometries=geojson' +
      '&overview=full';

    if (isRoundTrip) {
      // Round-trip: start and end at the origin (first coordinate)
      url += '&roundtrip=true&source=first';
    } else {
      // One-way: fixed start and end
      url += '&roundtrip=false&source=first&destination=last';
    }

    return fetch(url)
      .then(function (resp) {
        return resp.json().then(function (data) {
          if (!resp.ok) {
            throw new Error(data.message || data.code || ('Optimization API returned ' + resp.status));
          }
          return data;
        });
      })
      .then(function (data) {
        if (data.code !== 'Ok' || !data.trips || data.trips.length === 0) {
          throw new Error('Optimization API error: ' + (data.code || 'unknown'));
        }

        var trip = data.trips[0];
        var waypoints = data.waypoints;

        // Build ordered artworks array from optimized waypoint indices.
        // For one-way: waypoints[0]=origin, last=destination — skip both.
        // For round-trip: waypoints[0]=origin — skip it only.
        var skipFirst = 1;
        var skipLast = isRoundTrip ? waypoints.length : waypoints.length - 1;
        var wpPairs = [];
        for (var i = skipFirst; i < skipLast; i++) {
          wpPairs.push({
            originalIndex: i - 1,
            optimizedOrder: waypoints[i].waypoint_index
          });
        }
        wpPairs.sort(function (a, b) {
          return a.optimizedOrder - b.optimizedOrder;
        });

        var orderedArtworks = [];
        for (var j = 0; j < wpPairs.length; j++) {
          orderedArtworks.push(artworks[wpPairs[j].originalIndex]);
        }

        return {
          orderedArtworks: orderedArtworks,
          geometry: trip.geometry,
          totalDuration: trip.duration,
          totalDistance: trip.distance,
          legs: trip.legs
        };
      });
  }

  // ---------- Main Flow ----------
  function generateTour() {
    if (tourState.loading) return;

    // Cancel any active picking
    cancelPicking();

    var appState = UA.App.getState();
    var artworks = appState.artworks;

    // Text typed into a location field counts only once a suggestion or a map
    // point was chosen. Otherwise the tour would be named after a place it
    // does not start or end at.
    if (elements.startInput.value.trim() && !startLocation) {
      showError('Start location not set. Choose one of the suggestions or pick it on the map, ' +
        'or clear the field to start from the map center.');
      return;
    }
    if (elements.endInput.value.trim() && !endLocation) {
      showError('End location not set. Choose one of the suggestions or pick it on the map, ' +
        'or clear the field for a round trip.');
      return;
    }

    var origin = startLocation || UA.Map.getCenter();
    // Default to round-trip: return to start if no end location set
    var destination = endLocation || origin;
    var isRoundTrip = !endLocation;

    var durationMin;
    var distanceBudgetM = null;
    var distanceUnit = UA.App && UA.App.getDistanceUnit ? UA.App.getDistanceUnit() : 'miles';
    var distanceRaw = parseFloat(elements.distanceInput.value);
    var durationRaw = parseInt(elements.durationInput.value, 10);
    var stopsRaw = parseInt(elements.stopsInput.value, 10);
    var maxStops = (stopsRaw >= 1 && stopsRaw <= MAX_WAYPOINTS) ? stopsRaw : null;

    // Minimum walking distance between endpoints (0 for round-trips)
    var minPathM = isRoundTrip
      ? 0
      : haversineDistance(origin.lat, origin.lng, destination.lat, destination.lng) * ROAD_DETOUR_FACTOR;

    if (distanceRaw && distanceRaw > 0) {
      distanceBudgetM = distanceUnit === 'kilometers' ? distanceRaw * 1000 : distanceRaw * 1609.34;
      // If the user's distance is shorter than the minimum path, error out
      if (!isRoundTrip && distanceBudgetM < minPathM) {
        var minDist = distanceUnit === 'kilometers'
          ? (minPathM / 1000).toFixed(1) + ' km'
          : (minPathM / 1609.34).toFixed(1) + ' mi';
        showError(
          'The minimum walking distance between your start and end is ~' +
          minDist + '. Please enter a larger distance or change your locations.'
        );
        return;
      }
      // Derive a time budget for the time-based filters
      durationMin = Math.round(distanceBudgetM / walkSpeed());
      durationMin = Math.max(5, Math.min(durationMin, 180));
    } else if (durationRaw && durationRaw >= 5) {
      durationMin = Math.min(durationRaw, 180);
    } else if (maxStops) {
      // Stops-only: use a generous time budget so radius doesn't cut off candidates;
      // selectArtworks will hard-cap at maxStops regardless.
      durationMin = 180;
    } else if (!isRoundTrip) {
      // No duration/distance but distinct start and end — derive budget from the
      // straight-line distance between them (with detour factor and some slack
      // so the tour can pick up artworks slightly off the direct path).
      var directM = haversineDistance(origin.lat, origin.lng, destination.lat, destination.lng);
      distanceBudgetM = directM * ROAD_DETOUR_FACTOR * 1.5;
      durationMin = Math.round(distanceBudgetM / walkSpeed());
      durationMin = Math.max(5, Math.min(durationMin, 180));
    } else {
      showError('Please enter a duration, distance, or number of stops.');
      return;
    }

    var theme = elements.themeInput.value.trim().toLowerCase();
    var categories = new Set();
    elements.tourCategoryCheckboxes.forEach(function (cb) {
      if (cb.checked) categories.add(cb.value);
    });

    if (categories.size === 0) {
      showError('Please select at least one category.');
      return;
    }

    UA.Logger.log('tour_generate_start', {
      duration: durationMin,
      theme: theme || null,
      categories: Array.from(categories),
      customStart: !!startLocation,
      customEnd: !!endLocation,
      roundTrip: isRoundTrip
    });

    var selected = selectArtworks(artworks, {
      duration: durationMin,
      distanceBudgetM: distanceBudgetM,
      categories: categories,
      theme: theme,
      origin: origin,
      destination: destination,
      maxStops: maxStops
    });

    if (selected.length < 2) {
      showError(
        'Not enough artworks found for this tour. Try a longer duration, ' +
        'more categories, or pan the map to an area with more art.'
      );
      UA.Logger.log('tour_generate_fail', { reason: 'insufficient_artworks', count: selected.length });
      return;
    }

    setLoading(true);

    // Clear any previous tour layers before drawing new ones
    UA.Map.clearTourLayers();

    // Post-trim: if the optimized route exceeds the user's budget, drop the stop
    // that adds the most route length and re-optimize. Repeat until within
    // budget or only 2 stops remain.
    function optimizeWithTrim(stops) {
      return optimizeRoute(origin, stops, destination, isRoundTrip)
        .then(function (result) {
          var overDist = distanceBudgetM && result.totalDistance > distanceBudgetM;
          var overTime = !distanceBudgetM && durationMin && (result.totalDuration / 60) > durationMin;

          if ((overDist || overTime) && result.orderedArtworks.length > 2) {
            // Find the stop with the highest marginal leg cost (leg in + leg out).
            // For round-trip the last leg wraps back; for one-way it ends at destination.
            var legs = result.legs;
            var artworks = result.orderedArtworks;
            var worstIdx = 0;
            var worstCost = -1;
            for (var i = 0; i < artworks.length; i++) {
              var legIn = legs[i] ? legs[i].distance : 0;
              var legOut = legs[i + 1] ? legs[i + 1].distance : 0;
              var cost = legIn + legOut;
              if (cost > worstCost) { worstCost = cost; worstIdx = i; }
            }
            var trimmed = artworks.slice();
            trimmed.splice(worstIdx, 1);
            return optimizeWithTrim(trimmed);
          }

          return result;
        });
    }

    optimizeWithTrim(selected)
      .then(function (result) {
        tourState.active = true;
        tourState.stops = result.orderedArtworks;
        tourState.routeGeometry = result.geometry;
        tourState.totalDuration = Math.round(result.totalDuration / 60);
        tourState.totalDistance = Math.round(result.totalDistance);
        tourState.legDurations = result.legs.map(function (leg) {
          return Math.round(leg.duration / 60);
        });
        tourState.legDistances = result.legs.map(function (leg) {
          return Math.round(leg.distance);
        });
        tourState.origin = origin;
        tourState.destination = destination;
        tourState.isRoundTrip = isRoundTrip;
        tourState.startLabel = elements.startInput.value.trim() || 'Map center';
        tourState.endLabel = elements.endInput.value.trim() || '';

        drawRoute(result.geometry);
        drawStops(result.orderedArtworks);

        // Swap the form's start/end markers for the tour's endpoint markers
        UA.Map.setStartMarker(null);
        UA.Map.setEndMarker(null);
        UA.Map.setTourEndpointMarkers(origin, isRoundTrip ? null : destination);

        // Show the tour and dim the other markers, unless the user left the
        // tour panel while the route was loading; it appears when they return.
        var onTourPanel = UA.App.getState().activePanel === 'tour';
        UA.Map.setTourLayersVisible(onTourPanel);
        if (onTourPanel) UA.Map.fitToCoordinates(result.geometry.coordinates);

        renderItinerary(result.orderedArtworks, result.legs, origin, destination, isRoundTrip);

        // Hide form and show results
        elements.tourForm.style.display = 'none';

        UA.setVisible(elements.tourResults, true);
        UA.setVisible(elements.tourResultsActions, true);
        if (elements.tourPanelTitle) {
          elements.tourPanelTitle.textContent = elements.endInput.value
            ? (elements.startInput.value || 'Start') + ' to ' + elements.endInput.value
            : (elements.startInput.value || 'Start') + ' loop';
          elements.tourPanelTitle.removeAttribute('hidden');
        }
        if (elements.tourSidebarContent) elements.tourSidebarContent.scrollTop = 0;
        elements.tourSaveBtn.disabled = false;
        elements.tourSaveBtn.textContent = 'Save Tour';
        UA.setVisible(elements.tourBookmarkBtn, true);
        elements.tourBookmarkBtn.setAttribute('aria-pressed', 'false');
        elements.tourBookmarkBtn.classList.remove('is-saved');
        elements.tourBookmarkBtn.disabled = false;

        setLoading(false);

        UA.Logger.log('tour_generate_success', {
          stopCount: result.orderedArtworks.length,
          totalDuration: tourState.totalDuration,
          totalDistance: tourState.totalDistance
        });

        UA.Accessibility.announce(
          'Tour generated with ' + result.orderedArtworks.length +
          ' stops. Estimated walking time: ' + tourState.totalDuration + ' minutes.'
        );
      })
      .catch(function (err) {
        setLoading(false);
        showError('Failed to generate tour route. Please try again. (' + err.message + ')');
        UA.Logger.log('tour_generate_error', { error: err.message });
        UA.Accessibility.announceAlert('Error generating tour: ' + err.message);
        console.error('Tour generation error:', err);
      });
  }

  // ---------- Map Drawing ----------
  function drawRoute(geometry) {
    UA.Map.setTourRoute({
      type: 'Feature',
      geometry: geometry
    });
  }

  function drawStops(orderedArtworks) {
    var features = [];
    for (var i = 0; i < orderedArtworks.length; i++) {
      var artwork = orderedArtworks[i];
      features.push({
        type: 'Feature',
        id: i + 1,
        geometry: {
          type: 'Point',
          coordinates: [artwork.coordinates.lng, artwork.coordinates.lat]
        },
        properties: {
          stopNumber: i + 1,
          name: artwork.name,
          artworkId: artwork.id
        }
      });
    }

    UA.Map.setTourStops({
      type: 'FeatureCollection',
      features: features
    });
  }

  // ---------- Itinerary ----------
  function createEndpointRow(coord, label, detail, numberClass, numberText, walkLeg) {
    var li = document.createElement('li');
    li.className = 'tour-stop tour-stop--endpoint';
    li.setAttribute('data-lat', coord.lat);
    li.setAttribute('data-lng', coord.lng);
    li.setAttribute('tabindex', '0');
    li.setAttribute('role', 'button');
    li.setAttribute('aria-label', label + ': ' + detail);
    var flyHandler = function () {
      UA.App.closeDetailPanel();
      UA.Map.flyTo({ lat: coord.lat, lng: coord.lng });
    };
    li.addEventListener('click', flyHandler);
    li.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flyHandler(); }
    });
    var num = document.createElement('span');
    num.className = 'tour-stop__number ' + numberClass;
    num.textContent = numberText;
    num.setAttribute('aria-hidden', 'true');
    var info = document.createElement('div');
    info.className = 'tour-stop__info';
    var nameEl = document.createElement('span');
    nameEl.className = 'tour-stop__name';
    nameEl.textContent = label;
    var detailEl = document.createElement('span');
    detailEl.className = 'tour-stop__category';
    detailEl.textContent = detail;
    info.appendChild(nameEl);
    info.appendChild(detailEl);
    if (walkLeg) {
      var walkTime = document.createElement('span');
      walkTime.className = 'tour-stop__walk-time';
      var minutes = Math.max(1, Math.round(walkLeg.duration / 60));
      walkTime.textContent = minutes + ' min walk (' + formatDistance(walkLeg.distance) + ')';
      info.appendChild(walkTime);
    }
    li.appendChild(num);
    li.appendChild(info);
    return li;
  }

  function renderItinerary(orderedArtworks, legs, origin, destination, isRoundTrip) {
    elements.tourItinerary.innerHTML = '';

    var fragment = document.createDocumentFragment();
    var startLabel = tourState.startLabel || elements.startInput.value.trim() || 'Map center';

    // Start point row
    fragment.appendChild(createEndpointRow(origin, 'Start', startLabel, 'tour-stop__number--start', 'S', null));

    for (var i = 0; i < orderedArtworks.length; i++) {
      var artwork = orderedArtworks[i];

      var li = document.createElement('li');
      li.className = 'tour-stop';
      li.setAttribute('data-artwork-id', artwork.id);
      li.setAttribute('data-stop-number', i + 1);
      li.setAttribute('tabindex', '0');
      li.setAttribute('role', 'button');
      li.setAttribute('aria-label', 'Stop ' + (i + 1) + ': ' + artwork.name + ', ' +
        artwork.category.charAt(0).toUpperCase() + artwork.category.slice(1));

      var number = document.createElement('span');
      number.className = 'tour-stop__number';
      number.textContent = (i + 1);
      number.setAttribute('aria-hidden', 'true');

      var thumb = document.createElement('img');
      thumb.className = 'tour-stop__thumb';
      thumb.src = UA.App.cropUrl(artwork);
      thumb.alt = '';
      thumb.setAttribute('aria-hidden', 'true');
      thumb.loading = 'lazy';
      thumb.onerror = function () { this.classList.add('tour-stop__thumb--hidden'); };

      var info = document.createElement('div');
      info.className = 'tour-stop__info';

      var name = document.createElement('span');
      name.className = 'tour-stop__name';
      name.textContent = artwork.name;

      var category = document.createElement('span');
      category.className = 'tour-stop__category';
      category.textContent = artwork.category.charAt(0).toUpperCase() + artwork.category.slice(1);

      info.appendChild(name);
      info.appendChild(category);

      if (legs[i]) {
        var walkTime = document.createElement('span');
        walkTime.className = 'tour-stop__walk-time';
        var minutes = Math.max(1, Math.round(legs[i].duration / 60));
        walkTime.textContent = minutes + ' min walk' +
          (i === 0 ? ' from start' : '') +
          ' (' + formatDistance(legs[i].distance) + ')';
        info.appendChild(walkTime);
      }

      (function (aw) {
        li.addEventListener('click', function () { UA.App.selectArtwork(aw.id, { fromTour: true }); });
        li.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); UA.App.selectArtwork(aw.id, { fromTour: true }); }
        });
      }(artwork));

      li.appendChild(number);
      li.appendChild(thumb);
      li.appendChild(info);
      fragment.appendChild(li);
    }

    // End point row
    var endLabel = isRoundTrip ? 'Return to start' : 'End';
    var endDetail = isRoundTrip
      ? startLabel
      : (tourState.endLabel || elements.endInput.value.trim() || (destination.lat.toFixed(4) + ', ' + destination.lng.toFixed(4)));
    var lastLeg = legs[orderedArtworks.length] || null;
    fragment.appendChild(createEndpointRow(destination, endLabel, endDetail, 'tour-stop__number--end', 'E', lastLeg));

    elements.tourItinerary.appendChild(fragment);

    elements.tourSummary.textContent =
      tourState.stops.length + ' stops, ~' +
      tourState.totalDuration + ' min walk, ' +
      formatDistance(tourState.totalDistance);
  }

  function markTourSaved() {
    UA.setVisible(elements.tourBookmarkBtn, true);
    elements.tourBookmarkBtn.setAttribute('aria-pressed', 'true');
    elements.tourBookmarkBtn.classList.add('is-saved');
    elements.tourBookmarkBtn.disabled = true;
    elements.tourBookmarkBtn.setAttribute('aria-label', 'Tour saved');
    UA.setVisible(elements.tourSaveBtn, false);
    elements.tourClearBtn.textContent = 'Generate New Tour';
  }

  // ---------- Restore ----------
  function restoreTour(savedTour) {
    if (!savedTour.artworkIds || !savedTour.routeGeometry) return;

    var artworks = UA.App.getState().artworks;
    var artworkMap = {};
    artworks.forEach(function (a) { artworkMap[a.id] = a; });

    var orderedArtworks = savedTour.artworkIds
      .map(function (id) { return artworkMap[id]; })
      .filter(Boolean);

    if (orderedArtworks.length === 0) return;

    // Rebuild legs from stored durations (minutes → seconds); distances filled in below
    var legs = (savedTour.legDurations || []).map(function (d) {
      return { duration: d * 60, distance: 0 };
    });

    UA.Map.clearTourLayers();

    var origin = savedTour.origin || savedTour.routeGeometry.coordinates[0];
    if (origin.length) origin = { lng: origin[0], lat: origin[1] }; // convert array if needed
    var destination = savedTour.destination || origin;
    var isRoundTrip = savedTour.isRoundTrip !== undefined ? savedTour.isRoundTrip : true;

    // Compute total distance from route geometry if not saved (legacy tours)
    var totalDistance = savedTour.totalDistance || 0;
    var savedLegDistances = savedTour.legDistances || [];
    if (!totalDistance && savedTour.routeGeometry && savedTour.routeGeometry.coordinates) {
      var coords = savedTour.routeGeometry.coordinates;
      for (var ci = 1; ci < coords.length; ci++) {
        totalDistance += haversineDistance(coords[ci - 1][1], coords[ci - 1][0], coords[ci][1], coords[ci][0]);
      }
      totalDistance = Math.round(totalDistance);
    }
    if (savedLegDistances.length === 0 && legs.length > 0 && totalDistance > 0) {
      // Estimate leg distances proportionally from leg durations
      var totalDurSec = 0;
      for (var li = 0; li < legs.length; li++) totalDurSec += legs[li].duration;
      if (totalDurSec > 0) {
        savedLegDistances = legs.map(function (leg) {
          return Math.round(totalDistance * (leg.duration / totalDurSec));
        });
      }
    }

    // Apply distances to legs for renderItinerary
    for (var di = 0; di < legs.length; di++) {
      legs[di].distance = savedLegDistances[di] || 0;
    }

    tourState.active = true;
    tourState.stops = orderedArtworks;
    tourState.routeGeometry = savedTour.routeGeometry;
    tourState.totalDuration = savedTour.duration || 0;
    tourState.totalDistance = totalDistance;
    tourState.legDurations = savedTour.legDurations || [];
    tourState.legDistances = savedLegDistances;
    tourState.origin = origin;
    tourState.destination = destination;
    tourState.isRoundTrip = isRoundTrip;
    tourState.startLabel = savedTour.startLabel || '';
    tourState.endLabel = savedTour.endLabel || '';

    drawRoute(savedTour.routeGeometry);
    drawStops(orderedArtworks);
    UA.Map.dimMarkers(true);
    UA.Map.setTourEndpointMarkers(origin, isRoundTrip ? null : destination);
    UA.Map.fitToCoordinates(savedTour.routeGeometry.coordinates);

    renderItinerary(orderedArtworks, legs, origin, destination, isRoundTrip);

    elements.tourForm.style.display = 'none';
    if (elements.tourPanelTitle) {
      if (savedTour.name) elements.tourPanelTitle.textContent = savedTour.name;
      elements.tourPanelTitle.removeAttribute('hidden');
    }
    elements.tourResults.classList.add('is-restored');
    UA.setVisible(elements.tourResults, true);
    UA.setVisible(elements.tourResultsActions, true);
    if (elements.tourSidebarContent) elements.tourSidebarContent.scrollTop = 0;
    markTourSaved();
    UA.Map.setTourLayersVisible(true);

    UA.Logger.log('tour_restored', {
      stopCount: orderedArtworks.length,
      duration: savedTour.duration,
      savedAt: savedTour.savedAt
    });
  }

  // ---------- Clear ----------
  function clearTour() {
    UA.Logger.log('tour_clear', { stopCount: tourState.stops.length });

    if (UA.App && UA.App.closeDetailPanel) UA.App.closeDetailPanel();
    UA.Map.clearTourLayers();

    tourState.active = false;
    tourState.stops = [];
    tourState.routeGeometry = null;
    tourState.totalDuration = 0;
    tourState.totalDistance = 0;
    tourState.legDurations = [];
    tourState.legDistances = [];
    tourState.startLabel = '';
    tourState.endLabel = '';

    elements.tourResults.classList.remove('is-restored');
    UA.setVisible(elements.tourResults, false);
    UA.setVisible(elements.tourNewBtn, false);
    UA.setVisible(elements.tourResultsActions, true);
    UA.setVisible(elements.tourSaveBtn, true);
    elements.tourSaveBtn.disabled = false;
    elements.tourSaveBtn.textContent = 'Save Tour';
    elements.tourClearBtn.textContent = 'Clear Tour';
    UA.setVisible(elements.tourBookmarkBtn, false);
    elements.tourBookmarkBtn.setAttribute('aria-pressed', 'false');
    elements.tourBookmarkBtn.classList.remove('is-saved');
    elements.tourBookmarkBtn.setAttribute('aria-label', 'Save tour');
    elements.tourBookmarkBtn.disabled = false;
    elements.tourItinerary.innerHTML = '';
    elements.tourSummary.textContent = '';

    // Show form and expand sections again
    elements.tourForm.style.display = '';
    if (elements.tourPanelTitle) {
      elements.tourPanelTitle.textContent = '';
      elements.tourPanelTitle.setAttribute('hidden', '');
    }
    setSectionsCollapsed(false);

    // Reset all form fields
    elements.tourCategoryCheckboxes.forEach(function (cb) { cb.checked = false; });
    if (elements.distanceInput) elements.distanceInput.value = '';
    if (elements.durationInput) elements.durationInput.value = '';
    if (elements.stopsInput) elements.stopsInput.value = '';
    if (elements.themeInput) elements.themeInput.value = '';
    clearLocationField('start');
    clearLocationField('end');
    if (selectedNeighborhood) setNeighborhood(null);

    UA.Accessibility.announce('Tour cleared.');
  }

  // ---------- Helpers ----------
  function toggleSection(section, heading) {
    var isCollapsed = section.classList.toggle('is-collapsed');
    heading.setAttribute('aria-expanded', String(!isCollapsed));
  }

  function setSectionsCollapsed(collapsed) {
    for (var i = 0; i < elements.tourSections.length; i++) {
      elements.tourSections[i].classList.toggle('is-collapsed', collapsed);
      var btn = elements.tourSections[i].querySelector('.tour-section__heading-btn');
      if (btn) btn.setAttribute('aria-expanded', String(!collapsed));
    }
  }

  /** Format a distance in meters to a human-readable string, respecting user unit preference. */
  function formatDistance(meters) {
    var unit = UA.App && UA.App.getDistanceUnit ? UA.App.getDistanceUnit() : 'miles';
    if (unit === 'kilometers') {
      var km = meters / 1000;
      if (km >= 0.1) return km.toFixed(1) + ' km';
      return Math.round(meters) + ' m';
    }
    var miles = meters / 1609.34;
    if (miles >= 0.1) return miles.toFixed(1) + ' mi';
    return Math.round(meters * 3.28084) + ' ft';
  }

  function showError(message) {
    elements.tourError.textContent = message;
    UA.setVisible(elements.tourError, true);
  }

  function setLoading(loading) {
    tourState.loading = loading;
    elements.generateBtn.disabled = loading;
    if (loading) {
      UA.setVisible(elements.tourError, false);
    }
  }

  function haversineDistance(lat1, lng1, lat2, lng2) {
    var R = 6371000;
    var dLat = toRad(lat2 - lat1);
    var dLng = toRad(lng2 - lng1);
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
    var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  /**
   * Approximate distance (meters) from a point to the closest point on a
   * great-circle segment A→B.  Uses a flat-Earth projection that's accurate
   * enough at city scale (~10 km).
   */
  function pointToSegmentDistance(pLat, pLng, aLat, aLng, bLat, bLng) {
    // Convert to meters relative to A
    var cosLat = Math.cos(toRad(aLat));
    var ax = 0, ay = 0;
    var bx = (bLng - aLng) * cosLat * 111320;
    var by = (bLat - aLat) * 111320;
    var px = (pLng - aLng) * cosLat * 111320;
    var py = (pLat - aLat) * 111320;

    var dx = bx - ax, dy = by - ay;
    var lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.sqrt(px * px + py * py);

    // Clamp projection to [0,1] so we measure to the segment, not the line
    var t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
    var projX = ax + t * dx;
    var projY = ay + t * dy;
    return Math.sqrt((px - projX) * (px - projX) + (py - projY) * (py - projY));
  }

  function toRad(deg) {
    return deg * Math.PI / 180;
  }

  // ---------- Neighborhood Explorer ----------
  function setNeighborhoodView(view) {
    activeNeighborhoodView = view;
    var isMap = (view === 'map');

    elements.viewListBtn.classList.toggle('is-active', !isMap);
    elements.viewListBtn.setAttribute('aria-pressed', String(!isMap));
    elements.viewMapBtn.classList.toggle('is-active', isMap);
    elements.viewMapBtn.setAttribute('aria-pressed', String(isMap));

    UA.setVisible(elements.neighborhoodListView, !isMap);
    UA.setVisible(elements.neighborhoodMapView, isMap);
    if (isMap) {
      if (!miniMapInited) {
        initMiniMap();
      } else {
        setTimeout(function () { miniMap.resize(); }, 0);
      }
    }
  }

  function initMiniMap() {
    if (miniMapInited || !window.MAPBOX_TOKEN) return;
    miniMapInited = true;

    mapboxgl.accessToken = window.MAPBOX_TOKEN;

    var isDark = document.body.classList.contains('dark-mode');
    miniMap = new mapboxgl.Map({
      container: elements.miniMapContainer,
      style: isDark ? 'mapbox://styles/mapbox/dark-v11' : 'mapbox://styles/mapbox/light-v11',
      center: [-122.335, 47.608],
      zoom: 11,
      scrollZoom: false,
      attributionControl: true
    });

    miniMap.addControl(new mapboxgl.NavigationControl({ showCompass: false }), 'top-right');

    miniMap.on('load', function () {
      var names = Object.keys(neighborhoods).filter(function (n) { return n !== 'Unknown'; });

      if (names.length === 0) return;

      var bounds = new mapboxgl.LngLatBounds();

      for (var i = 0; i < names.length; i++) {
        (function (name) {
          var nb = neighborhoods[name];
          if (!nb || !nb.center) return;

          bounds.extend([nb.center.lng, nb.center.lat]);

          var el = createMiniMapMarkerElement(name, nb.artworkCount);

          if (selectedNeighborhood && selectedNeighborhood.name === name) {
            el.classList.add('is-selected');
          }

          el.setAttribute('role', 'button');
          el.setAttribute('tabindex', '0');
          el.setAttribute('aria-label', name + ': ' + nb.artworkCount + ' artwork' + (nb.artworkCount !== 1 ? 's' : ''));

          (function (markerName) {
            el.addEventListener('click', function () {
              if (selectedNeighborhood && selectedNeighborhood.name === markerName) {
                setNeighborhood(null);
              } else {
                setNeighborhood(markerName);
              }
            });
            el.addEventListener('keydown', function (e) {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                el.click();
              }
            });
          })(name);

          var marker = new mapboxgl.Marker({ element: el, anchor: 'center' })
            .setLngLat([nb.center.lng, nb.center.lat])
            .addTo(miniMap);

          miniMapMarkers[name] = marker;
        })(names[i]);
      }

      if (!bounds.isEmpty()) {
        miniMap.fitBounds(bounds, { padding: 40, maxZoom: 12, duration: 0 });
      }
    });
  }

  function createMiniMapMarkerElement(name) {
    var el = document.createElement('div');
    el.className = 'nb-marker';

    var dot = document.createElement('div');
    dot.className = 'nb-marker__dot';

    var label = document.createElement('span');
    label.className = 'nb-marker__label';
    label.textContent = name;

    el.appendChild(dot);
    el.appendChild(label);
    return el;
  }

  function updateMiniMapSelectedState(selectedName) {
    var names = Object.keys(miniMapMarkers);
    for (var i = 0; i < names.length; i++) {
      var el = miniMapMarkers[names[i]].getElement();
      el.classList.toggle('is-selected', selectedName !== null && names[i] === selectedName);
    }
  }

  function onNeighborhoodsReady(nbData) {
    neighborhoods = nbData;
    var names = Object.keys(nbData).filter(function (n) { return n !== 'Unknown'; });
    if (names.length === 0) return;

    // Sort by artwork count descending
    names.sort(function (a, b) {
      return nbData[b].artworkCount - nbData[a].artworkCount;
    });

    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      var nb = nbData[name];
      var option = document.createElement('option');
      option.value = name;
      option.textContent = name + ' (' + nb.artworkCount + ' artwork' + (nb.artworkCount !== 1 ? 's' : '') + ')';
      elements.neighborhoodSelect.appendChild(option);
    }

    UA.setVisible(elements.neighborhoodExplorer, true);

    elements.neighborhoodSelect.addEventListener('change', function () {
      setNeighborhood(elements.neighborhoodSelect.value || null);
    });
  }

  function setNeighborhood(name) {
    var nb = name ? neighborhoods[name] : null;
    if (name && !nb) return;

    selectedNeighborhood = nb ? { name: name, center: nb.center } : null;

    // Sync dropdown value
    elements.neighborhoodSelect.value = name || '';

    updateMiniMapSelectedState(name || null);

    if (nb) {
      // Auto-fill start location with neighborhood center
      startLocation = nb.center;
      elements.startInput.value = name;
      elements.startInput.classList.add('is-set');
      UA.setVisible(elements.startClearBtn, true);
      clearLocationField('end');
      UA.Map.setStartMarker(nb.center);
      UA.Map.flyTo({ lat: nb.center.lat, lng: nb.center.lng, zoom: 14 });

      // Collapse neighborhood section so user focuses on next steps
      var neighborhoodSection = elements.tourSections[0];
      if (neighborhoodSection && !neighborhoodSection.classList.contains('is-collapsed')) {
        var btn = neighborhoodSection.querySelector('.tour-section__heading-btn');
        neighborhoodSection.classList.add('is-collapsed');
        if (btn) btn.setAttribute('aria-expanded', 'false');
      }

      UA.Logger.log('neighborhood_select', { neighborhood: name });
      UA.Accessibility.announce('Selected neighborhood: ' + name + '. ' + nb.artworkCount + ' artworks. Start location set.');
    } else {
      clearLocationField('start');
      UA.Accessibility.announce('Neighborhood deselected.');
    }
  }

  /** Reset all form inputs without affecting tour state. */
  function resetForm() {
    elements.tourCategoryCheckboxes.forEach(function (cb) { cb.checked = false; });
    if (elements.distanceInput) elements.distanceInput.value = '';
    if (elements.durationInput) elements.durationInput.value = '';
    if (elements.stopsInput) elements.stopsInput.value = '';
    if (elements.themeInput) elements.themeInput.value = '';
    clearLocationField('start');
    clearLocationField('end');
    if (selectedNeighborhood) setNeighborhood(null);
    if (elements.tourError) UA.setVisible(elements.tourError, false);
  }

  // ---------- Public API ----------
  UA.Tour = {
    init: init,
    isActive: function () { return tourState.active; },
    clearTour: clearTour,
    resetForm: resetForm,
    restoreTour: restoreTour,
    onNeighborhoodsReady: onNeighborhoodsReady,
    applyMiniMapTheme: function (isDark) {
      if (!miniMap) return;
      miniMap.setStyle(isDark
        ? 'mapbox://styles/mapbox/dark-v11'
        : 'mapbox://styles/mapbox/light-v11');
    },
    onPanelHide: function () {
      cancelPicking();
    },
    onPanelShow: function () {
      if (miniMapInited && activeNeighborhoodView === 'map') {
        setTimeout(function () { miniMap.resize(); }, 0);
      }
    },
    getState: function () { return tourState; }
  };

})(window.UrbanArt);