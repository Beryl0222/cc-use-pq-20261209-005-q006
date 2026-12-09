import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { review,request,sealCards,verifyCards } from "../src/cards.js";
import { intake,type Intake } from "../src/input.js";
import {
  RestrictionBoard,loadRestrictions,restrictionEvent,restrictionDocument,
  evaluateRequest,evaluateCertificate,transition,signKey,
  type RestrictionEvent,
} from "../src/restrictions.js";
import { ledger,sample,wire,temporary,put } from "./support.js";

const event=(rows:unknown[]):RestrictionEvent[]=>rows.map(row=>restrictionEvent(row,0));

const R1={type:"restrict",id:"R1",hall:"North",from:"2026-12-09",until:"2026-12-12",lots:["T1"]};
const R2={type:"restrict",id:"R2",hall:"North",from:"2026-12-09",until:"2026-12-12",lots:["T1","G1"]};

test("通知按日期半开区间、展厅与批号命中，两份限制取并集",()=>{
  const board=new RestrictionBoard(event([R1,R2]));
  assert.deepEqual(board.blockedBy({hall:"North",date:"2026-12-09",lot:"T1"}),["R1","R2"]);
  assert.deepEqual(board.blockedBy({hall:"North",date:"2026-12-09",lot:"G1"}),["R2"]);
  assert.deepEqual(board.blockedBy({hall:"South",date:"2026-12-09",lot:"G2"}),[]);
  assert.equal(board.matches({hall:"North",date:"2026-12-12",lot:"T1"}).length,0);
  assert.equal(board.matches({hall:"North",date:"2026-12-08",lot:"T1"}).length,0);
  const reordered=new RestrictionBoard(event([{...R2,lots:["G1","T1"]},R1]));
  assert.equal(reordered.digest(),board.digest());
  assert.throws(()=>new RestrictionBoard(event([{type:"release",id:"MISSING"}])),/有效清单/);
  assert.throws(()=>new RestrictionBoard(event([R1,{...R1,lots:["G1"]}])),/内容发生变化/);
  const repeated=new RestrictionBoard(event([R1,structuredClone(R1)]));
  assert.deepEqual(repeated.ids(),["R1"]);
});

test("撤回一份通知只移除它自己；仍被另一份命中的签继续停止",()=>{
  const board=new RestrictionBoard(event([R1,R2,{type:"release",id:"R1"}]));
  assert.deepEqual(board.ids(),["R2"]);
  assert.deepEqual(board.withdrawnIds(),["R1"]);
  assert.deepEqual(board.blockedBy({hall:"North",date:"2026-12-09",lot:"T1"}),["R2"]);
  assert.deepEqual(board.blockedBy({hall:"North",date:"2026-12-09",lot:"G1"}),["R2"]);
  const cleared=new RestrictionBoard(event([R1,R2,{type:"release",id:"R1"},{type:"release",id:"R2"}]));
  assert.deepEqual(cleared.ids(),[]);
  assert.equal(cleared.matches({hall:"North",date:"2026-12-09",lot:"T1"}).length,0);
});

test("分块读取通知流得到相同有效板、佐证与摘要，坏尾按原子性保留完整通知",async()=>{
  await temporary(async dir=>{
    const rows=[
      {type:"restrict",id:"N1",hall:"East",from:"2026-12-09",until:"2026-12-11",lots:["E1","E3"]},
      {type:"restrict",id:"N2",hall:"East",from:"2026-12-09",until:"2026-12-11",lots:["E1","E2"]},
      {type:"restrict",id:"N3",hall:"West",from:"2026-12-09",until:"2026-12-10",lots:["W1"]},
      {type:"release",id:"N1"},
    ];
    const path=await put(dir,"notices.seq",wire(rows));
    const digests=new Set<string>();
    const proofs=new Set<string>();
    for(const width of [1,3,29,83,4096]){
      const result=await loadRestrictions(path,width,false);
      assert.equal(result.failure,null);
      assert.equal(result.source,"stream");
      digests.add(result.board.digest());
      assert.deepEqual(result.board.ids(),["N2","N3"]);
      assert.deepEqual(result.board.withdrawnIds(),["N1"]);
      const n2=result.board.notices().find(row=>row.id==="N2")!;
      assert.ok(n2.proof&&n2.proof.hash.length===64);
      proofs.add(JSON.stringify(result.board.notices().map(row=>[row.id,row.proof])));
    }
    assert.equal(digests.size,1);
    assert.equal(proofs.size,1);
    const partialRecord=Buffer.from("\x1e"+JSON.stringify({type:"restrict",id:"R9",hall:"North",from:"2026-12-09",until:"2026-12-12",lots:["T1"]}));
    const partial=await put(dir,"partial.seq",Buffer.concat([
      wire([R1]),partialRecord.subarray(0,24),
    ]));
    const salvaged=await loadRestrictions(partial,1,true);
    assert.ok(salvaged.failure);
    assert.equal(salvaged.failure!.code,"truncated");
    assert.deepEqual(salvaged.board.ids(),["R1"]);
    await assert.rejects(loadRestrictions(partial,1,false),/残缺/);
    const docPath=await put(dir,"notices.json",JSON.stringify([R1,R2]));
    const doc=await loadRestrictions(docPath,8192,false);
    assert.equal(doc.source,"document");
    assert.equal(doc.board.digest(),new RestrictionBoard(restrictionDocument([R1,R2])).digest());
    const badDoc=await put(dir,"bad.json",JSON.stringify([R1]).slice(0,20));
    const degraded=await loadRestrictions(badDoc,8192,true);
    assert.ok(degraded.failure);
    assert.deepEqual(degraded.board.ids(),[]);
  });
});

