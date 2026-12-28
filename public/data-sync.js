// ===== Data Synchronization Module (Refactored) =====

let syncDebounceTimer = null;
const SYNC_DEBOUNCE_MS = 500;
const USER_DATA_REFRESH_MS = 20 * 1000;
let syncGeneration = 0;
let activeLoadUid = null;
const SYNC_ERROR_NOTIFICATION_THROTTLE_MS = 30 * 1000;
let userDataLoadPromise = null;
let lastSyncNotificationAt = 0;

function getSupabaseClient() {
    const client = window.supabase;
    if (client && typeof client.from === 'function') {
        return client;
    }
    return null;
}

function notifySyncStatus(messageKey, fallback, type = 'warning') {
    if (typeof window.showNotification !== 'function') return;
    const now = Date.now();
    if (now - lastSyncNotificationAt < SYNC_ERROR_NOTIFICATION_THROTTLE_MS) return;
    lastSyncNotificationAt = now;

    const message = (typeof i18n !== 'undefined' && typeof i18n.t === 'function')
        ? (i18n.t(messageKey) !== messageKey ? i18n.t(messageKey) : fallback)
        : fallback;
    window.showNotification(message, type);
}

function parseTimestamp(value) {
    return Date.parse(value) || 0;
}

function currentHomeUser(uid, generation = syncGeneration) {
    return generation === syncGeneration && window.authState?.isLoggedIn
        && window.authState.user?.id === uid;
}

// A stable, defaulted view of a home config. Two configs that would render
// the same page must produce the same signature, even if one came from the DB
// (no `colorMode` alias, missing optional columns) and one from running state.
function canonicalizeConfigValue(value) {
    if (Array.isArray(value)) return value.map(canonicalizeConfigValue);
    if (!value || typeof value !== 'object') return value;
    const sorted = {};
    Object.keys(value).sort().forEach((key) => {
        const next = canonicalizeConfigValue(value[key]);
        if (next !== undefined) sorted[key] = next;
    });
    return sorted;
}

function normalizeConfigForComparison(config) {
    if (!config || typeof config !== 'object') return config;
    let next;
    try {
        next = JSON.parse(JSON.stringify(config));
    } catch (_err) {
        return config;
    }
    delete next._pendingId;
    if (next.settings) delete next.settings.colorMode;
    const s = next.settings || (next.settings = {});
    s.viewMode = s.viewMode || 'general';
    s.engineIndex = Number.isFinite(s.engineIndex) ? s.engineIndex : 0;
    s.engineId = s.engineId || '';
    s.enabledEngineIds = Array.isArray(s.enabledEngineIds) ? s.enabledEngineIds : [];
    s.dateFormatIndex = Number.isFinite(s.dateFormatIndex) ? s.dateFormatIndex : 0;
    s.timeFormat = s.timeFormat === '12h' ? '12h' : '24h';
    s.locale = s.locale || 'zh';
    if (!Object.prototype.hasOwnProperty.call(s, 'wallpaper')) s.wallpaper = null;
    s.appearance = normalizeAppearanceValue(s.appearance);
    s.accent = s.accent || 'blue';
    s.zoomLevel = ['100', '125', '150'].includes(String(s.zoomLevel)) ? String(s.zoomLevel) : '100';
    s.openBehavior = s.openBehavior === 'current' ? 'current' : 'newtab';

    next.sites = Array.isArray(next.sites) ? next.sites : [];
    next.sites = next.sites.map((site) => {
        const out = { ...site };
        out.tags = Array.isArray(out.tags) ? out.tags : [];
        out.showOnHome = out.showOnHome !== false;
        out.type = out.type === 'folder' ? 'folder' : 'link';
        if (out.type === 'folder') out.children = Array.isArray(out.children) ? out.children : [];
        else delete out.children;
        if (!out.customIcon) delete out.customIcon;
        return out;
    });
    next.tags = Array.isArray(next.tags) ? next.tags : [];
    next.site_order = Array.isArray(next.site_order) ? next.site_order : [];
    next.tag_order = Array.isArray(next.tag_order) ? next.tag_order : [];
    if (!next.workbench || !Object.keys(next.workbench).length) next.workbench = null;
    return next;
}

function configSignature(config) {
    try {
        return JSON.stringify(canonicalizeConfigValue(normalizeConfigForComparison(config)));
    } catch (_err) {
        return '';
    }
}

function normalizeAppearanceValue(value) {
    if (value === 'system') return 'auto';
    return ['light', 'dark', 'auto'].includes(value) ? value : 'auto';
}

function normalizeEngineId(input) {
    if (!input) return '';
    return String(input).trim();
}

function normalizeEnabledEngineIds(input) {
    if (!Array.isArray(input)) return null;
    const cleaned = input.map(v => String(v || '').trim()).filter(Boolean);
    return cleaned.length ? cleaned : null;
}

function isMissingRelationError(err) {
    const message = String(err?.message || '').toLowerCase();
    const details = String(err?.details || '').toLowerCase();
    return String(err?.code || '') === '42P01'
        || ((message + details).includes('relation') && (message + details).includes('does not exist'));
}

function isMissingFunctionError(err) {
    const message = String(err?.message || '').toLowerCase();
    const details = String(err?.details || '').toLowerCase();
    return String(err?.code || '') === '42883'
        || ((message + details).includes('function') && (message + details).includes('does not exist'));
}

function isNoRowsError(err) {
    return String(err?.code || '') === 'PGRST116';
}

function isUuidLike(value) {
    return typeof value === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function generateSyncUuid() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        const v = c === 'x' ? r : (r & 0x3) | 0x8;
        return v.toString(16);
    });
}

