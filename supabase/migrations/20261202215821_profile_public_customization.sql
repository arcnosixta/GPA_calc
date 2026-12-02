begin;

-- Extend the local asset allowlist without changing previous purchases/prices.
alter table public.cosmetic_items drop constraint cosmetic_items_kind_check;
alter table public.cosmetic_items drop constraint cosmetic_items_check;
alter table public.cosmetic_items add constraint cosmetic_items_kind_check check
  (kind in ('avatar_frame','gif_avatar_permission','banner_permission','profile_board','profile_chart'));
alter table public.cosmetic_items add constraint cosmetic_items_asset_check check (
  (kind='avatar_frame' and asset_key in ('frame_mono','frame_silver','frame_ruby')) or
  (kind='gif_avatar_permission' and asset_key='gif_avatar_permission') or
  (kind='banner_permission' and asset_key='banner_permission') or
  (kind='profile_board' and asset_key in ('board_notebook','board_graphite','board_aurora','board_grid','board_paper')) or
  (kind='profile_chart' and asset_key in ('chart_line','chart_bars','chart_summary'))
);
insert into public.cosmetic_items(id,kind,title,description,price_coins,asset_key) values
  ('permit-profile-banner','banner_permission','Свой баннер','Постоянное разрешение на собственный статичный баннер профиля.',120,'banner_permission'),
  ('board-grid','profile_board','Доска «Клетка»','Компактная доска фактической недельной сводки.',70,'board_grid'),
  ('board-paper','profile_board','Доска «Бумага»','Спокойная бумажная доска недельного результата.',75,'board_paper'),
  ('chart-weekly-line','profile_chart','Линия прогресса','График фактического недельного GPA текущего периода.',80,'chart_line'),
  ('chart-weekly-bars','profile_chart','Недельные столбцы','Столбчатая диаграмма фактического недельного GPA.',80,'chart_bars'),
  ('chart-weekly-summary','profile_chart','Сводка недели','Карточка последней заполненной недели и оценённых кредитов.',50,'chart_summary')
on conflict(id) do nothing;

-- Administrative access is derived from the protected role table, never metadata.
create or replace function private.owns_cosmetic(p_user_id uuid,p_item_id text,p_kind text) returns boolean
language sql stable security invoker set search_path='' as $$
  select exists(select 1 from public.cosmetic_items item where item.id=p_item_id and item.kind=p_kind and (
    exists(select 1 from public.user_roles where user_id=p_user_id and role='admin') or
    exists(select 1 from private.user_inventory where user_id=p_user_id and item_id=item.id)));
$$;
create or replace function private.shop_payload(p_user_id uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_build_object(
    'is_admin',exists(select 1 from public.user_roles where user_id=p_user_id and role='admin'),
    'wallet',jsonb_build_object('coins',coalesce((select coins from private.quiz_wallets where user_id=p_user_id),0),
      'xp',coalesce((select xp from private.quiz_wallets where user_id=p_user_id),0)),
    'items',coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'kind',i.kind,'title',i.title,'description',i.description,
      'price_coins',i.price_coins,'asset_key',i.asset_key,'is_active',i.is_active) order by i.kind,i.price_coins,i.id)
      from public.cosmetic_items i where i.is_active or private.owns_cosmetic(p_user_id,i.id,i.kind)),'[]'::jsonb),
    'owned_item_ids',coalesce((select jsonb_agg(i.id order by i.id) from public.cosmetic_items i
      where private.owns_cosmetic(p_user_id,i.id,i.kind)),'[]'::jsonb));
$$;

alter table private.profile_media add column purpose text not null default 'avatar' check(purpose in ('avatar','banner'));
alter table private.profile_media add constraint profile_media_static_banner check(purpose<>'banner' or format in ('jpeg','png'));
alter table private.profile_customizations add column banner_media_id uuid;
alter table private.profile_customizations add column display_item_ids text[] not null default '{}';
alter table private.profile_customizations add constraint profile_banner_owner foreign key(user_id,banner_media_id) references private.profile_media(user_id,id);
create index profile_customizations_banner on private.profile_customizations(user_id,banner_media_id) where banner_media_id is not null;
update private.profile_customizations set display_item_ids=array[board_item_id] where board_item_id is not null;