test("review 叠加限用后给出 restricted 持留原因，无通知时行为不变",async()=>{
  const {scope,entries,find}=await sample();
  const state=ledger(scope,wire(entries));
  const plain=review(state,request(find));
  assert.equal(plain.passing.length,3);
  const board=new RestrictionBoard(event([R1,R2]));
  const checked=review(state,request(find),board);
  assert.deepEqual(checked.passing.map(row=>row.lot).sort(),["G2"]);
  const t1=checked.hold.find(row=>row.lot==="T1")!;
  const g1=checked.hold.find(row=>row.lot==="G1")!;
  assert.equal(t1.status,"restricted");
  assert.deepEqual(t1.blockedBy,["R1","R2"]);
  assert.equal(g1.status,"restricted");
  assert.deepEqual(g1.blockedBy,["R2"]);
  assert.equal(checked.restrictions?.digest,board.digest());
  // 撤回 R1 后 T1 仍被 R2 挡住
  const after=new RestrictionBoard(event([R1,R2,{type:"release",id:"R1"}]));
  const again=review(state,request(find),after);
  assert.deepEqual(again.passing.map(row=>row.lot).sort(),["G2"]);
  assert.deepEqual(again.hold.find(row=>row.lot==="T1")?.blockedBy,["R2"]);
});

test("签发绑定限用快照；早场旧签在当前限制下仍按签发证据复算，旧版回执也兼容",async()=>{
  const {scope,entries,find}=await sample();
  await temporary(async dir=>{
    const path=await put(dir,"exchange",wire(entries));
    const report=await intake(path,scope,7,false);
    assert.equal(report.failure,null);
    const findRequest=request(find);
    const board=new RestrictionBoard(event([R1,R2]));
    const morning=sealCards(report,findRequest);
    assert.equal(morning.cards.length,3);
    assert.equal(morning.restrictions,null);
    assert.equal(verifyCards(report,morning).valid,true);
    assert.equal(verifyCards(report,morning,board).valid,true);
    const halted=sealCards(report,findRequest,board);
    assert.equal(halted.cards.length,1);
    assert.equal(halted.held,2);
    assert.equal(halted.restrictions?.digest,board.digest());
    assert.equal(verifyCards(report,halted).valid,true);
    assert.equal(verifyCards(report,halted,board).valid,true);
    const other=new RestrictionBoard(event([R1]));
    assert.throws(()=>verifyCards(report,halted,other),/不一致/);
    // 初版（无 restrictions 字段）展签回执仍可复算
    const base={schema:1 as const,find:findRequest,
      input:{digest:report.digest,len:report.length},scope:scope.digest,
      cards:morning.cards,held:0};
    const seal=createHash("sha256").update(JSON.stringify(base)).digest("hex");
    assert.equal(verifyCards(report,{...base,seal}).valid,true);
    // 改动静默绑定会导致复算不一致
    assert.throws(()=>verifyCards(report,{...halted,restrictions:{...halted.restrictions,digest:"0".repeat(64)}}),
      /复算不一致|不复算/);
  });
});

