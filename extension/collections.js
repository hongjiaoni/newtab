// A portable collection contains links, folders, icons and their order only.
// Do not serialize state, a user profile or the sync record as a backup.
(function () {
  'use strict';
  const maxBytes = 16 * 1024 * 1024;
  const limit = 10000;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  function check(value) {
    if (!value) throw new Error('Invalid collection');
  }
  function webAddress(value, httpsOnly = false) {
    check(typeof value === 'string' && value.length <= 8192 && !/[\u0000-\u001f]/.test(value));
    const url = new URL(value);
    check((url.protocol === 'https:' || (!httpsOnly && url.protocol === 'http:')) && !url.username && !url.password);
    return value;
  }

  function cleanSite(site) {
    check(typeof site?.id === 'string' && uuid.test(site.id));
    check(typeof site.name === 'string' && site.name.trim() && site.name.length <= 512);
    check(site.type === 'link' || site.type === 'folder');
    check(typeof site.showOnHome === 'boolean');
    const result = {id: site.id, name: site.name, type: site.type, showOnHome: site.showOnHome, tags: []};
    if (site.type === 'folder') {
      check(Array.isArray(site.children));
      result.url = '';
      result.children = site.children.slice();
    } else {
      result.url = webAddress(site.url);
      if (site.customIcon) {
        const icon = site.customIcon;
        check(typeof icon === 'string' && icon.length <= 60000);
        if (!/^text:#[\da-f]{6}:.{1,4}$/iu.test(icon)
          && !/^data:image\/(png|jpeg|webp|gif);base64,[a-z\d+/]+=*$/i.test(icon)) webAddress(icon, true);
        result.customIcon = icon;
      }
    }
    return result;
  }

  function validate(collection) {
    check(Array.isArray(collection?.sites) && collection.sites.length <= limit);
    check(Array.isArray(collection.site_order));
    const sites = collection.sites.map(cleanSite);
    const ids = new Map(sites.map(s => [s.id.toLowerCase(), s]));
    check(ids.size === sites.length);
    const order = new Set(collection.site_order);
    check(order.size === collection.site_order.length);
    for (const id of order) check(typeof id === 'string' && ids.get(id.toLowerCase())?.id === id);
    const children = new Set();
    for (const folder of sites) {
      if (folder.type !== 'folder') continue;
      for (const id of folder.children) {
        check(typeof id === 'string' && !children.has(id));
        const child = ids.get(id.toLowerCase());
        check(child?.type === 'link' && child.id === id);
        children.add(id);
      }
    }
    // Older accounts without an explicit order render their pinned items in array order.
    if (!order.size) {
      for (const site of sites) if (site.showOnHome && !children.has(site.id)) order.add(site.id);
    }
    for (const site of sites) check(!site.showOnHome || order.has(site.id) || children.has(site.id));
    return {sites, site_order: [...order]};
  }

  function backup(collection) {
    const data = {format:'newtab.collection', version:1, createdAt:new Date().toISOString(), ...validate(collection)};
    const json = JSON.stringify(data);
    check(new Blob([json]).size <= maxBytes);
    return json;
  }

  async function read(file) {
    check(file && file.size <= maxBytes);
    const data = JSON.parse(await file.text());
    check(data.format === 'newtab.collection' && data.version === 1);
    return validate(data);
  }

  // Build the next collection without mutating the current page. A null
  // destination removes links. A root destination pins them to the home grid.
  function change(collection, selection, destination, newFolder) {
    const ids = new Set(selection);
    const byId = new Map(collection.sites.map(s => [s.id, s]));
    check(ids.size);
    for (const id of ids) check(byId.get(id)?.type === 'link');
    const remove = destination === null;
    const home = destination === 'root';
    if (!remove && !home && !newFolder) check(byId.get(destination)?.type === 'folder');
    if (newFolder) check(!remove && !home && !byId.has(destination) && uuid.test(destination) && newFolder.trim());
    const order = collection.site_order.filter(id => !ids.has(id));
    const sites = [];
    for (const site of collection.sites) {
      if (site.type === 'folder') {
        const children = site.children.filter(id => !ids.has(id));
        if (site.id === destination) children.push(...ids);
        sites.push({...site, children});
      } else if (!ids.has(site.id)) sites.push(site);
      else if (!remove) sites.push({...site, showOnHome:true});
    }
    if (newFolder) {
      sites.push({id:destination, type:'folder', showOnHome:true, name:newFolder.trim(), url:'', tags:[], children:[...ids]});
      order.push(destination);
    }
    if (home) order.push(...ids);
    return {sites, site_order:order};
  }

  function index(collection) {
    const folders = collection.sites.filter(s => s.type === 'folder');
    const parent = new Map();
    for (const folder of folders) for (const id of folder.children) parent.set(id, folder);
    const counts = new Map();
    // SQL rows may be in UUID order. Keep the visual order of the home grid
    // and each folder, and include unpinned links at the end.
    const byId = new Map(collection.sites.map(site => [site.id, site]));
    const ordered = new Set();
    for (const id of collection.site_order) {
      const site = byId.get(id);
      if (site?.type === 'folder') {
        for (const child of site.children) ordered.add(child);
      } else if (site && !parent.has(id)) ordered.add(id);
    }
    for (const site of collection.sites) ordered.add(site.id);
    const rows = [...ordered].map(id => byId.get(id)).filter(s => s && s.type !== 'folder').map(site => {
      const folder = parent.get(site.id);
      const url = site.url || '';
      let key = url;
      try { key = new URL(url).href; } catch {}
      counts.set(key, (counts.get(key) || 0) + 1);
      return {site, folder, key, search: [site.name, url, folder?.name].join(' ').toLowerCase()};
    });
    for (const row of rows) row.duplicate = counts.get(row.key) > 1;
    return {folders, rows};
  }

  window.Collections = {backup, read, change, index, maxBytes};
})();