create or replace function private.profile_customization_payload(p_user_id uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
  with permission as (select private.owns_cosmetic(p_user_id,'permit-gif-avatar','gif_avatar_permission') as gif,
    private.owns_cosmetic(p_user_id,'permit-profile-banner','banner_permission') as banner), available as (
    select m.* from private.profile_media m cross join permission where m.user_id=p_user_id
      and (m.format<>'gif' or permission.gif) and (m.purpose<>'banner' or permission.banner)
  ) select jsonb_build_object('user_id',p_user_id,
    'avatar_media_id',(select id from available where id=c.avatar_media_id and purpose='avatar'),
    'banner_media_id',(select id from available where id=c.banner_media_id and purpose='banner'),
    'frame_item_id',case when private.owns_cosmetic(p_user_id,c.frame_item_id,'avatar_frame') then c.frame_item_id end,
    'board_item_id',case when private.owns_cosmetic(p_user_id,c.board_item_id,'profile_board') then c.board_item_id end,
    'display_item_ids',coalesce((select jsonb_agg(id order by ordinal) from unnest(c.display_item_ids) with ordinality d(id,ordinal)
      where private.owns_cosmetic(p_user_id,id,'profile_board') or private.owns_cosmetic(p_user_id,id,'profile_chart')),'[]'::jsonb),
    'updated_at',c.updated_at,'gif_allowed',permission.gif,'banner_allowed',permission.banner,
    'media',coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'original_path',m.original_path,'poster_path',m.poster_path,
      'format',m.format,'animated',m.animated,'width',m.width,'height',m.height,'frame_count',m.frame_count,'purpose',m.purpose)
      order by m.created_at,m.id) from available m),'[]'::jsonb))
  from permission left join private.profile_customizations c on c.user_id=p_user_id;
$$;

