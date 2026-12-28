-- Run after supabase_accent_migration.sql. Existing clients may keep using
-- sync_home_config. They also increment the revision when updating settings.
begin;
alter table public.user_home_settings
  add column if not exists home_revision bigint not null default 1,
  add column if not exists last_home_edit uuid;

create or replace function public.bump_home_revision()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.home_revision := old.home_revision + 1;
  if new.last_home_edit is not distinct from old.last_home_edit then
    new.last_home_edit := null;
  end if;
  return new;
end;
$$;

drop trigger if exists newtab_home_revision on public.user_home_settings;
create trigger newtab_home_revision before update on public.user_home_settings
for each row execute function public.bump_home_revision();

-- STABLE gives the six reads a single statement snapshot. The unchanged
-- branch never scans the collection tables.
create or replace function public.read_home_v2(p_revision bigint)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select case when s.home_revision = p_revision then
    jsonb_build_object('unchanged', true, 'revision', s.home_revision)
  else jsonb_build_object(
    'revision', s.home_revision,
    'settingsRow', to_jsonb(s),
    'sitesRows', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'created_at' - 'updated_at' order by t.id)
      from public.user_sites t where t.user_id = s.user_id), '[]'::jsonb),
    'tagsRows', coalesce((select jsonb_agg(jsonb_build_object('name', t.name) order by t.name)
      from public.user_tags t where t.user_id = s.user_id), '[]'::jsonb),
    'siteTagsRows', coalesce((select jsonb_agg(jsonb_build_object('site_id', t.site_id, 'tag_name', t.tag_name) order by t.tag_name)
      from public.user_site_tags t where t.user_id = s.user_id), '[]'::jsonb),
    'siteOrderRows', coalesce((select jsonb_agg(jsonb_build_object('site_id', t.site_id, 'position', t.position) order by t.position)
      from public.user_site_order t where t.user_id = s.user_id), '[]'::jsonb),
    'tagOrderRows', coalesce((select jsonb_agg(jsonb_build_object('tag_name', t.tag_name, 'position', t.position) order by t.position)
      from public.user_tag_order t where t.user_id = s.user_id), '[]'::jsonb)
  ) end
  from public.user_home_settings s where s.user_id = auth.uid();
$$;

-- The settings lock serializes edits by this user, including old RPC clients.
-- A retry after a lost response returns the original acknowledgement.
create or replace function public.patch_home_v2(p_revision bigint, p_edit uuid, p_patch jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  u uuid := auth.uid();
  row_before public.user_home_settings%rowtype;
  stamp timestamptz := clock_timestamp();
  s jsonb := p_patch->'settings';
  new_revision bigint;
begin
  if u is null or p_edit is null or jsonb_typeof(p_patch) is distinct from 'object' then
    raise exception 'Invalid home edit';
  end if;
  select * into strict row_before from public.user_home_settings where user_id = u for update;
  if row_before.last_home_edit = p_edit then
    return jsonb_build_object('revision',row_before.home_revision,'updatedAt',row_before.updated_at);
  end if;
  if row_before.home_revision is distinct from p_revision then
    return jsonb_build_object('conflict',true);
  end if;

  update public.user_home_settings set
    last_home_edit = p_edit, updated_at = stamp,
    view_mode = coalesce(s->>'viewMode', view_mode),
    engine_index = coalesce((s->>'engineIndex')::int, engine_index),
    engine_id = case when s ? 'engineId' then nullif(s->>'engineId','') else engine_id end,
    enabled_engine_ids = coalesce(s->'enabledEngineIds', enabled_engine_ids),
    date_format_index = coalesce((s->>'dateFormatIndex')::int, date_format_index),
    time_format = coalesce(s->>'timeFormat', time_format),
    locale = coalesce(s->>'locale', locale),
    wallpaper = case when s ? 'wallpaper' then nullif(s->>'wallpaper','') else wallpaper end,
    color_mode = coalesce(s->>'appearance', color_mode),
    accent_color = case when s->>'accent' ~ '^(blue|purple|pink|red|orange|yellow|green|graphite|#[0-9a-fA-F]{6})$'
                        then lower(s->>'accent') else accent_color end,
    zoom_level = coalesce(s->>'zoomLevel', zoom_level),
    open_behavior = coalesce(s->>'openBehavior', open_behavior),
    workbench = coalesce(p_patch->'workbench', workbench)
  where user_id = u returning home_revision into new_revision;

  if p_patch ? 'tags' then
    insert into public.user_tags(user_id,name,updated_at)
    select u,value,stamp from jsonb_array_elements_text(p_patch->'tags')
    on conflict (user_id,name) do nothing;
    delete from public.user_tags where user_id = u and not ((p_patch->'tags') ? name);
  end if;

  if p_patch ? 'removed' then
    delete from public.user_sites where user_id = u and id in
      (select value::uuid from jsonb_array_elements_text(p_patch->'removed'));
  end if;
  if p_patch ? 'sites' then
    insert into public.user_sites(user_id,id,name,url,show_on_home,type,children,icon,updated_at)
    select u,(value->>'id')::uuid,value->>'name',coalesce(value->>'url',''),
      coalesce((value->>'showOnHome')::boolean,true),
      case when value->>'type' = 'folder' then 'folder' else 'link' end,
      coalesce(value->'children','[]'::jsonb),
      case when value->>'customIcon' ~ '^(https://|data:image/(png|jpeg|webp|gif);base64,|text:#[0-9a-fA-F]{6}:.)'
           and length(value->>'customIcon') <= 60000 then value->>'customIcon' end, stamp
    from jsonb_array_elements(p_patch->'sites')
    on conflict (user_id,id) do update set name=excluded.name, url=excluded.url,
      show_on_home=excluded.show_on_home, type=excluded.type, children=excluded.children,
      icon=excluded.icon, updated_at=excluded.updated_at;
    delete from public.user_site_tags where user_id = u and site_id in
      (select (value->>'id')::uuid from jsonb_array_elements(p_patch->'sites'));
    insert into public.user_site_tags(user_id,site_id,tag_name)
      select u,(site.value->>'id')::uuid,tag.value
      from jsonb_array_elements(p_patch->'sites') site,
      lateral jsonb_array_elements_text(site.value->'tags') tag;
  end if;

  if p_patch ? 'site_order' then
    delete from public.user_site_order where user_id = u;
    insert into public.user_site_order(user_id,site_id,position)
      select u,value::uuid,idx from jsonb_array_elements_text(p_patch->'site_order') with ordinality as t(value,idx);
  end if;
  if p_patch ? 'tag_order' then
    delete from public.user_tag_order where user_id = u;
    insert into public.user_tag_order(user_id,tag_name,position)
      select u,value,idx from jsonb_array_elements_text(p_patch->'tag_order') with ordinality as t(value,idx);
  end if;
  return jsonb_build_object('revision',new_revision,'updatedAt',stamp);
end;
$$;
revoke all on function public.read_home_v2(bigint) from public;
revoke all on function public.patch_home_v2(bigint,uuid,jsonb) from public;
grant execute on function public.read_home_v2(bigint) to authenticated;
grant execute on function public.patch_home_v2(bigint,uuid,jsonb) to authenticated;

-- Subscribe only where Supabase Realtime is present and RLS is enabled.
-- Polling the revision remains available for installations without publication.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime' and not puballtables)
     and exists (select 1 from pg_class where oid = 'public.user_home_settings'::regclass and relrowsecurity)
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                     and schemaname = 'public' and tablename = 'user_home_settings') then
    alter publication supabase_realtime add table public.user_home_settings;
  end if;
end;
$$;
commit;