function ensureSiteIdsAreUuid() {
    if (typeof state === 'undefined' || !Array.isArray(state.sites)) return;

    const idMap = new Map();
    let changed = false;

    state.sites = state.sites.map((site) => {
        if (isUuidLike(site?.id)) return site;
        const nextId = generateSyncUuid();
        idMap.set(String(site?.id), nextId);
        changed = true;
        return { ...site, id: nextId };
    });

    if (!changed) return;

    for (const site of state.sites) {
        if (Array.isArray(site.children)) site.children = site.children.map(id => idMap.get(String(id)) || id);
    }
    if (Array.isArray(state.siteOrder)) {
        state.siteOrder = state.siteOrder.map((id) => idMap.get(String(id)) || id);
    }

}

function compactSupabaseError(err) {
    if (!err) return '';
    return [err.code, err.message, err.details].filter(Boolean).join(' | ');
}

async function readTable(query, { optional = false, single = false } = {}) {
    const { data, error } = await query;
    if (error) {
        if (single && isNoRowsError(error)) return null;
        if (optional && isMissingRelationError(error)) return [];
        throw error;
    }
    if (!single && !Array.isArray(data)) throw new Error('Incomplete table response');
    return data;
}

function buildHomeConfigFromLegacy(legacy) {
    if (!legacy || !legacy.settingsRow) return null;

    const siteTagMap = new Map();
    for (const row of legacy.siteTagsRows || []) {
        if (!siteTagMap.has(row.site_id)) {
            siteTagMap.set(row.site_id, []);
        }
        siteTagMap.get(row.site_id).push(row.tag_name);
    }

    const sites = (legacy.sitesRows || []).map((row) => ({
        id: row.id,
        name: row.name,
        url: row.url || '',
        showOnHome: row.show_on_home !== false,
        tags: siteTagMap.get(row.id) || [],
        type: row.type === 'folder' ? 'folder' : 'link',
        children: row.type === 'folder' ? (Array.isArray(row.children) ? row.children : []) : undefined,
        customIcon: row.icon || undefined
    })).map(decodeSiteIcon);

    const orderedSiteIds = (legacy.siteOrderRows || [])
        .slice()
        .sort((a, b) => (a.position || 0) - (b.position || 0))
        .map((row) => row.site_id);

    const orderedTagNames = (legacy.tagOrderRows || [])
        .slice()
        .sort((a, b) => (a.position || 0) - (b.position || 0))
        .map((row) => row.tag_name);

    return {
        sites,
        tags: (legacy.tagsRows || []).map((row) => row.name),
        site_order: orderedSiteIds,
        tag_order: orderedTagNames,
        settings: {
            viewMode: legacy.settingsRow.view_mode || 'general',
            engineIndex: legacy.settingsRow.engine_index || 0,
            engineId: legacy.settingsRow.engine_id || '',
            enabledEngineIds: Array.isArray(legacy.settingsRow.enabled_engine_ids) ? legacy.settingsRow.enabled_engine_ids : [],
            dateFormatIndex: legacy.settingsRow.date_format_index || 0,
            timeFormat: legacy.settingsRow.time_format || '24h',
            locale: legacy.settingsRow.locale || 'zh',
            wallpaper: legacy.settingsRow.wallpaper || null,
            // color_mode now stores 'light' | 'dark' | 'auto'
            appearance: normalizeAppearanceValue(legacy.settingsRow.color_mode),
            // undefined when the accent column doesn't exist yet: the local choice stays
            accent: legacy.settingsRow.accent_color || undefined,
            zoomLevel: legacy.settingsRow?.zoom_level || '100',
            openBehavior: legacy.settingsRow?.open_behavior || 'newtab'
        },
        workbench: legacy.settingsRow?.workbench || null
    };
}

async function fetchLegacyConfigs(uid) {
    const db = getSupabaseClient();
    if (!db) {
        throw new Error('Supabase client is not ready');
    }

    // Only a successful empty result means the user removed all their sites.
    // Never publish a partial snapshot when a parallel read fails.
    const [settingsRow, sitesRows, tagsRows, siteTagsRows, siteOrderRows, tagOrderRows] = await Promise.all([
        readTable(db.from('user_home_settings').select('*').eq('user_id', uid).single(), { single: true }),
        readSitesRows(db, uid),
        readTable(db.from('user_tags').select('name').eq('user_id', uid), { optional: true }),
        readTable(db.from('user_site_tags').select('site_id,tag_name').eq('user_id', uid), { optional: true }),
        readTable(db.from('user_site_order').select('site_id,position').eq('user_id', uid), { optional: true }),
        readTable(db.from('user_tag_order').select('tag_name,position').eq('user_id', uid), { optional: true })
    ]);

    return {
        homeConfig: buildHomeConfigFromLegacy({ settingsRow, sitesRows, tagsRows, siteTagsRows, siteOrderRows, tagOrderRows }),
        homeUpdatedAt: settingsRow?.updated_at
    };
}

// True once a read shows user_sites has no `icon` column yet
// (supabase_glass_migration.sql not applied). Custom icons then stay local.
let siteIconColumnMissing = false;

async function readSitesRows(db, uid) {
    const columns = ['id,name,url,show_on_home,type,children,icon', 'id,name,url,show_on_home,type,children', 'id,name,url,show_on_home'];
    for (const fields of columns) {
        try {
            const rows = await readTable(db.from('user_sites').select(fields).eq('user_id', uid));
            siteIconColumnMissing = !fields.endsWith(',icon');
            return rows;
        } catch (err) {
            if (!['42703', 'PGRST204'].includes(err.code) || fields === columns.at(-1)) throw err;
        }
    }
}

