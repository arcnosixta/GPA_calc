import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";

export const users = [
  "71000000-0000-4000-8000-000000000001",
  "71000000-0000-4000-8000-000000000002",
  "71000000-0000-4000-8000-000000000003",
  "71000000-0000-4000-8000-000000000004",
];
export const shopMigration = "20261202131403_coin_shop.sql";
export const migrationDirectory = new URL("../../supabase/migrations/", import.meta.url);

export async function applyFixture(db, { beforeShop } = {}) {
  await db.query(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}');
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated, service_role;
    grant execute on function auth.uid() to anon, authenticated, service_role;
  `);
  for (const name of (await readdir(migrationDirectory)).filter((name) => name.endsWith(".sql")).sort()) {
    if (name === shopMigration) {
      await loadTestCatalog(db);
      await beforeShop?.(db);
    }
    await db.query(await readFile(new URL(name, migrationDirectory), "utf8"));
  }
  await loadTestCatalog(db);
}

export async function addUsers(db) {
  for (const [index, id] of users.entries()) {
    await db.query("insert into auth.users(id,email) values ($1,$2)", [id, `shop-${index}@example.com`]);
  }
  await db.query("update public.user_roles set role = 'moderator' where user_id = $1", [users[2]]);
  await db.query("update public.user_roles set role = 'admin' where user_id = $1", [users[3]]);
}

// Only test setup uses owner SQL. User actions below always SET ROLE authenticated.
export async function fund(db, user, coins = 200, xp = 75) {
  await db.query(`insert into private.quiz_wallets(user_id,coins,xp) values ($1,$2,$3)
    on conflict (user_id) do update set coins=excluded.coins,xp=excluded.xp`, [user, coins, xp]);
}

export async function pendingFinalRound(db, winner = users[0], loser = users[1]) {
  return (await db.query(`insert into private.quiz_matches
    (player1,player2,status,round_number,score1,score2,round_starts_at,round_ends_at)
    values ($1,$2,'active',10,9,0,clock_timestamp()-interval '1 second',clock_timestamp()+interval '20 seconds')
    returning id`, [winner, loser])).rows[0].id;
}

export async function wallet(db, user = users[0]) {
  const row = (await db.query("select coins,xp from private.quiz_wallets where user_id=$1", [user])).rows[0];
  return row ? { coins: Number(row.coins), xp: Number(row.xp) } : null;
}

export async function counts(db, user = users[0]) {
  const values = {};
  for (const table of ["user_inventory", "shop_purchases", "shop_requests"]) {
    values[table] = Number((await db.query(`select count(*) from private.${table} where user_id=$1`, [user])).rows[0].count);
  }
  return values;
}
