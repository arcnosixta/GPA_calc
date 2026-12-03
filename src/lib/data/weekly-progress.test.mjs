import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source=await readFile(new URL("./weekly-progress.ts",import.meta.url),"utf8");
const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
function fixture({identities=["owner","owner"],failure=null}={}){
  const ids=Array.from({length:205},(_,i)=>`subject-${i}`);
  const books=ids.map((student_subject_id)=>({student_subject_id,rk1:null,rk2:null,exam:null}));
  const weeks=ids.flatMap((student_subject_id)=>Array.from({length:15},(_,i)=>({student_subject_id,week_number:i+1,lecture:null,practice:null,srsp:null})));
  const calls=[];let authCalls=0;
  const client={from(table){
    const call={table,ids:[],start:0,end:199};calls.push(call);
    const builder={select(){return builder;},in(_column,values){call.ids=values;return builder;},order(){return builder;},range(start,end){call.start=start;call.end=end;return builder;},
      then(resolve,reject){const rows=(table==="weekly_gradebooks"?books:weeks).filter((row)=>call.ids.includes(row.student_subject_id)).slice(call.start,call.end+1);return Promise.resolve({data:failure?null:rows,error:failure}).then(resolve,reject);}};
    return builder;
  }};
  class SessionExpiredError extends Error{constructor(){super("Account changed");}}
  const context=createContext({exports:{},require:(name)=>name==="./errors"?{SessionExpiredError}:{requireUser:async()=>({client,user:{id:identities[Math.min(authCalls++,identities.length-1)]}})}});
  new Script(compiled).runInContext(context);
  return {...context.exports,ids,calls};
}
test("weekly reads chunk subject IDs and paginate past the API page without truncating fifteen-week data",async()=>{
  const api=fixture();const data=await api.readWeeklyProgress(api.ids,"owner");
  assert.equal(data.books.length,205);assert.equal(data.weeks.length,205*15);
  assert.ok(api.calls.every((call)=>call.ids.length<=100));assert.ok(api.calls.some((call)=>call.start>=200));
});
test("changed and unexpected owners cannot return personal weekly rows",async()=>{
  await assert.rejects(fixture({identities:["owner","another"]}).readWeeklyProgress(["subject-1"],"owner"),/Account changed/);
  const wrong=fixture();await assert.rejects(wrong.readWeeklyProgress(["subject-1"],"another"),/Account changed/);assert.equal(wrong.calls.length,0);
});
test("weekly read errors remain errors instead of a false empty plan",async()=>{
  const failure={code:"NETWORK"};await assert.rejects(fixture({failure}).readWeeklyProgress(["subject-1"],"owner"),(error)=>error===failure);
});
