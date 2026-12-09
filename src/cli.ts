import { request,review,issueSummary,sealCards,verifyCards } from "./cards.js";
import { count,day,id } from "./fields.js";
import { original,save,locate } from "./evidence.js";
import { audit,page,versionGaps,reportDigest } from "./history.js";
import { configuration,intake } from "./input.js";
import type { Receipt } from "./ledger.js";
import { reconcile,survey,surveyChecks } from "./reconcile.js";
import { Scope } from "./scope.js";
import { write } from "./writer.js";
import { need,IntakeError } from "./wire.js";

import { plan,tour,density } from "./planning.js";
import { printable,filterPrint,comparePrint } from "./labels.js";
import { comparison,difference,sessionCoverage } from "./decisions.js";
import { closeReceiving,expected,receiving,verifyReceiving } from "./receiving.js";
import { inspection,inspections } from "./inspection.js";
import { language } from "./fields.js";

import { compareSources,selectProofs } from "./crosscheck.js";

import { productGroups } from "./categories.js";
import {
  loadRestrictions,evaluateRequest,evaluateCertificate,transition,
  type RestrictionBoard,type LoadedRestrictions,
} from "./restrictions.js";

const restrictionFlags=["restrictions","notices","limits","prior-restrictions","prior-notices","certificate","salvage"] as const;

const commands={
  products:["request","restrictions","notices","limits"],
  "compare-sources":["other"],
  dossier:["selection"],
  tour:["tour","restrictions","notices","limits"],
  density:["date","locale","hall","restrictions","notices","limits"],
  changes:["comparison"],
  sessions:["sessions","restrictions","notices","limits"],
  print:["layout","output","restrictions","notices","limits"],
  "print-check":["layout","manifest"],
  "print-selected":["layout","selection","output","restrictions","notices","limits"],
  receiving:["expected"],
  "close-receiving":["expected","output"],
  "verify-receiving":["expected","proof"],
  inspection:["appointments","restrictions","notices","limits"],
  inspect:["salvage"],
  compare:["widths"],
  "compare-notices":["widths","restrictions","notices","limits"],
  encode:["entries","output"],
  booth:["booth","date"],
  review:["request","restrictions","notices","limits"],
  seal:["request","output","restrictions","notices","limits"],
  verify:["certificate","restrictions","notices","limits"],
  lot:["booth","source","lot"],
  locate:["from","to"],
  history:["booth","from","to"],
  receipts:["source","status","after","limit"],
  versions:["source","first","last"],
  reconcile:["survey"],
  shelves:["survey"],
  restrictions:["request",...restrictionFlags],
  restrict:["request",...restrictionFlags],
  restriction:["request",...restrictionFlags],
  notices:["request",...restrictionFlags],
  notice:["request",...restrictionFlags],
  halt:["request",...restrictionFlags],
  limits:["request",...restrictionFlags],
  spot:["request",...restrictionFlags],
} as const;

/** 同一柜台限用办理入口的全部命令名（含语义别名）。 */
const counterCommands:readonly string[]=[
  "restrictions","restrict","restriction","notices","notice","halt","limits","spot",
];

type Command=keyof typeof commands;
const general=["file","scope","chunk"];

class Options {
  private readonly fields=new Map<string,string>();
  constructor(values:string[],allowed:readonly string[]){
    need(values.length%2===0,"option",0,"选项缺少参数");
    for(let at=0;at<values.length;at+=2){
      const flag=values[at];
      const parameter=values[at+1];
      const name=flag.slice(2);
      need(flag.startsWith("--")&&allowed.includes(name)&&parameter&&!parameter.startsWith("--")&&!this.fields.has(name),
        "option",0,"存在重复、未知或缺值选项");
      this.fields.set(name,parameter);
    }
  }

