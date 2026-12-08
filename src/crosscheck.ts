import type { Intake } from "./input.js";
import type { Accepted,Receipt } from "./ledger.js";
import { need } from "./wire.js";
import { order,id,list,object,distinct } from "./fields.js";

function receiptKey(row:Receipt){ return row.source+"/"+row.batch; }
function lotKey(row:Accepted){ return [row.source,row.value.booth,row.value.lot].join("/"); }

function effective(report:Intake){
  const batches=new Map(report.ledger.records().filter(row=>row.status!=="duplicate").map(row=>[receiptKey(row),row]));
  const lots=new Map(report.ledger.items().map(row=>[lotKey(row),row]));
  return {batches,lots};
}

export function compareSources(first:Intake,second:Intake){
  need(first.ledger.scope.digest===second.ledger.scope.digest,"comparison_scope",0,"对照原件须使用同一展位登记");
  need(!first.failure&&!second.failure,"comparison_source",0,"来件对照仅限两个已完成的声明文件");
  const before=effective(first);
  const after=effective(second);
  const batches=[];
  for(const id of [...new Set([...before.batches.keys(),...after.batches.keys()])].sort(order)){
    const one=before.batches.get(id);
    const two=after.batches.get(id);
    if(one?.semantic===two?.semantic) continue;
    batches.push({id,category:!one?"added":!two?"missing":"changed",before:one?.range??null,after:two?.range??null});
  }
  const lots=[];
  for(const id of [...new Set([...before.lots.keys(),...after.lots.keys()])].sort(order)){
    const previous=before.lots.get(id);
    const current=after.lots.get(id);
    if(previous&&current&&JSON.stringify(previous.value)===JSON.stringify(current.value)&&
      previous.withdrawal?.when===current.withdrawal?.when&&previous.withdrawal?.reason===current.withdrawal?.reason) continue;
    lots.push({id,category:!previous?"added":!current?"missing":"changed",
      before:previous?{grams:previous.value.grams,retracted:previous.withdrawal!==null,range:previous.proof.range}:null,
      after:current?{grams:current.value.grams,retracted:current.withdrawal!==null,range:current.proof.range}:null});
  }
  const prior=new Map(first.ledger.scope.list().map(row=>[row.id,first.ledger.total(row.id)]));
  const booths=second.ledger.scope.list().map(row=>({
    booth:row.id,prior:prior.get(row.id)!,current:second.ledger.total(row.id),
  })).filter(row=>row.prior!==row.current);
  return {previous:first.digest,candidate:second.digest,booths,lots,batches};
}

export function selectProofs(report:Intake,raw:unknown){
  const row=object(raw,["name","lots"]);
  const name=id(row.name,"name");
  const lots=distinct(list(row.lots,64,"lots").map(raw=>{
    const row=object(raw,["source","booth","lot"]);
    return {source:id(row.source,"source"),booth:id(row.booth,"booth"),lot:id(row.lot,"lot")};
  }),row=>[row.source,row.booth,row.lot].join("/"),"lots");
  const found=[];
  const missing=[];
  for(const selected of lots){
    const value=report.ledger.get(selected.source,selected.booth,selected.lot);
    if(value) found.push(value);
    else missing.push(selected);
  }
  return {name,found,missing,proofs:found.flatMap(row=>row.withdrawal?[row.proof,row.withdrawal.proof]:[row.proof])};
}