function buildHomeSettingsRow(uid, payload, syncedAt) {
    const s = payload?.settings || {};
    return {
        user_id: uid,
        view_mode: s.viewMode || 'general',
        engine_index: Number.isFinite(s.engineIndex) ? s.engineIndex : 0,
        engine_id: s.engineId || null,
        enabled_engine_ids: Array.isArray(s.enabledEngineIds) ? s.enabledEngineIds : [],
        date_format_index: Number.isFinite(s.dateFormatIndex) ? s.dateFormatIndex : 0,
        time_format: s.timeFormat || '24h',
        locale: s.locale || 'zh',
        wallpaper: Object.prototype.hasOwnProperty.call(s, 'wallpaper') ? s.wallpaper : null,
        theme: 'glass',
        color_mode: normalizeAppearanceValue(s.appearance),
        accent_color: s.accent || 'blue',
        zoom_level: s.zoomLevel || '100',
        open_behavior: s.openBehavior || 'newtab',
        workbench: payload?.workbench || null,
        updated_at: syncedAt
    };
}

async function writeOptionalTable(operationName, runner) {
    const res = await runner();
    if (res?.error) {
        if (isMissingRelationError(res.error)) {
            console.warn(`Skipping missing optional sync table during ${operationName}:`, compactSupabaseError(res.error));
            return false;
        }
        throw res.error;
    }
    return true;
}

async function writeRequiredTable(operationName, runner) {
    const res = await runner();
    if (res?.error) {
        throw new Error(`${operationName} failed: ${compactSupabaseError(res.error)}`);
    }
    return true;
}

async function writeHomeSettingsRow(uid, payload, syncedAt) {
    const db = getSupabaseClient();
    try {
        await writeRequiredTable('home settings upsert', () => (
            db
                .from('user_home_settings')
                .upsert(buildHomeSettingsRow(uid, payload, syncedAt), { onConflict: 'user_id' })
        ));
        return;
    } catch (err) {
        // Migration not applied yet: the new columns (zoom_level / open_behavior / workbench)
        // are missing, so retry with the legacy column set instead of failing the whole sync.
        const msg = compactSupabaseError(err).toLowerCase();
        if (msg.includes('zoom_level') || msg.includes('open_behavior') || msg.includes('workbench') || msg.includes('accent_color') || msg.includes('column')) {
            const s = payload?.settings || {};
            await writeRequiredTable('home settings upsert (legacy)', () => (
                db
                    .from('user_home_settings')
                    .upsert({
                        user_id: uid,
                        view_mode: s.viewMode || 'general',
                        engine_index: Number.isFinite(s.engineIndex) ? s.engineIndex : 0,
                        engine_id: s.engineId || null,
                        enabled_engine_ids: Array.isArray(s.enabledEngineIds) ? s.enabledEngineIds : [],
                        date_format_index: Number.isFinite(s.dateFormatIndex) ? s.dateFormatIndex : 0,
                        time_format: s.timeFormat || '24h',
                        locale: s.locale || 'zh',
                        wallpaper: Object.prototype.hasOwnProperty.call(s, 'wallpaper') ? s.wallpaper : null,
                        theme: 'glass',
                        color_mode: normalizeAppearanceValue(s.appearance),
                        updated_at: syncedAt
                    }, { onConflict: 'user_id' })
            ));
            return;
        }
        throw err;
    }
}

async function saveLegacyHomeConfigFallback(uid, payload, syncedAt) {
    const db = getSupabaseClient();
    if (!db) {
        throw new Error('Supabase client is not ready');
    }

    const sites = Array.isArray(payload?.sites) ? payload.sites : [];
    const tags = Array.isArray(payload?.tags) ? payload.tags : [];
    const siteOrder = Array.isArray(payload?.site_order) ? payload.site_order : [];
    const tagOrder = Array.isArray(payload?.tag_order) ? payload.tag_order : [];

    await writeHomeSettingsRow(uid, payload, syncedAt);

    const hasSitesTable = await writeOptionalTable('sites delete', () => (
        db.from('user_sites').delete().eq('user_id', uid)
    ));
    if (hasSitesTable && sites.length) {
        const rowsFull = sites.map((site) => ({
            id: site.id,
            user_id: uid,
            name: site.name || '',
            url: site.url || '',
            show_on_home: site.showOnHome !== false,
            type: site.type === 'folder' ? 'folder' : 'link',
            children: site.type === 'folder' ? (Array.isArray(site.children) ? site.children : []) : [],
            icon: encodeSiteIcon(site) || null,
            updated_at: syncedAt
        }));
        let ok;
        try {
            ok = await writeOptionalTable('sites insert', () => db.from('user_sites').insert(rowsFull));
        } catch (err) {
            // `icon` column missing (migration not applied): retry without it.
            if (!/icon/i.test(compactSupabaseError(err))) throw err;
            siteIconColumnMissing = true;
            ok = await writeOptionalTable('sites insert (no icon)', () => (
                db.from('user_sites').insert(rowsFull.map(({ icon, ...row }) => row))
            ));
        }
        if (!ok) {
            // Migration not applied: retry without type/children columns
            const rowsLegacy = rowsFull.map((r) => ({
                id: r.id,
                user_id: r.user_id,
                name: r.name,
                url: r.url,
                show_on_home: r.show_on_home,
                updated_at: r.updated_at
            }));
            await writeOptionalTable('sites insert (legacy)', () => db.from('user_sites').insert(rowsLegacy));
        }
    }

    const hasTagsTable = await writeOptionalTable('tags delete', () => (
        db.from('user_tags').delete().eq('user_id', uid)
    ));
    if (hasTagsTable && tags.length) {
        await writeOptionalTable('tags insert', () => (
            db.from('user_tags').insert(tags.map((name) => ({
                user_id: uid,
                name,
                updated_at: syncedAt
            })))
        ));
    }

    const hasSiteTagsTable = await writeOptionalTable('site tags delete', () => (
        db.from('user_site_tags').delete().eq('user_id', uid)
    ));
    if (hasSiteTagsTable) {
        const rows = [];
        for (const site of sites) {
            if (!site?.id || !Array.isArray(site.tags)) continue;
            for (const tagName of site.tags) {
                if (tagName) {
                    rows.push({
                        user_id: uid,
                        site_id: site.id,
                        tag_name: tagName
                    });
                }
            }
        }
        if (rows.length) {
            await writeOptionalTable('site tags insert', () => db.from('user_site_tags').insert(rows));
        }
    }

    const hasSiteOrderTable = await writeOptionalTable('site order delete', () => (
        db.from('user_site_order').delete().eq('user_id', uid)
    ));
    if (hasSiteOrderTable && siteOrder.length) {
        await writeOptionalTable('site order insert', () => (
            db.from('user_site_order').insert(siteOrder.map((siteId, index) => ({
                user_id: uid,
                site_id: siteId,
                position: index
            })))
        ));
    }

    const hasTagOrderTable = await writeOptionalTable('tag order delete', () => (
        db.from('user_tag_order').delete().eq('user_id', uid)
    ));
    if (hasTagOrderTable && tagOrder.length) {
        await writeOptionalTable('tag order insert', () => (
            db.from('user_tag_order').insert(tagOrder.map((tagName, index) => ({
                user_id: uid,
                tag_name: tagName,
                position: index
            })))
        ));
    }
}

