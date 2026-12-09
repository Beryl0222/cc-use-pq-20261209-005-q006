import { count,day,language,id,list,object,distinct,order } from "./fields.js";
import { need } from "./wire.js";
import { review } from "./cards.js";
import type { Ledger } from "./ledger.js";
import type { RestrictionBoard } from "./restrictions.js";

function appointment(value:unknown){
  const row=object(value,["id","booth","date","locales","minimum"]);
  const locales=distinct(list(row.locales,16,"locales").map(value=>language(value)),x=>x,"locales");
  need(locales.length,"locales",0,"现场复查须登记语言");
  return {id:id(row.id,"appointment"),booth:id(row.booth,"booth"),date:day(row.date),locales,
    minimum:count(row.minimum,"minimum",1,300)};
}

export function inspections(value:unknown){
  const row=object(value,["id","appointments"]);
  const appointments=distinct(list(row.appointments,100,"appointments").map(appointment),item=>item.id,"appointments");
  need(appointments.length,"appointments",0,"需要至少一个复查时段");
  return {id:id(row.id,"id"),appointments};
}

export function inspection(ledger:Ledger,input:ReturnType<typeof inspections>,board?:RestrictionBoard) {
  const plans=[];
  const observed={ready:0,hold:0};
  for(const row of input.appointments){
    const {id,date,booth,minimum}=row;
    const locales=row.locales.map(locale=>{
      const portion=review(ledger,{name:id,date,booths:[booth],locale},board);
      return {locale,passing:portion.passing.length,held:portion.hold.length,
        short:Math.max(0,minimum-portion.passing.length),proof:portion.passing.slice(0,minimum).map(row=>row.proof)};
    });
    const evidence=new Set(locales.flatMap(row=>row.proof.map(item=>item.hash)));
    const ready=locales.every(row=>row.short===0);
    if(ready) observed.ready++;
    else observed.hold++;
    plans.push({id,date,booth,minimum,ready,locales,evidence:[...evidence].sort(order)});
  }
  return {id:input.id,observed,plans};
}
