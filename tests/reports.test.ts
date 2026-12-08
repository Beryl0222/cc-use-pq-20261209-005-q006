import assert from "node:assert/strict";
import test from "node:test";
import { readFile,readdir,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { review,request,sealCards,verifyCards } from "../src/cards.js";
import { locate,original,save } from "../src/evidence.js";
import { audit,page,versionGaps } from "../src/history.js";
import { intake } from "../src/input.js";
import { reconcile,survey,surveyChecks } from "../src/reconcile.js";
import { plan,tour,density } from "../src/planning.js";
import { printable,comparePrint,filterPrint } from "../src/labels.js";
import { difference,sessionCoverage } from "../src/decisions.js";
import { closeReceiving,expected,receiving,verifyReceiving } from "../src/receiving.js";
import { compareSources,selectProofs } from "../src/crosscheck.js";
import { inspection,inspections } from "../src/inspection.js";
import { productGroups } from "../src/categories.js";
import { ledger,put,read,sample,temporary,wire } from "./support.js";

test("回看撤下的样品可以逐项核对原声明与撤样字节",async()=>{
  const {scope,entries}=await sample();
  await temporary(async dir=>{
    const data=wire(entries,true);
    const path=await put(dir,"exchange",data);
    const report=await intake(path,scope,1,false);
    const item=report.ledger.get("Board","Main","T1");
    assert.ok(item?.withdrawal);
    const records=await original(path,report,[item.proof,item.withdrawal.proof]);
    assert.deepEqual(records.map(row=>JSON.parse(row.text).type),["sample","withdraw"]);
    assert.equal(JSON.parse(records[1].text).reason,"撤下甲样");
    const encoded=data.subarray(item.proof.body.from,item.proof.body.to);
    assert.equal(records[0].text,encoded.toString());
    const backwards=locate(report,item.proof.body);
    assert.equal(backwards[0].batch,"Open");
    assert.equal(backwards[0].matches.length,1);
    assert.equal(backwards[0].matches[0].hash,item.proof.hash);
    const filtered=selectProofs(report,{name:"archive",lots:[
      {source:"Board",booth:"Main",lot:"T1"},{source:"Guest",booth:"Main",lot:"X"}]});
    assert.equal(filtered.missing.length,1);
    assert.deepEqual(filtered.proofs,[item.proof,item.withdrawal.proof]);
    const change=Buffer.from(data);
    change[item.proof.body.from+1]=0x21;
    await writeFile(path,change);
    await assert.rejects(original(path,report,[item.proof]),/原始声明片段已经变化/);
  });
});

test("旧签冻结授权、原件和内容，不能拿修改文件蒙混",async()=>{
  const {scope,raw,entries,find}=await sample();
  await temporary(async dir=>{
    const rawSequence=wire(entries);
    const source=await put(dir,"exchange",rawSequence);
    const report=await intake(source,scope,23,false);
    const cards=sealCards(report,request(find));
    assert.equal(cards.cards.length,3);
    assert.equal(cards.held,0);
    assert.equal(verifyCards(report,cards).items,3);
    assert.throws(()=>verifyCards(report,{...cards,held:2}),/复算不一致/);
    assert.throws(()=>verifyCards(report,{...cards,input:{...cards.input,digest:"a".repeat(64)}}),/另一份原件/);
    assert.throws(()=>verifyCards(report,{...cards,scope:"a".repeat(64)}),/登记已变化/);
    const damaged=await intake(await put(dir,"partial",rawSequence.subarray(0,-1)),scope,5,true);
    assert.throws(()=>sealCards(damaged,request(find)),/完整声明/);
    assert.ok(raw.booths.length);
  });
});

test("期间台账按起止日期解释重量，版本缺口不会被重传填补",async()=>{
  const {scope,entries}=await sample();
  const state=ledger(scope,wire(entries));
  const history=audit(state,"Main","2026-12-04","2026-12-11");
  assert.equal(history.opening,0);
  assert.deepEqual(history.positions.map(row=>row.after),[3000,5500,2500]);
  assert.equal(history.closure,2500);
  const later=audit(state,"Main","2026-12-08","2026-12-10");
  assert.equal(later.opening,5500);
  assert.equal(later.closure,5500);
  assert.deepEqual(later.positions,[]);
  const result=page(state,0,1,{source:"Guest"});
  assert.equal(result.items[0].position,3);
  assert.equal(result.next,3);
  assert.deepEqual(page(state,3,1,{source:"Guest"}).items,[]);
  const missing=versionGaps(state.records(),"Board",1,4);
  assert.deepEqual(missing.gaps,[{from:2,to:2},{from:4,to:4}]);
  assert.deepEqual(missing.received.map(row=>row.version),[1,3]);
});

test("场地盘点区分短少、来源未知、错展位以及撤样",async()=>{
  const {scope,entries}=await sample();
  const state=ledger(scope,wire(entries));
  const base=await read("survey");
  const observed=survey(base);
  const prior=reconcile(state,observed);
  assert.equal(prior.counts.match,1);
  assert.equal(prior.counts.short,1);
  assert.equal(prior.findings.find(row=>row.key==="Board/T1")?.physical,3000);
  const after=reconcile(state,survey({...base,date:"2026-12-10"}));
  assert.equal(after.counts.withdrawn,1);
  base.measured.push({source:"Other",booth:"Guest",lot:"X",grams:3,shelf:"C"});
  base.measured.push({source:"Other",booth:"Main",lot:"Y",grams:2,shelf:"C"});
  const change=reconcile(state,survey(base));
  assert.equal(change.counts.wrong_booth,1);
  assert.equal(change.counts.unknown,1);
  const shelves=surveyChecks(survey(base)).shelves;
  assert.deepEqual(shelves.find(row=>row.shelf==="C"),{shelf:"C",recorded:2,grams:5,mismatched:1});
  assert.throws(()=>survey({...base,measured:[base.measured[0],base.measured[0]]}),/重复/);
});

test("跨展位导览只能选可发样签，重量、数量和日期都分别计算",async()=>{
  const {scope,entries,find}=await sample();
  const state=ledger(scope,wire(entries));
  const board=plan(state,tour({id:"Lunch",stops:[
    {id:"A",booth:"Main",date:find.date,locale:"zh",maxWeight:2600,origins:[],limit:1},
    {id:"B",booth:"Guest",date:find.date,locale:"en",maxWeight:2000,origins:["Brook"],limit:1},
  ]}));
  assert.equal(board.stations[0].grams,2500);
  assert.deepEqual(board.stations[0].selected.map(row=>row.lot),["G1"]);
  assert.equal(board.stations[0].held[0].stopReason,"count");
  assert.equal(board.stations[1].selected.length,0);
  assert.equal(board.stations[1].review[0].status,"language_missing");
  assert.equal(density(state,{date:find.date,locale:"zh",hall:"North"}).halls[0].grams,5500);
  const report=sessionCoverage(state,{booth:"Main",locale:"zh",days:["2026-12-09","2026-12-10"],grams:4000,origins:["Hill"]});
  assert.deepEqual(report.records.map(row=>[row.available,row.reserve]),[[3000,1000],[0,4000]]);
  const decisions=difference(state,request(find),request({...find,date:"2026-12-10"}));
  assert.deepEqual(decisions.changed.map(row=>[row.id,row.before?.status,row.after?.status]),[
    ["Main/Board/T1","approved","withdrawn"],
  ]);
  const products=productGroups(state,request(find));
  assert.deepEqual(products.products.map(row=>[row.product,row.count]),[["Grain",2],["Tea",1]]);
});

test("打印区分文本转义与签样资格，保存时不能替换既有报告",async()=>{
  const {scope,entries,find}=await sample();
  await temporary(async dir=>{
    const original=await put(dir,"sequence",wire(entries));
    const report=await intake(original,scope,5,false);
    const layout={title:"样签 <与> & 展台",request:find};
    const paper=printable(report,layout);
    assert.equal(paper.printed,3);
    assert.equal(paper.bytes,Buffer.byteLength(paper.html));
    assert.match(paper.html,/样签 &lt;与&gt; &amp; 展台/);
    assert.equal(comparePrint(report,layout,{digest:paper.digest,seal:paper.seal,printed:3}).matched,true);
    assert.throws(()=>comparePrint(report,layout,{digest:paper.digest,seal:paper.seal,printed:2}),/不符/);
    const one=filterPrint(report,layout,[{source:"Board",booth:"Main",lot:"T1"}]);
    assert.equal(one.printed,1);
    assert.match(one.html,/山岚茶/);
    assert.doesNotMatch(one.html,/清溪谷物/);
    assert.throws(()=>filterPrint(report,layout,[{source:"Guest",booth:"Main",lot:"T1"}]),/不在准印/);
    const output=join(dir,"printed");
    await save(output,one.html);
    await assert.rejects(save(output,"bad"),/已存在/);
    assert.equal(await readFile(output,"utf8"),one.html);
    assert.deepEqual((await readdir(dir)).sort(),["printed","sequence"]);
  });
});

test("预期收件对账发现缺件、重复和不经确认的旧回执",async()=>{
  const {scope,entries}=await sample();
  await temporary(async dir=>{
    const first=await intake(await put(dir,"received",wire(entries)),scope,1,false);
    const config=await read("expected");
    const register=expected(config);
    const observed=receiving(first.ledger,register);
    assert.equal(observed.matched,true);
    assert.equal(observed.items[1].repeat,1);
    const proof=closeReceiving(first,register);
    assert.equal(verifyReceiving(first,register,proof).entries,3);
    assert.throws(()=>verifyReceiving(first,register,{...proof,seal:"0".repeat(64)}),/无法复算/);
    const missing=await intake(await put(dir,"first",wire(entries.slice(0,4))),scope,3,false);
    assert.equal(receiving(missing.ledger,register).matched,false);
    assert.throws(()=>closeReceiving(missing,register),/缺少/);
    const delta=compareSources(missing,first);
    assert.equal(delta.batches.length,2);
    assert.equal(delta.lots.length,2);
    assert.equal(delta.booths.length,2);
    assert.deepEqual(compareSources(first,first).batches,[]);
  });
});

test("按现场计划核对两种语言及重量范围，不因一种合格整体放行",async()=>{
  const {scope,entries,find}=await sample();
  const state=ledger(scope,wire(entries));
  const input=inspections({id:"desk",appointments:[
    {id:"A",booth:"Main",date:find.date,locales:["zh","en"],minimum:2},
    {id:"B",booth:"Guest",date:find.date,locales:["zh"],minimum:1},
  ]});
  const result=inspection(state,input);
  assert.deepEqual(result.observed,{ready:1,hold:1});
  assert.deepEqual(result.plans[0].locales.map(row=>row.short),[0,1]);
  assert.equal(result.plans[1].evidence.length,1);
  assert.equal(review(state,request(find)).passing.length,3);
});