let rpcDisabledForSession = false;

async function saveLegacyHomeConfig(payload, syncedAt) {
    const db = getSupabaseClient();
    if (!db) {
        throw new Error('Supabase client is not ready');
    }

    const uid = window.authState?.user?.id;
    if (!uid) throw new Error('Missing authenticated user id');

    // Compatibility for older installations without the RPC.
    if (rpcDisabledForSession) {
        await saveLegacyHomeConfigFallback(uid, payload, syncedAt);
        return;
    }

    const { error } = await db.rpc('sync_home_config', {
        p_payload: {
            ...payload,
            updated_at: syncedAt
        }
    });
    if (!error) return;

    // A network, permission or transient server error must never start
    // a second, non-transactional delete/insert sequence.
    if (!isMissingFunctionError(error) && error.code !== 'PGRST202') throw error;
    if (!currentHomeUser(uid)) return;
    rpcDisabledForSession = true;
    await saveLegacyHomeConfigFallback(uid, payload, syncedAt);
}

function buildCurrentHomePayload() {
    ensureSiteIdsAreUuid();

    return {
        sites: (state.sites || []).map(s => ({
            id: s.id,
            name: s.name,
            url: s.url || '',
            tags: Array.isArray(s.tags) ? s.tags : [],
            showOnHome: !!s.showOnHome,
            type: s.type === 'folder' ? 'folder' : 'link',
            children: s.type === 'folder' ? (Array.isArray(s.children) ? s.children : []) : undefined,
            customIcon: encodeSiteIcon(s)
        })),
        tags: state.tags || [],
        tag_order: state.tagOrder || [],
        site_order: state.siteOrder || [],
        settings: {
            viewMode: state.viewMode || 'general',
            engineIndex: state.engineIndex || 0,
            engineId: state.engineId || '',
            enabledEngineIds: Array.isArray(state.enabledEngineIds) ? state.enabledEngineIds : [],
            dateFormatIndex: state.dateFormatIndex || 0,
            timeFormat: state.timeFormat || '24h',
            locale: (typeof i18n !== 'undefined' && i18n.currentLocale) ? i18n.currentLocale : (localStorage.getItem('locale') || 'zh'),
            wallpaper: window.wallpaperState?.selectedWallpaper || null,
            appearance: normalizeAppearanceValue(window.getAppearance?.()),
            // Same value under the old key: the sync_home_config RPC deployed
            // before supabase_glass_migration.sql reads settings.colorMode.
            colorMode: normalizeAppearanceValue(window.getAppearance?.()),
            accent: window.getAccent?.() || 'blue',
            zoomLevel: state.zoomLevel || '100',
            openBehavior: state.openBehavior || 'newtab'
        },
        // Chat messages stay on this device (see workbenchSyncPayload in workspace.js)
        workbench: window.getWorkbenchSyncPayload ? window.getWorkbenchSyncPayload() : (window.workbench || undefined)
    };
}

