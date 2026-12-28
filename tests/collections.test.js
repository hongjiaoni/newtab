// @vitest-environment node
import { expect, test } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import { IDBFactory } from 'fake-indexeddb';
import { loadDataSync } from './home-client.js';

const scope = {window:{}, URL, Blob};
vm.runInNewContext(fs.readFileSync(new URL('../public/collections.js', import.meta.url), 'utf8'), scope);
const {backup, read, index, change} = scope.window.Collections;
const file = data => new Blob([JSON.stringify(data)]);
const a = crypto.randomUUID(), b = crypto.randomUUID(), f = crypto.randomUUID();
const example = () => ({
  uid: 'private',
  settings: {engineId:'private'},
  sites: [
    {id:a, type:'link', name:'First', url:'https://example.org', showOnHome:true, customIcon:'text:#334455:文', private:'private', tags:[]},
    {id:b, type:'link', name:'Second', url:'https://example.org/', showOnHome:true, tags:[]},
    {id:f, type:'folder', name:'Tools', url:'', showOnHome:true, children:[b], tags:[]}
  ],
  site_order:[f,a]
});

test('exports only portable fields and preserves order, text icons and folder membership', async () => {
  const text = backup(example());
  expect(text).not.toContain('private');
  const result = await read(new Blob([text]));
  expect(result.site_order).toEqual([f,a]);
  expect(result.sites[0].customIcon).toBe('text:#334455:文');
  expect(result.sites[2].children).toEqual([b]);
  expect(index(result).rows.filter(row => row.duplicate)).toHaveLength(2);
});

test('rejects broken references, unsafe URLs, duplicate ids and unsupported versions before commit', async () => {
  for (const edit of [
    x => x.version++,
    x => x.sites[0].url = 'javascript:alert(1)',
    x => x.sites[0].url = 'https://name:password@example.org',
    x => x.sites[0].customIcon = 'data:image/svg+xml,test',
    x => x.sites[0].id = b,
    x => x.sites[2].children.push(f),
    x => x.sites[2].children.push(b),
    x => x.site_order.push(crypto.randomUUID()),
    x => x.site_order.push(f)
  ]) {
    const data = JSON.parse(backup(example()));
    edit(data);
    await expect(read(file(data))).rejects.toThrow();
  }
  await expect(read({size:17*1024*1024})).rejects.toThrow('Invalid collection');
});

test('batch operations keep membership and order consistent without mutating the input', () => {
  const start = example();
  const moved = change(start,[a],f);
  expect(moved.site_order).toEqual([f]);
  expect(moved.sites[2].children).toEqual([b,a]);
  expect(start.sites[2].children).toEqual([b]);
  const home = change(moved,[b],'root');
  expect(home.site_order).toEqual([f,b]);
  const removed = change(home,[a],null);
  expect(removed.sites[1].children).toEqual([]);
  expect(removed.sites.map(s=>s.id)).toEqual([b,f]);
  expect(() => change(start,[f],null)).toThrow();
});

test('a batch edit and undo snapshot persist together and a stale manager cannot replace them', async () => {
  const indexedDB = new IDBFactory();
  const {context} = loadDataSync({indexedDB});
  const client = context.window;
  const uid = client.authState.user.id;
  context.navigator.onLine = false;
  const start = example();
  context.state.sites = start.sites;
  context.state.siteOrder = start.site_order;
  context.state.tags = context.state.tagOrder = [];
  client.authState.homeReady = true;
  await client.saveUserDataToBackend();
  const snapshot = client.collectionSnapshot();
  expect(await client.saveCollection(snapshot, change(snapshot,[b],null))).toBe(true);
  const reopened = loadDataSync({indexedDB}).context;
  reopened.navigator.onLine = false;
  await reopened.window.hydrateCachedConfigFromLastUser();
  const record = await reopened.window.HomeStore.read(uid);
  expect(record.pendingId).toBeTruthy();
  expect(record.home.sites).toHaveLength(2);
  expect(record.collectionBackup.sites).toHaveLength(3);
  expect(await reopened.window.HomeStore.read('other')).not.toHaveProperty('collectionBackup');
  const stale = client.collectionSnapshot();
  expect(await reopened.window.saveCollection(reopened.window.collectionSnapshot(),record.collectionBackup)).toBe(true);
  expect(await client.saveCollection(stale,change(stale,[a],null))).toBe(false);
  expect((await client.HomeStore.read(uid)).home.sites).toHaveLength(3);
});
