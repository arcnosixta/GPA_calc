-- Requires the canonical coin-shop migration (cosmetic_items/user_inventory/owns_cosmetic).
begin;

create table private.profile_media (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  original_path text not null unique,
  poster_path text unique,
  format text not null check (format in ('jpeg', 'png', 'gif')),
  animated boolean not null,
  width integer not null,
  height integer not null,
  frame_count integer not null,
  byte_size integer not null check (byte_size between 1 and 5242880),
  created_at timestamptz not null default clock_timestamp(),
  applied_at timestamptz,
  unique (user_id, id),
  check (original_path = user_id::text || '/' || id::text || '/original.' || case format when 'jpeg' then 'jpg' else format end),
  check (animated = (frame_count > 1)),
  check (
    (format in ('jpeg', 'png') and width between 1 and 1024 and height between 1 and 1024
      and frame_count = 1 and not animated and poster_path is null)
    or (format = 'gif' and width between 1 and 512 and height between 1 and 512
      and frame_count between 1 and 100 and poster_path is not null
      and poster_path = user_id::text || '/' || id::text || '/poster.png')
  )
);

create table private.profile_customizations (
  user_id uuid primary key references auth.users(id) on delete cascade,
  avatar_media_id uuid,
  frame_item_id text references public.cosmetic_items(id),
  board_item_id text references public.cosmetic_items(id),
  updated_at timestamptz not null default clock_timestamp(),
  foreign key (user_id, avatar_media_id) references private.profile_media(user_id, id)
);
create index profile_customizations_frame on private.profile_customizations(frame_item_id) where frame_item_id is not null;
create index profile_customizations_board on private.profile_customizations(board_item_id) where board_item_id is not null;
create index profile_customizations_media on private.profile_customizations(user_id, avatar_media_id) where avatar_media_id is not null;

alter table private.profile_media enable row level security;
alter table private.profile_customizations enable row level security;
revoke all on private.profile_media, private.profile_customizations from public, anon, authenticated, service_role;

