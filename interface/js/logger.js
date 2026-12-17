/**
 * Activity Logger module - records user interactions for research analysis.
 * Must load before the other app modules so UA.Logger is available.
 */
window.UrbanArt = window.UrbanArt || {};

(function (UA) {
  'use strict';

  var STORAGE_KEY = 'urbanart_activity_log';
  var sessionId = generateUUID();
  var logs = [];

  function generateUUID() {
    // Simple UUID v4 generator
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      var v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }

  function init() {
    // Load any existing logs from previous sessions
    try {
      var stored = localStorage.getItem(STORAGE_KEY);
      if (stored) logs = JSON.parse(stored);
    } catch (e) {
      logs = [];
    }
    if (!Array.isArray(logs)) logs = [];

    log('session_start', {
      userAgent: navigator.userAgent,
      screenWidth: window.innerWidth,
      screenHeight: window.innerHeight,
      url: window.location.href
    });
  }

  // Events excluded from Google Analytics:
  // - session_start: reserved GA4 automatic event
  // - app_init: redundant with automatic page_view
  // - map_move, map_zoom: fire continuously during panning/zooming
  var GA_SKIP_ACTIONS = {
    session_start: true,
    app_init: true,
    map_move: true,
    map_zoom: true
  };

  function toSnakeCase(key) {
    return String(key).replace(/([A-Z])/g, '_$1').toLowerCase();
  }

  function sanitizeGAParams(action, data) {
    var params = {};
    if (!data || typeof data !== 'object') return params;

    Object.keys(data).forEach(function (key) {
      var val = data[key];
      if (val === null || val === undefined) return;

      // Avoid sending free-text feedback comments to GA (PII & length limits)
      if (action === 'feedback_submit' && key === 'comment') {
        params.has_comment = val ? 'true' : 'false';
        return;
      }

      var paramKey = toSnakeCase(key).slice(0, 40);
      if (Array.isArray(val)) {
        params[paramKey] = val.join(',').slice(0, 100);
      } else if (typeof val === 'number') {
        if (isFinite(val)) params[paramKey] = val;
      } else if (typeof val === 'boolean') {
        params[paramKey] = val ? 'true' : 'false';
      } else if (typeof val === 'string') {
        params[paramKey] = val.slice(0, 100);
      }
    });

    return params;
  }

  function sendToGA(action, data) {
    if (!window.GA_ENABLED || typeof window.gtag !== 'function') return;
    if (GA_SKIP_ACTIONS[action]) return;
    try {
      window.gtag('event', action, sanitizeGAParams(action, data));
    } catch (e) {
      // Analytics errors must never break the app
    }
  }

  function log(action, data) {
    var entry = {
      sessionId: sessionId,
      timestamp: new Date().toISOString(),
      action: action,
      data: data || {}
    };
    logs.push(entry);
    flush();
    sendToGA(action, data);
  }

  function flush() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(logs));
    } catch (e) {
      // localStorage full or unavailable — keep in-memory only
    }
  }

  function getLogs() {
    return logs;
  }

  function exportJSON() {
    var blob = new Blob([JSON.stringify(logs, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'urbanart_log_' + sessionId.substring(0, 8) + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function clearLogs() {
    logs = [];
    localStorage.removeItem(STORAGE_KEY);
  }

  UA.Logger = {
    init: init,
    log: log,
    getLogs: getLogs,
    exportJSON: exportJSON,
    clearLogs: clearLogs,
    getSessionId: function () { return sessionId; }
  };

  /** Folder the artwork photos load from. config.js can point it at another site. */
  UA.cropsBase = function () {
    var base = window.CROPS_BASE_URL || 'crops/';
    return base.charAt(base.length - 1) === '/' ? base : base + '/';
  };

  /** Show or hide an element via the hidden attribute. */
  UA.setVisible = function (el, visible) {
    if (!el) return;
    if (visible) el.removeAttribute('hidden');
    else el.setAttribute('hidden', '');
  };

})(window.UrbanArt);
