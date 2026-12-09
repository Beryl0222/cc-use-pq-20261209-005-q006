import type { Ledger } from "./ledger.js";
import { review,type Request } from "./cards.js";
import { order } from "./fields.js";
import type { RestrictionBoard } from "./restrictions.js";

export function productGroups(ledger:Ledger,selection:Request,board?:RestrictionBoard){
  const applicable=review(ledger,selection,board);
  type Item=typeof applicable.passing[number];
  const collections=new Map<string,{product:string;represented:Map<string,Set<string>>;cases:Item[];notAvailable:number}>();
  function group(product:string){
    const row=collections.get(product);
    if(row) return row;
    const next={product,represented:new Map<string,Set<string>>(),cases:[] as Item[],notAvailable:0};
    collections.set(product,next);
    return next;
  }
  for(const item of applicable.passing){
    const row=group(item.product);
    row.cases.push(item);
    const halls=row.represented.get(item.origin)??new Set<string>();
    halls.add(ledger.scope.booth(item.booth).hall);
    row.represented.set(item.origin,halls);
  }
  for(const item of applicable.hold) group(item.product).notAvailable++;
  const results=[...collections.values()].sort((a,b)=>order(a.product,b.product)).map(row=>({
    product:row.product,origins:[...row.represented].sort(([a],[b])=>order(a,b)).map(([origin,halls])=>({
      origin,halls:[...halls].sort(order),
    })),count:row.cases.length,grams:row.cases.reduce((sum,item)=>sum+item.grams,0),held:row.notAvailable,
  }));
  return {selection,products:results};
}
