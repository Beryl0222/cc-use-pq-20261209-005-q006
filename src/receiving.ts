import { createHash } from "node:crypto";
import type { Intake } from "./input.js";
import type { Ledger,Receipt } from "./ledger.js";
import { checksum,count,day,distinct,id,list,object,order } from "./fields.js";
import { need } from "./wire.js";

function expectation(input:unknown){
  const row=object(input,["source","batch","version","date","status"]);
  const status=row.status;
  need(status==="accepted"||status==="abandoned","expected",0,"材料清单须声明接收或撤销");
  return {source:id(row.source,"source"),batch:id(row.batch,"batch"),version:count(row.version,"version",1,1_000_000),
    date:day(row.date),status};
}

function key(row:{source:string;batch:string}){
  return [row.source,row.batch].join("/");
}

export function expected(input:unknown){
  const row=object(input,["name","entries"]);
  const entries=distinct(list(row.entries,4000,"expected").map(expectation),key,"expected");
  return {name:id(row.name,"name"),entries};
}

function differences(receipt:Receipt,expected:ReturnType<typeof expectation>){
  const problems=[];
  if(receipt.version!==expected.version) problems.push("version");
  if(receipt.date!==expected.date) problems.push("date");
  if(receipt.status!==expected.status) problems.push("status");
  return problems;
}

export function receiving(ledger:Ledger,registry:ReturnType<typeof expected>){
  const seen=new Map<string,Receipt>();
  const repetitions=new Map<string,number>();
  for(const row of ledger.records()){
    const id=key(row);
    if(row.status==="duplicate") repetitions.set(id,(repetitions.get(id)??0)+1);
    else seen.set(id,row);
  }
  const planned=new Map(registry.entries.map(row=>[key(row),row]));
  const items=[];
  for(const id of [...new Set([...seen.keys(),...planned.keys()])].sort(order)){
    const expected=planned.get(id);
    const actual=seen.get(id);
    const change=!expected?["extra"]:!actual?["missing"]:differences(actual,expected);
    items.push({id,expected:expected??null,actual:actual?{
      source:actual.source,batch:actual.batch,date:actual.date,version:actual.version,range:actual.range,
      status:actual.status,semantic:actual.semantic,
    }:null,repeat:repetitions.get(id)??0,change});
  }
  return {registry:registry.name,matched:items.every(row=>!row.change.length),items};
}

export function closeReceiving(report:Intake,registry:ReturnType<typeof expected>){
  need(!report.failure,"receipts",0,"残缺原件不能作为正式收件报告");
  const items=receiving(report.ledger,registry);
  need(items.matched,"receipts",0,"仍有差异或缺少预期来件");
  const document={schema:1,scope:report.ledger.scope.digest,input:report.digest,...items};
  const seal=createHash("sha256").update(JSON.stringify(document)).digest("hex");
  return {...document,seal};
}

export function verifyReceiving(report:Intake,registry:ReturnType<typeof expected>,proof:unknown){
  const row=object(proof,["schema","scope","input","registry","matched","items","seal"]);
  need(row.schema===1&&checksum(row.scope)===report.ledger.scope.digest&&checksum(row.input)===report.digest,
    "receipts",0,"收件报告与本次原始登记不匹配");
  const actual=closeReceiving(report,registry);
  need(JSON.stringify(actual)===JSON.stringify(row),"receipts_proof",0,"收件报告无法复算");
  return {valid:true,registry:registry.name,entries:actual.items.length,seal:actual.seal};
}