create function private.profile_customization_set_v2(p_avatar_media_id uuid,p_frame_item_id text,p_banner_media_id uuid,p_display_item_ids text[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); m private.profile_media; item text;
begin
  if actor is null or not exists(select 1 from auth.users where id=actor) then raise exception 'PROFILE_AUTH_REQUIRED' using errcode='42501'; end if;
  if p_display_item_ids is null or cardinality(p_display_item_ids)>8 or exists(select 1 from unnest(p_display_item_ids) i group by i having count(*)>1)
    then raise exception 'PROFILE_INVALID_DISPLAYS' using errcode='22023'; end if;
  foreach item in array p_display_item_ids loop
    if item is null or not(private.owns_cosmetic(actor,item,'profile_board') or private.owns_cosmetic(actor,item,'profile_chart'))
      then raise exception 'PROFILE_BOARD_NOT_OWNED' using errcode='42501'; end if;
  end loop;
  if p_frame_item_id is not null and not private.owns_cosmetic(actor,p_frame_item_id,'avatar_frame')
    then raise exception 'PROFILE_FRAME_NOT_OWNED' using errcode='42501'; end if;
  if p_banner_media_id is not null and not private.owns_cosmetic(actor,'permit-profile-banner','banner_permission')
    then raise exception 'PROFILE_BANNER_PERMISSION_REQUIRED' using errcode='42501'; end if;
  -- Lock media in stable order, preventing apply/discard races.
  perform 1 from private.profile_media where id in (p_avatar_media_id,p_banner_media_id) order by id for update;
  if p_avatar_media_id is not null then
    select * into m from private.profile_media where id=p_avatar_media_id and user_id=actor and purpose='avatar';
    if not found then raise exception 'PROFILE_MEDIA_NOT_OWNED' using errcode='42501'; end if;
    if m.format='gif' and not private.owns_cosmetic(actor,'permit-gif-avatar','gif_avatar_permission') then raise exception 'PROFILE_GIF_PERMISSION_REQUIRED' using errcode='42501'; end if;
  end if;
  if p_banner_media_id is not null and not exists(select 1 from private.profile_media where id=p_banner_media_id and user_id=actor and purpose='banner')
    then raise exception 'PROFILE_MEDIA_NOT_OWNED' using errcode='42501'; end if;
  update private.profile_media set applied_at=coalesce(applied_at,clock_timestamp()) where user_id=actor and id in(p_avatar_media_id,p_banner_media_id);
  insert into private.profile_customizations(user_id,avatar_media_id,frame_item_id,banner_media_id,display_item_ids,board_item_id)
    values(actor,p_avatar_media_id,p_frame_item_id,p_banner_media_id,p_display_item_ids,
      (select d.id from unnest(p_display_item_ids) with ordinality d(id,ordinal) join public.cosmetic_items i on i.id=d.id where i.kind='profile_board' order by ordinal limit 1))
    on conflict(user_id) do update set avatar_media_id=excluded.avatar_media_id,frame_item_id=excluded.frame_item_id,
      banner_media_id=excluded.banner_media_id,display_item_ids=excluded.display_item_ids,board_item_id=excluded.board_item_id,updated_at=clock_timestamp();
  return private.profile_customization_payload(actor);
end; $$;
create function public.profile_customization_set_v2(p_avatar_media_id uuid,p_frame_item_id text,p_banner_media_id uuid,p_display_item_ids text[]) returns jsonb
language sql security invoker set search_path='' as $$ select private.profile_customization_set_v2(p_avatar_media_id,p_frame_item_id,p_banner_media_id,p_display_item_ids); $$;

create function private.profile_media_register_v2(p_user_id uuid,p_media_id uuid,p_original_path text,p_poster_path text,p_format text,
 p_animated boolean,p_width integer,p_height integer,p_frame_count integer,p_byte_size integer,p_purpose text) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if p_purpose is null or p_purpose not in('avatar','banner') then raise exception 'PROFILE_MEDIA_INVALID' using errcode='22023'; end if;
  if p_purpose='banner' and (p_format not in('jpeg','png') or not private.owns_cosmetic(p_user_id,'permit-profile-banner','banner_permission'))
    then raise exception 'PROFILE_BANNER_PERMISSION_REQUIRED' using errcode='42501'; end if;
  perform private.profile_media_register(p_user_id,p_media_id,p_original_path,p_poster_path,p_format,p_animated,p_width,p_height,p_frame_count,p_byte_size);
  if exists(select 1 from private.profile_media where id=p_media_id and purpose<>p_purpose and applied_at is not null)
    then raise exception 'PROFILE_MEDIA_IN_USE' using errcode='42501'; end if;
  update private.profile_media set purpose=p_purpose where id=p_media_id and user_id=p_user_id;
  return jsonb_build_object('media_id',p_media_id);
end; $$;
create function public.profile_media_register_v2(p_user_id uuid,p_media_id uuid,p_original_path text,p_poster_path text,p_format text,
 p_animated boolean,p_width integer,p_height integer,p_frame_count integer,p_byte_size integer,p_purpose text) returns jsonb
language sql security invoker set search_path='' as $$ select private.profile_media_register_v2(p_user_id,p_media_id,p_original_path,p_poster_path,p_format,p_animated,p_width,p_height,p_frame_count,p_byte_size,p_purpose); $$;

-- A single consent gate is reused for profile JSON and selected-media signing.
create function private.profile_can_view(p_target uuid) returns boolean language sql stable security invoker set search_path='' as $$
  select auth.uid() is not null and exists(select 1 from auth.users where id=auth.uid()) and (auth.uid()=p_target or
    exists(select 1 from public.gamification_ranking_preferences where user_id=p_target and weekly_ranking_enabled));
$$;
create function private.public_profile_read(p_user_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=auth.uid(); result jsonb;
begin
  if actor is null or not private.profile_can_view(p_user_id) then raise exception 'PROFILE_NOT_PUBLIC' using errcode='42501'; end if;
  select jsonb_build_object('user_id',p.id,'display_name',coalesce(nullif(btrim(concat_ws(' ',p.first_name,p.last_name)),''),'Студент'),
    'group_name',g.name,'university_name',u.name,'role',r.role,
    'total_xp',coalesce((select xp from private.quiz_wallets where user_id=p.id),0),
    'customization',private.profile_customization_payload(p.id)-'media',
    'items',coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'kind',i.kind,'asset_key',i.asset_key,'title',i.title)) from public.cosmetic_items i
      where i.id=(private.profile_customization_payload(p.id)->>'frame_item_id') or i.id in(select jsonb_array_elements_text(private.profile_customization_payload(p.id)->'display_item_ids'))),'[]'::jsonb),
    'charts',jsonb_build_object('academic_year',c.academic_year,'term',c.term,'weeks',coalesce((select jsonb_agg(jsonb_build_object('week',w.week,'gpa',w.weighted_grade_points/w.graded_credits,'credits',w.graded_credits) order by w.week)
      from private.weekly_gpa_totals(p.id,c.academic_year,c.term) w),'[]'::jsonb))) into result
  from public.profiles p join public.user_roles r on r.user_id=p.id
  left join public.study_groups g on g.id=p.group_id left join public.programs pr on pr.id=g.program_id
  left join public.universities u on u.id=pr.university_id cross join private.weekly_ranking_calendar(statement_timestamp()) c where p.id=p_user_id;
  if result is null then raise exception 'PROFILE_NOT_PUBLIC' using errcode='42501'; end if;
  return result;