test("带字节佐证与撤回记录的通知流绑定，证书可脱离通知文件原样复算",async()=>{
  const {scope,entries,find}=await sample();
  await temporary(async dir=>{
    const seqPath=await put(dir,"exchange",wire(entries));
    const noticePath=await put(dir,"notices.seq",wire([
      {type:"restrict",id:"N1",hall:"North",from:"2026-12-09",until:"2026-12-12",lots:["T1"]},
      {type:"restrict",id:"N2",hall:"North",from:"2026-12-09",until:"2026-12-12",lots:["T1","G1"]},
      {type:"restrict",id:"N3",hall:"South",from:"2026-12-09",until:"2026-12-12",lots:["G2"]},
      {type:"release",id:"N1"},
    ]));
    const report=await intake(seqPath,scope,7,false);
    const loaded=await loadRestrictions(noticePath,1,false);
    assert.equal(loaded.failure,null);
    assert.deepEqual(loaded.board.withdrawnIds(),["N1"]);
    assert.ok(loaded.board.notices().every(row=>row.proof&&row.proof.hash.length===64));
    const findRequest=request(find);
    const bound=sealCards(report,findRequest,loaded.board);
    assert.equal(bound.cards.length,0);
    assert.equal(bound.held,3);
    assert.deepEqual(bound.restrictions?.withdrawn,["N1"]);
    assert.equal(verifyCards(report,bound).valid,true);
    assert.equal(verifyCards(report,bound,loaded.board).valid,true);
    // 签发于通知之前的旧签，即使传入当前（全量限用）板仍按原证据通过
    const prior=sealCards(report,findRequest);
    assert.equal(verifyCards(report,prior,loaded.board).valid,true);
  });
});

test("柜台场次判定与撤回差分只列出实际受影响签，最后一份限制撤回才重新可签",async()=>{
  const {scope,entries,find}=await sample();
  const state=ledger(scope,wire(entries));
  const findRequest=request(find);
  const bytes=wire(entries);
  const report:Intake={ledger:state,failure:null,read:bytes.length,length:bytes.length,
    digest:createHash("sha256").update(bytes).digest("hex")};
  const boardBefore=new RestrictionBoard(event([R1,R2]));
  const before=evaluateRequest(state,findRequest,boardBefore);
  const mainBefore=before.sessions.find(row=>row.booth==="Main")!;
  assert.equal(mainBefore.decision,"stopped");
  assert.deepEqual(mainBefore.stop.map(row=>row.lot).sort(),["G1","T1"]);
  assert.deepEqual(mainBefore.stop.find(row=>row.lot==="T1")?.blockedBy,["R1","R2"]);
  const guestBefore=before.sessions.find(row=>row.booth==="Guest")!;
  assert.equal(guestBefore.decision,"running");
  assert.deepEqual(guestBefore.continue.map(row=>row.lot),["G2"]);
  // 预发签凭据判定：既有封存签按当前板给停止/继续
  const certificate=sealCards(report,findRequest);
  const certBefore=evaluateCertificate(scope,certificate,boardBefore);
  assert.deepEqual(certBefore.stop.map(row=>row.lot).sort(),["G1","T1"]);
  assert.equal(certBefore.continuing.map(row=>row.lot).join(","),"G2");
  // 撤回 R1：T1 仍被 R2 并管，不产生重新办理
  const boardAfterA=new RestrictionBoard(event([R1,R2,{type:"release",id:"R1"}]));
  const afterA=evaluateRequest(state,findRequest,boardAfterA);
  const deltaA=transition(before.verdicts,afterA.verdicts);
  assert.deepEqual(deltaA.reissue,[]);
  assert.ok(deltaA.changes.some(change=>change.id===signKey({booth:"Main",source:"Board",lot:"T1"})&&!change.reissue));
  assert.deepEqual(afterA.verdicts.find(row=>row.lot==="T1"&&row.booth==="Main")?.blockedBy,["R2"]);
  const certAfterA=evaluateCertificate(scope,certificate,boardAfterA);
  assert.equal(certAfterA.stop.length,2);
  // 再撤回 R2：T1/G1 仅因 R2 停止，现在全部重新可签
  const boardClear=new RestrictionBoard(event([R1,R2,{type:"release",id:"R1"},{type:"release",id:"R2"}]));
  const clear=evaluateRequest(state,findRequest,boardClear);
  const deltaClear=transition(before.verdicts,clear.verdicts);
  assert.deepEqual(deltaClear.reissue.map(row=>row.id).sort(),[
    signKey({booth:"Main",source:"Board",lot:"G1"}),
    signKey({booth:"Main",source:"Board",lot:"T1"}),
  ].sort());
  assert.equal(clear.sessions.find(row=>row.booth==="Main")?.decision,"running");
  const certClear=evaluateCertificate(scope,certificate,boardClear);
  assert.equal(certClear.stop.length,0);
  assert.equal(certClear.continuing.length,3);
});

