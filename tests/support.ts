import { readFile,mkdtemp,writeFile,rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Reader,type Record } from "../src/wire.js";
import { Assembly } from "../src/declaration.js";
import { Scope } from "../src/scope.js";
import { Ledger } from "../src/ledger.js";

export async function sample(){
  const raw=await read("scope");
  return {raw,scope:new Scope(raw),entries:await read("entries"),find:await read("request")};
}
export const read=async(name:string)=>JSON.parse(await readFile("samples/"+name+".json","utf8"));
export const wire=(rows:unknown[],pretty=false)=>Buffer.from(rows.map(row=>"\x1e"+JSON.stringify(row,null,pretty?2:undefined)+"\n").join(""));
export const frame=(text:string)=>Buffer.from("\x1e"+text+"\n");

export function parse(data:Buffer,cuts:number[]){
  const out:Record[]=[];
  const reader=new Reader();
  let position=0;
  for(const to of [...cuts,data.length]){
    reader.push(data.subarray(position,to),row=>out.push(row));
    position=to;
  }
  reader.finish();
  return out;
}

export function ledger(scope:Scope,data:Buffer,width=1){
  const state=new Ledger(scope);
  const assembly=new Assembly(p=>state.accept(p));
  const reader=new Reader();
  for(let i=0;i<data.length;i+=width) reader.push(data.subarray(i,i+width),row=>assembly.push(row));
  reader.finish();
  assembly.finish(reader.at);
  return state;
}

export async function temporary<T>(work:(dir:string)=>Promise<T>){
  const folder=await mkdtemp(join(tmpdir(),"exhibit-"));
  try{return await work(folder);}finally{await rm(folder,{recursive:true,force:true});}
}

export async function put(dir:string,name:string,content:Uint8Array|string){
  const file=join(dir,name);
  await writeFile(file,content);
  return file;
}

export const start=(batch="A",source="Board",at="2026-12-07",version=1)=>({type:"open",batch,source,at,version});
export const end=(batch="A",expected=1,type="seal")=>({type,batch,expected});
export const tea=(overrides:object={})=>({type:"sample",booth:"Main",product:"Tea",origin:"Hill",
  lot:"T1",grams:3000,labels:[{locale:"zh",name:"山岚茶"}],...overrides});
