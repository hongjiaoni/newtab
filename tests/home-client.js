import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createLocalStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    }
  };
}

function createSupabaseMock(options = {}) {
  const calls = [];
  const missingTables = new Set(options.missingTables || []);
  const readResults = options.readResults || {};
  // { table: error } -> the first insert into that table fails with this error
  const failFirstInsert = { ...(options.failFirstInsert || {}) };

  const resultFor = (table) => {
    if (options.readErrors?.[table]) return { data: null, error: options.readErrors[table] };
    if (Object.prototype.hasOwnProperty.call(readResults, table)) {
      return { data: readResults[table], error: null };
    }
    if (missingTables.has(table)) {
      return { data: null, error: { code: '42P01', message: `relation "${table}" does not exist` } };
    }
    return { data: null, error: null };
  };

  const makeBuilder = (table) => {
    const builder = {
      table,
      select(columns) {
        calls.push({ op: 'select', table, columns });
        return builder;
      },
      eq(column, value) {
        calls.push({ op: 'eq', table, column, value });
        return builder;
      },
      single() {
        calls.push({ op: 'single', table });
        return Promise.resolve(resultFor(table));
      },
      upsert(rows, opts) {
        calls.push({ op: 'upsert', table, rows, opts });
        return Promise.resolve(resultFor(table));
      },
      insert(rows) {
        calls.push({ op: 'insert', table, rows });
        if (failFirstInsert[table]) {
          const error = failFirstInsert[table];
          delete failFirstInsert[table];
          return Promise.resolve({ data: null, error });
        }
        return Promise.resolve(resultFor(table));
      },
      delete() {
        calls.push({ op: 'delete', table });
        return builder;
      },
      then(resolve, reject) {
        return Promise.resolve(resultFor(table)).then(resolve, reject);
      }
    };
    return builder;
  };

  return {
    calls,
    rpc(name, payload) {
      calls.push({ op: 'rpc', name, payload });
      if (options.rpc) return options.rpc(name, payload);
      return Promise.resolve({
        data: null,
        error: options.rpcError || { code: '42883', message: 'function sync_home_config(jsonb) does not exist' }
      });
    },
    from(table) {
      return makeBuilder(table);
    }
  };
}

export function loadDataSync(options = {}) {
  const localStorage = options.localStorage || createLocalStorage();
  const supabase = createSupabaseMock(options.supabase || {});
  const notifications = [];
  const context = {
    console,
    setInterval: () => 1,
    clearTimeout,
    setTimeout,
    Date,
    Math,
    Promise,
    JSON,
    String,
    Number,
    Map,
    Object,
    Array,
    RegExp,
    localStorage,
    navigator: { onLine: true },
    document: {
      hidden: false,
      addEventListener() {},
      body: {
        classList: {
          contains(value) {
            return value === 'light';
          }
        }
      }
    },
    i18n: { currentLocale: 'zh', t: (key) => key },
    state: {
      viewMode: 'general',
      engineIndex: 0,
      engineId: 'google',
      enabledEngineIds: ['google'],
      dateFormatIndex: 0,
      timeFormat: '24h',
      sites: [
        { id: 'default-0', name: 'GitHub', url: 'https://github.com', tags: ['dev'], showOnHome: true, customIcon: 'data:image/png;base64,AAAA' }
      ],
      tags: ['dev'],
      tagOrder: ['dev'],
      siteOrder: ['default-0']
    },
    supabase,
    window: {
      supabase,
      indexedDB: options.indexedDB,
      authState: { isLoggedIn: true, user: { id: '11111111-1111-4111-8111-111111111111' } },
      appearance: 'dark',
      appliedAppearance: [],
      getWorkbenchSyncPayload() {
        return { widgets: ['notes'], agent: { projects: [{ id: 'a', name: 'A', chats: [] }] } };
      },
      getAppearance() {
        return this.appearance;
      },
      setAppearance(mode, opts) {
        this.appliedAppearance.push({ mode, opts });
      },
      wallpaperState: { selectedWallpaper: '#123456' },
      showNotification(message, type) {
        notifications.push({ message, type });
      },
      addEventListener() {},
      renderHome() {},
      renderSearchEngine() {},
      updateTime() {}
    }
  };
  context.globalThis = context;
  context.window.window = context.window;
  context.window.localStorage = localStorage;
  context.window.document = context.document;

  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'home-store.js'), 'utf8'), context);
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'data-sync.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'public/data-sync.js' });

  return { context, supabase, localStorage, notifications };
}
