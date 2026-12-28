// ===== Supabase chrome.storage.local Adapter =====
// Provides an async storage interface that Supabase GoTrueClient
// uses for persisting auth sessions (tokens, refresh tokens).
// In a Chrome extension, this ensures sessions persist across
// all extension contexts (new tab page, popup, service worker).

(function() {
  'use strict';

  // Note: This runs BEFORE config.js, so window.IS_EXTENSION is not yet set.
  // We always register the adapter; supabase-client.js checks IS_EXTENSION
  // before using it, so this is harmless in web mode.

  // Key prefix to namespace extension auth session data
  // Supabase stores keys like:
  //   supabase.auth.token
  //   sb-<project-ref>-auth-token
  var AUTH_KEY_PREFIX = 'sb_auth_';

  function normalizeKey(key) {
    if (key == null) return key;
    var s = String(key);
    if (s.indexOf(AUTH_KEY_PREFIX) === 0) return s;
    if (s.indexOf('auth') !== -1 || s.indexOf('supabase') !== -1 || s.indexOf('sb-') === 0) {
      return AUTH_KEY_PREFIX + s;
    }
    return s;
  }

  // Supabase accepts async storage methods. Await the actual value so a
  // cold start cannot mistake an unfinished read for a signed-out session.
  window.extensionStorageAdapter = {
    async getItem(key) {
      var nk = normalizeKey(key);
      var items = await chrome.storage.local.get(nk);
      return items[nk] ?? null;
    },

    async setItem(key, value) {
      await chrome.storage.local.set({ [normalizeKey(key)]: value });
    },

    async removeItem(key) {
      await chrome.storage.local.remove(normalizeKey(key));
    }
  };
})();