  optional(key:string){ return this.fields.get(key); }
  value(key:string,otherwise?:string){
    const result=this.fields.get(key)??otherwise;
    need(result!==undefined,"option",0,"缺少 --"+key);
    return result;
  }
  number(key:string,from:number,to:number,otherwise?:number){
    const value=this.value(key,otherwise?.toString());
    need(/^(?:0|[1-9][0-9]{0,15})$/.test(value),key,0,"选项需要有效整数");
    return count(Number(value),key,from,to);
  }
  boolean(key:string){
    const value=this.value(key,"no");
    need(value==="yes"||value==="no",key,0,"选项需要 yes 或 no");
    return value==="yes";
  }
  id(key:string){ return id(this.value(key),key); }
}

const pretty=(result:unknown)=>JSON.stringify(result,null,2)+"\n";

function receiptStatus(value:string|undefined){
  if(value===undefined) return undefined;
  need(value==="accepted"||value==="abandoned"||value==="duplicate","status",0,"回执状态不合法");
  return value as Receipt["status"];
}

function restrictionPath(opts:Options):string|undefined{
  return opts.optional("restrictions")??opts.optional("notices")??opts.optional("limits");
}

async function optionalBoard(opts:Options):Promise<RestrictionBoard|undefined>{
  const path=restrictionPath(opts);
  if(path===undefined) return undefined;
  const loaded=await loadRestrictions(path,opts.number("chunk",1,1024*1024,8192),false);
  need(!loaded.failure,"restriction_incomplete",loaded.failure?.at??0,
    "限用通知未完整收齐："+(loaded.failure?.message??""));
  return loaded.board;
}

async function compareNoticeWidths(opts:Options){
  const path=restrictionPath(opts);
  need(path,"restrictions",0,"缺少 --restrictions 限用通知文件");
  const widths=opts.value("widths","1,83,4096").split(",").map(value=>{
    need(/^[1-9][0-9]{0,6}$/.test(value),"width",0,"读取宽度无效");
    return count(Number(value),"width",1,1024*1024);
  });
  need(widths.length>=2&&widths.length<=6&&new Set(widths).size===widths.length,"widths",0,"指定两至六个不同读取宽度");
  const results=[];
  for(const width of widths){
    const result=await loadRestrictions(path,width,true);
    results.push({width,fileDigest:result.digest,boardDigest:result.board.digest(),
      events:result.events,active:result.board.ids(),withdrawn:result.board.withdrawnIds(),
      failure:result.failure});
  }
  const first=results[0];
  return {same:results.every(row=>row.boardDigest===first.boardDigest&&row.fileDigest===first.fileDigest&&
    JSON.stringify(row.active)===JSON.stringify(first.active)&&JSON.stringify(row.withdrawn)===JSON.stringify(first.withdrawn)),
    results};
}