test("CLI 端到端：北厅早场凭据可查证，东厅晚场停止，西厅继续，撤回差分一致",async()=>{
  const cli=fileURLToPath(new URL("../src/cli.js",import.meta.url));
  const run=(...args:string[]):any=>
    JSON.parse(execFileSync(process.execPath,[cli,...args],{encoding:"utf8"}));
  assert.ok(run("--help").commands.includes("restrictions"));
  assert.ok(run("--help").commands.includes("compare-notices"));
  await temporary(async dir=>{
    const seq=join(dir,"exhibit.seq");
    const encoded=run("encode","--scope","samples/spot/scope.json",
      "--entries","samples/spot/entries.json","--output",seq);
    assert.equal(encoded.receipts,3);
    const eastProof=join(dir,"east.json");
    run("seal","--scope","samples/spot/scope.json","--file",seq,
      "--request","samples/spot/evening-east.json","--output",eastProof);
    const halt=run("restrictions","--scope","samples/spot/scope.json","--file",seq,
      "--restrictions","samples/spot/notices.json","--certificate",eastProof);
    assert.equal(halt.mode,"certificate");
    assert.equal(halt.verified.valid,true);
    assert.equal(halt.sessions[0].decision,"stopped");
    assert.deepEqual(halt.stop.map((row:any)=>row.lot).sort(),["E1","E2"]);
    assert.deepEqual(halt.stop.find((row:any)=>row.lot==="E1").blockedBy,["N-EAST-A","N-EAST-B"]);
    const westProof=join(dir,"west.json");
    run("seal","--scope","samples/spot/scope.json","--file",seq,
      "--request","samples/spot/evening-west.json","--output",westProof);
    const west=run("restrictions","--scope","samples/spot/scope.json","--file",seq,
      "--restrictions","samples/spot/notices.json","--certificate",westProof);
    assert.equal(west.sessions[0].decision,"running");
    assert.deepEqual(west.continuing.map((row:any)=>row.lot),["W1"]);
    const morningProof=join(dir,"morning.json");
    run("seal","--scope","samples/spot/scope.json","--file",seq,
      "--request","samples/spot/morning.json","--output",morningProof);
    const verified=run("verify","--scope","samples/spot/scope.json","--file",seq,
      "--certificate",morningProof,"--restrictions","samples/spot/notices.json");
    assert.equal(verified.valid,true);
    assert.equal(verified.items,2);
    const lifecycle=join(dir,"notices.seq");
    await writeFile(lifecycle,wire([
      {type:"restrict",id:"N-EAST-A",hall:"East",from:"2026-12-09",until:"2026-12-10",lots:["E1"]},
      {type:"restrict",id:"N-EAST-B",hall:"East",from:"2026-12-09",until:"2026-12-11",lots:["E1","E2"]},
      {type:"release",id:"N-EAST-A"},
    ]));
    const compared=run("compare-notices","--restrictions",lifecycle,"--widths","1,83,4096");
    assert.equal(compared.same,true);
    const delta=run("restrictions","--scope","samples/spot/scope.json","--file",seq,
      "--restrictions","samples/spot/notices.after-withdraw-a.json",
      "--prior-restrictions","samples/spot/notices.before.json","--certificate",eastProof);
    assert.equal(delta.sessions[0].decision,"stopped");
    assert.deepEqual(delta.reissue,[]);
    const e1=delta.changes.find((change:any)=>change.id==="EastPod/Guest/E1");
    assert.ok(e1);
    assert.deepEqual(e1.after.blockedBy,["N-EAST-B"]);
    // 未收齐整份通知（唯一的限用记录被截断）时默认降级到此前核准范围
    const truncated=join(dir,"notices.partial.seq");
    const partialNotice=Buffer.from('\x1e{"type":"restrict","id":"X1","hall":"East",'
      +'"from":"2026-12-09","until":"2026-12-12","lots":["E1","E2"]}');
    await writeFile(truncated,partialNotice.subarray(0,42));
    const fallback=run("restrictions","--scope","samples/spot/scope.json","--file",seq,
      "--restrictions",truncated,"--request","samples/spot/evening-east.json");
    assert.equal(fallback.collection.complete,false);
    assert.equal(fallback.collection.failure.code,"truncated");
    assert.deepEqual(fallback.restrictions.active,[]);
    assert.equal(fallback.sessions[0].decision,"running");
    assert.deepEqual(fallback.sessions[0].continue.map((row:any)=>row.lot).sort(),["E1","E2"]);
  });
});