// Text icons travel in the same `icon` column as images: "text:#rrggbb:Label".
const TEXT_ICON_RE = /^text:(#[0-9a-f]{6}):(.{1,16})$/is;

function encodeSiteIcon(site) {
    if (site && site.iconText && /^#[0-9a-f]{6}$/i.test(site.iconColor || '')) {
        return 'text:' + site.iconColor + ':' + Array.from(String(site.iconText)).slice(0, 4).join('');
    }
    return (site && site.customIcon) || undefined;
}

// Splits a stored icon back into customIcon or iconText/iconColor.
function decodeSiteIcon(site) {
    if (!site) return site;
    const m = typeof site.customIcon === 'string' && site.customIcon.match(TEXT_ICON_RE);
    if (m) {
        delete site.customIcon;
        site.iconColor = m[1].toLowerCase();
        site.iconText = m[2];
    }
    return site;
}

// Applies the parsed Home Config payload directly to internal running state
function applyHomeConfig(config) {
    if (!config || typeof config !== 'object') return;
    const previousOpenFolderId = state.openFolderId;

    if (Array.isArray(config.sites)) {
        // Without the icon column the server can't return custom icons; keep
        // the ones this device has instead of wiping them on every refresh.
        config.sites.forEach(decodeSiteIcon);
        if (siteIconColumnMissing && Array.isArray(state.sites)) {
            const localIcons = new Map(state.sites.filter((x) => x && (x.customIcon || x.iconText)).map((x) => [x.id, x]));
            config.sites.forEach((site) => {
                const local = site && !site.customIcon && !site.iconText && localIcons.get(site.id);
                if (!local) return;
                if (local.customIcon) site.customIcon = local.customIcon;
                if (local.iconText) { site.iconText = local.iconText; site.iconColor = local.iconColor; }
            });
        }
        state.sites = config.sites;
    }
    if (Array.isArray(config.tags)) state.tags = config.tags;
    if (Array.isArray(config.site_order)) state.siteOrder = config.site_order;
    if (Array.isArray(config.tag_order)) state.tagOrder = config.tag_order;
    // Convert old tags locally. Only a user edit should initiate an upload.
    window.migrateTagsToFolders?.();

    const s = config.settings || {};
    // A background refresh must not close a folder the user has open. Keep it
    // when the folder still exists; otherwise fall back to the home grid.
    state.openFolderId = (previousOpenFolderId && Array.isArray(state.sites)
        && state.sites.some((site) => site && site.id === previousOpenFolderId && site.type === 'folder'))
        ? previousOpenFolderId
        : null;

    if (typeof s.viewMode === 'string') state.viewMode = s.viewMode;
    if (Number.isFinite(s.engineIndex)) state.engineIndex = s.engineIndex;
    if (typeof s.engineId === 'string') state.engineId = normalizeEngineId(s.engineId);
    
    const normalizedEnabled = normalizeEnabledEngineIds(s.enabledEngineIds);
    if (normalizedEnabled) state.enabledEngineIds = normalizedEnabled;
    
    if (Number.isFinite(s.dateFormatIndex)) state.dateFormatIndex = s.dateFormatIndex;
    if (typeof s.timeFormat === 'string') state.timeFormat = s.timeFormat;

    if (typeof s.locale === 'string') {
        if (typeof i18n !== 'undefined' && i18n.setLocale) {
            i18n.setLocale(s.locale, false);
        } else {
            localStorage.setItem('locale', s.locale);
        }
    }

    if (typeof s.openBehavior === 'string') {
        state.openBehavior = s.openBehavior === 'current' ? 'current' : 'newtab';
        localStorage.setItem('openBehavior', state.openBehavior);
    }

    if (config.workbench && typeof window.applyRemoteWorkbench === 'function') {
        window.applyRemoteWorkbench(config.workbench);
    }

    if (typeof s.zoomLevel === 'string' && window.applyZoomLevel) {
        window.applyZoomLevel(s.zoomLevel, false);
    }

    if (Object.prototype.hasOwnProperty.call(s, 'wallpaper') && window.applyWallpaper) {
        window.applyWallpaper(s.wallpaper, { sync: false });
    }

    if (typeof s.appearance === 'string') {
        window.setAppearance?.(s.appearance, { sync: false });
    }
    if (typeof s.accent === 'string') {
        window.setAccent?.(s.accent, { sync: false });
    }
}

function isEditingSurfaceActive() {
    try {
        return !!(window.isConfigEditingSurfaceActive && window.isConfigEditingSurfaceActive());
    } catch (_err) {
        return false;
    }
}

const store = window.HomeStore;
const syncAction = document.getElementById?.('homeSyncAction');
let deferredRemoteTimer;
let shownSerial = -1;
let writeSequence = 0;
let legacyUntil = Number(localStorage.getItem('home_legacy_until')) || 0;
const localWrites = new Set();
let currentContentId = null;
let supportsRealtime = false;

function updateSyncAction(record) {
    window.HomeStatus?.record(record);
}

function displayHome(config) {
    applyHomeConfig(config);
    window.renderHome?.();
    window.renderSearchEngine?.();
    window.updateTime?.();
}

function showRecord(uid, record, force = false) {
    if (!currentHomeUser(uid) || !record.home || record.serial < shownSerial) return false;
    updateSyncAction(record);
    if (!force && isEditingSurfaceActive()) {
        clearTimeout(deferredRemoteTimer);
        deferredRemoteTimer = setTimeout(() => showCachedHome(uid), 800);
        return false;
    }
    // A settings-only cache can restore appearance, but must never publish
    // guest defaults before we have the account's collection.
    window.authState.homeReady = Array.isArray(record.home.sites);
    supportsRealtime = record.revision != null;
    if (supportsRealtime) updateRealtime(uid);
    currentContentId = record.contentId ?? null;
    shownSerial = record.serial;
    if (force || configSignature(record.home) !== configSignature(buildCurrentHomePayload())) {
        displayHome(record.home);
    }
    return window.authState.homeReady;
}

async function showCachedHome(uid, force = false) {
    const generation = syncGeneration;
    const sequence = writeSequence;
    if (!currentHomeUser(uid)) return false;
    try {
        const record = await store.read(uid);
        if (!currentHomeUser(uid, generation) || sequence !== writeSequence) return false;
        return showRecord(uid, record, force);
    } catch (err) {
        console.warn('Cannot restore home snapshot:', err);
        notifySyncStatus('syncLoadFailed', 'Could not restore saved settings.');
        return false;
    }
}

async function hydrateCachedConfigFromLastUser() {
    const uid = window.authState?.user?.id;
    return !!uid && showCachedHome(uid, true);
}

syncAction?.addEventListener('click', handleSyncAction);
document.getElementById?.('syncNow')?.addEventListener('click', handleSyncAction);
async function handleSyncAction() {
    try {
        await runSyncAction();
    } catch (err) {
        reportSyncError(err, false);
    }
}

async function runSyncAction() {
    const uid = window.authState?.user?.id;
    if (!uid) return;
    if (window.HomeStatus?.needsLocalSave()) return saveUserDataToBackend();
    const record = await store.read(uid);
    if (!currentHomeUser(uid)) return;
    if (record.pendingId) return flushPendingProfileSync();
    if (!record.conflict) return loadUserData({ force: true, skipLocalHydration: true });
    if (!window.confirm(i18n.t('syncRestoreConfirm'))) return;
    displayHome(record.conflict);
    await saveUserDataToBackend(false, record.serial);
}

function buildHomeDelta(base, next) {
    const patch = {};
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const previous = new Map(base.sites.map(site => [site.id, site]));
    const changed = [];
    for (const site of next.sites) {
        const old = previous.get(site.id);
        previous.delete(site.id);
        if (!old || old.name !== site.name || old.url !== site.url || old.type !== site.type
            || old.showOnHome !== site.showOnHome || encodeSiteIcon(old) !== encodeSiteIcon(site)
            || !same(old.children, site.children) || !same(old.tags, site.tags)) changed.push(site);
    }
    if (changed.length) patch.sites = changed;
    if (previous.size) patch.removed = [...previous.keys()];
    for (const field of ['tags', 'tag_order', 'site_order', 'workbench']) {
        if (next[field] !== undefined && !same(base[field], next[field])) patch[field] = next[field];
    }
    for (const [field, value] of Object.entries(next.settings)) {
        if (field !== 'colorMode' && !same(base.settings[field], value)) {
            (patch.settings ??= {})[field] = value;
        }
    }
    return patch;
}

async function readVersion(uid) {
    const query = getSupabaseClient().from('user_home_settings').select('updated_at').eq('user_id', uid).single();
    const row = await readTable(query, { single: true });
    if (!row?.updated_at) throw new Error('Missing remote version');
    return row.updated_at;
}

function sameVersion(a, b) {
    return a === b || (parseTimestamp(a) && parseTimestamp(a) === parseTimestamp(b));
}

// Prefer one conditional statement. Older installations use one small
// version query on a warm cache, then six reads only when the version changes.
async function fetchHome(uid, record = {}) {
    const db = getSupabaseClient();
    if (record.revision != null || Date.now() >= legacyUntil) {
        const revision = Array.isArray(record.home?.sites) ? record.revision ?? null : null;
        const { data, error } = await db.rpc('read_home_v2', { p_revision: revision });
        if (!error) {
            if (data?.unchanged && revision != null && revision === data.revision) return null;
            const fields = ['sitesRows', 'tagsRows', 'siteTagsRows', 'siteOrderRows', 'tagOrderRows'];
            if (!data?.settingsRow?.updated_at || !Number.isSafeInteger(data.revision)
                || fields.some(field => !Array.isArray(data[field]))) throw new Error('Incomplete home response');
            siteIconColumnMissing = false;
            return { homeConfig: buildHomeConfigFromLegacy(data), revision: data.revision,
                homeUpdatedAt: data.settingsRow.updated_at };
        }
        if (!isMissingFunctionError(error) && error.code !== 'PGRST202') throw error;
        legacyUntil = Date.now() + 10 * 60000;
        try { localStorage.setItem('home_legacy_until', String(legacyUntil)); } catch {}
    }
    if (Array.isArray(record.home?.sites) && record.version && sameVersion(await readVersion(uid), record.version)) return null;
    return fetchLegacyConfigs(uid);
}

function installRemote(record, remote) {
    record.contentId = generateSyncUuid();
    record.home = remote.homeConfig;
    record.version = remote.homeUpdatedAt;
    record.revision = remote.revision ?? null;
    record.base = null;
    record.pendingId = null;
}

async function sendHome(uid, record, generation) {
    const { base, home, pendingId, revision, version } = record;
    if (base && revision != null) {
        const patch = buildHomeDelta(base, home);
        if (!Object.keys(patch).length) return { revision, updatedAt: version };
        const { data, error } = await getSupabaseClient().rpc('patch_home_v2', {
            p_revision: revision, p_edit: pendingId, p_patch: patch
        });
        if (error) throw error;
        if (data?.conflict) {
            const remote = await fetchHome(uid);
            if (!remote?.homeConfig) throw new Error('Incomplete conflict snapshot');
            return { remote };
        }
        if (!data?.updatedAt || !Number.isSafeInteger(data.revision)) throw new Error('Missing update acknowledgement');
        return data;
    }
    if (version && !sameVersion(await readVersion(uid), version)) {
        const remote = await fetchLegacyConfigs(uid);
        if (!remote.homeConfig) throw new Error('Missing remote home');
        const signature = configSignature(remote.homeConfig);
        if (signature === configSignature(home)) return { updatedAt: remote.homeUpdatedAt };
        if (!base || signature !== configSignature(base)) return { remote };
    }
    if (!currentHomeUser(uid, generation)) throw new Error('Session changed');
    const updatedAt = new Date().toISOString();
    await saveLegacyHomeConfig(home, updatedAt);
    return { updatedAt };
}

// Browser locks coordinate pages. The transaction token still protects newer
// edits if the browser lacks Web Locks or a response is delayed.
let networkQueue = Promise.resolve();
function withHomeLock(uid, task) {
    const run = () => navigator.locks?.request ? navigator.locks.request('newtab-home-' + uid, task) : task();
    const result = networkQueue.then(run);
    networkQueue = result.catch(() => {});
    return result;
}

async function uploadPending(uid, record, generation) {
    if (!record.pendingId) return true;
    if (!Array.isArray(record.home?.sites)) throw new Error('Incomplete pending snapshot');
    window.HomeStatus?.start('write');
    const ack = await sendHome(uid, record, generation);
    if (!currentHomeUser(uid, generation)) return false;
    const next = await store.update(uid, latest => {
        if (!currentHomeUser(uid, generation) || !latest.pendingId) return false;
        if (ack.remote) {
            if (latest.pendingId !== record.pendingId) return false;
            latest.conflict = latest.home;
            installRemote(latest, ack.remote);
        } else {
            latest.version = ack.updatedAt;
            latest.revision = ack.revision ?? null;
            if (latest.pendingId === record.pendingId) {
                latest.pendingId = null;
                latest.base = null;
            } else {
                latest.base = record.home;
            }
        }
    });
    if (!currentHomeUser(uid, generation)) return false;
    store.notify(uid, next.serial);
    updateSyncAction(next);
    window.HomeStatus?.success(ack.remote ? 'conflict' : 'ok');
    if (ack.remote) {
        showRecord(uid, next);
        notifySyncStatus('syncRemoteWins', 'Cloud changes loaded. Your local copy is available.', 'info');
        return false;
    }
    if (next.contentId === currentContentId) shownSerial = Math.max(shownSerial, next.serial);
    else showRecord(uid, next);
    return true;
}

function reportSyncError(err, saving) {
    window.HomeStatus?.failure(saving ? 'syncSaveFailed' : 'syncLoadFailed');
    console.warn('Home sync:', compactSupabaseError(err));
    if (saving) notifySyncStatus('syncSaveFailed', 'Changes have not synced yet.');
    else notifySyncStatus('syncLoadFailed', 'Could not refresh home.');
}

async function flushPendingProfileSync() {
    const uid = window.authState?.user?.id;
    const generation = syncGeneration;
    if (!uid || !currentHomeUser(uid) || !navigator.onLine || !getSupabaseClient()) return false;
    try {
        return await withHomeLock(uid, async () => {
            const record = await store.read(uid);
            return currentHomeUser(uid, generation) && uploadPending(uid, record, generation);
        });
    } catch (err) {
        if (currentHomeUser(uid, generation)) reportSyncError(err, true);
        return false;
    }
}

// Persist the pending token, last acknowledged base, and current home together.
async function saveUserDataToBackend(immediate = true, restoreSerial, collectionEdit) {
    const uid = window.authState?.user?.id;
    const generation = syncGeneration;
    if (!uid || !currentHomeUser(uid)) return false;
    if (window.authState.homeReady === false) {
        notifySyncStatus('syncLoadFailed', 'Please wait for your home to load.');
        return false;
    }
    const sequence = ++writeSequence;
    let pendingId;
    try {
        const payload = buildCurrentHomePayload();
        let previous;
        if (collectionEdit) {
            previous = { sites: payload.sites, site_order: payload.site_order, savedAt: Date.now() };
            payload.sites = collectionEdit.next.sites;
            payload.site_order = collectionEdit.next.site_order;
        }
        const home = typeof structuredClone === 'function' ? structuredClone(payload) : JSON.parse(JSON.stringify(payload));
        pendingId = generateSyncUuid();
        localWrites.add(pendingId);
        let stale = false;
        const record = await store.update(uid, latest => {
            if (!currentHomeUser(uid, generation)) return false;
            if (collectionEdit) {
                // Check inside the same transaction that saves the recovery copy.
                // A late upload acknowledgement may change serial, but not content.
                if (latest.conflict || (latest.contentId ?? null) !== collectionEdit.contentId
                    || collectionEdit.uid !== uid || sequence !== writeSequence) return false;
                latest.collectionBackup = previous;
            }
            if (restoreSerial != null && latest.serial !== restoreSerial) throw new Error('Conflict changed');
            // An editor may have deferred a change from another tab. Keep
            // the edit as a recoverable copy instead of publishing stale data.
            if (shownSerial >= 0 && latest.contentId && latest.contentId !== currentContentId
                && !localWrites.has(latest.contentId) && restoreSerial == null) {
                latest.conflict = home;
                stale = true;
                return;
            }
            if (restoreSerial != null) latest.conflict = null;
            if (!latest.pendingId) latest.base = latest.home;
            if (home.workbench === undefined && latest.home?.workbench) home.workbench = latest.home.workbench;
            latest.home = home;
            latest.pendingId = pendingId;
            latest.contentId = pendingId;
        });
        if (!currentHomeUser(uid, generation)) return false;
        if (collectionEdit && record.pendingId !== pendingId) return false;
        store.notify(uid, record.serial);
        if (stale) {
            showRecord(uid, record, true);
            notifySyncStatus('syncRemoteWins', 'Cloud changes loaded. Your local copy is available.', 'info');
            return false;
        }
        window.HomeStatus?.savedLocally();
        currentContentId = pendingId;
        shownSerial = record.serial;
        updateSyncAction(record);
        if (collectionEdit) {
            state.sites = home.sites.map(decodeSiteIcon);
            state.siteOrder = home.site_order;
            window.renderHome?.();
        }
    } catch (err) {
        if (!collectionEdit && currentHomeUser(uid, generation)) window.HomeStatus?.failure('localSaveFailed');
        console.error('Local save failed:', err);
        notifySyncStatus('localSaveFailed', 'Could not save locally.', 'error');
        return false;
    } finally {
        localWrites.delete(pendingId);
    }
    if (sequence !== writeSequence) return true;
    clearTimeout(syncDebounceTimer);
    if (immediate) return flushPendingProfileSync();
    syncDebounceTimer = setTimeout(flushPendingProfileSync, SYNC_DEBOUNCE_MS);
    return true;
}

function collectionSnapshot() {
    const uid = window.authState?.user?.id;
    if (!currentHomeUser(uid) || !window.authState.homeReady) return null;
    const { sites, site_order } = buildCurrentHomePayload();
    return { uid, contentId: currentContentId, sites, site_order };
}

window.collectionSnapshot = collectionSnapshot;
window.saveCollection = (snapshot, next) => {
    if (!snapshot || !currentHomeUser(snapshot.uid) || currentContentId !== snapshot.contentId) return false;
    return saveUserDataToBackend(false, undefined, { uid: snapshot.uid, contentId: snapshot.contentId, next });
};

function markHomeConfigUpdated() {
    return saveUserDataToBackend(false);
}

let homeChannel;
let subscribedUid;
let invalidated = false;
let lastProbe = 0;

function updateRealtime(uid) {
    const db = getSupabaseClient();
    if (subscribedUid && (subscribedUid !== uid || document.hidden)) {
        db?.removeChannel?.(homeChannel);
        subscribedUid = null;
        homeChannel = null;
    }
    if (!supportsRealtime || !uid || subscribedUid || document.hidden || !db?.channel || !currentHomeUser(uid)) return;
    subscribedUid = uid;
    const generation = syncGeneration;
    homeChannel = db.channel('home-' + uid).on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'user_home_settings', filter: 'user_id=eq.' + uid
    }, async event => {
        if (!currentHomeUser(uid, generation)) return;
        // Invalidation only. Never apply an event as a complete snapshot.
        const record = await store.read(uid);
        if (!currentHomeUser(uid, generation) || (record.pendingId && record.pendingId === event.new?.last_home_edit)
            || record.revision >= event.new?.home_revision) return;
        invalidated = true;
        loadUserData({ skipLocalHydration: true, force: true });
    }).subscribe();
}

