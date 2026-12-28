// One atomic record per account. Never publish an edit before its transaction
// commits. A transport failure leaves both the edit and its base intact.
(function () {
  'use strict';

  let connection;
  const key = uid => 'newtab.home.v2.' + uid;
  const legacyKeys = uid => ['user_home_config_', 'user_config_meta_', 'user_home_conflict_'].map(k => k + uid);

  function open() {
    if (!window.indexedDB) return Promise.resolve(null);
    if (!connection) {
      connection = new Promise((resolve, reject) => {
        const req = window.indexedDB.open('newtab-home', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('accounts');
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { db.close(); connection = null; };
          resolve(db);
        };
        req.onerror = () => reject(req.error);
      }).catch(error => {
        // Never silently switch stores after a failed transaction.
        connection = null;
        throw error;
      });
    }
    return connection;
  }

  function readJson(name) {
    const value = localStorage.getItem(name);
    if (!value) return null;
    try { return JSON.parse(value); } catch { return null; }
  }

  function migrate(uid) {
    const fallback = readJson(key(uid));
    if (fallback) return fallback;
    const [homeKey, metaKey, conflictKey] = legacyKeys(uid);
    const cache = readJson(homeKey);
    const meta = readJson(metaKey)?.home || {};
    const validSites = Array.isArray(cache?.sites) && cache.sites.every(site => site?.id && typeof site.name === 'string');
    const home = cache?.settings && (validSites || cache.sites === undefined) ? cache : null;
    const pending = home && (home._pendingId || meta.pending);
    if (home) delete home._pendingId;
    return {
      home,
      pendingId: pending && validSites ? generateSyncUuid() : null,
      version: meta.remoteUpdatedAt || null,
      conflict: readJson(conflictKey),
      serial: 0
    };
  }

  // Mutators must be synchronous: IndexedDB closes a transaction if control
  // returns to the event loop with no outstanding requests.
  async function access(uid, mutate) {
    if (!uid) throw new Error('Home storage requires an account');
    const db = await open();
    let changed = false;
    function apply(record) {
      if (mutate && mutate(record) !== false) {
        record.serial = (record.serial || 0) + 1;
        changed = true;
      }
      return record;
    }
    if (!db) {
      const existing = readJson(key(uid));
      const record = apply(existing || migrate(uid));
      if (changed || !existing) localStorage.setItem(key(uid), JSON.stringify(record));
      return record;
    }

    let imported = false;
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite');
      const store = tx.objectStore('accounts');
      const request = store.get(uid);
      let result;
      request.onsuccess = () => {
        try {
          imported = !request.result;
          result = apply(request.result || migrate(uid));
          if (imported || changed) store.put(result, uid);
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || new Error('Home transaction aborted'));
    });
    if (imported) {
      for (const name of [...legacyKeys(uid), key(uid)]) localStorage.removeItem(name);
    }
    return record;
  }

  // Only send invalidations. Other tabs read the committed data from storage.
  const channel = window.BroadcastChannel ? new window.BroadcastChannel('newtab.home') : null;
  const noticeKey = 'newtab.home.changed';
  let receive = () => {};
  if (channel) channel.onmessage = event => receive(event.data);
  else window.addEventListener('storage', event => {
    if (event.key === noticeKey) receive(readJson(noticeKey));
  });

  window.HomeStore = {
    read: uid => access(uid),
    update: (uid, mutate) => access(uid, mutate),
    subscribe(callback) { receive = callback; },
    notify(uid, serial) {
      const notice = { uid, serial };
      if (channel) channel.postMessage(notice);
      else {
        try { localStorage.setItem(noticeKey, JSON.stringify(notice)); } catch {}
      }
    }
  };
})();
