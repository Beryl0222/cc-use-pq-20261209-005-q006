import { request,review,type Request } from "./cards.js";
import type { Ledger } from "./ledger.js";
import { need } from "./wire.js";
import { count,day,distinct,language,list,object,order,id } from "./fields.js";
import type { RestrictionBoard } from "./restrictions.js";

type Verdict=ReturnType<typeof review>;
type Item=Verdict["passing"][number]|Verdict["hold"][number];

const key=(row:Item)=>[row.booth,row.source,row.lot].join("/");
function index(report:Verdict){
  return new Map([...report.passing,...report.hold].map(item=>[key(item),item]));
}

export function difference(ledger:Ledger,earlier:Request,later:Request){
  need(earlier.booths.join("/")===later.booths.join("/"),"difference",0,"对照须为相同展位范围");
  const base=index(review(ledger,earlier));
  const next=index(review(ledger,later));
  const changed=[];
  for(const id of [...new Set([...base.keys(),...next.keys()])].sort(order)){
    const before=base.get(id)??null;
    const after=next.get(id)??null;
    if(before?.status===after?.status && before?.title===after?.title) continue;
    changed.push({id,before,after});
  }
  return {from:earlier.date,to:later.date,locales:[earlier.locale,later.locale],changed};
}

function period(raw:unknown){
  const row=object(raw,["booth","locale","days","grams","origins"]);
  const days=distinct(list(row.days,92,"days").map(value=>day(value)),value=>value,"days");
  return {booth:id(row.booth,"booth"),locale:language(row.locale),days:days.sort(order),
    grams:count(row.grams,"grams",0,20_000_000),
    origins:distinct(list(row.origins,200,"origins").map(value=>id(value,"origin")),value=>value,"origins")};
}

export function sessionCoverage(ledger:Ledger,raw:unknown,board?:RestrictionBoard){
  const input=period(raw);
  need(input.days.length>0,"days",0,"选择一个或多个展示日期");
  const selected=new Set(input.origins);
  const records=[];
  for(const date of input.days){
    const find={date,locale:input.locale,booths:[input.booth],name:"availability"};
    const results=review(ledger,find,board);
    const eligible=results.passing.filter(row=>!selected.size||selected.has(row.origin));
    const restricted=results.hold.filter(row=>row.status==="restricted");
    const grams=eligible.reduce((sum,row)=>sum+row.grams,0);
    const names=new Set(eligible.map(row=>row.origin));
    records.push({date,available:grams,reserve:Math.max(0,input.grams-grams),lots:eligible.map(key),
      restricted:restricted.map(row=>({id:key(row),blockedBy:row.blockedBy??[]})),
      missing:input.origins.filter(name=>!names.has(name))});
  }
  return {booth:input.booth,locale:input.locale,requested:input.grams,
    ...(board?{restrictions:board.report()}:{}),records};
}

export function comparison(raw:unknown){
  const row=object(raw,["before","after"]);
  return {before:request(row.before),after:request(row.after)};
}