async function restrictionsCounter(scope:Scope,report:Awaited<ReturnType<typeof intake>>,opts:Options){
  const path=restrictionPath(opts);
  need(path,"restrictions",0,"缺少 --restrictions 限用通知文件");
  // 柜台查询允许坏尾降级：完整收到的通知继续有效，未收齐的整份通知不生效，
  // 并在 collection.failure 中保留位置与原因；此时判定回落到此前核准范围。
  const salvageFlag=opts.optional("salvage");
  const salvage=salvageFlag===undefined?true:salvageFlag==="yes";
  need(!salvageFlag||salvageFlag==="yes"||salvageFlag==="no","salvage",0,"选项需要 yes 或 no");
  const loaded:LoadedRestrictions=await loadRestrictions(path,
    opts.number("chunk",1,1024*1024,8192),salvage);
  const board=loaded.board;
  const priorPath=opts.optional("prior-restrictions")??opts.optional("prior-notices");
  const prior=priorPath?await loadRestrictions(priorPath,
    opts.number("chunk",1,1024*1024,8192),true):undefined;
  const priorBoard=prior?.board;
  const certPath=opts.optional("certificate");
  const requestPath=opts.optional("request");
  if(certPath){
    const certificate=await configuration(certPath,8*1024*1024);
    // 先按证书自带的签发时证据原样复算（早场/晚场旧凭据不受后续通知变化影响），
    // 再用当前有效通知板给出柜台去留判定。
    const verified=verifyCards(report,certificate);
    const verdict=evaluateCertificate(scope,certificate,board);
    const base=priorBoard?evaluateCertificate(scope,certificate,priorBoard):undefined;
    const delta=base?transition(base.verdicts,verdict.verdicts):undefined;
    return {mode:"certificate",verified,collection:collectionOf(loaded),
      restrictions:board.report(),
      ...(priorBoard?{prior:{digest:priorBoard.digest(),collection:collectionOf(prior!)}}:{}),
      find:verdict.find,seal:verdict.seal,sessions:verdict.sessions,
      stop:verdict.stop,continuing:verdict.continuing,
      ...(delta?{changes:delta.changes,reissue:delta.reissue,stillStopped:delta.stillStopped}:{})};
  }
  if(requestPath){
    const find=request(await configuration(requestPath));
    const query=evaluateRequest(report.ledger,find,board);
    const base=priorBoard?evaluateRequest(report.ledger,find,priorBoard):undefined;
    const delta=base?transition(base.verdicts,query.verdicts):undefined;
    const {review:checked,...rest}=query;
    return {mode:"request",collection:collectionOf(loaded),...rest,review:checked,
      ...(priorBoard?{prior:{digest:priorBoard.digest(),collection:collectionOf(prior!)}}:{}),
      ...(delta?{changes:delta.changes,reissue:delta.reissue,stillStopped:delta.stillStopped}:{})};
  }
  return {mode:"board",collection:collectionOf(loaded),restrictions:board.report()};
}

function collectionOf(loaded:LoadedRestrictions){
  return {source:loaded.source,length:loaded.length,read:loaded.read,digest:loaded.digest,
    events:loaded.events,complete:loaded.failure===null,failure:loaded.failure};
}

