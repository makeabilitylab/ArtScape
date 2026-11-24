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

  function log(action, data) {
    var entry = {
      sessionId: sessionId,
      timestamp: new Date().toISOString(),
      action: action,
      data: data || {}
    };
    logs.push(entry);
    flush();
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