async function loadUserData(options = {}) {
    const uid = window.authState?.user?.id;
    if (!uid || !currentHomeUser(uid) || !getSupabaseClient()) return;
    if (userDataLoadPromise && activeLoadUid === uid) return userDataLoadPromise;
    const generation = syncGeneration;
    activeLoadUid = uid;
    invalidated = false;
    let saving = false;
    userDataLoadPromise = withHomeLock(uid, async () => {
        const record = await store.read(uid);
        if (!currentHomeUser(uid, generation)) return;
        if (!options.skipLocalHydration || (record.home && shownSerial < record.serial)) showRecord(uid, record);
        if (!navigator.onLine || window.HomeStatus?.needsLocalSave()) return;
        if (record.pendingId) {
            saving = true;
            return uploadPending(uid, record, generation);
        }
        const probeKey = 'home_probe_' + uid;
        const recent = Math.max(lastProbe, Number(localStorage.getItem(probeKey)) || 0);
        if (!options.force && Array.isArray(record.home?.sites) && Date.now() - recent < 3000) return;

        const sequence = writeSequence;
        window.HomeStatus?.start();
        const remote = await fetchHome(uid, record);
        if (!currentHomeUser(uid, generation)) return;
        if (sequence !== writeSequence) return window.HomeStatus?.cancel();
        if (remote?.homeConfig) {
            const next = await store.update(uid, latest => {
                if (latest.serial !== record.serial || latest.pendingId || !currentHomeUser(uid, generation)) return false;
                installRemote(latest, remote);
            });
            if (!currentHomeUser(uid, generation)) return;
            if (sequence !== writeSequence) return window.HomeStatus?.cancel();
            store.notify(uid, next.serial);
            showRecord(uid, next);
        }
        window.HomeStatus?.success();
        lastProbe = Date.now();
        try { localStorage.setItem(probeKey, String(lastProbe)); } catch {}
    }).catch(err => {
        if (currentHomeUser(uid, generation)) reportSyncError(err, saving);
    }).finally(() => {
        if (!currentHomeUser(uid, generation)) return;
        userDataLoadPromise = null;
        if (invalidated) loadUserData({ skipLocalHydration: true, force: true });
    });
    return userDataLoadPromise;
}

