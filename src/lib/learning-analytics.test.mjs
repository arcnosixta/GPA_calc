import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

function load(path, dependencies = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = createContext({ exports: {}, require: (name) => { assert.ok(name in dependencies,name); return dependencies[name]; } });
  new Script(compiled).runInContext(context);
  return context.exports;
}
const adapter=load("../components/student/integration-adapter.ts");
const weekly=load("./weekly-grading.ts",{"@/components/student/integration-adapter":adapter});
const {forecastSubject,analyzeSubject,aggregateLearning}=load("./learning-analytics.ts",{"@/components/student/integration-adapter":adapter,"./weekly-grading":weekly});
const subject={id:"a",title:"Java",semester:5,credits:3,grade:null};
const book={student_subject_id:"a",rk1:null,rk2:null,exam:null};
const series=(scores,id="a")=>weekly.createEmptyWeeks().map((row,i)=>({...row,student_subject_id:id,lecture:scores[i]??null,practice:scores[i]??null,srsp:scores[i]??null}));

test("16 weeks retain exact 30/30/40 formula with eight weeks in each half",()=>{
  const result=weekly.calculateWeeklyAssessment(series(Array(16).fill(80)),90,70,100);
  assert.equal(result.half1,85);assert.equal(result.half2,75);assert.equal(result.final_score,88);
  const missing=series(Array(16).fill(80));missing[15].srsp=null;
  assert.equal(weekly.calculateWeeklyAssessment(missing,90,70,100).final_score,null);
});
test("flat observations stay flat; one point is low confidence and unknown remains unknown",()=>{
  assert.equal(forecastSubject(series([]),null,null,null),null);
  for(const values of [[70],[70,70,70,70]]){
    const forecast=forecastSubject(series(values),null,null,null);
    assert.equal(forecast.score,70);assert.equal(forecast.trend,"stable");
  }
  assert.equal(forecastSubject(series([70]),null,null,null).confidence,"low");
  assert.equal(forecastSubject(series([0,0]),null,null,null).score,0);
});
test("rising and declining series change the projected result in the correct direction",()=>{
  const rising=forecastSubject(series([40,50,60,70]),null,null,null);
  const falling=forecastSubject(series([90,80,70,60]),null,null,null);
  assert.equal(rising.trend,"rising");assert.equal(falling.trend,"declining");
  assert.ok(rising.score>forecastSubject(series([55,55,55,55]),null,null,null).score);
  assert.ok(falling.score<forecastSubject(series([75,75,75,75]),null,null,null).score);
  for(const scores of [[0,100],[100,0]]){
    const forecast=forecastSubject(series(scores),null,null,null);
    assert.ok(Math.abs(forecast.slope)<=4);
    assert.ok(forecast.projectedWeeks.every((row)=>[row.lecture,row.practice,row.srsp].every((mark)=>mark>=0&&mark<=100)));
  }
});
test("trend uses the latest eight completed weeks and excludes earlier observations",()=>{
  const recent=[100,100,70,70,70,70,70,70];
  const first=forecastSubject(series([...Array(8).fill(20),...recent]),null,null,null);
  const changedEarlier=forecastSubject(series([...Array(8).fill(90),...recent]),null,null,null);
  assert.equal(first.trend,"declining");
  assert.ok(first.slope<0,"the two earlier weeks in the eight-week window affect the trend");
  assert.equal(first.slope,changedEarlier.slope);
  assert.equal(first.assumptions.exam,changedEarlier.assumptions.exam);
});
test("forecast preserves partial actual cells and known RK/session instead of overwriting them",()=>{
  const rows=series([80,80]);rows[2].lecture=17;
  const copy=JSON.stringify(rows);
  const forecast=forecastSubject(rows,20,30,40);
  assert.equal(forecast.projectedWeeks[2].lecture,17);
  assert.deepEqual(JSON.parse(JSON.stringify(forecast.assumptions)),{rk1:20,rk2:30,exam:40});
  assert.equal(JSON.stringify(rows),copy);
});
test("current GPA is cumulative in the active half, resets after RK1, and includes zero",()=>{
  const first=analyzeSubject(subject,book,series([80,60]));
  assert.equal(first.current.score,70);assert.equal(first.current.grade_points,2.33);
  assert.equal(first.latestGpa,1.67);
  const reset=analyzeSubject(subject,{...book,rk1:70},series([80,60]));
  assert.equal(reset.periodStart,9);assert.equal(reset.current.grade_points,null);
  const later=series([80]);later[8]={...later[8],lecture:0,practice:0,srsp:0};
  assert.equal(analyzeSubject(subject,book,later).current.grade_points,0);
});
test("annual forecast combines factual and predicted records with honest coverage",()=>{
  const actual=analyzeSubject({...subject,id:"complete",credits:3,grade:"A"},undefined,[]);
  const predicted=analyzeSubject({...subject,id:"b",credits:2}, {...book,student_subject_id:"b"}, series([80],"b"));
  const unknown=analyzeSubject({...subject,id:"blank",credits:4},undefined,[]);
  const summary=aggregateLearning([actual,predicted,unknown]);
  assert.equal(summary.actual.gpa,4);assert.equal(summary.forecast.gpa,3.6);
  assert.equal(summary.forecast.subjects,2);assert.equal(summary.totalSubjects,3);
  assert.equal(summary.forecast.credits,5);assert.equal(summary.totalCredits,9);
});
test("weakness recommendations use the lowest observed category",()=>{
  const rows=series([90]);rows[0].lecture=40;
  assert.match(analyzeSubject(subject,book,rows).recommendation,/лекциям/);
  assert.match(analyzeSubject(subject,book,[]).recommendation,/Заполните/);
});
