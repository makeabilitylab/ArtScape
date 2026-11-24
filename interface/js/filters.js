/**
 * Filters module - Category checkboxes, search, and viewport bounds filtering.
 * Depends on: accessibility.js
 */
window.UrbanArt = window.UrbanArt || {};

(function (UA) {
  'use strict';

  var allArtworks = [];
  var onChangeCallback = null;
  var searchInput = null;
  var searchClearBtn = null;
  var categoryCheckboxes = null;
  var neighborhoodSelect = null;
  var neighborhoodClearBtn = null;
  var selectedNeighborhood = ''; // empty = all
  var debounceTimer = null;
  var visibleArtworkIds = null; // Set of artworkIds currently in the map viewport, or null (= all)

  // Range filter state
  var confidenceMin = 0;    // 0–100 (percent)
  var confidenceMax = 100;
  var interestingnessMin = 1; // 1–5
  var interestingnessMax = 5;
  var sizeMin = 0;  // 0–4 (xs=0, s=1, m=2, l=3, xl=4)
  var sizeMax = 4;
  var SIZE_LABELS = ['XS', 'S', 'M', 'L', 'XL'];
  var SIZE_INDEX = { xs: 0, s: 1, m: 2, l: 3, xl: 4 };

  function init(artworks, onChange) {
    allArtworks = artworks;
    onChangeCallback = onChange;

    searchInput = document.getElementById('search-input');
    searchClearBtn = document.getElementById('search-clear');
    categoryCheckboxes = document.querySelectorAll('input[name="category"]');
    neighborhoodSelect = document.getElementById('neighborhood-filter-select');
    neighborhoodClearBtn = document.getElementById('neighborhood-clear');

    bindEvents();
  }

  function bindEvents() {
    searchInput.addEventListener('input', function () {
      clearTimeout(debounceTimer);
      UA.setVisible(searchClearBtn, searchInput.value.trim());
      debounceTimer = setTimeout(function () {
        UA.Logger.log('search_input', { query: searchInput.value.trim() });
        applyFilters();
      }, 300);
    });

    searchInput.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        UA.Logger.log('search_clear', { previousQuery: searchInput.value.trim() });
        searchInput.value = '';
        UA.setVisible(searchClearBtn, false);
        applyFilters();
      }
    });

    if (searchClearBtn) {
      searchClearBtn.addEventListener('click', function () {
        UA.Logger.log('search_clear', { previousQuery: searchInput.value.trim() });
        searchInput.value = '';
        UA.setVisible(searchClearBtn, false);
        searchInput.focus();
        applyFilters();
      });
    }

    categoryCheckboxes.forEach(function (checkbox) {
      checkbox.addEventListener('change', function () {
        UA.Logger.log('category_toggle', {
          category: checkbox.value,
          checked: checkbox.checked
        });
        applyFilters();
      });
    });

    // Neighborhood filter
    if (neighborhoodSelect) {
      neighborhoodSelect.addEventListener('change', function () {
        selectedNeighborhood = neighborhoodSelect.value;
        UA.setVisible(neighborhoodClearBtn, selectedNeighborhood);
        applyFilters(selectedNeighborhood ? 'neighborhood' : 'filter');
      });
    }
    if (neighborhoodClearBtn) {
      neighborhoodClearBtn.addEventListener('click', function () {
        neighborhoodSelect.value = '';
        selectedNeighborhood = '';
        UA.setVisible(neighborhoodClearBtn, false);
        applyFilters('neighborhood-clear');
      });
    }

    // Range filter sliders
    initRangeSliders();
  }

  function initRangeSliders() {
    var sliders = document.querySelectorAll('.range-slider');
    sliders.forEach(function (slider) {
      var minInput = slider.querySelector('.range-slider__min');
      var maxInput = slider.querySelector('.range-slider__max');
      var filterType = slider.getAttribute('data-filter');

      function updateTrack() {
        var min = parseFloat(minInput.min);
        var max = parseFloat(minInput.max);
        var lo = parseFloat(minInput.value);
        var hi = parseFloat(maxInput.value);
        var leftPct = ((lo - min) / (max - min)) * 100;
        var rightPct = ((max - hi) / (max - min)) * 100;
        slider.style.setProperty('--track-left', leftPct + '%');
        slider.style.setProperty('--track-right', rightPct + '%');

        // When both thumbs meet at an extreme, raise the one that can move
        if (lo === hi) {
          if (hi === max) {
            // Both at max — raise min thumb so user can drag it left
            minInput.style.zIndex = '3';
            maxInput.style.zIndex = '2';
          } else {
            // Both at min or middle — raise max thumb so user can drag it right
            minInput.style.zIndex = '2';
            maxInput.style.zIndex = '3';
          }
        } else {
          minInput.style.zIndex = '';
          maxInput.style.zIndex = '';
        }
      }

      function updateLabel() {
        var el;
        if (filterType === 'confidence') {
          el = document.getElementById('confidence-values');
          if (el) el.textContent = minInput.value + '% – ' + maxInput.value + '%';
          minInput.setAttribute('aria-valuetext', minInput.value + ' percent');
          maxInput.setAttribute('aria-valuetext', maxInput.value + ' percent');
        } else if (filterType === 'size') {
          el = document.getElementById('size-values');
          if (el) el.textContent = SIZE_LABELS[minInput.value] + ' – ' + SIZE_LABELS[maxInput.value];
          minInput.setAttribute('aria-valuetext', SIZE_LABELS[minInput.value]);
          maxInput.setAttribute('aria-valuetext', SIZE_LABELS[maxInput.value]);
        } else {
          el = document.getElementById('interestingness-values');
          if (el) el.textContent = minInput.value + ' – ' + maxInput.value;
          minInput.setAttribute('aria-valuetext', minInput.value + ' out of 5');
          maxInput.setAttribute('aria-valuetext', maxInput.value + ' out of 5');
        }
      }

      function onMinChange() {
        if (parseFloat(minInput.value) > parseFloat(maxInput.value)) {
          minInput.value = maxInput.value;
        }
        if (filterType === 'confidence') {
          confidenceMin = parseFloat(minInput.value);
        } else if (filterType === 'size') {
          sizeMin = parseFloat(minInput.value);
        } else {
          interestingnessMin = parseFloat(minInput.value);
        }
        updateTrack();
        updateLabel();
        applyFilters();
      }

      function onMaxChange() {
        if (parseFloat(maxInput.value) < parseFloat(minInput.value)) {
          maxInput.value = minInput.value;
        }
        if (filterType === 'confidence') {
          confidenceMax = parseFloat(maxInput.value);
        } else if (filterType === 'size') {
          sizeMax = parseFloat(maxInput.value);
        } else {
          interestingnessMax = parseFloat(maxInput.value);
        }
        updateTrack();
        updateLabel();
        applyFilters();
      }

      var sliderAnnounceTimer = null;
      function announceSliderChange() {
        clearTimeout(sliderAnnounceTimer);
        sliderAnnounceTimer = setTimeout(function () {
          var label;
          if (filterType === 'confidence') {
            label = 'Confidence: ' + minInput.value + '% to ' + maxInput.value + '%';
          } else if (filterType === 'size') {
            label = 'Size: ' + SIZE_LABELS[minInput.value] + ' to ' + SIZE_LABELS[maxInput.value];
          } else {
            label = 'Interestingness: ' + minInput.value + ' to ' + maxInput.value;
          }
          UA.Accessibility.announce(label);
        }, 500);
      }

      // Manual arrow-key stepping for VoiceOver compatibility
      function stepSlider(input, direction) {
        var step = parseFloat(input.step) || 1;
        var min = parseFloat(input.min);
        var max = parseFloat(input.max);
        var val = parseFloat(input.value) + (direction * step);
        val = Math.max(min, Math.min(max, val));

        // Use the native setter so the browser (and screen reader)
        // tracks the new value correctly
        var nativeSetter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype, 'value'
        ).set;
        nativeSetter.call(input, String(val));
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }

      function onSliderKeydown(e) {
        // Don't intercept VoiceOver's Ctrl+Option+Arrow commands
        if (e.ctrlKey || e.metaKey) return;

        var dir = 0;
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') dir = 1;
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') dir = -1;
        if (dir !== 0) {
          e.preventDefault();
          stepSlider(e.target, dir);
        }
      }

      minInput.addEventListener('keydown', onSliderKeydown);
      maxInput.addEventListener('keydown', onSliderKeydown);
      minInput.addEventListener('input', onMinChange);
      maxInput.addEventListener('input', onMaxChange);
      minInput.addEventListener('change', announceSliderChange);
      maxInput.addEventListener('change', announceSliderChange);

      updateTrack();
    });
  }

  /**
   * Update the set of visible artwork IDs and re-filter.
   * Called by app.js when the map viewport changes.
   * artworkIds is an array of artwork IDs in view, or null meaning all artworks are in view.
   */
  function setVisibleArtworkIds(artworkIds) {
    visibleArtworkIds = artworkIds ? new Set(artworkIds) : null;
    applyFilters('viewport');
  }

  function isInViewport(artwork) {
    if (!visibleArtworkIds) return true;
    return visibleArtworkIds.has(artwork.id);
  }

  /**
   * Lightweight suffix stemmer — strips common English suffixes so that
   * "painted", "painting", "painter" all reduce to the same root.
   */
  function stem(word) {
    // Order matters: longer suffixes first
    var suffixes = [
      'ational', 'tional', 'enci', 'anci', 'izer', 'ising', 'izing',
      'ation', 'ator', 'alism', 'ness', 'ment', 'ful', 'ous', 'ive',
      'ing', 'ies', 'ers', 'ed', 'er', 'es', 'ly', 's'
    ];
    for (var i = 0; i < suffixes.length; i++) {
      var s = suffixes[i];
      if (word.length > s.length + 2 && word.slice(-s.length) === s) {
        return word.slice(0, -s.length);
      }
    }
    return word;
  }

  /**
   * Score a single query word against a target string.
   * Tries exact substring first, then stemmed substring, then subsequence.
   * Returns -1 if no match.
   */
  function wordScore(target, queryWord) {
    if (!target) return -1;

    // Exact substring (e.g., "bench" matches "park bench")
    if (target.indexOf(queryWord) !== -1) return 100;

    // Stemmed match: "paint" matches "painted", "painting", "painter"
    var qStem = stem(queryWord);
    var targetWords = target.split(/\s+/);
    for (var i = 0; i < targetWords.length; i++) {
      if (stem(targetWords[i]) === qStem) return 80;
    }

    return -1;
  }

  /**
   * Score an artwork against all query words (order-independent).
   * All words must match somewhere in the artwork's text fields.
   * Returns total score, or -1 if any word fails to match.
   */
  function artworkFuzzyScore(artwork, queryWords) {
    var fields = [
      (artwork.name || '').toLowerCase(),
      (artwork.description || '').toLowerCase(),
      (artwork.category || '').toLowerCase(),
      (artwork.panoramaId || '').toLowerCase()
    ];
    var total = 0;
    for (var wi = 0; wi < queryWords.length; wi++) {
      var best = -1;
      for (var fi = 0; fi < fields.length; fi++) {
        var s = wordScore(fields[fi], queryWords[wi]);
        if (s > best) best = s;
      }
      if (best < 0) return -1; // this word matched nothing — fail
      total += best;
    }
    return total;
  }

  /** Get current search query as parsed words */
  function getQueryWords() {
    var raw = searchInput ? searchInput.value.trim().toLowerCase() : '';
    return raw ? raw.split(/\s+/).filter(Boolean) : [];
  }

  /** Check if artwork passes category and range filters (excludes neighborhood & search) */
  function passesBaseFilters(artwork, activeCategories) {
    if (!activeCategories.has(artwork.category)) return false;
    if (artwork.confidence < confidenceMin / 100 || artwork.confidence > confidenceMax / 100) return false;
    var interest = artwork.interestingness || 1;
    if (interest < interestingnessMin || interest > interestingnessMax) return false;
    var sizeIdx = SIZE_INDEX[artwork.size] || 0;
    if (sizeIdx < sizeMin || sizeIdx > sizeMax) return false;
    return true;
  }

  function applyFilters(source) {
    var queryWords = getQueryWords();
    var raw = searchInput ? searchInput.value.trim().toLowerCase() : '';
    var activeCategories = getActiveCategories();

    // First pass: category + search (for map markers — all matching, regardless of viewport)
    var scoreCache = {};

    var categorySearchFiltered = allArtworks.filter(function (artwork) {
      if (!passesBaseFilters(artwork, activeCategories)) return false;
      if (selectedNeighborhood && artwork.neighborhood !== selectedNeighborhood) return false;
      if (queryWords.length) {
        var s = artworkFuzzyScore(artwork, queryWords);
        scoreCache[artwork.id] = s;
        return s >= 0;
      }
      return true;
    });

    // Sort by fuzzy score descending when a query is active
    if (queryWords.length) {
      categorySearchFiltered = categorySearchFiltered.slice().sort(function (a, b) {
        return scoreCache[b.id] - scoreCache[a.id];
      });
    }

    // Second pass: also filter by viewport (for sidebar list)
    var inViewFiltered = categorySearchFiltered.filter(isInViewport);

    // Update per-category in-view counts on the filter pills
    var inViewCounts = {};
    inViewFiltered.forEach(function (a) {
      inViewCounts[a.category] = (inViewCounts[a.category] || 0) + 1;
    });
    categoryCheckboxes.forEach(function (checkbox) {
      var countEl = checkbox.closest('.filter-option').querySelector('.filter-count');
      if (countEl) {
        var n = inViewCounts[checkbox.value] || 0;
        countEl.textContent = n > 0 ? n : '';
      }
    });

    // Update neighborhood dropdown counts/visibility based on current filters
    if (source !== 'viewport') {
      _updateNeighborhoodDropdown();
    }

    if (onChangeCallback) {
      onChangeCallback(categorySearchFiltered, inViewFiltered, source || 'filter');
    }

    // Skip logging viewport-only updates — they fire on every pan/zoom and flood the log
    if (source !== 'viewport') {
      UA.Logger.log('filter_applied', {
        source: source || 'filter',
        query: raw || null,
        categories: Array.from(activeCategories),
        totalMatches: categorySearchFiltered.length,
        inViewMatches: inViewFiltered.length
      });
    }

    // Results count is announced via the aria-live #filter-results-count
    // element in app.js onFilterChange — no separate announce needed here.
  }

  function getActiveCategories() {
    var active = new Set();
    categoryCheckboxes.forEach(function (checkbox) {
      if (checkbox.checked) {
        active.add(checkbox.value);
      }
    });
    return active;
  }

  /**
   * Replace the artwork dataset after async load and re-apply current filters.
   * Called by app.js once artworks-flat.json is ready.
   */
  function reset(artworks) {
    allArtworks = artworks;
    visibleArtworkIds = null; // treat all as in-view until next moveend
    applyFilters();
  }

  /**
   * Populate the neighborhood dropdown from resolved neighborhood data.
   * Called by app.js after neighborhoods are geocoded.
   */
  function populateNeighborhoods(neighborhoods) {
    if (!neighborhoodSelect) return;
    _neighborhoodData = neighborhoods;
    _updateNeighborhoodDropdown();
  }

  /** Stored neighborhood metadata so we can rebuild the dropdown on filter changes. */
  var _neighborhoodData = null;

  /**
   * Rebuild the neighborhood dropdown based on current filters (excluding
   * the neighborhood filter itself).  Only neighborhoods that have matching
   * artworks are shown, sorted by count descending.
   */
  function _updateNeighborhoodDropdown() {
    if (!neighborhoodSelect || !_neighborhoodData) return;

    // Count artworks per neighborhood using all filters except neighborhood
    var activeCategories = getActiveCategories();
    var queryWords = getQueryWords();

    var counts = {};
    allArtworks.forEach(function (artwork) {
      if (!passesBaseFilters(artwork, activeCategories)) return;
      if (queryWords.length && artworkFuzzyScore(artwork, queryWords) < 0) return;
      var nb = artwork.neighborhood || 'Unknown';
      counts[nb] = (counts[nb] || 0) + 1;
    });

    // Remember current selection
    var currentVal = neighborhoodSelect.value;

    // Clear all options except the first "All neighborhoods"
    while (neighborhoodSelect.options.length > 1) {
      neighborhoodSelect.remove(1);
    }

    // Build sorted list: descending by count, then alphabetical
    var names = Object.keys(counts)
      .filter(function (n) { return n !== 'Unknown' && counts[n] > 0; })
      .sort(function (a, b) {
        if (counts[b] !== counts[a]) return counts[b] - counts[a];
        return a.localeCompare(b);
      });

    names.forEach(function (name) {
      var opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name + ' (' + counts[name] + ')';
      neighborhoodSelect.appendChild(opt);
    });

    // Restore selection if it still exists; otherwise clear it
    if (currentVal && counts[currentVal]) {
      neighborhoodSelect.value = currentVal;
    } else if (currentVal && !counts[currentVal]) {
      neighborhoodSelect.value = '';
      selectedNeighborhood = '';
      UA.setVisible(neighborhoodClearBtn, false);
    }
  }

  /**
   * Returns true when any filter, search, or neighborhood is active
   * (i.e. results are a strict subset of all artworks).
   */
  function isFiltered() {
    if (searchInput && searchInput.value.trim()) return true;
    if (selectedNeighborhood) return true;
    if (confidenceMin > 0 || confidenceMax < 100) return true;
    if (interestingnessMin > 1 || interestingnessMax < 5) return true;
    if (sizeMin > 0 || sizeMax < 4) return true;
    var active = getActiveCategories();
    if (active.size < 4) return true;
    return false;
  }

  /**
   * Reset all filters, search, and range sliders to their defaults.
   */
  function resetAll() {
    // Clear search
    if (searchInput) {
      searchInput.value = '';
      UA.setVisible(searchClearBtn, false);
    }

    // Check all categories
    categoryCheckboxes.forEach(function (cb) { cb.checked = true; });

    // Clear neighborhood
    selectedNeighborhood = '';
    if (neighborhoodSelect) neighborhoodSelect.value = '';
    if (neighborhoodClearBtn) neighborhoodClearBtn.setAttribute('hidden', '');

    // Reset range sliders to full range
    confidenceMin = 0; confidenceMax = 100;
    interestingnessMin = 1; interestingnessMax = 5;
    sizeMin = 0; sizeMax = 4;

    // Reset slider DOM elements
    document.querySelectorAll('.range-slider').forEach(function (slider) {
      var minInput = slider.querySelector('.range-slider__min');
      var maxInput = slider.querySelector('.range-slider__max');
      if (minInput) minInput.value = minInput.min;
      if (maxInput) maxInput.value = maxInput.max;
      slider.style.setProperty('--track-left', '0%');
      slider.style.setProperty('--track-right', '0%');
    });

    // Reset range labels
    var confEl = document.getElementById('confidence-values');
    if (confEl) confEl.textContent = '0% – 100%';
    var intEl = document.getElementById('interestingness-values');
    if (intEl) intEl.textContent = '1 – 5';
    var sizeEl = document.getElementById('size-values');
    if (sizeEl) sizeEl.textContent = 'XS – XL';

    applyFilters();
  }

  UA.Filters = {
    init: init,
    reset: reset,
    applyFilters: applyFilters,
    setVisibleArtworkIds: setVisibleArtworkIds,
    populateNeighborhoods: populateNeighborhoods,
    isFiltered: isFiltered,
    resetAll: resetAll
  };

})(window.UrbanArt);
