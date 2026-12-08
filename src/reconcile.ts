import { count,day,distinct,id,list,object,order } from "./fields.js";
import type { Ledger,Accepted } from "./ledger.js";
import { need } from "./wire.js";

function measured(raw:unknown){
  const row=object(raw,["source","booth","lot","grams","shelf"]);
  return {source:id(row.source,"source"),booth:id(row.booth,"booth"),
    lot:id(row.lot,"lot"),grams:count(row.grams,"grams",0,1_000_000),shelf:id(row.shelf,"shelf")};
}

export function survey(raw:unknown){
  const row=object(raw,["booth","date","measured"]);
  const booth=id(row.booth,"booth");
  const entries=distinct(list(row.measured,32000,"measured").map(measured),
    item=>[item.source,item.booth,item.lot,item.shelf].join("/"),"measured");
  return {booth,date:day(row.date),entries};
}

type Reading=ReturnType<typeof measured>;
type Variant="missing"|"unknown"|"wrong_booth"|"withdrawn"|"not_declared"|"expired"|"short"|"over"|"match";

function verdict(known:Accepted|undefined,station:string,date:string,seen:Reading[],ledger:Ledger):Variant{
  if(seen.some(row=>row.booth!==station)) return "wrong_booth";
  if(!known) return "unknown";
  if(known.when>date) return "not_declared";
  if(known.withdrawal&&known.withdrawal.when<=date) return "withdrawn";
  if(!ledger.scope.issued(known.source,station,known.value.origin,date)) return "expired";
  if(!seen.length) return "missing";
  const mass=seen.reduce((total,row)=>total+row.grams,0);
  if(mass===known.value.grams) return "match";
  return mass<known.value.grams?"short":"over";
}

export function reconcile(ledger:Ledger,study:ReturnType<typeof survey>){
  ledger.scope.booth(study.booth);
  const values=new Map<string,Reading[]>();
  const registered=ledger.items().filter(row=>row.value.booth===study.booth);
  const known=new Map(registered.map(row=>[row.source+"/"+row.value.lot,row]));
  for(const item of study.entries){
    const key=item.source+"/"+item.lot;
    const group=values.get(key)??[];
    group.push(item);
    values.set(key,group);
  }
  for(const key of known.keys()) if(!values.has(key)) values.set(key,[]);
  const findings=[...values.keys()].sort(order).map(key=>{
    const items=values.get(key)!;
    const entry=known.get(key);
    const status=verdict(entry,study.booth,study.date,items,ledger);
    return {key,status,declared:entry?.value.grams??null,physical:items.reduce((total,row)=>total+row.grams,0),
      shelves:items.map(row=>row.shelf).sort(order),evidence:entry?.proof??null};
  });
  const counts:Partial<Record<Variant,number>>={};
  for(const row of findings) counts[row.status]=(counts[row.status]??0)+1;
  return {booth:study.booth,date:study.date,counts,findings};
}

export function surveyChecks(input:ReturnType<typeof survey>){
  const shelves=new Map<string,{shelf:string;recorded:number;grams:number;mismatched:number}>();
  for(const row of input.entries){
    const total=shelves.get(row.shelf)??{shelf:row.shelf,recorded:0,grams:0,mismatched:0};
    total.recorded++;
    total.grams+=row.grams;
    if(row.booth!==input.booth) total.mismatched++;
    shelves.set(row.shelf,total);
  }
  return {booth:input.booth,shelves:[...shelves.values()].sort((a,b)=>order(a.shelf,b.shelf))};
}
