import { createHash } from "node:crypto";
import { checksum,count,day,distinct,id,language,list,object,order } from "./fields.js";
import type { Ledger,Accepted } from "./ledger.js";
import type { Intake } from "./input.js";
import { need } from "./wire.js";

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

function candidate(ledger:Ledger,row:Accepted,find:Request){
  const sample=row.value;
  const {booth,lot,product,origin,grams}=sample;
  const item={booth,lot,product,origin,grams,source:row.source,batch:row.batch,proof:row.proof};
  if(row.when>find.date) return {...item,status:"not_yet",title:null};
  if(row.withdrawal&&row.withdrawal.when<=find.date) return {...item,status:"withdrawn",title:null};
  if(!ledger.scope.issued(row.source,booth,origin,find.date)) return {...item,status:"expired",title:null};
  const title=sample.labels.find(item=>item.locale===find.locale)?.name;
  if(!title) return {...item,status:"language_missing",title:null};
  return {...item,status:"approved",title};
}

export function review(ledger:Ledger,find:Request){
  const booths=new Set(find.booths);
  const reports=find.booths.map(booth=>ledger.scope.report(booth,find.date));
  const rows=ledger.items().filter(item=>booths.has(item.value.booth)).map(row=>candidate(ledger,row,find));
  rows.sort((a,b)=>order(a.booth,b.booth)||order(a.source,b.source)||order(a.lot,b.lot));
  const passing=rows.filter(row=>row.status==="approved");
  const group=passing.reduce((index,row)=>index.set(row.booth,(index.get(row.booth)??0)+row.grams),new Map<string,number>());
  return {find,booths:reports.map(row=>({id:row.id,title:row.title,hall:row.hall,
    displayed:group.get(row.id)??0,maximum:row.maximum})),
    passing,hold:rows.filter(row=>row.status!=="approved")};
}

export function sealCards(report:Intake,find:Request){
  need(!report.failure,"unsealed",0,"只有完整声明才能生成展签");
  const check=review(report.ledger,find);
  const cards=check.passing.map(row=>({source:row.source,booth:row.booth,lot:row.lot,title:row.title,
    origin:row.origin,grams:row.grams,proof:row.proof}));
  const proof={schema:1,find,input:{digest:report.digest,len:report.length},scope:report.ledger.scope.digest,
    cards,held:check.hold.length};
  const seal=createHash("sha256").update(JSON.stringify(proof)).digest("hex");
  return {...proof,seal};
}

export function verifyCards(report:Intake,value:unknown){
  const data=object(value,["schema","find","input","scope","cards","held","seal"]);
  const from=object(data.input,["digest","len"]);
  need(data.schema===1,"card_version",0,"展签回执格式不符");
  need(count(from.len,"length",0,48*1024*1024)===report.length&&checksum(from.digest)===report.digest,
    "card_input",0,"展签来自另一份原件");
  need(checksum(data.scope)===report.ledger.scope.digest,"card_scope",0,"许可登记已变化");
  const generated=sealCards(report,request(data.find));
  need(JSON.stringify(generated)===JSON.stringify(data),"card_proof",0,"历史展签内容与复算不一致");
  return {valid:true,seal:generated.seal,items:generated.cards.length,held:generated.held};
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
