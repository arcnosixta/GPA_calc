begin;

-- Ресурсы выбираются только из локального реестра src/lib/cosmetics.ts.
create table public.cosmetic_items (
  id text primary key check (length(btrim(id)) between 1 and 80),
  kind text not null check (kind in ('avatar_frame', 'gif_avatar_permission', 'profile_board')),
  title text not null check (length(btrim(title)) between 1 and 120),
  description text not null default '',
  price_coins integer not null check (price_coins > 0),
  asset_key text not null unique,
  is_active boolean not null default true,
  created_at timestamptz not null default clock_timestamp(),
  check (
    (kind = 'avatar_frame' and asset_key in ('frame_mono', 'frame_silver', 'frame_ruby')) or
    (kind = 'gif_avatar_permission' and asset_key = 'gif_avatar_permission') or
    (kind = 'profile_board' and asset_key in ('board_notebook', 'board_graphite', 'board_aurora'))
  )
);

create table private.user_inventory (
  user_id uuid not null references auth.users(id) on delete cascade,
  item_id text not null references public.cosmetic_items(id),
  acquired_at timestamptz not null default clock_timestamp(),
  primary key (user_id, item_id)
);

create table private.shop_purchases (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  item_id text not null references public.cosmetic_items(id),
  price_coins integer not null check (price_coins > 0),
  purchased_at timestamptz not null default clock_timestamp(),
  unique (user_id, request_id),
  unique (user_id, item_id),
  unique (id, user_id, item_id)
);

create table private.shop_requests (
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  item_id text not null references public.cosmetic_items(id),
  expected_price_coins integer not null check (expected_price_coins > 0),
  purchase_id uuid not null,
  outcome text not null check (outcome in ('purchased', 'already_owned')),
  completed_at timestamptz not null default clock_timestamp(),
  primary key (user_id, request_id),
  -- Чек должен принадлежать тому же пользователю и тому же товару.
  foreign key (purchase_id, user_id, item_id)
    references private.shop_purchases(id, user_id, item_id) on delete cascade
);

create index user_inventory_item on private.user_inventory(item_id);
create index shop_purchases_item on private.shop_purchases(item_id);
create index shop_requests_item on private.shop_requests(item_id);
create index shop_requests_purchase on private.shop_requests(purchase_id, user_id, item_id);

-- Повтор seed не меняет цены, архивирование или уже выданные предметы.
insert into public.cosmetic_items(id, kind, title, description, price_coins, asset_key) values
  ('frame-mono', 'avatar_frame', 'Рамка «Контур»', 'Чёткий тёмный контур вокруг аватара.', 30, 'frame_mono'),
  ('frame-silver', 'avatar_frame', 'Рамка «Серебро»', 'Светлая двойная рамка вокруг аватара.', 60, 'frame_silver'),
  ('frame-ruby', 'avatar_frame', 'Рамка «Рубин»', 'Рубиновая рамка вокруг аватара.', 90, 'frame_ruby'),
  ('permit-gif-avatar', 'gif_avatar_permission', 'GIF-аватар', 'Постоянное разрешение на GIF-аватар в личном профиле.', 100, 'gif_avatar_permission'),
  ('board-notebook', 'profile_board', 'Доска «Тетрадь»', 'Светлая поверхность с разлиновкой.', 60, 'board_notebook'),
  ('board-graphite', 'profile_board', 'Доска «Графит»', 'Тёмная поверхность и светлые блоки профиля.', 90, 'board_graphite'),
  ('board-aurora', 'profile_board', 'Доска «Сияние»', 'Светлая поверхность с мягкими цветными деталями.', 120, 'board_aurora')
on conflict (id) do nothing;

-- Закрытый помощник для серверного сохранения оформления Акылбеком.
-- Не проверяет is_active: купленное оформление доступно и после архивирования.
create function private.owns_cosmetic(p_user_id uuid, p_item_id text, p_kind text) returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists (
    select 1 from private.user_inventory inventory
    join public.cosmetic_items item on item.id = inventory.item_id
    where inventory.user_id = p_user_id and inventory.item_id = p_item_id and item.kind = p_kind
  );
$$;

create function private.shop_payload(p_user_id uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'wallet', jsonb_build_object(
      'coins', coalesce((select coins from private.quiz_wallets where user_id = p_user_id), 0),
      'xp', coalesce((select xp from private.quiz_wallets where user_id = p_user_id), 0)
    ),
    'items', coalesce((select jsonb_agg(jsonb_build_object(
      'id', item.id, 'kind', item.kind, 'title', item.title, 'description', item.description,
      'price_coins', item.price_coins, 'asset_key', item.asset_key, 'is_active', item.is_active
    ) order by item.kind, item.price_coins, item.id)
      from public.cosmetic_items item
      where item.is_active or exists (
        select 1 from private.user_inventory inventory
        where inventory.user_id = p_user_id and inventory.item_id = item.id
      )), '[]'::jsonb),
    'owned_item_ids', coalesce((select jsonb_agg(item_id order by item_id)
      from private.user_inventory where user_id = p_user_id), '[]'::jsonb)
  );
