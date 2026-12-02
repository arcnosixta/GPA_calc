begin;

-- The plaintext gateway credential exists only in the Node server environment.
-- Root provisions/rotates this digest as database owner; clients cannot read it.
create table private.media_gateway_keys (
  singleton boolean primary key default true check (singleton),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz not null default clock_timestamp()
);
alter table private.media_gateway_keys enable row level security;
revoke all on private.media_gateway_keys from public, anon, authenticated, service_role;

create function private.profile_media_gateway_verify(p_digest text) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_digest is not null and p_digest ~ '^[0-9a-f]{64}$' and exists (
    select 1 from private.media_gateway_keys where singleton and digest = p_digest
  );
$$;
create function public.profile_media_gateway_verify(p_digest text) returns boolean
language sql stable security invoker set search_path = '' as $$
  select private.profile_media_gateway_verify(p_digest);
$$;

-- Cleanup additionally requires an Edge-issued, actor/path-bound capability.
-- A still-registered image must never be removed, even by an old upload grant.
create function private.profile_media_gateway_can_remove(p_user_id uuid, p_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_user_id is not null and p_path like p_user_id::text || '/%' and not exists (
    select 1 from private.profile_media where original_path = p_path or poster_path = p_path
  );
$$;
create function public.profile_media_gateway_can_remove(p_user_id uuid, p_path text) returns boolean
language sql stable security invoker set search_path = '' as $$
  select private.profile_media_gateway_can_remove(p_user_id, p_path);
$$;

revoke all on function private.profile_media_gateway_verify(text), public.profile_media_gateway_verify(text),
  private.profile_media_gateway_can_remove(uuid,text), public.profile_media_gateway_can_remove(uuid,text)
  from public, anon, authenticated, service_role;
grant usage on schema private to service_role;
grant execute on function private.profile_media_gateway_verify(text), public.profile_media_gateway_verify(text),
  private.profile_media_gateway_can_remove(uuid,text), public.profile_media_gateway_can_remove(uuid,text) to service_role;
notify pgrst, 'reload schema';
commit;
