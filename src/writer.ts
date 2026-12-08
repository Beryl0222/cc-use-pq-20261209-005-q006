import { Assembly } from "./declaration.js";
import { Ledger } from "./ledger.js";
import { need,Reader } from "./wire.js";
import type { Scope } from "./scope.js";

export function write(rows:unknown,scope:Scope){
  need(Array.isArray(rows)&&rows.length>0&&rows.length<=18000,"writer",0,"请选择有限数量的声明");
  const ledger=new Ledger(scope);
  const assembly=new Assembly(packet=>ledger.accept(packet));
  const reader=new Reader();
  const blocks:Buffer[]=[];
  let total=0;
  for(const item of rows){
    const data=Buffer.from("\x1e"+JSON.stringify(item)+"\n");
    total+=data.length;
    need(total<=16*1024*1024,"writer",total,"生成材料超过容量");
    reader.push(data,item=>assembly.push(item));
    blocks.push(data);
  }
  reader.finish();
  assembly.finish(reader.at);
  return {bytes:Buffer.concat(blocks,total),receipts:ledger.records().length};
}