-- Called only inside the checked definer entry point. No user identifier is accepted by public read/set RPCs.
create function private.profile_customization_payload(p_user_id uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with permission as (
    select coalesce(private.owns_cosmetic(p_user_id, 'permit-gif-avatar', 'gif_avatar_permission'), false) as allowed
  ), available as (
    select m.* from private.profile_media m cross join permission
    where m.user_id = p_user_id and (m.format <> 'gif' or permission.allowed)
  )
  select jsonb_build_object(
    'user_id', p_user_id,
    'avatar_media_id', (select m.id from available m where m.id = c.avatar_media_id),
    'frame_item_id', case when private.owns_cosmetic(p_user_id, c.frame_item_id, 'avatar_frame') then c.frame_item_id end,
    'board_item_id', case when private.owns_cosmetic(p_user_id, c.board_item_id, 'profile_board') then c.board_item_id end,
    'updated_at', c.updated_at,
    'gif_allowed', permission.allowed,
    'media', coalesce((select jsonb_agg(jsonb_build_object(
      'id', m.id, 'original_path', m.original_path, 'poster_path', m.poster_path,
      'format', m.format, 'animated', m.animated, 'width', m.width, 'height', m.height,
      'frame_count', m.frame_count
    ) order by m.created_at, m.id) from available m), '[]'::jsonb)
  ) from permission left join private.profile_customizations c on c.user_id = p_user_id;
$$;

create function private.profile_customization_rpc(
  p_action text, p_avatar_media_id uuid default null, p_frame_item_id text default null, p_board_item_id text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  selected private.profile_media;
begin
  if uid is null or not exists (select 1 from auth.users where id = uid) then
    raise exception 'PROFILE_AUTH_REQUIRED' using errcode = '42501';
  end if;
  if p_action not in ('home', 'set') or p_action is null then
    raise exception 'PROFILE_INVALID_ACTION' using errcode = '22023';
  end if;
  if p_action = 'set' then
    if p_frame_item_id is not null and not coalesce(private.owns_cosmetic(uid, p_frame_item_id, 'avatar_frame'), false) then
      raise exception 'PROFILE_FRAME_NOT_OWNED' using errcode = '42501';
    end if;
    if p_board_item_id is not null and not coalesce(private.owns_cosmetic(uid, p_board_item_id, 'profile_board'), false) then
      raise exception 'PROFILE_BOARD_NOT_OWNED' using errcode = '42501';
    end if;
    if p_avatar_media_id is not null then
      -- Serializes applying against discarding a staged upload.
      select * into selected from private.profile_media where id = p_avatar_media_id and user_id = uid for update;
      if not found then raise exception 'PROFILE_MEDIA_NOT_OWNED' using errcode = '42501'; end if;
      if selected.format = 'gif' and not coalesce(private.owns_cosmetic(uid, 'permit-gif-avatar', 'gif_avatar_permission'), false) then
        raise exception 'PROFILE_GIF_PERMISSION_REQUIRED' using errcode = '42501';
      end if;
      update private.profile_media set applied_at = coalesce(applied_at, clock_timestamp()) where id = selected.id;
    end if;
    insert into private.profile_customizations(user_id, avatar_media_id, frame_item_id, board_item_id)
      values (uid, p_avatar_media_id, p_frame_item_id, p_board_item_id)
      on conflict (user_id) do update set avatar_media_id = excluded.avatar_media_id,
        frame_item_id = excluded.frame_item_id, board_item_id = excluded.board_item_id, updated_at = clock_timestamp();
  end if;
  return private.profile_customization_payload(uid);
end;
$$;

create function public.profile_customization_home() returns jsonb
language sql security invoker set search_path = '' as $$
  select private.profile_customization_rpc('home');
$$;
create function public.profile_customization_set(p_avatar_media_id uuid, p_frame_item_id text, p_board_item_id text) returns jsonb
language sql security invoker set search_path = '' as $$
  select private.profile_customization_rpc('set', p_avatar_media_id, p_frame_item_id, p_board_item_id);
$$;

-- The Node upload handler verifies Auth, bytes, decoding and animation before this service-only registration.
create function private.profile_media_register(
  p_user_id uuid, p_media_id uuid, p_original_path text, p_poster_path text, p_format text,
  p_animated boolean, p_width integer, p_height integer, p_frame_count integer, p_byte_size integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare existing private.profile_media;
begin
  if p_format = 'gif' and not coalesce(private.owns_cosmetic(p_user_id, 'permit-gif-avatar', 'gif_avatar_permission'), false) then
    raise exception 'PROFILE_GIF_PERMISSION_REQUIRED' using errcode = '42501';
  end if;
  insert into private.profile_media(id, user_id, original_path, poster_path, format, animated, width, height, frame_count, byte_size)
    values (p_media_id, p_user_id, p_original_path, p_poster_path, p_format, p_animated, p_width, p_height, p_frame_count, p_byte_size)
    on conflict (id) do nothing;
  select * into existing from private.profile_media where id = p_media_id;
  if row(existing.user_id, existing.original_path, existing.poster_path, existing.format, existing.animated,
      existing.width, existing.height, existing.frame_count, existing.byte_size)
    is distinct from row(p_user_id, p_original_path, p_poster_path, p_format, p_animated, p_width, p_height, p_frame_count, p_byte_size) then
    raise exception 'PROFILE_MEDIA_INVALID' using errcode = '22023';
  end if;
  return jsonb_build_object('media_id', p_media_id);
end;
$$;
create function public.profile_media_register(
  p_user_id uuid, p_media_id uuid, p_original_path text, p_poster_path text, p_format text,
  p_animated boolean, p_width integer, p_height integer, p_frame_count integer, p_byte_size integer
) returns jsonb language sql security invoker set search_path = '' as $$
  select private.profile_media_register(p_user_id, p_media_id, p_original_path, p_poster_path, p_format,
    p_animated, p_width, p_height, p_frame_count, p_byte_size);
$$;

-- Atomically claim only never-applied, unused uploads. Storage removal happens after this transaction.
-- A successful claim removes the FK target, so a concurrent apply cannot select an object being deleted.
create function private.profile_media_discard(p_user_id uuid, p_media_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare media private.profile_media;
begin
  select * into media from private.profile_media where id = p_media_id and user_id = p_user_id for update;
  if not found then return null; end if;
  if media.applied_at is not null or exists (select 1 from private.profile_customizations where avatar_media_id = media.id) then
    raise exception 'PROFILE_MEDIA_IN_USE' using errcode = '42501';
  end if;
  delete from private.profile_media where id = media.id;
  return jsonb_build_object('original_path', media.original_path, 'poster_path', media.poster_path);
end;
$$;
create function public.profile_media_discard(p_user_id uuid, p_media_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$
  select private.profile_media_discard(p_user_id, p_media_id);
$$;

revoke all on function private.profile_customization_payload(uuid),
  private.profile_customization_rpc(text, uuid, text, text),
  public.profile_customization_home(), public.profile_customization_set(uuid, text, text)
  from public, anon, authenticated, service_role;
grant execute on function private.profile_customization_rpc(text, uuid, text, text),
  public.profile_customization_home(), public.profile_customization_set(uuid, text, text) to authenticated;
revoke all on function private.profile_media_register(uuid, uuid, text, text, text, boolean, integer, integer, integer, integer),
  public.profile_media_register(uuid, uuid, text, text, text, boolean, integer, integer, integer, integer),
  private.profile_media_discard(uuid, uuid), public.profile_media_discard(uuid, uuid)
  from public, anon, authenticated, service_role;
grant usage on schema private to service_role;
grant execute on function private.profile_media_register(uuid, uuid, text, text, text, boolean, integer, integer, integer, integer),
  public.profile_media_register(uuid, uuid, text, text, text, boolean, integer, integer, integer, integer),
  private.profile_media_discard(uuid, uuid), public.profile_media_discard(uuid, uuid) to service_role;

-- Plain PostgreSQL regression runners have no Supabase Storage. Their profile-specific harness models it.
-- Supabase provides both tables; do not create or change ownership of its managed schema.
do $$
begin
  if to_regclass('storage.buckets') is not null and to_regclass('storage.objects') is not null then
    insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
      values ('profile-avatars', 'profile-avatars', false, 5242880, array['image/jpeg', 'image/png', 'image/gif'])
      on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
        allowed_mime_types = excluded.allowed_mime_types;
    -- Restrictive guards also block any unrelated broad permissive policy from exposing this bucket.
    create policy profile_avatars_server_only on storage.objects as restrictive for all to anon, authenticated
      using (bucket_id <> 'profile-avatars') with check (bucket_id <> 'profile-avatars');
  end if;
end;
$$;

commit;
