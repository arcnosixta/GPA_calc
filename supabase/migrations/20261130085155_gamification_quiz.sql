begin;

-- All quiz state, answer keys and accounting live outside the Data API schema.
create table private.quiz_questions (
  id integer generated always as identity primary key,
  prompt text not null unique,
  options jsonb not null check (jsonb_typeof(options) = 'array' and jsonb_array_length(options) = 4),
  correct_choice integer not null check (correct_choice between 0 and 3)
);
create table private.quiz_matches (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'waiting' check (status in ('waiting', 'active', 'finished', 'abandoned')),
  player1 uuid not null references auth.users(id) on delete cascade,
  player2 uuid references auth.users(id) on delete cascade,
  score1 integer not null default 0 check (score1 between 0 and 10),
  score2 integer not null default 0 check (score2 between 0 and 10),
  round_number integer not null default 1 check (round_number between 1 and 10),
  round_starts_at timestamptz,
  round_ends_at timestamptz,
  winner_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  closed_at timestamptz,
  check (player1 is distinct from player2),
  check (status <> 'active' or (player2 is not null and round_starts_at is not null and round_ends_at > round_starts_at)),
  check (winner_id is null or winner_id in (player1, player2))
);
create index quiz_waiting on private.quiz_matches(created_at) where status = 'waiting';
create table private.quiz_presence (
  user_id uuid primary key references auth.users(id) on delete cascade,
  last_seen timestamptz not null default clock_timestamp(),
  last_match_id uuid references private.quiz_matches(id) on delete set null
);
-- A user can belong to only one waiting/active match, including across tabs.
create table private.quiz_memberships (
  user_id uuid primary key references auth.users(id) on delete cascade,
  match_id uuid not null references private.quiz_matches(id) on delete cascade
);
create index quiz_memberships_match on private.quiz_memberships(match_id);
create table private.quiz_match_questions (
  match_id uuid not null references private.quiz_matches(id) on delete cascade,
  round_number integer not null check (round_number between 1 and 10),
  question_id integer not null references private.quiz_questions(id),
  prompt text not null,
  options jsonb not null,
  correct_choice integer not null check (correct_choice between 0 and 3),
  primary key (match_id, round_number),
  unique (match_id, question_id)
);
create table private.quiz_answers (
  match_id uuid not null,
  round_number integer not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  choice integer not null check (choice between 0 and 3),
  answered_at timestamptz not null default clock_timestamp(),
  primary key (match_id, round_number, user_id),
  foreign key (match_id, round_number) references private.quiz_match_questions(match_id, round_number) on delete cascade
);
create table private.quiz_wallets (
  user_id uuid primary key references auth.users(id) on delete cascade,
  coins bigint not null default 0 check (coins >= 0),
  xp bigint not null default 0 check (xp >= 0)
);
create table private.quiz_rewards (
  match_id uuid not null references private.quiz_matches(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  coins integer not null check (coins in (10, 20, 30)),
  xp integer not null check (xp in (20, 30, 50)),
  awarded_at timestamptz not null default clock_timestamp(),
  primary key (match_id, user_id)
);

insert into private.quiz_questions(prompt, options, correct_choice) values
  ('Сколько будет 7 × 8?', '["56","54","64","48"]', 0),
  ('Чему равен квадрат числа 9?', '["81","18","72","90"]', 0),
  ('Сколько градусов в прямом угле?', '["90","45","180","360"]', 0),
  ('Какое число является простым?', '["13","15","21","27"]', 0),
  ('Чему равны 25% от 200?', '["50","25","75","100"]', 0),
  ('Сколько сантиметров в одном метре?', '["100","10","1000","60"]', 0),
  ('Как называется результат сложения?', '["Сумма","Разность","Частное","Произведение"]', 0),
  ('Сколько сторон у шестиугольника?', '["6","5","7","8"]', 0),
  ('Какое число в двоичной системе соответствует десятичному 2?', '["10","11","01","100"]', 0),
  ('Сколько бит в одном байте?', '["8","2","16","32"]', 0),
  ('Какой тег HTML задаёт ссылку?', '["a","p","div","img"]', 0),
  ('Какой язык задаёт оформление веб-страниц?', '["CSS","SQL","HTML","Python"]', 0),
  ('Какая команда SQL читает строки таблицы?', '["SELECT","INSERT","DELETE","UPDATE"]', 0),
  ('Что означает HTTP-статус 404?', '["Ресурс не найден","Успешный запрос","Постоянное перенаправление","Ошибка сервера"]', 0),
  ('Какое расширение обычно имеет файл JavaScript?', '[".js",".css",".sql",".png"]', 0),
  ('Какая структура данных работает по принципу «первым пришёл — первым вышел»?', '["Очередь","Стек","Дерево","Множество"]', 0),
  ('Какой протокол обеспечивает защищённое подключение к веб-сайту?', '["HTTPS","HTTP","FTP","SMTP"]', 0),
  ('Какой оператор JavaScript выполняет строгое сравнение?', '["===","=","!=","+="]', 0),
  ('Какая единица СИ используется для измерения времени?', '["Секунда","Метр","Ньютон","Ватт"]', 0),
  ('Какой химический символ у кислорода?', '["O","H","C","N"]', 0),
  ('Как называется переход воды из жидкого состояния в газообразное?', '["Испарение","Замерзание","Конденсация","Плавление"]', 0),
  ('Какую величину измеряют в амперах?', '["Силу тока","Напряжение","Сопротивление","Энергию"]', 0),
  ('Какое слово является английским множественным числом от child?', '["Children","Childs","Childes","Childen"]', 0),
  ('Какой глагол образует прошедшее время went?', '["Go","See","Write","Take"]', 0);

-- Helpers are not granted to clients. Callers hold the same match row lock
-- throughout validation, scoring, round changes and reward accounting.
create function private.quiz_finish(p_match_id uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare m private.quiz_matches%rowtype;
begin
  select * into m from private.quiz_matches where id = p_match_id for update;
  if m.status is distinct from 'active' or m.round_number <> 10 then return; end if;
  update private.quiz_matches set status = 'finished', closed_at = clock_timestamp(),
    round_starts_at = null, round_ends_at = null,
    winner_id = case when score1 > score2 then player1 when score2 > score1 then player2 end
    where id = m.id;
  with earned as (
    insert into private.quiz_rewards(match_id, user_id, coins, xp)
    values
      (m.id, m.player1, case when m.score1 > m.score2 then 30 when m.score1 < m.score2 then 10 else 20 end,
        case when m.score1 > m.score2 then 50 when m.score1 < m.score2 then 20 else 30 end),
      (m.id, m.player2, case when m.score2 > m.score1 then 30 when m.score2 < m.score1 then 10 else 20 end,
        case when m.score2 > m.score1 then 50 when m.score2 < m.score1 then 20 else 30 end)
    on conflict (match_id, user_id) do nothing returning user_id, coins, xp
  )
  insert into private.quiz_wallets(user_id, coins, xp) select user_id, coins, xp from earned
    on conflict (user_id) do update set coins = quiz_wallets.coins + excluded.coins, xp = quiz_wallets.xp + excluded.xp;
  delete from private.quiz_memberships where match_id = m.id;
end;
$$;

create function private.quiz_advance(p_match_id uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare m private.quiz_matches%rowtype; starts_at timestamptz;
begin
  select * into m from private.quiz_matches where id = p_match_id for update;
  if m.status is distinct from 'active' then return; end if;
  if m.round_number = 10 then
    perform private.quiz_finish(m.id);
  else
    starts_at := clock_timestamp() + interval '3 seconds';
    update private.quiz_matches set round_number = round_number + 1,
      round_starts_at = starts_at, round_ends_at = starts_at + interval '20 seconds' where id = m.id;
  end if;
end;
$$;

create function private.quiz_refresh(p_match_id uuid) returns private.quiz_matches
language plpgsql security invoker set search_path = '' as $$
declare m private.quiz_matches%rowtype; heartbeat1 timestamptz; heartbeat2 timestamptz; checked_at timestamptz;
begin
  select * into m from private.quiz_matches where id = p_match_id for update;
  if m.id is null then return m; end if;
  checked_at := clock_timestamp();
  select last_seen into heartbeat1 from private.quiz_presence where user_id = m.player1;
  select last_seen into heartbeat2 from private.quiz_presence where user_id = m.player2;
  if (m.status = 'waiting' and (heartbeat1 is null or heartbeat1 < checked_at - interval '35 seconds'))
    or (m.status = 'active' and (heartbeat1 is null or heartbeat2 is null
      or heartbeat1 < checked_at - interval '55 seconds' or heartbeat2 < checked_at - interval '55 seconds')) then
    update private.quiz_matches set status = 'abandoned', closed_at = checked_at,
      round_starts_at = null, round_ends_at = null where id = m.id;
    delete from private.quiz_memberships where match_id = m.id;
  elsif m.status = 'active' and m.round_ends_at <= checked_at then
    -- One transition per RPC. A returning client never races through missed rounds.
    perform private.quiz_advance(m.id);
  end if;
  select * into m from private.quiz_matches where id = p_match_id;
  return m;
end;
$$;

create function private.quiz_payload(p_user_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$
  select jsonb_build_object(
    'server_now', clock_timestamp(),
    'online_count', (select count(*) from private.quiz_presence where last_seen >= clock_timestamp() - interval '35 seconds'),
    'wallet', jsonb_build_object('coins', coalesce(w.coins, 0), 'xp', coalesce(w.xp, 0)),
    'match', case when m.id is null then null else jsonb_build_object(
      'id', m.id, 'status', m.status,
      'player1', jsonb_build_object('id', m.player1, 'name', coalesce(nullif(btrim(concat_ws(' ', p1.first_name, p1.last_name)), ''), 'Участник'), 'score', m.score1),
      'player2', case when m.player2 is null then null else jsonb_build_object('id', m.player2,
        'name', coalesce(nullif(btrim(concat_ws(' ', p2.first_name, p2.last_name)), ''), 'Участник'), 'score', m.score2) end,
      'round_number', m.round_number, 'rounds_total', 10,
      'question', case when m.status = 'active' then jsonb_build_object('prompt', q.prompt, 'options', q.options) else null end,
      'round_starts_at', m.round_starts_at, 'round_ends_at', m.round_ends_at,
      'my_answered', exists (select 1 from private.quiz_answers a where a.match_id = m.id and a.round_number = m.round_number and a.user_id = p_user_id),
      'winner_id', m.winner_id,
      'reward', case when r.user_id is null then null else jsonb_build_object('coins', r.coins, 'xp', r.xp) end
    ) end
  )
  from (select p_user_id as id) u
  left join private.quiz_presence presence on presence.user_id = u.id
  left join private.quiz_matches m on m.id = presence.last_match_id and u.id in (m.player1, m.player2)
  left join private.quiz_match_questions q on q.match_id = m.id and q.round_number = m.round_number
  left join public.profiles p1 on p1.id = m.player1
  left join public.profiles p2 on p2.id = m.player2
  left join private.quiz_wallets w on w.user_id = u.id
  left join private.quiz_rewards r on r.match_id = m.id and r.user_id = u.id;
$$;

create function private.quiz_rpc(p_action text, p_match_id uuid default null, p_round integer default null, p_choice integer default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid(); m private.quiz_matches%rowtype; current_match uuid;
  question private.quiz_questions%rowtype; option_order integer[]; shuffled jsonb;
  correct integer; next_round integer := 0; starts_at timestamptz; inserted integer;
begin
  if uid is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  if p_action not in ('state', 'join', 'leave', 'answer') or p_action is null then
    raise exception 'Invalid quiz action' using errcode = '22023';
  end if;
  if p_action = 'answer' then
    if p_match_id is null or not exists (select 1 from private.quiz_matches where id = p_match_id and uid in (player1, player2)) then
      raise exception 'Match unavailable' using errcode = '42501';
    end if;
    if p_round is null or p_round not between 1 and 10 or p_choice is null or p_choice not between 0 and 3 then
      raise exception 'Invalid answer' using errcode = '22023';
    end if;
  end if;
  -- Only joining needs the global queue lock. Answers in unrelated matches run independently.
  if p_action = 'join' then perform pg_advisory_xact_lock(724916, 1); end if;
  select last_match_id into current_match from private.quiz_presence where user_id = uid;
  if current_match is not null then
    if p_action = 'leave' then
      -- Explicit cancellation must not turn an expired last round into a reward.
      select * into m from private.quiz_matches where id = current_match for update;
    else
      m := private.quiz_refresh(current_match);
    end if;
  end if;
  -- Test absence before refreshing the heartbeat: reconnecting cannot revive an abandoned match.
  insert into private.quiz_presence(user_id, last_seen) values (uid, clock_timestamp())
    on conflict (user_id) do update set last_seen = excluded.last_seen;

  if p_action = 'leave' and m.status in ('waiting', 'active') then
    update private.quiz_matches set status = 'abandoned', closed_at = clock_timestamp(),
      round_starts_at = null, round_ends_at = null where id = m.id;
    delete from private.quiz_memberships where match_id = m.id;
  elsif p_action = 'join' and (m.id is null or m.status not in ('waiting', 'active')) then
    select * into m from private.quiz_matches candidate
      where candidate.status = 'waiting' and candidate.player1 <> uid
      and exists (select 1 from private.quiz_presence where user_id = candidate.player1 and last_seen >= clock_timestamp() - interval '35 seconds')
      order by candidate.created_at, candidate.id limit 1 for update;
    if m.id is not null then m := private.quiz_refresh(m.id); end if;
    if m.id is not null and m.status = 'waiting' then
      starts_at := clock_timestamp() + interval '3 seconds';
      update private.quiz_matches set player2 = uid, status = 'active',
        round_starts_at = starts_at, round_ends_at = starts_at + interval '20 seconds' where id = m.id;
      insert into private.quiz_memberships(user_id, match_id) values (uid, m.id);
      -- Snapshot ten distinct questions and independently shuffle their four options.
      for question in select * from private.quiz_questions order by random() limit 10 loop
        next_round := next_round + 1;
        select array_agg(value order by random()) into option_order from generate_series(0, 3) value;
        select jsonb_agg(question.options -> value order by position) into shuffled
          from unnest(option_order) with ordinality choices(value, position);
        insert into private.quiz_match_questions(match_id, round_number, question_id, prompt, options, correct_choice)
          values (m.id, next_round, question.id, question.prompt, shuffled, array_position(option_order, question.correct_choice) - 1);
      end loop;
      if next_round <> 10 then raise exception 'Question bank unavailable' using errcode = '55000'; end if;
    else
      insert into private.quiz_matches(player1) values (uid) returning * into m;
      insert into private.quiz_memberships(user_id, match_id) values (uid, m.id);
    end if;
    update private.quiz_presence set last_match_id = m.id where user_id = uid;
  elsif p_action = 'answer' and m.id = p_match_id and m.status = 'active'
    and m.round_number = p_round and clock_timestamp() >= m.round_starts_at and clock_timestamp() < m.round_ends_at then
    insert into private.quiz_answers(match_id, round_number, user_id, choice) values (m.id, m.round_number, uid, p_choice)
      on conflict (match_id, round_number, user_id) do nothing;
    get diagnostics inserted = row_count;
    if inserted = 1 then
      select correct_choice into correct from private.quiz_match_questions where match_id = m.id and round_number = m.round_number;
      if p_choice = correct then
        update private.quiz_matches set score1 = score1 + case when player1 = uid then 1 else 0 end,
          score2 = score2 + case when player2 = uid then 1 else 0 end where id = m.id;
        perform private.quiz_advance(m.id);
      elsif (select count(*) from private.quiz_answers where match_id = m.id and round_number = m.round_number) = 2 then
        perform private.quiz_advance(m.id);
      end if;
    end if;
  end if;
  return private.quiz_payload(uid);
end;
$$;

create function public.quiz_state() returns jsonb language sql security invoker set search_path = '' as $$
  select private.quiz_rpc('state');
$$;
create function public.quiz_join() returns jsonb language sql security invoker set search_path = '' as $$
  select private.quiz_rpc('join');
$$;
create function public.quiz_leave() returns jsonb language sql security invoker set search_path = '' as $$
  select private.quiz_rpc('leave');
$$;
create function public.quiz_answer(p_match_id uuid, p_round integer, p_choice integer) returns jsonb
language sql security invoker set search_path = '' as $$
  select private.quiz_rpc('answer', p_match_id, p_round, p_choice);
$$;

alter table private.quiz_questions enable row level security;
alter table private.quiz_matches enable row level security;
alter table private.quiz_presence enable row level security;
alter table private.quiz_memberships enable row level security;
alter table private.quiz_match_questions enable row level security;
alter table private.quiz_answers enable row level security;
alter table private.quiz_wallets enable row level security;
alter table private.quiz_rewards enable row level security;
revoke all on private.quiz_questions, private.quiz_matches, private.quiz_presence, private.quiz_memberships,
  private.quiz_match_questions, private.quiz_answers, private.quiz_wallets, private.quiz_rewards from public, anon, authenticated;
revoke all on function private.quiz_finish(uuid), private.quiz_advance(uuid), private.quiz_refresh(uuid),
  private.quiz_payload(uuid), private.quiz_rpc(text, uuid, integer, integer) from public, anon, authenticated;
grant usage on schema private to authenticated;
grant execute on function private.quiz_rpc(text, uuid, integer, integer) to authenticated;
revoke all on function public.quiz_state(), public.quiz_join(), public.quiz_leave(), public.quiz_answer(uuid, integer, integer)
  from public, anon, authenticated;
grant execute on function public.quiz_state(), public.quiz_join(), public.quiz_leave(), public.quiz_answer(uuid, integer, integer) to authenticated;

commit;
