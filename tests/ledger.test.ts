import assert from "node:assert/strict";
import test from "node:test";
import { Scope } from "../src/scope.js";
import { Ledger } from "../src/ledger.js";
import { Assembly } from "../src/declaration.js";
import { Reader,IntakeError } from "../src/wire.js";
import { review,request,issueSummary } from "../src/cards.js";
import { write } from "../src/writer.js";
import { ledger,sample,wire,start,end,tea } from "./support.js";

test("同批重传不增加样品，标注换序复算为同一语义",async()=>{
  const {scope,entries}=await sample();
  const first=entries.slice(0,4);
  const duplicate=structuredClone(first);
  duplicate[1].labels.reverse();
  const state=ledger(scope,Buffer.concat([wire(first),wire(duplicate,true)]),11);
  assert.equal(state.items().length,2);
  assert.equal(state.total("Main"),5500);
  const [accepted,repeated]=state.records();
  assert.equal(accepted.status,"accepted");
  assert.equal(repeated.status,"duplicate");
  assert.equal(accepted.semantic,repeated.semantic);
  assert.notEqual(accepted.documents[1].hash,repeated.documents[1].hash);
  assert.notEqual(accepted.documents[1].range.from,repeated.documents[1].range.from);
  const different=structuredClone(first);
  different[1].grams++;
  assert.throws(()=>ledger(scope,wire([...first,...different])),/内容发生变化/);
});

test("超配额或产区失败，前半合规样品不会进入台账",async()=>{
  const {scope}=await sample();
  for(const give of [tea({lot:"Extra",grams:5510}),tea({lot:"Extra",grams:4,origin:"Brook"})]){
    const state=new Ledger(scope);
    const reader=new Reader();
    const assemble=new Assembly(row=>state.accept(row));
    reader.push(wire([start(),tea(),end()]),m=>assemble.push(m));
    const attempt=wire([start("B","Board","2026-12-08",2),tea({lot:"Candidate",grams:100}),give,end("B",2)]);
    assert.throws(()=>reader.push(attempt,m=>assemble.push(m)),IntakeError);
    assert.deepEqual(state.items().map(row=>row.value.lot),["T1"]);
    assert.equal(state.total("Main"),3000);
    assert.equal(state.records().length,1);
  }
});

test("产地、准用日期、语言和重量分别校验",async()=>{
  const {scope}=await sample();
  const rows=[
    [start("A","Other"),tea(),"source_unknown"],
    [start(),tea({origin:"Brook"}),"origin_mismatch"],
    [start(),tea({labels:[{locale:"en",name:"Not authorised"}]}),"label_mismatch"],
    [start("A","Board","2026-12-12"),tea(),"permit_missing"],
    [start(),tea({grams:7000}),"permit_capacity"],
    [start(),tea({grams:10000}),"booth_capacity"],
  ] as const;
  for(const [source,item,code] of rows){
    assert.throws(()=>ledger(scope,wire([source,item,end()])),
      (error:unknown)=>error instanceof IntakeError&&error.code===code);
  }
  assert.equal(scope.report("Main","2026-12-01").allowed.length,2);
  assert.equal(scope.report("Main","2026-12-12").allowed.length,1);
});

test("仅同机构现展样品可以撤下，展卡按当时日期保留",async()=>{
  const {scope,entries,find}=await sample();
  const state=ledger(scope,wire(entries));
  assert.equal(state.total("Main"),2500);
  assert.equal(state.total("Guest"),1250);
  const initial=review(state,request(find));
  assert.equal(initial.passing.length,3);
  assert.equal(initial.passing.find(row=>row.lot==="T1")?.title,"山岚茶");
  const final=review(state,request({...find,date:"2026-12-10"}));
  assert.deepEqual(final.hold.map(row=>[row.lot,row.status]),[["T1","withdrawn"]]);
  const en=review(state,request({...find,locale:"en"}));
  assert.deepEqual(en.hold.map(row=>row.lot),["G2","G1"]);
  const bad={type:"withdraw",booth:"Guest",lot:"G2",reason:"错用申请"};
  assert.throws(()=>ledger(scope,wire([...entries,start("Next","Board","2026-12-11",4),bad,end("Next")])),/本机构/);
});

test("撤销批次单独记账，保留后续时界但不占展位",async()=>{
  const {scope}=await sample();
  const cancelled=[start(),tea(),end("A",1,"abandon")];
  const state=ledger(scope,wire([...cancelled,...cancelled]));
  assert.equal(state.total("Main"),0);
  assert.deepEqual(state.records().map(row=>row.status),["abandoned","duplicate"]);
  assert.throws(()=>ledger(scope,wire([...cancelled,start("B","Board","2026-12-07",1),tea(),end("B")])),/倒退/);
  const good=ledger(scope,wire([...cancelled,start("B","Board","2026-12-07",2),tea(),end("B")]));
  assert.equal(good.total("Main"),3000);
  const a=issueSummary({ledger:good,failure:null,length:100,read:100,digest:"synthetic"});
  assert.equal(a.abandoned,1);
  assert.equal(a.accepted,1);
  assert.deepEqual(a.recent,[["Board",2]]);
});

test("登记可复算且许可时窗互斥，申请不隐式补齐",async()=>{
  const {raw,scope}=await sample();
  const changed={...raw,booths:[...raw.booths].reverse(),permits:[...raw.permits].reverse()};
  assert.equal(new Scope(changed).digest,scope.digest);
  const duplicate={...raw,permits:[...raw.permits,raw.permits[0]]};
  assert.throws(()=>new Scope(duplicate),/时段相交/);
  assert.throws(()=>new Scope({...raw,booths:[]}),/必须含/);
  assert.throws(()=>request({name:"A",date:"2026-12-02",locale:"ZH",booths:["Main"]}),/语种/);
  assert.throws(()=>request({name:"A",date:"2026-12-02",locale:"zh",booths:["Main","Main"]}),/重复/);
});

test("写出先经过完整业务检查，原字节可以逐块回读",async()=>{
  const {scope,entries}=await sample();
  const encoded=write(entries,scope);
  assert.equal(encoded.receipts,4);
  assert.deepEqual(encoded.bytes,wire(entries));
  assert.equal(ledger(scope,encoded.bytes,32).items().length,3);
  assert.throws(()=>write(entries.slice(0,-1),scope),/尚未封口/);
  assert.throws(()=>write([],scope),/有限数量/);
});

test("跨机构日期逆序不会改写历史展位占用",async()=>{
  const {scope}=await sample();
  const one=[start("A","Board","2026-12-09"),tea(),end("A")];
  const two=[start("Other","Guest","2026-12-05"),end("Other",0)];
  assert.throws(()=>ledger(scope,wire([...one,...two])),(error:unknown)=>
    error instanceof IntakeError&&error.code==="calendar_order");
  const accepted=ledger(scope,wire([...two,...one]));
  assert.equal(accepted.records().length,2);
  assert.equal(accepted.total("Main"),3000);
  assert.equal(accepted.records()[0].source,"Guest");
});