$$;

create function private.shop_rpc(
  p_action text, p_item_id text default null, p_request_id uuid default null,
  p_expected_price_coins integer default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  balance bigint;
  item public.cosmetic_items%rowtype;
  previous_request private.shop_requests%rowtype;
  receipt private.shop_purchases%rowtype;
  result_status text;
begin
  if actor is null or not exists (select 1 from auth.users where id = actor) then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  if p_action = 'home' then return private.shop_payload(actor); end if;
  if p_action is distinct from 'purchase' or p_item_id is null or btrim(p_item_id) = ''
    or p_request_id is null or p_expected_price_coins is null or p_expected_price_coins <= 0 then
    raise exception 'SHOP_INVALID_REQUEST' using errcode = '22023';
  end if;

  -- Один кошелёк на аккаунт. Нулевой кошелёк не выдаёт стартовые деньги.
  -- Игровая награда делает арифметический UPSERT этой же строки.
  insert into private.quiz_wallets(user_id) values (actor) on conflict (user_id) do nothing;
  select coins into balance from private.quiz_wallets where user_id = actor for update;

  -- Повтор сначала находит результат: новая цена/архив не отменяют прежний чек.
  select * into previous_request from private.shop_requests
    where user_id = actor and request_id = p_request_id;
  if found then
    if previous_request.item_id <> p_item_id or previous_request.expected_price_coins <> p_expected_price_coins then
      raise exception 'SHOP_REQUEST_CONFLICT' using errcode = '22023';
    end if;
    select * into receipt from private.shop_purchases where id = previous_request.purchase_id;
    result_status := 'replayed';
  else
    select * into receipt from private.shop_purchases where user_id = actor and item_id = p_item_id;
    if found then
      result_status := 'already_owned';
    else
      -- Удерживаем цену и статус товара неизменными до завершения покупки.
      select * into item from public.cosmetic_items where id = p_item_id for share;
      if not found or not item.is_active then
        raise exception 'SHOP_ITEM_UNAVAILABLE' using errcode = '22023';
      end if;
      if item.price_coins <> p_expected_price_coins then
        raise exception 'SHOP_PRICE_CHANGED' using errcode = '22023';
      end if;
      if balance < item.price_coins then
        raise exception 'SHOP_INSUFFICIENT_COINS' using errcode = '22023';
      end if;
      update private.quiz_wallets set coins = coins - item.price_coins where user_id = actor;
      insert into private.shop_purchases(user_id, request_id, item_id, price_coins)
        values (actor, p_request_id, item.id, item.price_coins) returning * into receipt;
      insert into private.user_inventory(user_id, item_id, acquired_at)
        values (actor, item.id, receipt.purchased_at);
      result_status := 'purchased';
    end if;
    -- Новый ключ уже купленного предмета тоже получает постоянный результат.
    insert into private.shop_requests(user_id, request_id, item_id, expected_price_coins, purchase_id, outcome)
      values (actor, p_request_id, p_item_id, p_expected_price_coins, receipt.id, result_status);
  end if;

  return jsonb_build_object(
    'status', result_status,
    'receipt', jsonb_build_object('id', receipt.id, 'item_id', receipt.item_id,
      'price_coins', receipt.price_coins, 'purchased_at', receipt.purchased_at),
    'state', private.shop_payload(actor)
  );
end;
$$;

create function public.shop_home() returns jsonb
language sql security invoker set search_path = '' as $$
  select private.shop_rpc('home');
$$;

create function public.shop_purchase(p_item_id text, p_request_id uuid, p_expected_price_coins integer) returns jsonb
language sql security invoker set search_path = '' as $$
  select private.shop_rpc('purchase', p_item_id, p_request_id, p_expected_price_coins);
$$;

alter table public.cosmetic_items enable row level security;
alter table private.user_inventory enable row level security;
alter table private.shop_purchases enable row level security;
alter table private.shop_requests enable row level security;
revoke all on public.cosmetic_items, private.user_inventory, private.shop_purchases, private.shop_requests
  from public, anon, authenticated;
grant select on public.cosmetic_items to authenticated;
create policy cosmetic_items_authenticated_read on public.cosmetic_items for select to authenticated
  using ((select auth.uid()) is not null);

revoke all on function private.owns_cosmetic(uuid, text, text), private.shop_payload(uuid),
  private.shop_rpc(text, text, uuid, integer), public.shop_home(), public.shop_purchase(text, uuid, integer)
  from public, anon, authenticated;
grant usage on schema private to authenticated;
grant execute on function private.shop_rpc(text, text, uuid, integer),
  public.shop_home(), public.shop_purchase(text, uuid, integer) to authenticated;

commit;
