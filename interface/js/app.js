/**
 * Main application module - orchestrates state, data loading, list rendering,
 * artwork selection, detail panel, and inter-module events.
 * Depends on: logger.js, accessibility.js, map.js, filters.js, tour.js
 */
window.UrbanArt = window.UrbanArt || {};

(function (UA) {
  'use strict';

  var STORAGE = {
    likes:          'urbanart_likes',
    savedTours:     'urbanart_saved_tours',
    walkSpeed:      'urbanart_walk_speed',
    theme:          'urbanart_theme',
    distanceUnit:   'urbanart_distance_unit',
    neighborhoods:  'urbanart_neighborhoods',
    startClustered: 'urbanart_start_clustered',
    reachability:   'urbanart_show_reachability',
    feedback:       'urbanart_feedback',
    textSize:       'urbanart_text_size'
  };

  var showReachability = true;

  var PAGE_SIZE = 24;
  var MOBILE_QUERY = '(max-width: 768px)'; // matches the mobile breakpoint in styles.css

  var state = {
    artworks: [],
    filteredArtworks: [],
    allFilteredArtworks: [], // category+search matches ignoring viewport (used for count denominator)
    selectedArtworkId: null,
    activePanel: 'search',
    neighborhoods: {},  // { name: { center: {lat,lng}, artworkCount } }
    sortField: 'confidence',
    sortDir: 'desc',
    listArtworks: [],   // current sorted list being paginated
    listPage: 0,        // number of pages rendered so far
    loadFailed: false   // true if artworks.json could not be loaded
  };

  var elements = {};
  var panelJustDragged = false;
  var preDetailView = null; // saved map center/zoom before opening detail
  var userMovedMapDuringDetail = false; // true if user panned/zoomed while detail open
  var ignoreNextMoveEnd = false; // suppress the flyTo-triggered move
  var _artworkMap = {}; // { artworkId: artwork } — O(1) lookup, built after load
  var cardImageObserver = null;

  function showToast(message, duration) {
    duration = duration || 2500;
    var container = document.getElementById('toast-container');
    if (!container) return;
    var toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(function () {
      toast.classList.add('is-leaving');
      toast.addEventListener('animationend', function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      });
    }, duration);
  }

  function initCardImageObserver() {
    var root = document.getElementById('artwork-list');
    cardImageObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          var li = entry.target;
          var img = li.querySelector('.card-header__img');
          if (img) {
            // Set src from data-src if not yet loaded
            if (img.dataset.src) {
              img.src = img.dataset.src;
              delete img.dataset.src;
            } else if (!img.complete || img.naturalWidth === 0) {
              // Cached card whose image load was cancelled — re-trigger
              img.src = img.src; // eslint-disable-line no-self-assign
            }
          }
          cardImageObserver.unobserve(li);
        }
      });
    }, { root: root, rootMargin: '300px 0px' });
  }

  var _cardCache = {}; // { artworkId: <li> } — reuse DOM nodes to prevent image flicker

  function cropUrl(artwork) {
    return UA.cropsBase() + artwork.panoramaId + '_' + artwork.detectionId + '.jpg';
  }

  // × icon for the remove button on profile cards
  var REMOVE_SVG = '<svg aria-hidden="true" viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

  function createRemoveBtn(ariaLabel, onClick) {
    var btn = document.createElement('button');
    btn.className = 'profile-card__remove';
    btn.setAttribute('aria-label', ariaLabel);
    btn.setAttribute('tabindex', '-1');
    btn.innerHTML = REMOVE_SVG;
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  function init() {
    cacheElements();
    initCardImageObserver();
    UA.Logger.init();
    UA.Accessibility.init();
    // Show map immediately — no data needed to render the map shell
    UA.Map.init();
    UA.Filters.init([], onFilterChange);
    UA.Tour.init();
    bindEvents();

    loadArtworks()
      .then(function () {
        // Data ready — hide loading indicator, populate map and sidebar
        UA.setVisible(elements.artworkLoading, false);
        if (state.loadFailed) {
          // Show the failure in the list area; screen readers were already alerted
          var loadError = document.createElement('p');
          loadError.className = 'tour-error';
          loadError.textContent = 'Could not load the artwork data. Please refresh the page to try again.';
          elements.artworkList.parentNode.insertBefore(loadError, elements.artworkList);
          return;
        }
        UA.Map.addArtworks(state.artworks);
        // Apply saved start mode (clustered vs unclustered)
        var savedClustered = localStorage.getItem(STORAGE.startClustered) === 'true';
        if (savedClustered) {
          UA.Map.setClusteringEnabled(true);
        }
        // Sync cluster button on map with saved setting
        if (elements.clusterToggle) {
          elements.clusterToggle.classList.toggle('is-active', savedClustered);
          elements.clusterToggle.setAttribute('aria-pressed', String(savedClustered));
          elements.clusterToggle.querySelector('span').textContent = savedClustered ? 'Uncluster' : 'Cluster';
        }
        if (UA.Map.applyMapTheme) UA.Map.applyMapTheme(localStorage.getItem(STORAGE.theme) === 'dark');
        UA.Filters.reset(state.artworks);
        renderArtworkList(state.artworks);
        UA.Logger.log('app_init', { artworkCount: state.artworks.length });
        UA.Accessibility.announce(
          'Application loaded. ' + state.artworks.length + ' artworks available.'
        );
        // Reverse geocode neighborhoods in the background; the neighborhood UI
        // fills in whenever it finishes.
        resolveNeighborhoods()
          .then(function () {
            UA.Tour.onNeighborhoodsReady(state.neighborhoods);
            UA.Filters.populateNeighborhoods(state.neighborhoods);
            // Update cached cards with neighborhood data
            Object.keys(_cardCache).forEach(function (id) {
              var art = findArtwork(id);
              if (art && art.neighborhood && art.neighborhood !== 'Unknown') {
                var card = _cardCache[id];
                var el = card.querySelector('.card-neighborhood');
                if (el) el.textContent = 'Neighborhood: ' + art.neighborhood;
                // Rebuild aria-label with neighborhood
                var ariaParts = [];
                if (art.name) ariaParts.push(art.name);
                if (art.altText) ariaParts.push(art.altText);
                ariaParts.push('Neighborhood: ' + art.neighborhood);
                ariaParts.push('Confidence: ' + Math.round(art.confidence * 100) + '%');
                if (art.interestingness) ariaParts.push('Interestingness: ' + art.interestingness);
                card.setAttribute('aria-label', ariaParts.join(', '));
              }
            });
          })
          .catch(function (err) {
            console.warn('Neighborhoods unavailable (' + err.message + ') — continuing without them.');
            // Geocoding failed: continue with whatever neighborhood data exists
            UA.Tour.onNeighborhoodsReady(state.neighborhoods || {});
            UA.Filters.populateNeighborhoods(state.neighborhoods || {});
          });
      })
      .catch(function (err) {
        console.error('Initialization error:', err);
        UA.setVisible(elements.artworkLoading, false);
      });
  }

  function cacheElements() {
    elements.artworkList = document.getElementById('artwork-list');
    elements.detailPanel = document.getElementById('detail-panel');
    elements.detailTitle = document.getElementById('detail-title');
    elements.detailDescription = document.getElementById('detail-description');
    elements.detailNeighborhood = document.getElementById('detail-neighborhood');
    elements.detailCategory = document.getElementById('detail-category');
    elements.detailImage = document.getElementById('detail-image');
    elements.detailImageSpinner = document.getElementById('detail-image-spinner');
    elements.feedbackThread = document.getElementById('feedback-thread');
    elements.detailConfidence = document.getElementById('detail-confidence');
    elements.detailTimestamp = document.getElementById('detail-timestamp');
    elements.detailClose = document.getElementById('detail-close');
    elements.mapContainer = document.getElementById('map-container');
    elements.detailFeedback = document.getElementById('detail-feedback');
    elements.feedbackUp = document.getElementById('feedback-up');
    elements.feedbackDown = document.getElementById('feedback-down');
    elements.feedbackCommentSection = document.getElementById('feedback-comment-section');
    elements.feedbackComment = document.getElementById('feedback-comment');
    elements.feedbackSubmit = document.getElementById('feedback-submit');
    elements.feedbackThanks = document.getElementById('feedback-thanks');
    elements.likeBtn = document.getElementById('like-btn');
    elements.sidebarToggle = document.getElementById('sidebar-toggle');
    elements.sidebar = document.getElementById('sidebar');
    elements.resultsCount = document.getElementById('filter-results-count');
    elements.artworkLoading = document.getElementById('artwork-loading');
    elements.sortSelect = document.getElementById('sort-select');
    elements.sortDirBtn = document.getElementById('sort-dir-btn');
    // Sidebar nav + panels
    elements.sidebarNav = document.getElementById('sidebar-nav');
    elements.panels = {
      search: document.getElementById('panel-search'),
      tour: document.getElementById('panel-tour'),
      profile: document.getElementById('panel-profile')
    };
    // Settings popup in header
    elements.headerSettingsBtn = document.getElementById('header-settings-btn');
    elements.settingsOverlay = document.getElementById('settings-overlay');
    elements.headerSettingsPopup = document.getElementById('header-settings-popup');
    // Profile
    elements.profileLikedList = document.getElementById('profile-liked-list');
    elements.profileLikedEmpty = document.getElementById('profile-liked-empty');
    elements.likedViewListBtn = document.getElementById('liked-view-list');
    elements.likedViewGridBtn = document.getElementById('liked-view-grid');
    elements.profileToursList = document.getElementById('profile-tours-list');
    elements.profileToursEmpty = document.getElementById('profile-tours-empty');
    elements.toursViewListBtn = document.getElementById('tours-view-list');
    elements.toursViewGridBtn = document.getElementById('tours-view-grid');
    elements.searchInput = document.getElementById('search-input');
    elements.clusterToggle = document.getElementById('cluster-toggle');
    elements.walkSpeedInput = document.getElementById('walk-speed-input');
    elements.unitMiBtn = document.getElementById('unit-mi-btn');
    elements.unitKmBtn = document.getElementById('unit-km-btn');
    elements.themeLightBtn = document.getElementById('theme-light-btn');
    elements.themeDarkBtn = document.getElementById('theme-dark-btn');

    // Walk speed setting
    var savedSpeed = localStorage.getItem(STORAGE.walkSpeed);
    if (savedSpeed && elements.walkSpeedInput) {
      elements.walkSpeedInput.value = savedSpeed;
    }
    if (elements.walkSpeedInput) {
      elements.walkSpeedInput.addEventListener('change', function () {
        var val = parseFloat(elements.walkSpeedInput.value);
        if (!isNaN(val) && val > 0) {
          localStorage.setItem(STORAGE.walkSpeed, String(val));
        } else {
          localStorage.removeItem(STORAGE.walkSpeed);
          elements.walkSpeedInput.value = '';
        }
      });
    }

    // Theme setting
    applyTheme(localStorage.getItem(STORAGE.theme) || 'light', true);
    if (elements.themeLightBtn) {
      elements.themeLightBtn.addEventListener('click', function () { applyTheme('light'); });
    }
    if (elements.themeDarkBtn) {
      elements.themeDarkBtn.addEventListener('click', function () { applyTheme('dark'); });
    }

    // Distance unit setting
    applyDistanceUnit(localStorage.getItem(STORAGE.distanceUnit) || 'miles');
    if (elements.unitMiBtn) {
      elements.unitMiBtn.addEventListener('click', function () { applyDistanceUnit('miles'); });
    }
    if (elements.unitKmBtn) {
      elements.unitKmBtn.addEventListener('click', function () { applyDistanceUnit('kilometers'); });
    }
  }

  function applyTheme(theme, skipStyleSwap) {
    localStorage.setItem(STORAGE.theme, theme);
    document.body.classList.toggle('dark-mode', theme === 'dark');
    var isDark = theme === 'dark';
    if (!skipStyleSwap && UA.Map && UA.Map.setStyle) {
      UA.Map.setStyle(isDark
        ? 'mapbox://styles/mapbox/dark-v11'
        : 'mapbox://styles/mapbox/light-v11', isDark);
    }
    if (UA.Map && UA.Map.applyMapTheme) {
      UA.Map.applyMapTheme(isDark);
    }
    if (UA.Tour && UA.Tour.applyMiniMapTheme) {
      UA.Tour.applyMiniMapTheme(isDark);
    }
    setToggleState(elements.themeLightBtn, elements.themeDarkBtn, theme === 'light');
  }

  function applyDistanceUnit(unit) {
    localStorage.setItem(STORAGE.distanceUnit, unit);
    setToggleState(elements.unitMiBtn, elements.unitKmBtn, unit === 'miles');
    document.dispatchEvent(new CustomEvent('distanceUnitChanged', { detail: { unit: unit } }));
  }

  var VALID_CATEGORIES = { mural: true, mosaic: true, sculpture: true, graffiti: true };

  /** Update a pair of toggle buttons so exactly one is active. */
  function setToggleState(btnA, btnB, aIsActive) {
    if (!btnA || !btnB) return;
    btnA.classList.toggle('is-active', aIsActive);
    btnA.setAttribute('aria-pressed', String(aIsActive));
    btnB.classList.toggle('is-active', !aIsActive);
    btnB.setAttribute('aria-pressed', String(!aIsActive));
  }

  function capitalizeCategory(category) {
    return category.charAt(0).toUpperCase() + category.slice(1);
  }

  function parseArtworks(data) {
    var artworks = [];
    var panoramaIds = Object.keys(data);

    for (var p = 0; p < panoramaIds.length; p++) {
      var panoramaId = panoramaIds[p];
      var panoData = data[panoramaId];

      if (!panoData || !panoData.metadata || !Array.isArray(panoData.detections)) continue;

      var coordinates = {
        lat: panoData.metadata.lat,
        lng: panoData.metadata.lon
      };
      var timestamp = panoData.metadata.timestamp || null;

      var detections = panoData.detections;

      for (var i = 0; i < detections.length; i++) {
        var entry = detections[i];
        var v = entry.validation || {};

        if (v.is_not_art === true) continue;
        if (entry.distance_from_camera != null && entry.distance_from_camera > 30) continue;
        if (v.commercial === true) continue;

        var category = (v.suggested_category || entry.category).toLowerCase();
        if (!VALID_CATEGORIES[category]) continue;
        var detectionId = entry.detection_id != null ? entry.detection_id : entry.id;
        var uniqueId = panoramaId + '-' + detectionId + '-' + artworks.length;
        var artworkCoords = (entry.estimated_lat != null && entry.estimated_lon != null)
          ? { lat: entry.estimated_lat, lng: entry.estimated_lon }
          : coordinates;

        var loc = entry.location || [0, 0, 0, 0];
        var cropArea = Math.abs(loc[2] - loc[0]) * Math.abs(loc[3] - loc[1]);
        var dist = entry.distance_from_camera || 1;
        var estSize = cropArea * dist * dist;
        var size = estSize < 430000 ? 'xs'
          : estSize < 1470000 ? 's'
          : estSize < 3440000 ? 'm'
          : estSize < 10000000 ? 'l' : 'xl';

        artworks.push({
          id: uniqueId,
          panoramaId: panoramaId,
          detectionId: detectionId,
          category: category,
          description: v.suggested_description || entry.description || '',
          altText: v.suggested_alt_text || entry.alt_text || '',
          confidence: entry.confidence,
          coordinates: artworkCoords,
          panoCoordinates: coordinates,
          heading: entry.centroid_heading,
          pitch: entry.centroid_pitch,
          fovHorizontal: entry.fov_horizontal,
          fovVertical: entry.fov_vertical,
          distanceFromCamera: entry.distance_from_camera || 0,
          timestamp: timestamp,
          name: v.title || ('Untitled ' + category),
          interestingness: v.interestingness || 1,
          size: size,
          estSize: estSize,
          reachability: entry.reachability || '',
        });
      }
    }

    artworks.sort(function (a, b) { return b.confidence - a.confidence; });
    return artworks;
  }

  function loadArtworks() {
    return fetch('data/artworks.json')
      .then(function (response) {
        if (!response.ok) throw new Error('Failed to load artwork data');
        return response.json();
      })
      .then(function (data) {
        state.artworks = parseArtworks(data);
        state.artworks.forEach(function (a) { _artworkMap[a.id] = a; });
        state.filteredArtworks = state.artworks.slice();
        state.allFilteredArtworks = state.artworks.slice();
      })
      .catch(function (error) {
        console.error('Error loading artworks:', error);
        UA.Accessibility.announceAlert(
          'Error loading artwork data. Please try refreshing the page.'
        );
        state.artworks = [];
        state.filteredArtworks = [];
        state.loadFailed = true;
      });
  }

  function sortArtworks(artworks) {
    var sorted = artworks.slice();
    var field = state.sortField;
    var asc = state.sortDir === 'asc';

    sorted.sort(function (a, b) {
      var d;
      if (field === 'name') {
        var na = (a.name || '').toLowerCase();
        var nb = (b.name || '').toLowerCase();
        d = na < nb ? -1 : na > nb ? 1 : 0;
      } else if (field === 'interestingness') {
        d = (a.interestingness || 1) - (b.interestingness || 1);
      } else if (field === 'size') {
        d = (a.estSize || 0) - (b.estSize || 0);
      } else {
        d = a.confidence - b.confidence;
      }
      if (!asc) d = -d;
      // Tiebreak by confidence desc (unless already sorting by confidence)
      if (d === 0 && field !== 'confidence') {
        d = b.confidence - a.confidence;
      }
      return d;
    });
    return sorted;
  }

  function renderArtworkList(artworks) {
    cardImageObserver.disconnect();
    state.listArtworks = sortArtworks(artworks);

    // Keep the selected artwork's card first so it stays visible when the list changes
    var selected = state.selectedArtworkId ? findArtwork(state.selectedArtworkId) : null;
    if (selected) {
      var selectedIndex = state.listArtworks.indexOf(selected);
      if (selectedIndex > 0) state.listArtworks.splice(selectedIndex, 1);
      if (selectedIndex !== 0) state.listArtworks.unshift(selected);
    }

    state.listPage = 0;
    elements.artworkList.innerHTML = '';
    appendNextPage();

    // Re-apply selected state after re-render and show the pinned card
    if (state.selectedArtworkId) {
      var selectedItem = document.getElementById('artwork-item-' + state.selectedArtworkId);
      if (selectedItem) {
        selectedItem.setAttribute('aria-selected', 'true');
        selectedItem.setAttribute('is-selected', 'true');
        elements.artworkList.setAttribute('aria-activedescendant', selectedItem.id);
        elements.artworkList.scrollTop = 0;
      }
    } else {
      elements.artworkList.removeAttribute('aria-activedescendant');
    }

    if (_scrollToTopOnNextRender) {
      _scrollToTopOnNextRender = false;
      elements.artworkList.scrollTop = 0;
    }
  }

  var _lastResultsText = '';
  var _restoreAriaLiveTimer = null;

  function updateResultsCount(silent) {
    var total = state.allFilteredArtworks.length;
    var inView = state.filteredArtworks.length;
    var text;
    if (total === 0) {
      text = '0 artworks matching';
    } else {
      var isFiltered = UA.Filters.isFiltered();
      var noun = isFiltered
        ? (total === 1 ? 'matched artwork' : 'matched artworks')
        : (total === 1 ? 'artwork' : 'artworks');
      text = inView + ' of ' + total + ' ' + noun + ' in view';
    }
    if (text === _lastResultsText) return;
    _lastResultsText = text;

    // Cancel any pending aria-live restoration from a previous silent update
    if (_restoreAriaLiveTimer) {
      clearTimeout(_restoreAriaLiveTimer);
      _restoreAriaLiveTimer = null;
    }

    if (silent) {
      // Temporarily remove aria-live for viewport-only updates
      // so the screen reader doesn't re-announce on every pan/zoom.
      elements.resultsCount.removeAttribute('aria-live');
      elements.resultsCount.textContent = text;
      _restoreAriaLiveTimer = setTimeout(function () {
        elements.resultsCount.setAttribute('aria-live', 'polite');
        _restoreAriaLiveTimer = null;
      }, 100);
    } else {
      // Guarantee aria-live is present before the text change
      elements.resultsCount.setAttribute('aria-live', 'polite');
      elements.resultsCount.textContent = text;
    }
  }

  function appendNextPage() {
    var start = state.listPage * PAGE_SIZE;
    var end = Math.min(start + PAGE_SIZE, state.listArtworks.length);
    if (start >= state.listArtworks.length) return;

    var fragment = document.createDocumentFragment();
    for (var i = start; i < end; i++) {
      var li = createArtworkListItem(state.listArtworks[i]);
      cardImageObserver.observe(li);
      fragment.appendChild(li);
    }
    elements.artworkList.appendChild(fragment);
    state.listPage++;
  }

  function createArtworkListItem(artwork) {
    if (_cardCache[artwork.id]) return _cardCache[artwork.id];
    var li = document.createElement('li');
    li.id = 'artwork-item-' + artwork.id;
    li.className = 'artwork-card';
    li.setAttribute('role', 'option');
    li.setAttribute('data-artwork-id', artwork.id);
    li.setAttribute('tabindex', '-1');
    li.setAttribute('aria-selected', 'false');

    // Card header — thumbnail with category gradient fallback
    var header = document.createElement('div');
    header.className = 'card-header card-header--' + artwork.category;

    var headerImg = document.createElement('img');
    headerImg.className = 'card-header__img';
    headerImg.dataset.src = cropUrl(artwork);
    headerImg.alt = artwork.altText || artwork.name || '';
    headerImg.setAttribute('aria-hidden', 'true');
    headerImg.onerror = function () { console.warn('Image failed to load for', artwork.id, headerImg.src); headerImg.remove(); };
    header.appendChild(headerImg);

    // Category badge overlay
    var badge = document.createElement('span');
    badge.className = 'card-badge card-badge--' + artwork.category;
    badge.textContent = capitalizeCategory(artwork.category);
    badge.setAttribute('aria-hidden', 'true');
    header.appendChild(badge);

    li.appendChild(header);

    // Card body — aria-hidden because the li's aria-label covers all content
    var body = document.createElement('div');
    body.className = 'card-body';
    body.setAttribute('aria-hidden', 'true');

    var name = document.createElement('div');
    name.className = 'card-title';
    name.textContent = artwork.name;

    var meta = document.createElement('div');
    meta.className = 'card-meta';
    var confidence = document.createElement('span');
    var confParts = ['Confidence: ' + Math.round(artwork.confidence * 100) + '%'];
    if (artwork.interestingness) {
      confParts.push('Interestingness: ' + artwork.interestingness);
    }
    confidence.textContent = confParts.join(' · ');
    meta.appendChild(confidence);

    var neighborhood = document.createElement('div');
    neighborhood.className = 'card-neighborhood';
    if (artwork.neighborhood && artwork.neighborhood !== 'Unknown') {
      neighborhood.textContent = 'Neighborhood: ' + artwork.neighborhood;
    }

    body.appendChild(name);
    body.appendChild(neighborhood);
    body.appendChild(meta);
    li.appendChild(body);

    // Build aria-label: title, alt text, neighborhood, confidence, interestingness
    var ariaParts = [];
    if (artwork.name) ariaParts.push(artwork.name);
    if (artwork.altText) ariaParts.push(artwork.altText);
    if (artwork.neighborhood && artwork.neighborhood !== 'Unknown') {
      ariaParts.push('Neighborhood: ' + artwork.neighborhood);
    }
    ariaParts.push('Confidence: ' + Math.round(artwork.confidence * 100) + '%');
    if (artwork.interestingness) {
      ariaParts.push('Interestingness: ' + artwork.interestingness);
    }
    li.setAttribute('aria-label', ariaParts.join(', '));

    li.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        selectArtwork(artwork.id, { fromList: true });
      }
    });

    li.addEventListener('mouseenter', function () {
      UA.Map.showHoverPopup(artwork.id);
      UA.Map.hoverMarker(artwork.id);
    });
    li.addEventListener('mouseleave', function () {
      UA.Map.hideHoverPopup();
      UA.Map.unhoverMarker();
    });

    _cardCache[artwork.id] = li;
    return li;
  }

  var _selectedFromList = false;
  var _scrollToTopOnNextRender = false;

  function selectArtwork(artworkId, opts) {
    if (!artworkId) return;
    _selectedFromList = !!(opts && opts.fromList);
    _openedFromTour = !!(opts && opts.fromTour);

    var artwork = findArtwork(artworkId);
    if (!artwork) return;

    UA.Map.hideHoverPopup(); // the detail panel replaces the hover preview

    UA.Logger.log('artwork_select', {
      artworkId: artworkId,
      artworkName: artwork.name,
      panoramaId: artwork.panoramaId,
      category: artwork.category,
      confidence: artwork.confidence
    });

    // Deselect previous
    if (state.selectedArtworkId) {
      var prevItem = document.getElementById(
        'artwork-item-' + state.selectedArtworkId
      );
      if (prevItem) {
        prevItem.setAttribute('aria-selected', 'false');
        prevItem.removeAttribute('is-selected');
      }
      UA.Map.setActiveMarker(null);
    }

    state.selectedArtworkId = artworkId;

    // Ensure the card is in the DOM.
    var listItem = document.getElementById('artwork-item-' + artworkId);
    if (!listItem) {
      // Render ahead only if the card is within the next few pages; rendering
      // thousands of cards to reach it would freeze the page.
      var MAX_PAGES_AHEAD = 3;
      var listIndex = state.listArtworks.indexOf(artwork);
      if (listIndex >= 0 && listIndex < (state.listPage + MAX_PAGES_AHEAD) * PAGE_SIZE) {
        while (state.listPage * PAGE_SIZE <= listIndex) appendNextPage();
        listItem = document.getElementById('artwork-item-' + artworkId);
      }
    }
    if (!listItem) {
      // Too far down, or not in the current list: show its card at the top instead
      listItem = createArtworkListItem(artwork);
      cardImageObserver.observe(listItem);
      elements.artworkList.insertBefore(listItem, elements.artworkList.firstChild);
    }
    listItem.setAttribute('aria-selected', 'true');
    listItem.setAttribute('is-selected', 'true');
    elements.artworkList.setAttribute('aria-activedescendant', listItem.id);
    // Scroll the card into view after layout settles (rAF ensures newly
    // appended cards have correct geometry before we measure).
    requestAnimationFrame(function () {
      var listRect = elements.artworkList.getBoundingClientRect();
      var itemRect = listItem.getBoundingClientRect();
      if (itemRect.top < listRect.top || itemRect.bottom > listRect.bottom) {
        // Temporarily disable smooth scroll so the jump is instant
        elements.artworkList.style.scrollBehavior = 'auto';
        elements.artworkList.scrollTop += (itemRect.top - listRect.top) - 10;
        elements.artworkList.style.scrollBehavior = '';
      }
    });
    listItem.classList.remove('card--just-selected');
    void listItem.offsetWidth; // force reflow to restart animation
    listItem.classList.add('card--just-selected');

    // Save current map view so we can restore it when the detail panel closes
    preDetailView = UA.Map.getView();

    _preDetailFocus = document.activeElement;
    showDetailPanel(artwork);
    UA.Map.setActiveMarker(artwork.id);
    UA.Map.highlightTourStop(artwork.id);

    // Always zoom in and center the marker on the map
    var _artwork = artwork;
    userMovedMapDuringDetail = false;
    ignoreNextMoveEnd = true;
    setTimeout(function () {
      var style = getComputedStyle(document.documentElement);
      var panelWidth = parseInt(style.getPropertyValue('--detail-panel-width'), 10) || 480;
      var panelRight = parseInt(getComputedStyle(elements.detailPanel).right, 10) || 100;
      // The panel is drawn at --ui-zoom scale, so it covers less of the map
      var uiZoom = parseFloat(style.getPropertyValue('--ui-zoom')) || 1;
      var padding = { top: 0, bottom: 0, left: 0, right: Math.round((panelWidth + panelRight) * uiZoom) };
      if (window.matchMedia(MOBILE_QUERY).matches) {
        // On phones the panel is a bottom sheet: keep the marker above it
        var sheetHeight = Math.min(
          elements.detailPanel.offsetHeight,
          Math.round(elements.mapContainer.clientHeight * 0.7)
        );
        padding = { top: 0, bottom: sheetHeight, left: 0, right: 0 };
      }
      UA.Map.flyTo(_artwork.coordinates, padding);
    }, 50);

  }

  var detailOpenTime = null;
  var detailOpenedFromSpotlight = false;
  var _preDetailFocus = null; // element that had focus before detail opened
  var detailFocusTrapCleanup = null;
  var _openedFromTour = false; // whether the detail panel was opened from a tour stop
  var _detailArtworkId = null; // artwork the detail panel last showed

  function updateDetailConfidence(artwork) {
    if (!artwork) {
      artwork = state.selectedArtworkId ? findArtwork(state.selectedArtworkId) : null;
    }
    if (!artwork || !elements.detailConfidence) return;
    var parts = ['Confidence: ' + Math.round(artwork.confidence * 100) + '%'];
    if (artwork.interestingness) {
      parts.push('Interestingness: ' + artwork.interestingness);
    }
    // Other values (e.g. "uncertain") are left out rather than shown as unreachable
    if (showReachability && artwork.reachability === 'reachable') {
      parts.push('Reachable');
    } else if (showReachability && artwork.reachability === 'not_reachable') {
      parts.push('Not reachable');
    }
    elements.detailConfidence.textContent = parts.join(' · ');
    var srEl = document.getElementById('detail-confidence-sr');
    if (srEl) srEl.textContent = parts.join(', ');
  }

  function showDetailPanel(artwork) {
    detailOpenTime = Date.now();
    UA.Logger.log('detail_open', {
      artworkId: artwork.id,
      panoramaId: artwork.panoramaId,
      category: artwork.category
    });
    elements.detailTitle.textContent = artwork.name;

    var imgUrl = cropUrl(artwork);
    elements.detailImage.alt = 'Short description: ' + (artwork.altText || artwork.name || 'Artwork photo') + ' Long description below.';
    elements.detailImage.src = imgUrl;
    UA.setVisible(elements.detailImage, true);
    UA.setVisible(elements.detailImageSpinner, true);

    // Hide spinner once the image loads (or fails)
    var loadingArtworkId = artwork.id;
    elements.detailImage.onload = function () {
      if (state.selectedArtworkId === loadingArtworkId) {
        UA.setVisible(elements.detailImageSpinner, false);
      }
    };
    elements.detailImage.onerror = function () {
      if (state.selectedArtworkId === loadingArtworkId) {
        UA.setVisible(elements.detailImageSpinner, false);
      }
    };

    elements.detailDescription.textContent = artwork.description;

    var hasNeighborhood = artwork.neighborhood && artwork.neighborhood !== 'Unknown';
    if (hasNeighborhood) {
      elements.detailNeighborhood.textContent = 'Neighborhood: ' + artwork.neighborhood;
    }
    UA.setVisible(elements.detailNeighborhood, hasNeighborhood);

    var categoryText = elements.detailCategory.querySelector('.detail-category-text');
    if (categoryText) {
      categoryText.textContent =
        capitalizeCategory(artwork.category);
    }

    elements.detailCategory.className = 'detail-category filter-icon--' + artwork.category;

    updateDetailConfidence(artwork);

    if (artwork.timestamp) {
      elements.detailTimestamp.textContent = 'Captured: ' + artwork.timestamp;
    }
    UA.setVisible(elements.detailTimestamp, artwork.timestamp);

    // Restore saved vote state instead of resetting
    var existingFeedback = loadAllFeedback()[artwork.id];
    if (existingFeedback && existingFeedback.vote) {
      setFeedbackVoteState(existingFeedback.vote);
    } else {
      setFeedbackVoteState(null);
    }
    updateLikeButton(artwork.id);
    renderFeedbackThread(artwork.id);

    // A comment typed for another artwork must not carry over to this one
    if (_detailArtworkId !== artwork.id) {
      elements.feedbackComment.value = '';
      UA.setVisible(elements.feedbackThanks, false);
    }
    _detailArtworkId = artwork.id;

    // Reset any drag-repositioning so the panel reopens in its default position
    elements.detailPanel.style.removeProperty('--drag-x');
    elements.detailPanel.style.removeProperty('--drag-y');

    UA.setVisible(elements.detailPanel, true);
    elements.detailPanel.classList.add('is-open');

    if (_openedFromTour) {
      var tourTitle = document.getElementById('tour-panel-title');
      if (tourTitle && tourTitle.textContent) {
        UA.Accessibility.announce('Tour: ' + tourTitle.textContent + '. ' + artwork.name);
      }
    }

    // Focus the detail title and trap focus within the dialog.
    // setTimeout gives the browser time to paint after removing the hidden
    // attribute, ensuring .focus() works reliably with screen readers.
    setTimeout(function () {
      // Skip if the panel was closed, or another artwork opened, in the meantime
      if (state.selectedArtworkId !== artwork.id) return;
      elements.detailTitle.focus();
      if (detailFocusTrapCleanup) detailFocusTrapCleanup();
      detailFocusTrapCleanup = UA.Accessibility.trapFocus(elements.detailPanel);
    }, 50);
  }

  function closeDetailPanel() {
    // Several callers don't check first: do nothing unless the panel is open
    if (!elements.detailPanel.classList.contains('is-open')) return;

    if (detailFocusTrapCleanup) {
      detailFocusTrapCleanup();
      detailFocusTrapCleanup = null;
    }
    var durationMs = detailOpenTime ? Date.now() - detailOpenTime : null;
    UA.Logger.log('detail_close', {
      artworkId: state.selectedArtworkId,
      durationMs: durationMs
    });
    detailOpenTime = null;
    var willRestoreView = false;
    if (userMovedMapDuringDetail) {
      // User manually moved the map — stay where they are
      userMovedMapDuringDetail = false;
    } else if (detailOpenedFromSpotlight) {
      detailOpenedFromSpotlight = false;
      UA.Map.zoomToInitialView();
      willRestoreView = true;
    } else if (preDetailView) {
      UA.Map.restoreView(preDetailView);
      willRestoreView = true;
    }
    preDetailView = null;
    elements.detailPanel.classList.remove('is-open');

    var transitionDuration = 200;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      transitionDuration = 0;
    }

    setTimeout(function () {
      // Skip if another artwork was opened during the closing transition
      if (!elements.detailPanel.classList.contains('is-open')) {
        UA.setVisible(elements.detailPanel, false);
      }
    }, transitionDuration);

    if (state.selectedArtworkId) {
      var closedId = state.selectedArtworkId;
      UA.Map.setActiveMarker(null);
      UA.Map.highlightTourStop(null);
      state.selectedArtworkId = null;
      var prevItem = document.getElementById('artwork-item-' + closedId);
      if (prevItem) {
        prevItem.setAttribute('aria-selected', 'false');
        prevItem.removeAttribute('is-selected');
        prevItem.classList.remove('card--just-selected');
      }
      // restoreView/zoomToInitialView triggers moveend → viewport update →
      // onFilterChange, which rebuilds the list with the correct in-view
      // artworks. If no view restore happened, refresh the list now.
      if (!willRestoreView) {
        renderArtworkList(state.filteredArtworks);
      }
      if (!_selectedFromList) {
        _scrollToTopOnNextRender = true;
      }
      _selectedFromList = false;
    }

    // Restore focus to where it was before the detail panel opened
    if (_preDetailFocus && document.contains(_preDetailFocus)) {
      _preDetailFocus.focus();
    } else {
      elements.artworkList.focus();
    }
    _preDetailFocus = null;

    UA.Accessibility.announce('Artwork details closed.');
  }

  /**
   * Called by filters module with two sets:
   *   allFiltered   = category + search matches (controls map markers)
   *   inViewFiltered = category + search + viewport matches (controls sidebar list)
   *   source        = what triggered it: 'viewport', 'filter', 'neighborhood' or 'neighborhood-clear'
   */
  function onFilterChange(allFiltered, inViewFiltered, source) {
    state.filteredArtworks = inViewFiltered;
    state.allFilteredArtworks = allFiltered;

    // Update visual count; only announce to screen readers on filter/search changes
    updateResultsCount(source === 'viewport');

    // Enable "Show All" when filters are active OR not all artworks are in view
    var showAllBtn = document.getElementById('show-all-btn');
    if (showAllBtn) {
      var allInView = !UA.Filters.isFiltered() && inViewFiltered.length >= allFiltered.length;
      showAllBtn.disabled = allInView;
    }

    // The list always shows the matches currently in view, with or without
    // filters. renderArtworkList keeps the selected artwork's card first.
    renderArtworkList(inViewFiltered);

    // Only update map markers when category/search changes, not on pan/zoom.
    // Markers outside the viewport are naturally off-screen; removing and
    // re-adding them on every pan causes visual glitches.
    if (source !== 'viewport') {
      var query = elements.searchInput ? elements.searchInput.value.trim() : '';
      var manuallyUnclustered = elements.clusterToggle && !elements.clusterToggle.classList.contains('is-active');
      if (query) {
          UA.Map.setClusteringEnabled(false);
      } else if (!manuallyUnclustered) {
          UA.Map.setClusteringEnabled(true);
      }
      var visibleArtworkIds = allFiltered.map(function (a) { return a.id; });
      UA.Map.updateVisibleMarkers(visibleArtworkIds);

      // Zoom to fit when a search query or neighborhood filter is active
      var hasNeighborhood = (source === 'neighborhood');
      if ((query || hasNeighborhood) && allFiltered.length > 0) {
        UA.Map.fitMapToMarkers(allFiltered);
      }
    }
  }

  /* ===== Panel Switching ===== */

  function switchPanel(panelName) {
    if (state.activePanel === panelName) {
      return;
    }
    UA.Logger.log('panel_switch', { from: state.activePanel, to: panelName });
    var previousPanel = state.activePanel;
    state.activePanel = panelName;

    // Leaving the tour panel: stop any "pick on map" in progress
    if (previousPanel === 'tour') UA.Tour.onPanelHide();

    // Close detail panel if open
    if (elements.detailPanel && elements.detailPanel.classList.contains('is-open')) {
      closeDetailPanel();
    }

    // Update sidebar nav tabs
    var btns = elements.sidebarNav.querySelectorAll('[role="tab"]');
    for (var i = 0; i < btns.length; i++) {
      var isActive = btns[i].dataset.panel === panelName;
      btns[i].classList.toggle('is-active', isActive);
      btns[i].setAttribute('aria-selected', String(isActive));
      btns[i].setAttribute('tabindex', isActive ? '0' : '-1');
    }

    // Switch panels (no DOM removal — state is preserved)
    Object.keys(elements.panels).forEach(function (key) {
      elements.panels[key].classList.toggle('is-active', key === panelName);
    });

    // Refresh profile when switching to it
    if (panelName === 'profile') {
      renderProfileLikes();
      renderProfileTours();
    }

    // Expose active panel to CSS for map control dimming
    document.getElementById('map-container').dataset.activePanel = panelName;

    // Disable dimmed map controls so they can't be tabbed to
    var spotlightBtn = document.getElementById('spotlight-btn');
    var spotlightRefresh = document.getElementById('spotlight-refresh');
    if (panelName === 'tour') {
      // Turn spotlight off first: a disabled button ignores click()
      if (spotlightBtn && spotlightBtn.getAttribute('aria-pressed') === 'true') {
        spotlightBtn.click();
      }
      if (spotlightBtn) spotlightBtn.disabled = true;
      if (spotlightRefresh) spotlightRefresh.disabled = true;
    } else {
      if (spotlightBtn) spotlightBtn.disabled = false;
      // spotlight-refresh stays disabled unless spotlight is active
      if (spotlightRefresh && spotlightBtn && spotlightBtn.getAttribute('aria-pressed') === 'true') {
        spotlightRefresh.disabled = false;
      }
    }

    // Show/hide tour visualization based on active panel
    UA.Map.setTourLayersVisible(panelName === 'tour');

    if (panelName === 'tour') {
      // Reset form fields when arriving at tour panel (if no active tour)
      if (!UA.Tour.isActive()) {
        UA.Tour.resetForm();
      }
      // Notify tour module so it can resize the mini-map if visible
      UA.Tour.onPanelShow();
    }

    // On mobile, expand sidebar when switching panels
    if (window.matchMedia(MOBILE_QUERY).matches) {
      setSidebarExpanded(true);
    }

    // Move focus to the new panel so screen reader users land in the content
    var activePanel = elements.panels[panelName];
    if (activePanel) activePanel.focus();
  }

  /* ===== Profile: Liked Artworks ===== */

  var _likesCache = null; // In-memory cache; null means unloaded

  function loadLikes() {
    if (_likesCache) return _likesCache;
    try {
      _likesCache = JSON.parse(localStorage.getItem(STORAGE.likes)) || {};
    } catch (e) {
      _likesCache = {};
    }
    return _likesCache;
  }

  function saveLike(artworkId) {
    var likes = loadLikes();
    var artwork = findArtwork(artworkId);
    if (!artwork) return;
    likes[artworkId] = {
      name: artwork.name,
      category: artwork.category,
      panoramaId: artwork.panoramaId,
      timestamp: new Date().toISOString()
    };
    localStorage.setItem(STORAGE.likes, JSON.stringify(likes));
  }

  function removeLike(artworkId) {
    var likes = loadLikes();
    delete likes[artworkId];
    localStorage.setItem(STORAGE.likes, JSON.stringify(likes));
  }

  function isLiked(artworkId) {
    return !!loadLikes()[artworkId];
  }

  function updateLikeButton(artworkId) {
    if (!artworkId) return;

    var btn = document.getElementById('like-btn');
    if (!btn) return;

    var liked = isLiked(artworkId);
    btn.classList.toggle('is-liked', liked);
    btn.setAttribute('aria-pressed', String(liked));
    var textEl = btn.querySelector('.like-btn__text');
    if (textEl) {
      textEl.textContent = liked ? 'Favorited' : 'Favorite';
    }
  }
  
  function toggleLike() {
    if (!state.selectedArtworkId) return;
    if (isLiked(state.selectedArtworkId)) {
      removeLike(state.selectedArtworkId);
    } else {
      saveLike(state.selectedArtworkId);
    }

    var nowLiked = isLiked(state.selectedArtworkId);
    updateLikeButton(state.selectedArtworkId);
    UA.Accessibility.announce(nowLiked ? 'Added to favorites.' : 'Removed from favorites.');

    // Heart bounce animation
    if (nowLiked) {
      var btn = elements.likeBtn;
      btn.classList.add('is-bouncing');
      btn.addEventListener('animationend', function () {
        btn.classList.remove('is-bouncing');
      }, { once: true });
      showToast('Added to favorites');
    } else {
      showToast('Removed from favorites');
    }

    renderProfileLikes();

    try {
      var likedArtwork = findArtwork(state.selectedArtworkId);
      UA.Logger.log('like_toggle', {
        artworkId: state.selectedArtworkId,
        artworkName: likedArtwork ? likedArtwork.name : null,
        liked: isLiked(state.selectedArtworkId)
      });
    } catch (e) { console.warn('Logger error:', e); }
  }

  function findArtwork(artworkId) {
    return _artworkMap[artworkId] || null;
  }


  function renderProfileLikes() {
    var likes = loadLikes();
    var ids = Object.keys(likes);
    elements.profileLikedList.innerHTML = '';

    UA.setVisible(elements.profileLikedEmpty, ids.length === 0);
    if (ids.length === 0) return;

    var fragment = document.createDocumentFragment();
    ids.reverse();
    ids.forEach(function (id) {
      var data = likes[id];
      var likedArtworkObj = findArtwork(id);

      var li = document.createElement('li');
      li.setAttribute('data-artwork-id', id);
      li.setAttribute('tabindex', '-1');
      li.setAttribute('role', 'button');
      li.setAttribute('aria-label', data.name + ', ' + capitalizeCategory(data.category));

      // Card header (image or gradient fallback)
      var header = document.createElement('div');
      header.className = 'card-header card-header--' + data.category;

      if (data.panoramaId && likedArtworkObj) {
        var img = document.createElement('img');
        img.className = 'card-header__img';
        img.src = cropUrl(likedArtworkObj);
        img.alt = data.name;
        img.loading = 'lazy';
        img.onerror = function () { img.style.display = 'none'; };
        header.appendChild(img);
      }

      var badge = document.createElement('span');
      badge.className = 'card-badge card-badge--' + data.category;
      badge.textContent = capitalizeCategory(data.category);
      header.appendChild(badge);

      var removeBtn = createRemoveBtn('Remove ' + data.name + ' from likes', function () {
        removeLike(id);
        renderProfileLikes();
      });
      // Card body
      var body = document.createElement('div');
      body.className = 'card-body';
      var title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = data.name;
      body.appendChild(title);
      if (likedArtworkObj && likedArtworkObj.neighborhood && likedArtworkObj.neighborhood !== 'Unknown') {
        var metaEl = document.createElement('div');
        metaEl.className = 'card-description';
        metaEl.textContent = likedArtworkObj.neighborhood;
        body.appendChild(metaEl);
      }

      li.appendChild(header);
      li.appendChild(body);
      li.appendChild(removeBtn);

      li.addEventListener('click', (function (artId) {
        // Switch first: switching panels closes any open detail panel
        return function () { switchPanel('search'); selectArtwork(artId); };
      }(id)));
      li.addEventListener('keydown', (function (artId) {
        return function (e) {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            switchPanel('search');
            selectArtwork(artId);
          }
        };
      }(id)));

      fragment.appendChild(li);
    });
    elements.profileLikedList.appendChild(fragment);
  }

  /* ===== Profile: Saved Tours ===== */

  function loadSavedTours() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE.savedTours)) || [];
    } catch (e) {
      return [];
    }
  }

  function saveTour(tourData) {
    var tours = loadSavedTours();
    tours.push(tourData);
    localStorage.setItem(STORAGE.savedTours, JSON.stringify(tours));
    showToast('Tour saved');
  }

  function removeSavedTour(index) {
    var tours = loadSavedTours();
    tours.splice(index, 1);
    localStorage.setItem(STORAGE.savedTours, JSON.stringify(tours));
  }

  function renderProfileTours() {
    var tours = loadSavedTours();
    elements.profileToursList.innerHTML = '';

    UA.setVisible(elements.profileToursEmpty, tours.length === 0);
    if (tours.length === 0) return;

    var fragment = document.createDocumentFragment();
    for (var idx = tours.length - 1; idx >= 0; idx--) {
      var tour = tours[idx];
      var li = document.createElement('li');
      li.setAttribute('tabindex', '-1');
      li.setAttribute('role', 'button');
      li.setAttribute('aria-label', 'View tour: ' + tour.name + ', ' + tour.stops + ' stops');

      if (tour.routeGeometry) {
        li.addEventListener('click', (function (savedTour) {
          return function () {
            switchPanel('tour');
            UA.Tour.restoreTour(savedTour);
          };
        }(tour)));
        li.addEventListener('keydown', (function (savedTour) {
          return function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              switchPanel('tour');
              UA.Tour.restoreTour(savedTour);
            }
          };
        }(tour)));
      }

      // Card header — use first stop's artwork image as thumbnail
      var header = document.createElement('div');
      header.className = 'card-header card-header--tour';
      var firstArtwork = tour.artworkIds && tour.artworkIds.length > 0
        ? findArtwork(tour.artworkIds[0]) : null;
      if (firstArtwork) {
        var img = document.createElement('img');
        img.className = 'card-header__img';
        img.src = cropUrl(firstArtwork);
        img.alt = tour.name;
        img.loading = 'lazy';
        img.onerror = function () { img.style.display = 'none'; };
        header.appendChild(img);
      }

      var badge = document.createElement('span');
      badge.className = 'card-badge card-badge--tour';
      badge.textContent = tour.stops + ' stops';
      header.appendChild(badge);

      // Card body
      var body = document.createElement('div');
      body.className = 'card-body';
      var title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = tour.name;
      body.appendChild(title);
      var meta = document.createElement('div');
      meta.className = 'card-description';
      meta.textContent = '~' + tour.duration + ' min, ' + tour.distance;
      body.appendChild(meta);

      // Capture idx per iteration; the shared loop variable is -1 by click time
      var removeBtn = createRemoveBtn('Remove saved tour', (function (tourIndex) {
        return function () {
          removeSavedTour(tourIndex);
          renderProfileTours();
        };
      }(idx)));

      li.appendChild(header);
      li.appendChild(body);
      li.appendChild(removeBtn);
      fragment.appendChild(li);
    }
    elements.profileToursList.appendChild(fragment);
  }

  /* ===== Feedback ===== */


  function loadAllFeedback() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE.feedback)) || {};
    } catch (e) {
      return {};
    }
  }

  function saveFeedback(artworkId, vote, comment) {
    var all = loadAllFeedback();
    all[artworkId] = { vote: vote, comment: comment, timestamp: new Date().toISOString() };
    localStorage.setItem(STORAGE.feedback, JSON.stringify(all));
  }

  function setFeedbackVoteState(activeVote) {
    var upBtn = elements.feedbackUp;
    var downBtn = elements.feedbackDown;
    if (!upBtn || !downBtn) return;

    [['up', upBtn], ['down', downBtn]].forEach(function (pair) {
      var isActive = activeVote === pair[0];
      pair[1].classList.toggle('is-selected', isActive);
      pair[1].setAttribute('aria-pressed', String(isActive));
    });
  }

  function handleFeedbackVote(vote) {
    if (!state.selectedArtworkId) return;
    var btn = vote === 'up' ? elements.feedbackUp : elements.feedbackDown;
    var wasSelected = btn.classList.contains('is-selected');
    var existing = loadAllFeedback()[state.selectedArtworkId];
    var existingComment = (existing && existing.comment) || '';

    if (wasSelected) {
      setFeedbackVoteState(null);
      if (existingComment) {
        saveFeedback(state.selectedArtworkId, null, existingComment);
      } else {
        // No vote and no comment — remove entry entirely
        var all = loadAllFeedback();
        delete all[state.selectedArtworkId];
        localStorage.setItem(STORAGE.feedback, JSON.stringify(all));
      }
      UA.Accessibility.announce('Vote cleared.');
    } else {
      setFeedbackVoteState(vote);
      saveFeedback(state.selectedArtworkId, vote, existingComment);
      UA.Accessibility.announce(vote === 'up' ? 'Correct detection selected.' : 'Incorrect detection selected.');
    }
    UA.setVisible(elements.feedbackThanks, false);
    renderFeedbackThread(state.selectedArtworkId);

    try {
      UA.Logger.log('feedback_vote', {
        artworkId: state.selectedArtworkId,
        vote: wasSelected ? null : vote
      });
    } catch (e) { console.warn('Logger error:', e); }
  }

  function handleFeedbackSubmit() {
    if (!state.selectedArtworkId) return;
    var vote = elements.feedbackUp.classList.contains('is-selected') ? 'up' :
               elements.feedbackDown.classList.contains('is-selected') ? 'down' : null;
              
    var comment = elements.feedbackComment.value.trim();
    
    if (!vote && !comment) return;

    // An empty box keeps the previously saved comment instead of erasing it
    var previous = loadAllFeedback()[state.selectedArtworkId];
    var savedComment = comment || (previous && previous.comment) || '';
    saveFeedback(state.selectedArtworkId, vote, savedComment);

    elements.feedbackComment.value = '';

    if (comment) {
      UA.setVisible(elements.feedbackThanks, true);
      setTimeout(function () {
        UA.setVisible(elements.feedbackThanks, false);
      }, 3000);
    }

    renderFeedbackThread(state.selectedArtworkId);

    try {
      UA.Logger.log('feedback_submit', {
        artworkId: state.selectedArtworkId,
        vote: vote,
        comment: comment
      });
    } catch (e) { console.warn('Logger error:', e); }
  }

  function renderFeedbackThread(artworkId) {
    var all = loadAllFeedback();
    var entry = all[artworkId];
    var thread = elements.feedbackThread;
    thread.innerHTML = '';

    var hasComment = entry && entry.comment && entry.comment.trim() !== '';
    UA.setVisible(thread, hasComment);
    if (!hasComment) return;

    var li = document.createElement('li');
    li.className = 'feedback-thread__entry';

    if (entry.vote) {
      var header = document.createElement('div');
      header.className = 'feedback-thread__header';

      var voteSpan = document.createElement('span');
      voteSpan.className = 'feedback-thread__vote';
      voteSpan.setAttribute('aria-hidden', 'true');
      voteSpan.textContent = entry.vote === 'up' ? '👍' : '👎';

      var label = document.createElement('span');
      label.className = 'feedback-thread__label';
      label.textContent = entry.vote === 'up' ? 'Correct detection' : 'Incorrect detection';

      header.appendChild(voteSpan);
      header.appendChild(label);
      li.appendChild(header);
    }

    var p = document.createElement('p');
    p.className = 'feedback-thread__comment';
    p.textContent = entry.comment;
    li.appendChild(p);

    thread.appendChild(li);
  }

  function setViewMode(listEl, listBtn, gridBtn, mode) {
    listEl.classList.toggle('is-grid', mode === 'grid');
    setToggleState(listBtn, gridBtn, mode === 'list');
  }

  function bindEvents() {
    // Liked artworks view toggle
    elements.likedViewListBtn.addEventListener('click', function () { setViewMode(elements.profileLikedList, elements.likedViewListBtn, elements.likedViewGridBtn, 'list'); });
    elements.likedViewGridBtn.addEventListener('click', function () { setViewMode(elements.profileLikedList, elements.likedViewListBtn, elements.likedViewGridBtn, 'grid'); });

    // Saved tours view toggle
    elements.toursViewListBtn.addEventListener('click', function () { setViewMode(elements.profileToursList, elements.toursViewListBtn, elements.toursViewGridBtn, 'list'); });
    elements.toursViewGridBtn.addEventListener('click', function () { setViewMode(elements.profileToursList, elements.toursViewListBtn, elements.toursViewGridBtn, 'grid'); });

    // Profile lists: arrow-key navigation
    elements.profileLikedList.addEventListener('keydown', function (e) {
      UA.Accessibility.handleProfileListKeyboard(e, elements.profileLikedList);
    });
    elements.profileToursList.addEventListener('keydown', function (e) {
      UA.Accessibility.handleProfileListKeyboard(e, elements.profileToursList);
    });

    // Filter section collapse/expand toggle
    var filterSection = document.getElementById('filter-section');
    if (filterSection) {
      var filterToggleBtn = filterSection.querySelector('.tour-section__heading-btn');
      if (filterToggleBtn) {
        filterToggleBtn.addEventListener('click', function () {
          var isCollapsed = filterSection.classList.toggle('is-collapsed');
          filterToggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
        });
      }
    }

    // Skip links: focus the target without scrolling the sidebar
    document.querySelectorAll('.skip-link').forEach(function (link) {
      link.addEventListener('click', function (e) {
        e.preventDefault();
        // Switch panel if the skip link targets one
        var panelName = link.dataset.switchPanel;
        if (panelName) {
          if (state.activePanel !== panelName) {
            switchPanel(panelName);
          }
          // Focus a specific target within the panel, or the panel itself
          var focusId = link.dataset.focusTarget;
          var focusEl = focusId ? document.getElementById(focusId) : document.getElementById('panel-' + panelName);
          if (focusEl) {
            if (!focusEl.hasAttribute('tabindex')) {
              focusEl.setAttribute('tabindex', '-1');
            }
            focusEl.focus({ preventScroll: true });
          }
          return;
        }
        var targetId = link.getAttribute('href').slice(1);
        var target = document.getElementById(targetId);
        if (!target) return;
        // Auto-expand collapsible sections when skip-linked to
        if (target.classList.contains('is-collapsed')) {
          target.classList.remove('is-collapsed');
          var btn = target.querySelector('.tour-section__heading-btn');
          if (btn) btn.setAttribute('aria-expanded', 'true');
        }
        if (!target.hasAttribute('tabindex')) {
          target.setAttribute('tabindex', '-1');
        }
        target.focus({ preventScroll: true });
      });
    });

    function applySort() {
      UA.setVisible(elements.artworkLoading, true);
      setTimeout(function () {
        renderArtworkList(state.filteredArtworks);
        UA.setVisible(elements.artworkLoading, false);
        var label = elements.sortSelect.options[elements.sortSelect.selectedIndex].text;
        var dirLabel = state.sortDir === 'asc'
          ? (state.sortField === 'name' ? 'A–Z' : 'ascending')
          : (state.sortField === 'name' ? 'Z–A' : 'descending');
        UA.Accessibility.announce('Sorted by ' + label + ', ' + dirLabel + '.');
      }, 0);
    }

    function updateSortDirBtn() {
      var btn = elements.sortDirBtn;
      var isName = state.sortField === 'name';
      var isAsc = state.sortDir === 'asc';
      var svg;
      if (isName) {
        svg = isAsc
          ? '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><text x="2" y="7" fill="currentColor" stroke="none" font-size="6" font-weight="700" font-family="sans-serif">A</text><text x="2" y="14" fill="currentColor" stroke="none" font-size="6" font-weight="700" font-family="sans-serif" opacity="0.5">Z</text><path d="M12 3v10M9 9l3 4 3-4"/></svg>'
          : '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><text x="2" y="7" fill="currentColor" stroke="none" font-size="6" font-weight="700" font-family="sans-serif">Z</text><text x="2" y="14" fill="currentColor" stroke="none" font-size="6" font-weight="700" font-family="sans-serif" opacity="0.5">A</text><path d="M12 3v10M9 9l3 4 3-4"/></svg>';
      } else {
        svg = isAsc
          ? '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V3M4 7l4-4 4 4"/></svg>'
          : '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v10M4 9l4 4 4-4"/></svg>';
      }
      btn.innerHTML = svg;
      btn.setAttribute('aria-label', 'Sort ' + (isName ? (isAsc ? 'A to Z' : 'Z to A') : (isAsc ? 'ascending' : 'descending')));
    }

    elements.sortSelect.addEventListener('change', function () {
      state.sortField = elements.sortSelect.value;
      // Default direction: desc for numeric fields, asc for name
      state.sortDir = state.sortField === 'name' ? 'asc' : 'desc';
      updateSortDirBtn();
      applySort();
    });

    elements.sortDirBtn.addEventListener('click', function () {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      updateSortDirBtn();
      applySort();
    });

    elements.artworkList.addEventListener('scroll', function () {
      // Cards move under a still cursor without firing mouseleave: drop the hover
      UA.Map.hideHoverPopup();
      UA.Map.unhoverMarker();
      var el = elements.artworkList;
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 200) {
        appendNextPage();
      }
    });

    // On mobile the whole search panel scrolls, not the list: page from there too
    var searchContent = elements.panels.search.querySelector('.sidebar-content');
    if (searchContent) {
      searchContent.addEventListener('scroll', function () {
        if (searchContent.scrollTop + searchContent.clientHeight >= searchContent.scrollHeight - 200) {
          appendNextPage();
        }
      });
    }

    elements.artworkList.addEventListener('click', function (e) {
      var item = e.target.closest('.artwork-card');
      if (item) selectArtwork(item.dataset.artworkId, { fromList: true });
    });

    elements.artworkList.addEventListener('keydown', function (e) {
      UA.Accessibility.handleListKeyboard(
        e,
        elements.artworkList,
        function (artworkId) { selectArtwork(artworkId, { fromList: true }); }
      );
    });

    elements.detailClose.addEventListener('click', closeDetailPanel);

    // Drag-to-move for detail panel
    // The drag offset is applied through the CSS variables --drag-x / --drag-y,
    // which the panel's transform in styles.css adds to its normal position.
    (function () {
      var dragHandle = document.getElementById('detail-drag-handle');
      if (!dragHandle) return;
      var panel = elements.detailPanel;
      var startMouseX, startMouseY, startDragX, startDragY;
      var didDrag = false;

      function applyDragOffset(dx, dy) {
        panel.style.setProperty('--drag-x', dx + 'px');
        panel.style.setProperty('--drag-y', dy + 'px');
      }

      function onMouseMove(e) {
        didDrag = true;
        // Mouse distances are in screen pixels; the panel's offset is in its own
        // --ui-zoom-scaled pixels, so convert or the panel lags the cursor
        var uiZoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
        var dx = startDragX + (e.clientX - startMouseX) / uiZoom;
        var dy = startDragY + (e.clientY - startMouseY) / uiZoom;
        applyDragOffset(dx, dy);
      }

      function onMouseUp() {
        panel.classList.remove('is-dragging');
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        if (didDrag) panelJustDragged = true;
      }

      dragHandle.addEventListener('mousedown', function (e) {
        e.preventDefault();
        didDrag = false;
        startMouseX = e.clientX;
        startMouseY = e.clientY;
        // Continue from wherever panel was previously dragged to
        startDragX = parseFloat(panel.style.getPropertyValue('--drag-x')) || 0;
        startDragY = parseFloat(panel.style.getPropertyValue('--drag-y')) || 0;
        panel.classList.add('is-dragging');
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
      });

    }());

    var spotlightBtn = document.getElementById('spotlight-btn');
    var spotlightRefresh = document.getElementById('spotlight-refresh');
    var spotlightOn = false;

    function setSpotlight(on) {
      spotlightOn = on;
      spotlightBtn.classList.toggle('is-active', on);
      spotlightBtn.setAttribute('aria-pressed', String(on));
      spotlightRefresh.disabled = !on;
      spotlightRefresh.setAttribute('aria-disabled', String(!on));
      if (on) {
        closeDetailPanel();
        UA.Map.pinPopup(function (artworkId) {
          detailOpenedFromSpotlight = true;
          selectArtwork(artworkId);
        });
      } else {
        UA.Map.clearSpotlight();
      }
    }

    if (spotlightBtn) {
      spotlightBtn.addEventListener('click', function () {
        setSpotlight(!spotlightOn);
      });
    }

    if (spotlightRefresh) {
      spotlightRefresh.addEventListener('click', function () {
        UA.Map.pinPopup(function (artworkId) {
          detailOpenedFromSpotlight = true;
          selectArtwork(artworkId);
        });
      });
    }

    // POI toggle (settings panel)
    var poiOffBtn = document.getElementById('poi-off-btn');
    var poiOnBtn  = document.getElementById('poi-on-btn');
    if (poiOffBtn && poiOnBtn) {
      function setPOIState(show) {
        setToggleState(poiOffBtn, poiOnBtn, !show);
        UA.Map.togglePOIs(show);
      }
      poiOffBtn.addEventListener('click', function () { setPOIState(false); });
      poiOnBtn.addEventListener('click',  function () { setPOIState(true); });
    }

    // Start mode toggle (clustered vs unclustered)
    var startUnclusteredBtn = document.getElementById('start-unclustered-btn');
    var startClusteredBtn   = document.getElementById('start-clustered-btn');
    if (startUnclusteredBtn && startClusteredBtn) {
      var savedStartClustered = localStorage.getItem(STORAGE.startClustered) === 'true';
      setToggleState(startUnclusteredBtn, startClusteredBtn, !savedStartClustered);

      startUnclusteredBtn.addEventListener('click', function () {
        setToggleState(startUnclusteredBtn, startClusteredBtn, true);
        localStorage.setItem(STORAGE.startClustered, 'false');
        syncClusterState(false);
      });
      startClusteredBtn.addEventListener('click', function () {
        setToggleState(startUnclusteredBtn, startClusteredBtn, false);
        localStorage.setItem(STORAGE.startClustered, 'true');
        syncClusterState(true);
      });
    }

    // Show All button — reset filters and zoom to full extent
    var showAllBtn = document.getElementById('show-all-btn');
    if (showAllBtn) {
      showAllBtn.addEventListener('click', function () {
        UA.Filters.resetAll();
        UA.Map.zoomToInitialView();
        _scrollToTopOnNextRender = true;
        UA.Accessibility.announce('All filters cleared. Showing all artworks.');
      });
    }

    // Reachability toggle
    var reachOffBtn = document.getElementById('reach-off-btn');
    var reachOnBtn  = document.getElementById('reach-on-btn');
    if (reachOffBtn && reachOnBtn) {
      var savedReach = localStorage.getItem(STORAGE.reachability);
      showReachability = savedReach !== 'false'; // default on
      setToggleState(reachOffBtn, reachOnBtn, !showReachability);

      reachOffBtn.addEventListener('click', function () {
        showReachability = false;
        setToggleState(reachOffBtn, reachOnBtn, true);
        localStorage.setItem(STORAGE.reachability, 'false');
        updateDetailConfidence();
      });
      reachOnBtn.addEventListener('click', function () {
        showReachability = true;
        setToggleState(reachOffBtn, reachOnBtn, false);
        localStorage.setItem(STORAGE.reachability, 'true');
        updateDetailConfidence();
      });
    }

    // Text size slider
    var textScaleValues = [0.8, 1, 1.2, 1.45];
    var textSizeLabels = ['Small', 'Medium', 'Large', 'Extra Large'];
    var textSizeSlider = document.getElementById('text-size-slider');
    function applyTextSize(idx) {
      document.documentElement.style.setProperty('--font-scale', String(textScaleValues[idx]));
      if (textSizeSlider) {
        textSizeSlider.value = String(idx);
        textSizeSlider.setAttribute('aria-valuetext', textSizeLabels[idx]);
      }
      localStorage.setItem(STORAGE.textSize, String(idx));
    }
    var savedTextSize = parseInt(localStorage.getItem(STORAGE.textSize), 10);
    applyTextSize(!isNaN(savedTextSize) && savedTextSize >= 0 && savedTextSize <= 3 ? savedTextSize : 1);
    if (textSizeSlider) {
      textSizeSlider.addEventListener('input', function () {
        applyTextSize(parseInt(textSizeSlider.value, 10));
      });
      textSizeSlider.addEventListener('keydown', function (e) {
        var dir = 0;
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') dir = 1;
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') dir = -1;
        if (dir !== 0) {
          e.preventDefault();
          var val = parseInt(textSizeSlider.value, 10) + dir;
          val = Math.max(0, Math.min(3, val));
          textSizeSlider.value = String(val);
          applyTextSize(val);
        }
      });
    }

    function syncClusterState(enabled) {
      UA.Map.setClusteringEnabled(enabled);

      // Sync map cluster button
      if (elements.clusterToggle) {
        elements.clusterToggle.classList.toggle('is-active', enabled);
        elements.clusterToggle.setAttribute('aria-pressed', String(enabled));
        elements.clusterToggle.querySelector('span').textContent = enabled ? 'Uncluster' : 'Cluster';
      }

      // Sync settings toggle
      var uncBtn = document.getElementById('start-unclustered-btn');
      var clBtn = document.getElementById('start-clustered-btn');
      if (uncBtn && clBtn) {
        setToggleState(uncBtn, clBtn, !enabled);
      }
      localStorage.setItem(STORAGE.startClustered, String(enabled));
    }

    if (elements.clusterToggle) {
      elements.clusterToggle.addEventListener('click', function () {
        var isActive = !elements.clusterToggle.classList.contains('is-active');
        syncClusterState(isActive);
      });

      document.addEventListener('mapZoomChanged', function (e) {
        var tooClose = e.detail.rawZoom >= 14;
        elements.clusterToggle.disabled = tooClose;
        elements.clusterToggle.setAttribute('aria-disabled', String(tooClose));
        elements.clusterToggle.title = tooClose ? 'Zoom out to use clustering' : '';
      });
    }

    document.addEventListener('click', function (e) {
      if (panelJustDragged) {
        panelJustDragged = false;
        return;
      }
      // Close settings overlay on outside click
      if (elements.settingsOverlay && !elements.settingsOverlay.hidden &&
          !elements.headerSettingsPopup.contains(e.target) &&
          !elements.headerSettingsBtn.contains(e.target)) {
        closeSettings();
      }
      if (state.selectedArtworkId &&
          !elements.detailPanel.contains(e.target) &&
          !elements.mapContainer.contains(e.target) &&
          !elements.sidebar.contains(e.target)) {
        closeDetailPanel();
      }
    });

    // Like / Favorite
    elements.likeBtn.addEventListener('click', toggleLike);

    // Feedback
    elements.feedbackUp.addEventListener('click', function () { handleFeedbackVote('up'); });
    elements.feedbackDown.addEventListener('click', function () { handleFeedbackVote('down'); });
    elements.feedbackSubmit.addEventListener('click', handleFeedbackSubmit);

    if (elements.sidebarToggle) {
      elements.sidebarToggle.addEventListener('click', toggleSidebar);
    }

    // Sidebar nav tab switching
    elements.sidebarNav.addEventListener('click', function (e) {
      var btn = e.target.closest('[role="tab"]');
      if (btn && btn.dataset.panel) {
        // On mobile, tapping the current tab reopens a collapsed sidebar
        if (btn.dataset.panel === state.activePanel &&
            window.matchMedia(MOBILE_QUERY).matches) {
          setSidebarExpanded(true);
        }
        switchPanel(btn.dataset.panel);
      }
    });

    // Arrow key navigation between tabs
    elements.sidebarNav.addEventListener('keydown', function (e) {
      var tabs = elements.sidebarNav.querySelectorAll('[role="tab"]');
      var current = -1;
      for (var i = 0; i < tabs.length; i++) {
        if (tabs[i] === document.activeElement) { current = i; break; }
      }
      if (current < 0) return;

      var next = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        next = (current + 1) % tabs.length;
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        next = (current - 1 + tabs.length) % tabs.length;
      } else if (e.key === 'Home') {
        e.preventDefault();
        next = 0;
      } else if (e.key === 'End') {
        e.preventDefault();
        next = tabs.length - 1;
      }

      if (next >= 0) {
        switchPanel(tabs[next].dataset.panel);
        tabs[next].focus();
      }
    });

    // Settings popup toggle
    var settingsFocusTrapCleanup = null;

    function openSettings() {
      elements.settingsOverlay.hidden = false;
      elements.headerSettingsBtn.setAttribute('aria-expanded', 'true');
      settingsFocusTrapCleanup = UA.Accessibility.trapFocus(elements.headerSettingsPopup);
      var closeBtn = elements.headerSettingsPopup.querySelector('.settings-popup__close');
      if (closeBtn) closeBtn.focus();
    }

    function closeSettings() {
      elements.settingsOverlay.hidden = true;
      elements.headerSettingsBtn.setAttribute('aria-expanded', 'false');
      if (settingsFocusTrapCleanup) {
        settingsFocusTrapCleanup();
        settingsFocusTrapCleanup = null;
      }
      elements.headerSettingsBtn.focus();
    }

    if (elements.headerSettingsBtn) {
      elements.headerSettingsBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (elements.settingsOverlay.hidden) {
          openSettings();
        } else {
          closeSettings();
        }
      });
      // Close when clicking the backdrop (but not the popup itself)
      elements.settingsOverlay.addEventListener('click', function (e) {
        if (e.target === elements.settingsOverlay) closeSettings();
      });
      // Close button inside the modal
      var settingsCloseBtn = document.querySelector('.settings-popup__close');
      if (settingsCloseBtn) {
        settingsCloseBtn.addEventListener('click', closeSettings);
      }
    }

    // Export log button (commented out in index.html by default)
    var exportBtn = document.getElementById('export-log');
    if (exportBtn) {
      exportBtn.addEventListener('click', function () {
        UA.Logger.log('log_export', { entryCount: UA.Logger.getLogs().length });
        UA.Logger.exportJSON();
      });
    }

    document.addEventListener('artworkSelected', function (e) {
      selectArtwork(e.detail.artworkId);
    });

    // Tour itinerary stop clicks and keyboard activation
    var tourItinerary = document.getElementById('tour-itinerary');
    if (tourItinerary) {
      // Logging only: each row's own handlers in tour.js open the stop and move
      // the map. Moving it here too started a second, competing animation.
      function logStop(stop) {
        if (!stop || !stop.dataset.artworkId) return;
        UA.Logger.log('tour_stop_clicked', {
          artworkId: stop.dataset.artworkId,
          stopNumber: stop.dataset.stopNumber ? parseInt(stop.dataset.stopNumber, 10) : null
        });
      }

      tourItinerary.addEventListener('click', function (e) {
        logStop(e.target.closest('.tour-stop'));
      });
      tourItinerary.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') logStop(e.target.closest('.tour-stop'));
      });
    }

    // Sync sidebar list with map viewport
    document.addEventListener('viewportChanged', function (e) {
      // Detect user-initiated map movement while detail panel is open
      var detailOpen = elements.detailPanel && elements.detailPanel.classList.contains('is-open');
      if (detailOpen) {
        if (ignoreNextMoveEnd) {
          ignoreNextMoveEnd = false;
        } else {
          userMovedMapDuringDetail = true;
          preDetailView = null;
        }
      }
      UA.Filters.setVisibleArtworkIds(e.detail.visibleArtworkIds);
    });

    var lightbox = document.getElementById('image-lightbox');
    if (lightbox) {
      var lightboxImg = lightbox.querySelector('.lightbox__img');
      var lightboxClose = lightbox.querySelector('.lightbox__close');
      var zoomBtn = document.getElementById('detail-image-zoom');
    }

    var lightboxTrapCleanup = null;

    function openLightbox() {
      var artwork = findArtwork(state.selectedArtworkId);
      if (!artwork) return;

      lightboxImg.src = elements.detailImage.src;
      lightboxImg.alt = artwork.altText || artwork.name || 'Artwork image';
      lightbox.setAttribute('aria-label', 'Full size image: ' + (artwork.name || 'artwork'));

      // Scale the image to fill 90vw × 80vh while preserving aspect ratio.
      // We set explicit width/height on the <img> so border-radius clips correctly.
      var natW = elements.detailImage.naturalWidth || 400;
      var natH = elements.detailImage.naturalHeight || 300;
      var maxW = window.innerWidth * 0.9;
      var maxH = window.innerHeight * 0.8;
      var scale = Math.min(maxW / natW, maxH / natH);
      lightboxImg.style.width = Math.round(natW * scale) + 'px';
      lightboxImg.style.height = Math.round(natH * scale) + 'px';

      UA.setVisible(lightbox, true);
      lightboxClose.focus();
      lightboxTrapCleanup = UA.Accessibility.trapFocus(lightbox);
    }

    function closeLightbox() {
      if (lightboxTrapCleanup) {
        lightboxTrapCleanup();
        lightboxTrapCleanup = null;
      }
      UA.setVisible(lightbox, false);
      lightboxImg.src = '';
      zoomBtn.focus();
    }

    zoomBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      openLightbox();
    });
    elements.detailImage.addEventListener('click', function (e) {
      e.stopPropagation();
      openLightbox();
    });
    elements.detailImage.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openLightbox();
      }
    });
    elements.detailImage.setAttribute('tabindex', '0');
    elements.detailImage.setAttribute('role', 'button');
    elements.detailImage.style.cursor = 'zoom-in';
    lightbox.addEventListener('click', function (e) {
      e.stopPropagation();
      closeLightbox();
    });
    lightboxClose.addEventListener('click', function (e) {
      e.stopPropagation();
      closeLightbox();
    });
    lightboxImg.addEventListener('click', function (e) {
      e.stopPropagation();
      closeLightbox();
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (lightbox && !lightbox.hasAttribute('hidden')) {
          closeLightbox();
          return;
        }
        if (elements.settingsOverlay && !elements.settingsOverlay.hidden) {
          closeSettings();
          return;
        }
        if (state.selectedArtworkId) {
          closeDetailPanel();
        }
      }

      // Alt+1–3: sidebar panels; Alt+4: settings
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        // e.code, not e.key: on macOS, Option+digit turns e.key into a symbol like "¡"
        var panelMap = { 'Digit1': 'search', 'Digit2': 'tour', 'Digit3': 'profile' };
        if (panelMap[e.code]) {
          e.preventDefault();
          switchPanel(panelMap[e.code]);
          // Focus the panel for screen reader users
          var panel = document.getElementById('panel-' + panelMap[e.code]);
          if (panel) panel.focus();
        } else if (e.code === 'Digit4') {
          e.preventDefault();
          openSettings();
        }
      }
    });
  }

  function setSidebarExpanded(isExpanded) {
    elements.sidebar.classList.toggle('is-expanded', isExpanded);
    elements.sidebarToggle.setAttribute('aria-expanded', String(isExpanded));
    elements.sidebarToggle.setAttribute(
      'aria-label',
      isExpanded ? 'Close artwork panel' : 'Open artwork panel'
    );
  }

  function toggleSidebar() {
    var isExpanded = !elements.sidebar.classList.contains('is-expanded');
    setSidebarExpanded(isExpanded);
    UA.Logger.log('sidebar_toggle', { expanded: isExpanded });
    UA.Accessibility.announce(isExpanded ? 'Artwork panel opened.' : 'Artwork panel closed.');
  }

  /* ===== Neighborhood Reverse Geocoding ===== */

  function reverseGeocode(lat, lng) {
    var url = 'https://api.mapbox.com/geocoding/v5/mapbox.places/' +
      lng + ',' + lat + '.json' +
      '?access_token=' + encodeURIComponent(window.MAPBOX_TOKEN) +
      '&types=neighborhood,locality' +
      '&limit=1';

    return fetch(url)
      .then(function (resp) {
        if (!resp.ok) throw new Error('Reverse geocode failed');
        return resp.json();
      })
      .then(function (data) {
        if (data.features && data.features.length > 0) {
          return data.features[0].text;
        }
        return null;
      });
  }

  function resolveNeighborhoods() {
    // Check localStorage cache first
    try {
      var cached = JSON.parse(localStorage.getItem(STORAGE.neighborhoods));
      if (cached && cached.version === 1 && cached.count === state.artworks.length) {
        state.neighborhoods = cached.neighborhoods;
        // Assign neighborhood to each artwork from cache
        for (var i = 0; i < state.artworks.length; i++) {
          var art = state.artworks[i];
          art.neighborhood = cached.artworkNeighborhoods[art.id] || 'Unknown';
        }
        return Promise.resolve();
      }
    } catch (e) { /* ignore */ }

    // Group artworks by coordinates (rounded to 5 decimals, ~1 m) to reduce API calls
    var coordGroups = {};  // "lat,lng" -> { lat, lng, artworkIds: [] }
    for (var i = 0; i < state.artworks.length; i++) {
      var art = state.artworks[i];
      var key = art.coordinates.lat.toFixed(5) + ',' + art.coordinates.lng.toFixed(5);
      if (!coordGroups[key]) {
        coordGroups[key] = {
          lat: art.coordinates.lat,
          lng: art.coordinates.lng,
          artworkIds: []
        };
      }
      coordGroups[key].artworkIds.push(art.id);
    }

    var coordKeys = Object.keys(coordGroups);

    // Geocode one point per ~300 m grid cell rather than every point
    var samplePoints = gridSample(coordGroups, coordKeys, 0.003); // ~300m cells

    // Reverse geocode each sample point sequentially to be API-friendly
    var sampleResults = {};  // "lat,lng" -> neighborhoodName
    var chain = Promise.resolve();

    for (var s = 0; s < samplePoints.length; s++) {
      (function (pt) {
        chain = chain.then(function () {
          return reverseGeocode(pt.lat, pt.lng).then(function (name) {
            sampleResults[pt.key] = name || 'Unknown';
          }).catch(function () {
            sampleResults[pt.key] = 'Unknown';
          });
        });
      })(samplePoints[s]);
    }

    return chain.then(function () {
      // Assign each coordinate group to the nearest sample point's neighborhood
      var artworkNeighborhoods = {};
      var neighborhoods = {};

      for (var k = 0; k < coordKeys.length; k++) {
        var group = coordGroups[coordKeys[k]];
        var nearestName = findNearestNeighborhood(group.lat, group.lng, samplePoints, sampleResults);

        for (var a = 0; a < group.artworkIds.length; a++) {
          artworkNeighborhoods[group.artworkIds[a]] = nearestName;
        }

        if (!neighborhoods[nearestName]) {
          neighborhoods[nearestName] = { lats: [], lngs: [], artworkIds: [] };
        }
        neighborhoods[nearestName].lats.push(group.lat);
        neighborhoods[nearestName].lngs.push(group.lng);
        neighborhoods[nearestName].artworkIds = neighborhoods[nearestName].artworkIds.concat(group.artworkIds);
      }

      // Compute centroid for each neighborhood
      var finalNeighborhoods = {};
      var names = Object.keys(neighborhoods);
      for (var n = 0; n < names.length; n++) {
        var nb = neighborhoods[names[n]];
        var avgLat = nb.lats.reduce(function (s, v) { return s + v; }, 0) / nb.lats.length;
        var avgLng = nb.lngs.reduce(function (s, v) { return s + v; }, 0) / nb.lngs.length;
        finalNeighborhoods[names[n]] = {
          center: { lat: avgLat, lng: avgLng },
          artworkCount: nb.artworkIds.length
        };
      }

      state.neighborhoods = finalNeighborhoods;

      // Assign to artwork objects
      for (var i = 0; i < state.artworks.length; i++) {
        state.artworks[i].neighborhood = artworkNeighborhoods[state.artworks[i].id] || 'Unknown';
      }

      // Cache results
      try {
        localStorage.setItem(STORAGE.neighborhoods, JSON.stringify({
          version: 1,
          count: state.artworks.length,
          neighborhoods: finalNeighborhoods,
          artworkNeighborhoods: artworkNeighborhoods
        }));
      } catch (e) { /* storage full, ignore */ }
    });
  }

  function gridSample(coordGroups, coordKeys, cellSize) {
    var cells = {};  // "cellRow,cellCol" -> { key, lat, lng }
    for (var i = 0; i < coordKeys.length; i++) {
      var g = coordGroups[coordKeys[i]];
      var row = Math.floor(g.lat / cellSize);
      var col = Math.floor(g.lng / cellSize);
      var cellKey = row + ',' + col;
      if (!cells[cellKey]) {
        cells[cellKey] = { key: coordKeys[i], lat: g.lat, lng: g.lng };
      }
    }
    var samples = [];
    var cellKeys = Object.keys(cells);
    for (var j = 0; j < cellKeys.length; j++) {
      samples.push(cells[cellKeys[j]]);
    }
    return samples;
  }

  function findNearestNeighborhood(lat, lng, samplePoints, sampleResults) {
    var bestDist = Infinity;
    var bestName = 'Unknown';
    for (var i = 0; i < samplePoints.length; i++) {
      var dx = lat - samplePoints[i].lat;
      var dy = lng - samplePoints[i].lng;
      var dist = dx * dx + dy * dy;
      if (dist < bestDist) {
        bestDist = dist;
        bestName = sampleResults[samplePoints[i].key] || 'Unknown';
      }
    }
    return bestName;
  }

  UA.App = {
    init: init,
    selectArtwork: selectArtwork,
    closeDetailPanel: closeDetailPanel,
    switchPanel: switchPanel,
    saveTour: saveTour,
    showToast: showToast,
    isLiked: isLiked,
    cropUrl: cropUrl,

    getState: function () {
      return state;
    },

    getWalkSpeed: function () {
      var val = parseFloat(localStorage.getItem(STORAGE.walkSpeed));
      if (!isNaN(val) && val > 0) {
        var unit = localStorage.getItem(STORAGE.distanceUnit) || 'miles';
        return (unit === 'kilometers' ? 1000 : 1609.34) / val; // convert min/unit → m/min
      }
      return null; // use default
    },

    getDistanceUnit: function () {
      return localStorage.getItem(STORAGE.distanceUnit) || 'miles';
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window.UrbanArt);
