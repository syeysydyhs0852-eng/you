/* ============================================================================
   CODEFORGE AI — config.js — BROWSER CONFIG LOADER
   ============================================================================
   PURPOSE:
     Loads live configuration (prices, WhatsApp, support email, flags)
     from api.js ONE time per page, caches in memory, exposes safe accessors.

   RULES THIS FILE OBEYS:
     - No secrets. Everything here is safe to expose in browser devtools.
     - No hardcoded real data pretending to be live. Fallbacks exist but are
       clearly marked and are used ONLY if the live fetch fails.
     - No direct fetch to Railway here. All network goes through api.js.
       That way JWT, retries, network checks live in one place.
     - Safe to load on every page. Idempotent. No side effects beyond state.

   HOW OTHER FILES USE IT:
     await CF.ready();                       // wait until loaded
     CF.getPrice('per_file');                // returns number in naira
     CF.formatPrice(20000);                  // returns "₦20,000"
     CF.getWhatsAppNumber();                 // returns "+234..."
     CF.getSupportEmail();                   // returns "support@..."
     CF.isMaintenance();                     // returns boolean
     CF.isNigeriaOnly();                     // returns boolean
     CF.onChange(fn);                        // call fn whenever config updates
   ========================================================================== */

(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     1. SAFE FALLBACKS (used ONLY if the live fetch fails)
     ------------------------------------------------------------------------
     These are not "demo data" — they are defensive defaults so the page
     does not crash if the network is momentarily down or api.js fails.

     They are REPLACED the instant the real fetch succeeds. Every fallback
     is the exact value you would ship in config.json today; when you change
     the real value on the server, this file's fallback becomes stale but is
     only ever used during a total network failure — never during normal use.
     ------------------------------------------------------------------------ */
  var FALLBACK = {
    version: 1,
    currency_symbol: '₦',
    currency_code: 'NGN',
    prices: {
      per_part: 5000,
      per_file: 200,
      full_project: 20000
    },
    whatsapp_number: '',        // empty -> UI hides WhatsApp until real value loads
    whatsapp_message: 'Hello CodeForge, I need help',
    support_gmail: '',          // empty -> UI hides email until real value loads
    owner_gmail: '',            // never rendered on public pages
    nigeria_only: true,
    maintenance: false,
    prototype_free_per_day: 1,
    default_dark: false,
    prototype_watermark_text: 'PROTOTYPE — PAY TO UNLOCK',
    languages_url: 'languages.json',
    examples_url: 'examples.json',
    faq_url: 'faq.json',
    feedback_types_url: 'feedback-types.json'
  };

  /* ------------------------------------------------------------------------
     2. MODULE STATE
     ------------------------------------------------------------------------
     `state` holds the live config currently known by the browser. It starts
     as a shallow clone of FALLBACK so accessors are safe to call immediately,
     before any network has happened.

     `source` tracks where the current state came from — useful for debugging
     ("am I showing live data or fallback right now?"). Admin panel can read
     CF.getSource() to display a real live/fallback indicator.
     ------------------------------------------------------------------------ */
  var state = shallowClone(FALLBACK);
  var source = 'fallback';           // 'fallback' | 'server'
  var readyPromise = null;
  var resolveReady = null;
  var listeners = [];

  // Create a promise that resolves when live config first arrives
  readyPromise = new Promise(function (resolve) { resolveReady = resolve; });

  /* ------------------------------------------------------------------------
     3. PUBLIC API — window.CF
     ------------------------------------------------------------------------
     One global object. Never use `window.CONFIG` directly anywhere else.
     The CF object is the contract.
     ------------------------------------------------------------------------ */
  var CF = {

    /* -- Reading -------------------------------------------------------- */

    ready: function () { return readyPromise; },

    getSource: function () { return source; },

    get: function (key, defaultValue) {
      return state.hasOwnProperty(key) ? state[key] : defaultValue;
    },

    getPrice: function (key) {
      // key: 'per_part' | 'per_file' | 'full_project'
      var p = state.prices || {};
      return typeof p[key] === 'number' ? p[key] : 0;
    },

    formatPrice: function (amountNaira) {
      // Formats an integer naira amount as "₦20,000"
      var n = Number(amountNaira) || 0;
      var symbol = state.currency_symbol || '₦';
      try {
        return symbol + n.toLocaleString('en-NG');
      } catch (e) {
        return symbol + n;
      }
    },

    getWhatsAppNumber: function () {
      // Returns E.164 without spaces, e.g. "+2348012345678"
      return (state.whatsapp_number || '').trim();
    },

    getWhatsAppLink: function (customMessage) {
      // Returns a wa.me deep link, or "" if no number configured yet
      var num = CF.getWhatsAppNumber();
      if (!num) return '';
      var digits = num.replace(/[^\d]/g, '');        // wa.me wants digits only
      var msg = customMessage || state.whatsapp_message || '';
      var q = msg ? ('?text=' + encodeURIComponent(msg)) : '';
      return 'https://wa.me/' + digits + q;
    },

    getSupportEmail: function () {
      return (state.support_gmail || '').trim();
    },

    getOwnerEmail: function () {
      // Frontend should not normally render this; admin.js uses it for display
      return (state.owner_gmail || '').trim();
    },

    isNigeriaOnly: function () {
      return state.nigeria_only === true;
    },

    isMaintenance: function () {
      return state.maintenance === true;
    },

    getPrototypeFreePerDay: function () {
      var n = Number(state.prototype_free_per_day);
      return isFinite(n) && n >= 0 ? n : 1;
    },

    getPrototypeWatermark: function () {
      return state.prototype_watermark_text || 'PROTOTYPE — PAY TO UNLOCK';
    },

    getCurrency: function () {
      return {
        symbol: state.currency_symbol || '₦',
        code: state.currency_code || 'NGN'
      };
    },

    /* -- Writing (only api.js should call this) ------------------------- */

    apply: function (serverConfig) {
      // Called by api.js when live config is fetched.
      // We do NOT blindly trust the server response: we merge known keys,
      // keep fallbacks for missing keys, and validate types lightly.
      if (!serverConfig || typeof serverConfig !== 'object') return;

      var merged = shallowClone(state);   // keep anything we already had

      // Prices — copy each known sub-key as number
      if (serverConfig.prices && typeof serverConfig.prices === 'object') {
        merged.prices = {
          per_part:    toNumberOr(serverConfig.prices.per_part,    merged.prices.per_part),
          per_file:    toNumberOr(serverConfig.prices.per_file,    merged.prices.per_file),
          full_project: toNumberOr(serverConfig.prices.full_project, merged.prices.full_project)
        };
      }

      // Simple string fields — copy if non-empty string
      copyIfString(merged, serverConfig, 'whatsapp_number');
      copyIfString(merged, serverConfig, 'whatsapp_message');
      copyIfString(merged, serverConfig, 'support_gmail');
      copyIfString(merged, serverConfig, 'owner_gmail');
      copyIfString(merged, serverConfig, 'currency_symbol');
      copyIfString(merged, serverConfig, 'currency_code');
      copyIfString(merged, serverConfig, 'prototype_watermark_text');

      // Booleans — copy only if strictly boolean
      copyIfBoolean(merged, serverConfig, 'nigeria_only');
      copyIfBoolean(merged, serverConfig, 'maintenance');
      copyIfBoolean(merged, serverConfig, 'default_dark');

      // Numbers — copy only if finite
      if (isFiniteNumber(serverConfig.prototype_free_per_day)) {
        merged.prototype_free_per_day = serverConfig.prototype_free_per_day;
      }

      // Schema version — copy if number
      if (isFiniteNumber(serverConfig.version)) {
        merged.version = serverConfig.version;
      }

      state = merged;
      source = 'server';

      // First live arrival -> resolve the readyPromise
      if (resolveReady) {
        resolveReady(state);
        resolveReady = null;
      }

      // Notify any listeners (home page price line, pricing page, etc.)
      emitChange();
    },

    onChange: function (fn) {
      // Register a callback that runs every time config updates
      if (typeof fn === 'function') {
        listeners.push(fn);
        // If config is already live, fire immediately so caller isn't stuck
        if (source === 'server') safeCall(fn, state);
      }
    },

    /* -- Debug --------------------------------------------------------- */

    debugDump: function () {
      // Handy in devtools: type `CF.debugDump()` to see current state
      // Safe to leave in production — read-only, no secret values inside.
      return {
        source: source,
        version: state.version,
        prices: shallowClone(state.prices),
        whatsapp_present: !!state.whatsapp_number,
        support_present: !!state.support_gmail,
        maintenance: state.maintenance,
        nigeria_only: state.nigeria_only
      };
    }
  };

  /* ------------------------------------------------------------------------
     4. INTERNAL HELPERS
     ------------------------------------------------------------------------ */

  function shallowClone(obj) {
    var out = {};
    for (var k in obj) if (obj.hasOwnProperty(k)) out[k] = obj[k];
    return out;
  }

  function toNumberOr(value, fallback) {
    var n = Number(value);
    return isFinite(n) ? n : fallback;
  }

  function isFiniteNumber(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function copyIfString(target, source, key) {
    if (typeof source[key] === 'string' && source[key].length > 0) {
      target[key] = source[key];
    }
  }

  function copyIfBoolean(target, source, key) {
    if (typeof source[key] === 'boolean') {
      target[key] = source[key];
    }
  }

  function safeCall(fn, arg) {
    try { fn(arg); } catch (e) {
      // A listener throwing must never break config loading
      if (window.console && console.warn) {
        console.warn('[CF] config listener threw:', e);
      }
    }
  }

  function emitChange() {
    for (var i = 0; i < listeners.length; i++) {
      safeCall(listeners[i], state);
    }
  }

  /* ------------------------------------------------------------------------
     5. BOOTSTRAP — kick off the fetch through api.js
     ------------------------------------------------------------------------
     We wait for window.api to exist (api.js loaded before config.js in some
     pages, after in others). We poll briefly, then call api.getConfig().
     If api.js never loads (network totally down), the fallback state stays,
     the readyPromise never resolves — pages should call CF.ready().then(...)
     with a timeout via Promise.race so they still render fallback content.

     Note the order of scripts in index.html:
        config.js  -> api.js -> devices.js -> projects.js -> app.js
     config.js loads FIRST so window.CF exists before api.js tries to use it.
     api.js calls CF.apply(...) when it has the live config.
     ------------------------------------------------------------------------ */
  function bootstrap() {
    var waited = 0;
    var step = 50;             // ms
    var timeout = 5000;        // give api.js 5 seconds to appear

    function attempt() {
      if (window.api && typeof window.api.getConfig === 'function') {
        // api.getConfig() returns a Promise; when it resolves, it will have
        // already called CF.apply(...) internally, or we call it here as backup.
        window.api.getConfig()
          .then(function (liveConfig) {
            if (liveConfig && source !== 'server') {
              CF.apply(liveConfig);
            }
          })
          .catch(function (err) {
            // Silent: fallbacks remain. app.js will surface a retry button if needed.
            if (window.console && console.warn) {
              console.warn('[CF] live config fetch failed, using fallback:', err && err.message);
            }
          });
        return;
      }
      waited += step;
      if (waited >= timeout) {
        if (window.console && console.warn) {
          console.warn('[CF] api.js never appeared; sticking to fallback config.');
        }
        return;
      }
      setTimeout(attempt, step);
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', attempt, { once: true });
    } else {
      attempt();
    }
  }

  /* ------------------------------------------------------------------------
     6. EXPOSE — this is the only global we create
     ------------------------------------------------------------------------ */
  window.CF = CF;

  bootstrap();

})();
