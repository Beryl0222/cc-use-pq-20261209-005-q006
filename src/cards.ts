import { createHash } from "node:crypto";
import { checksum,count,day,distinct,id,language,list,object,order } from "./fields.js";
import type { Ledger,Accepted } from "./ledger.js";
import type { Intake } from "./input.js";
import { need } from "./wire.js";
import { RestrictionBoard, type RestrictionBinding } from "./restrictions.js";

export interface Request {
  name:string;
  date:string;
  locale:string;
  booths:string[];
}

export function request(raw:unknown):Request{
  const row=object(raw,["name","date","locale","booths"]);
  const booths=distinct(list(row.booths,150,"booths").map(x=>id(x,"booth")),x=>x,"booths");
  need(booths.length,"booths",0,"需要选定至少一处展位");
  return {name:id(row.name,"name"),date:day(row.date),locale:language(row.locale),booths:booths.sort(order)};
}

interface CandidateInput {
  booth:string;
  lot:string;
  product:string;
  origin:string;
  grams:number;
  source:string;
  batch:string;
  proof:Accepted["proof"];
}

export type CandidateStatus="not_yet"|"withdrawn"|"expired"|"language_missing"|"restricted"|"approved";

export interface CandidateRow extends CandidateInput {
  status:CandidateStatus;
  title:string|null;
  blockedBy?:string[];
}

function candidate(ledger:Ledger,row:Accepted,find:Request,board?:RestrictionBoard):CandidateRow{
  const sample=row.value;
  const {booth,lot,product,origin,grams}=sample;
  const item:CandidateInput={booth,lot,product,origin,grams,source:row.source,batch:row.batch,proof:row.proof};
  if(row.when>find.date) return {...item,status:"not_yet",title:null};
  if(row.withdrawal&&row.withdrawal.when<=find.date) return {...item,status:"withdrawn",title:null};
  if(!ledger.scope.issued(row.source,booth,origin,find.date)) return {...item,status:"expired",title:null};
  if(board){
    const boothInfo=ledger.scope.booth(booth);
    const hits=board.matches({hall:boothInfo.hall,booth,date:find.date,lot});
    if(hits.length) return {...item,status:"restricted",title:null,blockedBy:hits.map(notice=>notice.id)};
  }
  const title=sample.labels.find(item=>item.locale===find.locale)?.name;
  if(!title) return {...item,status:"language_missing",title:null};
  return {...item,status:"approved",title};
}

export type Candidate=CandidateRow;

export function review(ledger:Ledger,find:Request,board?:RestrictionBoard){
  const booths=new Set(find.booths);
  const reports=find.booths.map(booth=>ledger.scope.report(booth,find.date));
  const rows=ledger.items().filter(item=>booths.has(item.value.booth)).map(row=>candidate(ledger,row,find,board));
  rows.sort((a,b)=>order(a.booth,b.booth)||order(a.source,b.source)||order(a.lot,b.lot));
  const passing=rows.filter(row=>row.status==="approved");
  const group=passing.reduce((index,row)=>index.set(row.booth,(index.get(row.booth)??0)+row.grams),new Map<string,number>());
  return {find,booths:reports.map(row=>({id:row.id,title:row.title,hall:row.hall,
    displayed:group.get(row.id)??0,maximum:row.maximum})),
    passing,hold:rows.filter(row=>row.status!=="approved"),
    ...(board?{restrictions:board.report()}:{})};
}

export interface SealedCard {
  source:string;
  booth:string;
  lot:string;
  title:string;
  origin:string;
  grams:number;
  proof:Accepted["proof"];
}

interface SealProof {
  schema:1;
  find:Request;
  input:{digest:string;len:number};
  scope:string;
  cards:SealedCard[];
  held:number;
  restrictions?:RestrictionBinding|null;
}

function cardOf(row:CandidateRow):SealedCard {
  return {source:row.source,booth:row.booth,lot:row.lot,title:row.title??"",
    origin:row.origin,grams:row.grams,proof:row.proof};
}

function buildProof(report:Intake,find:Request,board?:RestrictionBoard):SealProof {
  need(!report.failure,"unsealed",0,"只有完整声明才能生成展签");
  const check=review(report.ledger,find,board);
  const cards=check.passing.map(cardOf);
  return {schema:1,find,input:{digest:report.digest,len:report.length},
    scope:report.ledger.scope.digest,cards,held:check.hold.length,
    restrictions:board?board.binding():null};
}

export function sealCards(report:Intake,find:Request,board?:RestrictionBoard){
  const proof=buildProof(report,find,board);
  const seal=createHash("sha256").update(JSON.stringify(proof)).digest("hex");
  return {...proof,seal};
}

/** 复算历史展签。证书自带签发时的限用快照；无该字段的旧版证书按原流程复算。 */
export function verifyCards(report:Intake,value:unknown,currentBoard?:RestrictionBoard){
  need(value!==null&&typeof value==="object"&&!Array.isArray(value),"card",0,"展签回执格式不符");
  const data=value as {[name:string]:unknown};
  for(const field of ["schema","find","input","scope","cards","held","seal"]){
    need(Object.hasOwn(data,field),"card",0,"展签回执缺少字段");
  }
  const from=object(data.input,["digest","len"]);
  need(data.schema===1,"card_version",0,"展签回执格式不符");
  const length=count(from.len,"length",0,48*1024*1024);
  const digest=checksum(from.digest);
  need(length===report.length&&digest===report.digest,
    "card_input",0,"展签来自另一份原件");
  need(checksum(data.scope)===report.ledger.scope.digest,"card_scope",0,"许可登记已变化");
  const find=request(data.find);
  const hasRestrictions=Object.hasOwn(data,"restrictions");
  if(!hasRestrictions){
    // 初版展签回执：不含限用字段，按无限用叠加的原始证据复算。
    const check=review(report.ledger,find);
    const base:SealProof={schema:1,find,input:{digest,len:length},
      scope:data.scope as string,cards:check.passing.map(cardOf),held:check.hold.length};
    const seal=createHash("sha256").update(JSON.stringify(base)).digest("hex");
    const generated={...base,seal};
    need(JSON.stringify(generated)===JSON.stringify(data),"card_proof",0,"历史展签内容与复算不一致");
    return {valid:true,seal:generated.seal,items:generated.cards.length,held:generated.held};
  }
  const issuanceBoard=data.restrictions===null?undefined:RestrictionBoard.fromBinding(data.restrictions);
  if(currentBoard&&issuanceBoard) need(currentBoard.digest()===issuanceBoard.digest(),
    "card_restriction",0,"当前限用通知与签发时绑定的通知不一致");
  const generated=sealCards(report,find,issuanceBoard);
  need(JSON.stringify(generated)===JSON.stringify(data),"card_proof",0,"历史展签内容与复算不一致");
  return {valid:true,seal:generated.seal,items:generated.cards.length,held:generated.held,
    ...(issuanceBoard?{restrictions:issuanceBoard.digest()}:{})};
}

export function issueSummary(report:Intake) {
  const history=report.ledger.records();
  const recent=new Map<string,number>();
  let accepted=0;
  let abandoned=0;
  let duplicate=0;
  for(const row of history){
    if(row.status==="duplicate") duplicate++;
    else{
      recent.set(row.source,row.version);
      if(row.status==="accepted") accepted++;
      else abandoned++;
    }
  }
  return {accepted,abandoned,duplicate,recent:[...recent].sort(([a],[b])=>order(a,b)),
    failure:report.failure,digest:report.digest,read:report.read,length:report.length};
}