function resetHomeSync() {
    document.getElementById?.('collectionDialog')?.close();
    syncGeneration++;
    updateRealtime(null);
    clearTimeout(syncDebounceTimer);
    clearTimeout(deferredRemoteTimer);
    activeLoadUid = null;
    shownSerial = -1;
    currentContentId = null;
    supportsRealtime = false;
    lastProbe = 0;
    userDataLoadPromise = null;
    window.HomeStatus?.connect(null);
}

store.subscribe(notice => {
    if (notice && currentHomeUser(notice.uid) && notice.serial > shownSerial) showCachedHome(notice.uid);
});

window.resetHomeSync = resetHomeSync;
window.hydrateCachedConfigFromLastUser = hydrateCachedConfigFromLastUser;
window.loadUserData = loadUserData;
window.saveUserDataToBackend = saveUserDataToBackend;
window.markHomeConfigUpdated = markHomeConfigUpdated;
window.flushPendingProfileSync = flushPendingProfileSync;

function refreshVisibleHome() {
    if (!document.hidden && navigator.onLine && window.authState?.isLoggedIn) {
        loadUserData({ skipLocalHydration: true });
    }
}
window.addEventListener('online', () => loadUserData({ skipLocalHydration: true, force: true }));
window.addEventListener('focus', refreshVisibleHome);
document.addEventListener('visibilitychange', () => {
    updateRealtime(window.authState?.user?.id);
    refreshVisibleHome();
});
setInterval(refreshVisibleHome, USER_DATA_REFRESH_MS);
