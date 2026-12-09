import { count,day,distinct,id,language,list,object,order } from "./fields.js";
import { need } from "./wire.js";
import type { Ledger } from "./ledger.js";
import { review } from "./cards.js";
import type { RestrictionBoard } from "./restrictions.js";

function tourStop(raw:unknown){
  const row=object(raw,["id","booth","date","locale","maxWeight","origins","limit"]);
  return {id:id(row.id,"stop"),booth:id(row.booth,"booth"),date:day(row.date),locale:language(row.locale),
    maxWeight:count(row.maxWeight,"maxWeight",1,20_000_000),limit:count(row.limit,"limit",1,300),
    origins:distinct(list(row.origins,100,"origins").map(x=>id(x,"origin")),x=>x,"origins")};
}

export function tour(raw:unknown){
  const row=object(raw,["id","stops"]);
  const stops=distinct(list(row.stops,100,"stops").map(tourStop),row=>row.id,"stops");
  need(stops.length,"stops",0,"走访计划需要至少一处展位");
  return {id:id(row.id,"tour"),stops};
}

export function plan(ledger:Ledger,input:ReturnType<typeof tour>,board?:RestrictionBoard){
  const stations=[];
  for(const stop of input.stops){
    const {id,date,locale,booth,origins,maxWeight,limit}=stop;
    const check=review(ledger,{name:id,date,locale,booths:[booth]},board);
    const wanted=new Set(origins);
    const selected=[];
    const held=[];
    let grams=0;
    for(const card of check.passing){
      if(wanted.size&&!wanted.has(card.origin)) continue;
      if(selected.length===limit||grams+card.grams>maxWeight){
        held.push({...card,stopReason:selected.length===limit?"count":"weight"});
        continue;
      }
      grams+=card.grams;
      selected.push(card);
    }
    stations.push({id,booth,date,locale,grams,selected,held,review:check.hold.filter(item=>!wanted.size||wanted.has(item.origin))});
  }
  return {tour:input.id,stations};
}

export function density(ledger:Ledger,window:{date:string;locale:string;hall?:string},board?:RestrictionBoard){
  const halls=new Map<string,{hall:string;booths:number;eligible:number;grams:number;held:number;origins:Set<string>}>();
  const booths=ledger.scope.list().filter(item=>window.hall===undefined||item.hall===window.hall);
  for(const info of booths){
    const check=review(ledger,{name:"density",date:window.date,locale:window.locale,booths:[info.id]},board);
    const current=halls.get(info.hall)??{hall:info.hall,booths:0,eligible:0,grams:0,held:0,origins:new Set<string>()};
    current.booths++;
    current.eligible+=check.passing.length;
    current.held+=check.hold.length;
    for(const row of check.passing){
      current.grams+=row.grams;
      current.origins.add(row.origin);
    }
    halls.set(info.hall,current);
  }
  return {window,halls:[...halls.values()].sort((a,b)=>order(a.hall,b.hall)).map(row=>({...row,origins:[...row.origins].sort(order)}))};
}
