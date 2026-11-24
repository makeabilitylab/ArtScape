/**
 * Accessibility module - ARIA announcements, keyboard navigation, focus management.
 * Must be loaded before all other app modules.
 */
window.UrbanArt = window.UrbanArt || {};

(function (UA) {
  'use strict';

  var politeRegion = null;
  var alertRegion = null;
  var announceTimeout = null;

  function init() {
    politeRegion = document.getElementById('sr-announcements');
    alertRegion = document.getElementById('sr-alerts');
  }

  /**
   * Announce a message via aria-live="polite".
   * Uses clear-then-set pattern so repeated identical messages are still announced.
   */
  function announce(message) {
    if (!politeRegion) return;
    politeRegion.textContent = '';
    clearTimeout(announceTimeout);
    announceTimeout = setTimeout(function () {
      politeRegion.textContent = message;
    }, 100);
  }

  /**
   * Announce an urgent message via aria-live="assertive".
   * Interrupts current screen reader speech. Use sparingly.
   */
  function announceAlert(message) {
    if (!alertRegion) return;
    alertRegion.textContent = '';
    setTimeout(function () {
      alertRegion.textContent = message;
    }, 100);
  }

  /**
   * WAI-ARIA Listbox keyboard navigation.
   * ArrowUp/Down, Home/End, Enter/Space, single-char type-ahead.
   */
  function handleListKeyboard(event, listElement, selectCallback) {
    var items = listElement.querySelectorAll('[role="option"]');
    if (items.length === 0) return;

    var currentId = listElement.getAttribute('aria-activedescendant');
    var currentIndex = -1;

    for (var i = 0; i < items.length; i++) {
      if (items[i].id === currentId) {
        currentIndex = i;
        break;
      }
    }

    var newIndex = currentIndex;

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        newIndex = Math.min(currentIndex + 1, items.length - 1);
        break;

      case 'ArrowUp':
        event.preventDefault();
        newIndex = Math.max(currentIndex - 1, 0);
        break;

      case 'Home':
        event.preventDefault();
        newIndex = 0;
        break;

      case 'End':
        event.preventDefault();
        newIndex = items.length - 1;
        break;

      case 'Enter':
      case ' ':
        event.preventDefault();
        if (currentIndex >= 0) {
          selectCallback(items[currentIndex].dataset.artworkId);
        }
        return;

      default:
        // Type-ahead: match items by first letter
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
          var char = event.key.toLowerCase();
          var startIndex = currentIndex + 1;
          for (var j = 0; j < items.length; j++) {
            var idx = (startIndex + j) % items.length;
            var name = items[idx].querySelector('.list-item-name');
            if (name && name.textContent.charAt(0).toLowerCase() === char) {
              newIndex = idx;
              break;
            }
          }
        }
        return;
    }

    if (newIndex !== currentIndex && newIndex >= 0) {
      focusListItem(listElement, items, newIndex);
    }
  }

  function focusListItem(listElement, items, index) {
    var item = items[index];
    listElement.setAttribute('aria-activedescendant', item.id);

    // Roving tabindex: only the active item is tabbable
    for (var k = 0; k < items.length; k++) {
      items[k].setAttribute('tabindex', '-1');
      items[k].classList.remove('is-keyboard-active');
    }
    item.setAttribute('tabindex', '0');
    item.classList.add('is-keyboard-active');
    item.focus();

    // Scroll the focused item into view within its scrollable container
    item.scrollIntoView({ block: 'nearest' });
  }

  /**
   * Trap Tab/Shift+Tab focus within a container element.
   * Returns a cleanup function to remove the listener.
   */
  function trapFocus(container) {
    var focusableSelectors =
      'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

    function handler(e) {
      if (e.key !== 'Tab') return;

      var focusableElements = container.querySelectorAll(focusableSelectors);
      if (focusableElements.length === 0) return;

      var firstFocusable = focusableElements[0];
      var lastFocusable = focusableElements[focusableElements.length - 1];

      if (e.shiftKey) {
        if (document.activeElement === firstFocusable) {
          e.preventDefault();
          lastFocusable.focus();
        }
      } else {
        if (document.activeElement === lastFocusable) {
          e.preventDefault();
          firstFocusable.focus();
        }
      }
    }

    container.addEventListener('keydown', handler);

    return function cleanup() {
      container.removeEventListener('keydown', handler);
    };
  }

  /**
   * Arrow-key navigation for profile lists (liked artworks, saved tours).
   * Items are `role="button"` <li> elements with roving tabindex.
   */
  function handleProfileListKeyboard(event, listElement) {
    var items = listElement.querySelectorAll('[role="button"]');
    if (items.length === 0) return;

    var currentIndex = -1;
    for (var i = 0; i < items.length; i++) {
      if (items[i] === document.activeElement) {
        currentIndex = i;
        break;
      }
    }

    var newIndex = currentIndex;

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        newIndex = currentIndex < 0 ? 0 : Math.min(currentIndex + 1, items.length - 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        newIndex = currentIndex < 0 ? 0 : Math.max(currentIndex - 1, 0);
        break;
      case 'Home':
        event.preventDefault();
        newIndex = 0;
        break;
      case 'End':
        event.preventDefault();
        newIndex = items.length - 1;
        break;
      default:
        return;
    }

    if (newIndex !== currentIndex && newIndex >= 0) {
      for (var k = 0; k < items.length; k++) {
        items[k].setAttribute('tabindex', '-1');
      }
      items[newIndex].setAttribute('tabindex', '0');
      items[newIndex].focus();
      // Scroll within list
      var itemTop = items[newIndex].offsetTop;
      var itemBottom = itemTop + items[newIndex].offsetHeight;
      var listTop = listElement.scrollTop;
      var listBottom = listTop + listElement.clientHeight;
      if (itemTop < listTop) {
        listElement.scrollTop = itemTop;
      } else if (itemBottom > listBottom) {
        listElement.scrollTop = itemBottom - listElement.clientHeight;
      }
    }
  }

  UA.Accessibility = {
    init: init,
    announce: announce,
    announceAlert: announceAlert,
    handleListKeyboard: handleListKeyboard,
    handleProfileListKeyboard: handleProfileListKeyboard,
    focusListItem: focusListItem,
    trapFocus: trapFocus
  };

})(window.UrbanArt);
