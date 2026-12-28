import { describe, expect, test } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { loadDataSync } from './home-client.js';

async function testHomeSaveFallsBackAndNormalizesSiteIds() {
  const { context, supabase, notifications } = loadDataSync();

  await context.window.saveUserDataToBackend(true);

  expect(notifications, 'home save should not show save failed notification').toHaveLength(0);
  expect(supabase.calls.some((call) => call.op === 'rpc' && call.name === 'sync_home_config')).toBe(true);
  expect(supabase.calls.some((call) => call.op === 'upsert' && call.table === 'user_home_settings')).toBe(true);

  const siteInsert = supabase.calls.find((call) => call.op === 'insert' && call.table === 'user_sites');
  expect(siteInsert, 'fallback should insert sites').toBeTruthy();
  expect(siteInsert.rows[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
}

async function testOptionalTablesCanBeMissing() {
  const { context, supabase, notifications } = loadDataSync({
    supabase: { missingTables: ['user_site_tags', 'user_site_order', 'user_tag_order'] }
  });

  await context.window.saveUserDataToBackend(true);

  expect(notifications, 'missing optional tables should not fail the entire save').toHaveLength(0);
  expect(supabase.calls.some((call) => call.op === 'upsert' && call.table === 'user_home_settings')).toBe(true);
  expect(supabase.calls.some((call) => call.op === 'insert' && call.table === 'user_sites')).toBe(true);
}

async function testAppearanceIsSavedAndNotThemeTables() {
  const { context, supabase, notifications } = loadDataSync();

  await context.window.saveUserDataToBackend(true);

  expect(notifications).toHaveLength(0);
  const homeUpsert = supabase.calls.find((call) => call.op === 'upsert' && call.table === 'user_home_settings');
  expect(homeUpsert.rows.color_mode).toBe('dark');
  expect(homeUpsert.rows.theme).toBe('glass');
  expect(supabase.calls.some((call) => call.table === 'user_theme_settings' || call.table === 'user_font_settings')).toBe(false);
}

async function testLegacyColorModeMapsToAppearance() {
  const { context } = loadDataSync();
  const uid = context.window.authState.user.id;
  context.localStorage.setItem('lastAuthUid', uid);
  context.localStorage.setItem('user_home_config_' + uid, JSON.stringify({ settings: { appearance: 'light' } }));

  await context.window.hydrateCachedConfigFromLastUser();

  expect(context.window.appliedAppearance).toEqual([{ mode: 'light', opts: { sync: false } }]);
}

async function testPayloadCarriesIconsAppearanceAndChatFreeWorkbench() {
  const { context, supabase } = loadDataSync();
  await context.window.saveUserDataToBackend(true);
  const rpc = supabase.calls.find((call) => call.op === 'rpc' && call.name === 'sync_home_config');
  const payload = rpc.payload.p_payload;
  expect(payload.sites[0].customIcon).toBe('data:image/png;base64,AAAA');
  expect(payload.settings.appearance).toBe('dark');
  expect(payload.settings.colorMode).toBe('dark'); // for the RPC deployed before the glass migration
  expect(payload.workbench.agent.projects[0].chats).toEqual([]);
  const siteInsert = supabase.calls.find((call) => call.op === 'insert' && call.table === 'user_sites');
  expect(siteInsert.rows[0].icon).toBe('data:image/png;base64,AAAA');
}

async function testSiteInsertRetriesWithoutIconColumn() {
  const { context, supabase, notifications } = loadDataSync({
    supabase: { failFirstInsert: { user_sites: { code: 'PGRST204', message: "Could not find the 'icon' column of 'user_sites' in the schema cache" } } }
  });
  await context.window.saveUserDataToBackend(true);
  expect(notifications).toHaveLength(0);
  const inserts = supabase.calls.filter((call) => call.op === 'insert' && call.table === 'user_sites');
  expect(inserts).toHaveLength(2);
  expect('icon' in inserts[1].rows[0]).toBe(false);
}

const TEST_SITE_ID = '22222222-2222-4222-8222-222222222222';

function makeRemoteReads({ siteName = 'GitHub', updatedAt = '2026-11-14T00:00:00.000Z' } = {}) {
  return {
    user_home_settings: {
      view_mode: 'general',
      engine_index: 0,
      engine_id: 'google',
      enabled_engine_ids: ['google'],
      date_format_index: 0,
      time_format: '24h',
      locale: 'zh',
      wallpaper: '#123456',
      color_mode: 'dark',
      accent_color: 'blue',
      zoom_level: '100',
      open_behavior: 'newtab',
      workbench: { widgets: ['notes'], agent: { projects: [{ id: 'a', name: 'A', chats: [] }] } },
      updated_at: updatedAt
    },
    user_sites: [{
      id: TEST_SITE_ID,
      name: siteName,
      url: 'https://github.com',
      show_on_home: true,
      type: 'link',
      children: null,
      icon: null
    }],
    user_tags: [],
    user_site_tags: [],
    user_site_order: [{ site_id: TEST_SITE_ID, position: 0 }],
    user_tag_order: []
  };
}

function applyTestState(context, siteName) {
  context.state.sites = [{
    id: TEST_SITE_ID,
    name: siteName,
    url: 'https://github.com',
    tags: [],
    showOnHome: true,
    type: 'link'
  }];
  context.state.tags = [];
  context.state.tagOrder = [];
  context.state.siteOrder = [TEST_SITE_ID];
  context.state.viewMode = 'general';
  context.state.engineIndex = 0;
  context.state.engineId = 'google';
  context.state.enabledEngineIds = ['google'];
  context.state.dateFormatIndex = 0;
  context.state.timeFormat = '24h';
  context.state.zoomLevel = '100';
  context.state.openBehavior = 'newtab';
  context.window.wallpaperState = { selectedWallpaper: '#123456' };
}

async function testBackgroundLoadSkipsRenderWhenRemoteIsIdentical() {
  const { context } = loadDataSync({ supabase: { readResults: makeRemoteReads() } });
  applyTestState(context, 'GitHub');
  let renders = 0;
  context.window.renderHome = () => { renders += 1; };

  await context.window.loadUserData({ skipLocalHydration: true, force: true });

  expect(renders, 'identical remote config must not rebuild the page').toBe(0);
}

async function testRemoteConflictWinsAndSkipsLocalWrite() {
  const reads = makeRemoteReads();
  const { context, supabase, notifications } = loadDataSync({ supabase: { readResults: reads } });
  applyTestState(context, 'Local name');
  const uid = context.window.authState.user.id;
  context.localStorage.setItem('user_config_meta_' + uid, JSON.stringify({
    home: { remoteUpdatedAt: '2026-11-14T00:00:00.000Z' }
  }));

  reads.user_home_settings.updated_at = '2026-11-14T00:10:00.000Z';
  reads.user_sites[0].name = 'Remote name';
  let renders = 0;
  context.window.renderHome = () => { renders += 1; };

  const saved = await context.window.saveUserDataToBackend(true);

  expect(saved).toBe(false);
  expect(context.state.sites[0].name).toBe('Remote name');
  expect(renders).toBeGreaterThan(0);
  expect(notifications.some((item) => item.type === 'info')).toBe(true);
  expect(supabase.calls.some((call) => call.op === 'rpc' || call.op === 'upsert')).toBe(false);
}

function modernHome(revision = 1, siteName = 'GitHub') {
  const rows = makeRemoteReads({ siteName });
  return {
    revision, settingsRow: rows.user_home_settings, sitesRows: rows.user_sites,
    tagsRows: [], siteTagsRows: [], siteOrderRows: rows.user_site_order, tagOrderRows: []
  };
}

describe('durable home sync', () => {
  test('migrates pending legacy data once and restores only the verified account', async () => {
    const indexedDB = new IDBFactory();
    const { context, localStorage } = loadDataSync({ indexedDB });
    const uid = context.window.authState.user.id;
    applyTestState(context, 'Offline');
    localStorage.setItem('user_home_config_' + uid, JSON.stringify({
      ...context.buildCurrentHomePayload(), _pendingId: 'legacy'
    }));
    localStorage.setItem('lastAuthUid', uid);
    context.window.authState.isLoggedIn = false;
    expect(await context.window.hydrateCachedConfigFromLastUser()).toBe(false);
    const next = loadDataSync({ indexedDB, localStorage }).context;
    expect(await next.window.hydrateCachedConfigFromLastUser()).toBe(true);
    expect(next.state.sites[0].name).toBe('Offline');
    expect((await next.window.HomeStore.read(uid)).pendingId).toBeTruthy();
    expect(localStorage.getItem('user_home_config_' + uid)).toBeNull();
    expect((await next.window.HomeStore.read('other')).home).toBeNull();
  });

  test('coalesces concurrent loads and skips all table reads for an unchanged revision', async () => {
    const {context, supabase} = loadDataSync({ indexedDB: new IDBFactory(), supabase: {
      rpc: (_, args) => ({data: args.p_revision ? {unchanged:true,revision:1} : modernHome()})
    } });
    const load = () => context.window.loadUserData({force:true,skipLocalHydration:true});
    await Promise.all([load(), load(), load()]);
    await load();
    expect(supabase.calls.map(c => c.name)).toEqual(['read_home_v2','read_home_v2']);
    expect(supabase.calls[1].payload.p_revision).toBe(1);
  });

  test('a failed sites read keeps the last complete snapshot and does not retry other column sets', async () => {
    const errors = {};
    const reads = makeRemoteReads();
    const { context, supabase } = loadDataSync({ indexedDB: new IDBFactory(), supabase: {
      readResults: reads, readErrors: errors
    } });
    await context.window.loadUserData();
    const uid = context.window.authState.user.id;
    errors.user_sites = {code:'503',message:'unavailable'};
    reads.user_home_settings.updated_at = '2026-11-15T00:00:00Z';
    await context.window.loadUserData({force:true});
    expect((await context.window.HomeStore.read(uid)).home.sites[0].name).toBe('GitHub');
    expect(supabase.calls.filter(c => c.op === 'select' && c.table === 'user_sites')).toHaveLength(2);
    delete errors.user_sites;
    reads.user_sites = [];
    reads.user_site_order = [];
    await context.window.loadUserData({force:true});
    expect(context.state.sites).toHaveLength(0);
  });

  test('legacy warm refresh reads only the version', async () => {
    const { context, supabase } = loadDataSync({supabase:{readResults:makeRemoteReads()}});
    await context.window.loadUserData();
    supabase.calls.length = 0;
    await context.window.loadUserData({force:true});
    expect(supabase.calls.filter(c => c.op === 'select')).toEqual([
      { op:'select', table:'user_home_settings', columns:'updated_at' }
    ]);
  });

  test('sends one changed site, retries the same edit after reload, and does not fall back on errors', async () => {
    const indexedDB = new IDBFactory();
    const first = loadDataSync({ indexedDB, supabase:{ rpc: name =>
      name === 'read_home_v2' ? {data:modernHome()} : {error:{code:'503'}} } });
    await first.context.window.loadUserData();
    first.context.state.sites[0].name = 'Offline';
    expect(await first.context.window.saveUserDataToBackend()).toBe(false);
    const upload = first.supabase.calls.at(-1);
    expect(upload.name).toBe('patch_home_v2');
    expect(Object.keys(upload.payload.p_patch)).toEqual(['sites']);
    expect(upload.payload.p_patch.sites[0].name).toBe('Offline');
    const next = loadDataSync({ indexedDB, supabase:{rpc: () => ({data:{ revision:2, updatedAt:'2026-11-15T00:00:00Z' }})} });
    await next.context.window.loadUserData();
    expect(next.supabase.calls).toEqual([upload]);
    expect(next.context.state.sites[0].name).toBe('Offline');
    const record = await next.context.window.HomeStore.read(next.context.window.authState.user.id);
    expect(record.pendingId).toBeNull();
    expect(record.revision).toBe(2);
  });

  test('an earlier acknowledgement cannot clear a newer edit', async () => {
    let ack;
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const { context, supabase } = loadDataSync({ indexedDB:new IDBFactory(), supabase:{rpc: name => {
      if (name === 'read_home_v2') return {data:modernHome()};
      return new Promise(resolve => { ack = resolve; started(); });
    }} });
    await context.window.loadUserData();
    context.state.sites[0].name = 'One';
    const first = context.window.saveUserDataToBackend();
    await ready;
    context.navigator.onLine = false;
    context.state.sites[0].name = 'Two';
    await context.window.saveUserDataToBackend();
    ack({data:{revision:2,updatedAt:'2026-11-15T00:00:00Z'}});
    await first;
    const latest = await context.window.HomeStore.read(context.window.authState.user.id);
    expect(latest.pendingId).toBeTruthy();
    expect(latest.home.sites[0].name).toBe('Two');
    expect(latest.base.sites[0].name).toBe('One');
    expect(supabase.calls).toHaveLength(2);
  });

  test('a settings-only cache never enables uploads of guest sites', async () => {
    const {context, localStorage, supabase} = loadDataSync({indexedDB: new IDBFactory()});
    const uid = context.window.authState.user.id;
    localStorage.setItem('user_home_config_' + uid, JSON.stringify({settings: {appearance: 'light'}}));
    expect(await context.window.hydrateCachedConfigFromLastUser()).toBe(false);
    expect(await context.window.saveUserDataToBackend()).toBe(false);
    expect(supabase.calls).toEqual([]);
  });

  test('consecutive edits in the same tab do not conflict without IndexedDB', async () => {
    const {context} = loadDataSync({supabase: {rpc: () => ({data: modernHome()})}});
    await context.window.loadUserData();
    context.navigator.onLine = false;
    const saves = ['One', 'Two', 'Three'].map(name => {
      context.state.sites[0].name = name;
      return context.window.saveUserDataToBackend();
    });
    await Promise.all(saves);
    const result = await context.window.HomeStore.read(context.window.authState.user.id);
    expect(result.home.sites[0].name).toBe('Three');
    expect(result.conflict).toBeNull();
  });

  test('a stale tab preserves both the newer snapshot and its own conflicting edit', async () => {
    const options = { indexedDB: new IDBFactory(), supabase: { rpc: () => ({data:modernHome()}) } };
    const a = loadDataSync(options).context;
    const b = loadDataSync(options).context;
    await a.window.loadUserData();
    await b.window.hydrateCachedConfigFromLastUser();
    a.navigator.onLine = b.navigator.onLine = false;
    a.state.sites[0].name = 'From A';
    await a.window.saveUserDataToBackend();
    b.state.sites[0].name = 'From B';
    await b.window.saveUserDataToBackend();
    const record = await a.window.HomeStore.read(a.window.authState.user.id);
    expect(record.home.sites[0].name).toBe('From A');
    expect(record.conflict.sites[0].name).toBe('From B');
    expect(record.pendingId).toBeTruthy();
  });

  test('an account switch ignores a late snapshot', async () => {
    let respond;
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const { context } = loadDataSync({ indexedDB: new IDBFactory(), supabase: {
      rpc: () => new Promise(resolve => { respond = resolve; started(); })
    } });
    const load = context.window.loadUserData();
    await ready;
    context.window.resetHomeSync();
    context.window.authState.user = {id:'next-account'};
    context.state.sites = [];
    respond({data:modernHome()});
    await load;
    expect(context.state.sites).toEqual([]);
    expect((await context.window.HomeStore.read('next-account')).home).toBeNull();
  });

  test('a stale server revision retains a recoverable local copy', async () => {
    let revision = 1;
    const {context} = loadDataSync({ indexedDB:new IDBFactory(), supabase:{rpc: name => ({
      data:name === 'read_home_v2' ? modernHome(revision, 'Remote') : {conflict:true}
    })} });
    await context.window.loadUserData();
    revision = 2;
    context.state.sites[0].name = 'Mine';
    expect(await context.window.saveUserDataToBackend()).toBe(false);
    const record = await context.window.HomeStore.read(context.window.authState.user.id);
    expect(record.conflict.sites[0].name).toBe('Mine');
    expect(record.home.sites[0].name).toBe('Remote');
    expect(record.pendingId).toBeNull();
  });
});

describe('data sync fallback', () => {
  test('sends site icons, appearance and a chat-free workbench', testPayloadCarriesIconsAppearanceAndChatFreeWorkbench);
  test('retries the site insert without the icon column', testSiteInsertRetriesWithoutIconColumn);
  test('falls back to table sync and normalizes legacy site ids', testHomeSaveFallsBackAndNormalizesSiteIds);
  test('keeps saving when optional sync tables are missing', testOptionalTablesCanBeMissing);
  test('saves appearance to color_mode and skips retired theme tables', testAppearanceIsSavedAndNotThemeTables);
  test('applies cached appearance without re-syncing', testLegacyColorModeMapsToAppearance);
  test('skips rendering an identical remote config', testBackgroundLoadSkipsRenderWhenRemoteIsIdentical);
  test('applies a newer remote config instead of overwriting it', testRemoteConflictWinsAndSkipsLocalWrite);
});


