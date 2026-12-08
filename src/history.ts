import { createHash } from "node:crypto";
import type { Ledger,Receipt } from "./ledger.js";
import type { Intake } from "./input.js";
import { count,order } from "./fields.js";
import { need } from "./wire.js";

function dateFilter(left:string,right:string,actual:string){
  return actual>=left&&actual<right;
}

export function audit(ledger:Ledger,booth:string,from:string,to:string){
  const info=ledger.scope.booth(booth);
  need(from<to,"period",0,"请选择有先后顺序的日期区间");
  const operations=[];
  let opening=0;
  for(const row of ledger.items()){
    const sample=row.value;
    if(sample.booth!==booth) continue;
    const key={lot:sample.lot,source:row.source,origin:sample.origin};
    if(row.when<from && (!row.withdrawal || row.withdrawal.when>=from)) opening+=sample.grams;
    if(dateFilter(from,to,row.when)) operations.push({...key,change:sample.grams,date:row.when,proof:row.proof});
    if(row.withdrawal&&dateFilter(from,to,row.withdrawal.when)) operations.push({
      ...key,change:-sample.grams,date:row.withdrawal.when,proof:row.withdrawal.proof,
    });
  }
  operations.sort((a,b)=>order(a.date,b.date)||a.proof.range.from-b.proof.range.from);
  let total=opening;
  const positions=operations.map(row=>({...row,after:total+=row.change}));
  return {booth,from,to,limit:info.maximum,opening,closure:total,positions};
}

export function page(ledger:Ledger,after:number,limit:number,filter:{source?:string;status?:Receipt["status"]}){
  const rows=ledger.records();
  let index=count(after,"after",0,rows.length);
  const maximum=count(limit,"limit",1,200);
  const output=[];
  while(index<rows.length&&output.length<maximum){
    const row=rows[index++];
    if(filter.source!==undefined&&filter.source!==row.source) continue;
    if(filter.status!==undefined&&filter.status!==row.status) continue;
    output.push({position:index,...row});
  }
  return {next:index<rows.length?index:null,items:output};
}

export function reportDigest(report:Intake){
  return createHash("sha256").update(JSON.stringify({
    length:report.length,digest:report.digest,read:report.read,failure:report.failure,
    receipts:report.ledger.records(),items:report.ledger.items(),
  })).digest("hex");
}

export function versionGaps(items:Receipt[],source:string,first:number,last:number){
  need(first>0&&last>=first,"history_window",0,"版次需为有效的递增区间");
  const input=items.filter(row=>row.source===source&&row.version>=first&&row.version<=last&&row.status!=="duplicate");
  const gaps=[];
  let next=first;
  for(const row of input){
    if(next<row.version) gaps.push({from:next,to:row.version-1});
    next=row.version+1;
  }
  if(next<=last) gaps.push({from:next,to:last});
  return {source,first,last,gaps,received:input.map(row=>({id:row.batch,version:row.version,range:row.range,status:row.status}))};
}