end; $$;
create function public.public_profile_read(p_user_id uuid) returns jsonb language sql security invoker set search_path='' as $$ select private.public_profile_read(p_user_id); $$;
create function private.public_profile_media(p_user_id uuid,p_media_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if auth.uid() is null or not private.profile_can_view(p_user_id) then raise exception 'PROFILE_NOT_PUBLIC' using errcode='42501'; end if;
  select jsonb_build_object('id',m.id,'format',m.format,'original_path',m.original_path,'poster_path',m.poster_path) into result
  from private.profile_media m join private.profile_customizations c on c.user_id=m.user_id
  where m.user_id=p_user_id and m.id=p_media_id and ((m.id=c.avatar_media_id and m.purpose='avatar' and
    (m.format<>'gif' or private.owns_cosmetic(p_user_id,'permit-gif-avatar','gif_avatar_permission'))) or
    (m.id=c.banner_media_id and m.purpose='banner' and private.owns_cosmetic(p_user_id,'permit-profile-banner','banner_permission')));
  if result is null then raise exception 'PROFILE_NOT_PUBLIC' using errcode='42501'; end if;
  return result;
end; $$;
create function public.public_profile_media(p_user_id uuid,p_media_id uuid) returns jsonb language sql security invoker set search_path='' as $$ select private.public_profile_media(p_user_id,p_media_id); $$;

revoke all on function private.profile_can_view(uuid),private.profile_customization_set_v2(uuid,text,uuid,text[]),public.profile_customization_set_v2(uuid,text,uuid,text[]),
  private.public_profile_read(uuid),public.public_profile_read(uuid),private.public_profile_media(uuid,uuid),public.public_profile_media(uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function private.profile_customization_set_v2(uuid,text,uuid,text[]),public.profile_customization_set_v2(uuid,text,uuid,text[]),
  private.public_profile_read(uuid),public.public_profile_read(uuid),private.public_profile_media(uuid,uuid),public.public_profile_media(uuid,uuid) to authenticated;
revoke all on function private.profile_media_register_v2(uuid,uuid,text,text,text,boolean,integer,integer,integer,integer,text),
  public.profile_media_register_v2(uuid,uuid,text,text,text,boolean,integer,integer,integer,integer,text) from public,anon,authenticated,service_role;
grant execute on function private.profile_media_register_v2(uuid,uuid,text,text,text,boolean,integer,integer,integer,integer,text),
  public.profile_media_register_v2(uuid,uuid,text,text,text,boolean,integer,integer,integer,integer,text) to service_role;
commit;
