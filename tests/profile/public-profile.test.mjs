import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before,after,beforeEach,afterEach,test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { addUsers,applyFixture,users,fund,wallet } from "../gamification/shop-fixture.mjs";
let db;
before(async()=>{db=new PGlite();await applyFixture({query:(sql,args)=>args?db.query(sql,args):db.exec(sql)});await addUsers(db);});
after(async()=>await db?.close());
beforeEach(async()=>await db.exec("begin"));
afterEach(async()=>await db.exec("rollback"));
async function asUser(user,sql,args=[],role="authenticated") {
  await db.exec("savepoint profile_action");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[user??""]);
    await db.exec(`set local role ${role}`);
    return (await db.query(sql,args)).rows[0]?.data;
  } catch(error) {await db.exec("rollback to savepoint profile_action");throw error;}
  finally {await db.exec("release savepoint profile_action;reset role");}
}
const home=(id=users[0])=>asUser(id,"select public.profile_customization_home() data");
const shop=(id=users[0])=>asUser(id,"select public.shop_home() data");
const equip=(user,avatar,frame,banner,displays)=>asUser(user,"select public.profile_customization_set_v2($1,$2,$3,$4) data",[avatar,frame,banner,displays]);
const publicRead=(viewer,target)=>asUser(viewer,"select public.public_profile_read($1) data",[target]);
const denied=(action,message)=>assert.rejects(action,error=>error.code==="42501"&&(!message||error.message.includes(message)));
async function register(user,purpose="avatar",format="png") {
  const id=randomUUID();
  await asUser(null,"select public.profile_media_register_v2($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) data",
    [user,id,`${user}/${id}/original.${format}`,format==="gif"?`${user}/${id}/poster.png`:null,format,format==="gif",100,100,format==="gif"?2:1,200,purpose],"service_role");
  return id;
}

test("admin cosmetics are available server-side without inventory, receipts or coin changes",async()=>{
  await fund(db,users[3],200,75);
  const available=await shop(users[3]);
  assert.equal(available.is_admin,true);
  assert.equal(available.owned_item_ids.length,available.items.length);
  assert.ok(available.owned_item_ids.includes("permit-profile-banner"));
  const state=await equip(users[3],null,"frame-ruby",null,["board-grid","chart-weekly-line"]);
  assert.deepEqual(state.display_item_ids,["board-grid","chart-weekly-line"]);
  assert.equal(state.board_item_id,"board-grid");
  assert.equal(state.gif_allowed,true);assert.equal(state.banner_allowed,true);
  assert.deepEqual(await wallet(db,users[3]),{coins:200,xp:75});
  assert.equal((await db.query("select count(*)::int n from private.user_inventory where user_id=$1",[users[3]])).rows[0].n,0);
});

test("student and moderator cannot equip unbought boards, frames or charts",async()=>{
  for(const id of [users[0],users[2]]) {
    await denied(()=>equip(id,null,"frame-ruby",null,[]),"PROFILE_FRAME_NOT_OWNED");
    await denied(()=>equip(id,null,null,null,["chart-weekly-line"]),"PROFILE_BOARD_NOT_OWNED");
    assert.equal((await shop(id)).is_admin,false);
  }
});

test("banner purpose and ownership are checked for upload and selection",async()=>{
  await denied(()=>register(users[0],"banner"),"PROFILE_BANNER_PERMISSION_REQUIRED");
  const banner=await register(users[3],"banner");
  await equip(users[3],null,null,banner,[]);
  assert.equal((await home(users[3])).banner_media_id,banner);
  await denied(()=>equip(users[0],null,null,banner,[]));
  await denied(()=>equip(users[3],banner,null,null,[]),"PROFILE_MEDIA_NOT_OWNED");
});

test("public read requires current consent even for admin, has no email or raw grades",async()=>{
  const own=await publicRead(users[0],users[0]);
  assert.equal(own.user_id,users[0]);assert.ok(!("email" in own));
  await denied(()=>publicRead(users[1],users[0]),"PROFILE_NOT_PUBLIC");
  await denied(()=>publicRead(users[3],users[0]),"PROFILE_NOT_PUBLIC");
  await asUser(users[0],"select public.weekly_gamification_set_ranking(true) data");
  const shared=await publicRead(users[1],users[0]);
  assert.deepEqual(Object.keys(shared.charts).sort(),["academic_year","term","weeks"]);
  assert.deepEqual(shared.charts.weeks,[]);
  assert.ok(!("media" in shared.customization));
  await asUser(users[0],"select public.weekly_gamification_set_ranking(false) data");
  await denied(()=>publicRead(users[1],users[0]),"PROFILE_NOT_PUBLIC");
  await denied(()=>asUser(null,"select public.public_profile_read($1) data",[users[0]],"anon"));
});

test("public media exposes only selected consented media, not staged files or paths",async()=>{
  const selected=await register(users[0]),staged=await register(users[0]);
  await equip(users[0],selected,null,null,[]);
  await asUser(users[0],"select public.weekly_gamification_set_ranking(true) data");
  const read=(id)=>asUser(users[1],"select public.public_profile_media($1,$2) data",[users[0],id]);
  const image=await read(selected);assert.equal(image.id,selected);
  await denied(()=>read(staged),"PROFILE_NOT_PUBLIC");
  await asUser(users[0],"select public.weekly_gamification_set_ranking(false) data");
  await denied(()=>read(selected),"PROFILE_NOT_PUBLIC");
});

test("resetting displays clears the legacy single-board selection too",async()=>{
  await equip(users[3],null,null,null,["board-paper","chart-weekly-bars"]);
  const reset=await equip(users[3],null,null,null,[]);
  assert.deepEqual(reset.display_item_ids,[]);assert.equal(reset.board_item_id,null);
});