async function execute(command:Command,opts:Options){
  if(command==="shelves") return surveyChecks(survey(await configuration(opts.value("survey"),5*1024*1024)));
  if(command==="compare-notices") return compareNoticeWidths(opts);
  const scope=new Scope(await configuration(opts.value("scope")));
  if(command==="booth") return scope.report(opts.id("booth"),day(opts.value("date")));
  if(command==="encode"){
    const output=write(await configuration(opts.value("entries"),12*1024*1024),scope);
    await save(opts.value("output"),output.bytes);
    return {bytes:output.bytes.length,receipts:output.receipts};
  }
  const file=opts.value("file");
  if(command==="compare"){
    const widths=opts.value("widths","1,83,4096").split(",").map(value=>{
      need(/^[1-9][0-9]{0,6}$/.test(value),"width",0,"读取宽度无效");
      return count(Number(value),"width",1,1024*1024);
    });
    need(widths.length>=2&&widths.length<=6&&new Set(widths).size===widths.length,"widths",0,"指定两至六个不同读取宽度");
    const results:{width:number;fingerprint:string;failure:Awaited<ReturnType<typeof intake>>["failure"]}[]=[];
    for(const width of widths){
      const result=await intake(file,scope,width,true);
      results.push({width,fingerprint:reportDigest(result),failure:result.failure});
    }
    return {same:results.every(row=>row.fingerprint===results[0].fingerprint),results};
  }
  const report=await intake(file,scope,opts.number("chunk",1,1024*1024,8192),
    command==="inspect"&&opts.boolean("salvage"));
  const ledger=report.ledger;
  const counterCommand=counterCommands.includes(command);
  const board=counterCommand?undefined:await optionalBoard(opts);
  switch(command){
    case "restrictions":
    case "restrict":
    case "restriction":
    case "notices":
    case "notice":
    case "halt":
    case "limits":
    case "spot":
      return restrictionsCounter(scope,report,opts);
    case "tour": return plan(ledger,tour(await configuration(opts.value("tour"))),board);
    case "density": return density(ledger,{date:day(opts.value("date")),locale:language(opts.value("locale")),hall:opts.optional("hall")},board);
    case "changes":{
      const {before,after}=comparison(await configuration(opts.value("comparison")));
      return difference(ledger,before,after);
    }
    case "sessions": return sessionCoverage(ledger,await configuration(opts.value("sessions")),board);
    case "inspection": return inspection(ledger,inspections(await configuration(opts.value("appointments"))),board);
    case "print":
    case "print-selected":{
      const input=await configuration(opts.value("layout"));
      const output=command==="print"?printable(report,input,board):filterPrint(report,input,await configuration(opts.value("selection")),board);
      if(opts.optional("output")) await save(opts.value("output"),output.html);
      const {html,...receipt}=output;
      return receipt;
    }
    case "print-check": return comparePrint(report,await configuration(opts.value("layout")),await configuration(opts.value("manifest")));
    case "receiving":
    case "close-receiving":
    case "verify-receiving":{
      const registry=expected(await configuration(opts.value("expected")));
      if(command==="receiving") return receiving(ledger,registry);
      if(command==="verify-receiving") return verifyReceiving(report,registry,await configuration(opts.value("proof"),8*1024*1024));
      const proof=closeReceiving(report,registry);
      if(opts.optional("output")) await save(opts.value("output"),pretty(proof));
      return proof;
    }
    case "compare-sources": return compareSources(report,await intake(opts.value("other"),scope,
      opts.number("chunk",1,1024*1024,8192),false));
    case "dossier":{
      const query=selectProofs(report,await configuration(opts.value("selection")));
      const {proofs,...summary}=query;
      const documents=await original(file,report,proofs);
      return {...summary,documents};
    }
    case "products": return productGroups(ledger,request(await configuration(opts.value("request"))),board);
    case "inspect": return issueSummary(report);
    case "review": return review(ledger,request(await configuration(opts.value("request"))),board);
    case "seal":{
      const cards=sealCards(report,request(await configuration(opts.value("request"))),board);
      if(opts.optional("output")) await save(opts.value("output"),pretty(cards));
      return cards;
    }
    case "verify": return verifyCards(report,await configuration(opts.value("certificate"),8*1024*1024),board);
    case "locate": return locate(report,{from:opts.number("from",0,report.length),to:opts.number("to",0,report.length)});
    case "lot":{
      const item=ledger.get(opts.id("source"),opts.id("booth"),opts.id("lot"));
      need(item,"lot",0,"未查到该机构的样品");
      const evidence=item.withdrawal?[item.proof,item.withdrawal.proof]:[item.proof];
      return {item,documents:await original(file,report,evidence)};
    }
    case "history": return audit(ledger,opts.id("booth"),day(opts.value("from")),day(opts.value("to")));
    case "receipts": return page(ledger,opts.number("after",0,4000,0),opts.number("limit",1,200,20),
      {source:opts.optional("source"),status:receiptStatus(opts.optional("status"))});
    case "versions": return versionGaps(ledger.records(),opts.id("source"),
      opts.number("first",1,1_000_000),opts.number("last",1,1_000_000));
    case "reconcile": return reconcile(ledger,survey(await configuration(opts.value("survey"),5*1024*1024)));
  }
}

try {
  const [command,...args]=process.argv.slice(2);
  if(command===undefined||command==="--help"&&!args.length){
    process.stdout.write(pretty({usage:"npm start -- COMMAND --scope FILE --file SOURCE",commands:Object.keys(commands)}));
  }else{
    need(Object.hasOwn(commands,command),"command",0,"未知操作");
    const action=command as Command;
    process.stdout.write(pretty(await execute(action,new Options(args,[...general,...commands[action]]))));
  }
}catch(error){
  const result=error instanceof IntakeError?{code:error.code,at:error.at,message:error.message}:
    {code:"operation",message:error instanceof Error?error.message:String(error)};
  process.stderr.write(pretty(result));
  process.exitCode=2;
}
