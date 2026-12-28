// @vitest-environment node
import { test, expect } from 'vitest';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { IDBFactory } from 'fake-indexeddb';
import { loadDataSync } from './home-client.js';

const sql = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('Postgres home delta, RLS, idempotent retry, stale revision and atomic rollback', async () => {
  const db = new PGlite();
  const uid = '11111111-1111-4111-8111-111111111111';
  const other = '22222222-2222-4222-8222-222222222222';
  const id = '33333333-3333-4333-8333-333333333333';
  try {
    const schema = sql('supabase_init_staging.sql');
    const core = schema.slice(schema.indexOf('create table if not exists public.user_home_settings'), schema.indexOf('-- 2) Wallpapers'));
    await db.exec(`
      create role authenticated;
      create publication supabase_realtime;
      create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as
        $$ select current_setting('app.test_uid')::uuid $$;
      grant usage on schema auth to authenticated;
      ${core.replaceAll('uuid_generate_v4()', 'gen_random_uuid()')}
      grant select, insert, update, delete on all tables in schema public to authenticated;
      insert into auth.users values ('${uid}'), ('${other}');
      insert into user_home_settings(user_id) values ('${uid}'), ('${other}');
      alter table user_home_settings add column font_chinese text, add column font_english text;
    `);
    for (const name of ['folders', 'glass', 'accent', 'home_delta', 'home_delta']) {
      await db.exec(sql('supabase_' + name + '_migration.sql'));
    }
    await db.exec(`set role authenticated; set app.test_uid='${uid}'`);
    const query = async (statement, args) => (await db.query(statement, args)).rows[0].result;
    const read = rev => query('select read_home_v2($1) result', [rev]);
    const edit = (rev, key, patch) => query('select patch_home_v2($1,$2,$3) result', [rev,key,JSON.stringify(patch)]);
    const key = crypto.randomUUID();
    expect(await read(1)).toEqual({ revision: 1, unchanged: true });
    const ack = await edit(1, key, {
      settings: { wallpaper: '#333', accent: 'green' }, tags: ['dev'], tag_order: ['dev'],
      sites: [{ id, name: 'Docs', url: 'https://example.org', tags: ['dev'], customIcon: 'text:#112233:D' }],
      site_order: [id]
    });
    expect(ack.revision).toBe(2);
    expect(await edit(1, key, {})).toEqual(ack);
    expect(await edit(1, crypto.randomUUID(), { removed: [id] })).toEqual({ conflict: true });
    const row = await read(null);
    expect(row.sitesRows[0]).toMatchObject({ id, name: 'Docs', icon: 'text:#112233:D' });
    expect(row.siteTagsRows).toEqual([{site_id:id,tag_name:'dev'}]);
    expect(row.siteOrderRows).toHaveLength(1);
    expect(row.settingsRow.accent_color).toBe('green');
    await expect(edit(2, crypto.randomUUID(), { settings: { locale: 'en' }, site_order: [other] })).rejects.toThrow();
    expect(await read(null)).toEqual(row);
    await edit(2, crypto.randomUUID(), { settings: { wallpaper: null } });
    const result = await read(null);
    expect(result.settingsRow.wallpaper).toBeNull();
    expect(result.sitesRows).toEqual(row.sitesRows);
    expect(result.siteOrderRows).toEqual(row.siteOrderRows);
    await db.exec(`set app.test_uid='${other}'`);
    expect((await read(null)).sitesRows).toEqual([]);
    await db.exec(`set app.test_uid='${uid}'`);
    await edit(3, crypto.randomUUID(), {removed:[id],tags:[],site_order:[]});
    expect((await read(null)).sitesRows).toEqual([]);
    await db.exec("select sync_home_config('{}'::jsonb)");
    expect((await read(null)).revision).toBe(5);

    // Two independent client runtimes, with separate IndexedDB and localStorage.
    // Only the actual SQL functions are shared. No tab broadcast or shared cache.
    function device() {
      const {context} = loadDataSync({ indexedDB:new IDBFactory(), supabase:{
        async rpc(name, args) {
          if (name === 'read_home_v2') return {data:await read(args.p_revision)};
          if (name === 'patch_home_v2') return {data:await edit(args.p_revision, args.p_edit, args.p_patch)};
          throw new Error('unexpected fallback ' + name);
        }
      }});
      return context;
    }
    const a = device(), b = device();
    const refresh = client => client.window.loadUserData({force:true});
    await Promise.all([refresh(a),refresh(b)]);
    a.state.sites = [{ id, type:'link', name:'From A', url:'https://example.org', showOnHome:true }];
    a.state.siteOrder = [id];
    expect(await a.window.saveUserDataToBackend()).toBe(true);
    await refresh(b);
    expect(b.state.sites[0].name).toBe('From A');
    b.navigator.onLine = false;
    b.state.sites[0].name = 'B offline';
    await b.window.saveUserDataToBackend();
    a.state.sites[0].name = 'A online';
    expect(await a.window.saveUserDataToBackend()).toBe(true);
    b.navigator.onLine = true;
    await refresh(b);
    expect(b.state.sites[0].name).toBe('A online');
    expect((await b.window.HomeStore.read(uid)).conflict.sites[0].name).toBe('B offline');
    expect((await read(null)).sitesRows[0].name).toBe('A online');
    b.state.sites[0].name = 'B online';
    expect(await b.window.saveUserDataToBackend()).toBe(true);
    await refresh(a);
    expect(a.state.sites[0].name).toBe('B online');
  } finally {
    await db.close();
  }
}, 30000);
