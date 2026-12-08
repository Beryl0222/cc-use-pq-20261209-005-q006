import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash,randomUUID } from "node:crypto";
import { dirname,basename,join } from "node:path";
import { link,unlink } from "node:fs/promises";
import type { Intake } from "./input.js";
import type { Provenance } from "./declaration.js";
import { need,IntakeError,type Range } from "./wire.js";

const rawDigest=(value:Buffer)=>createHash("sha256").update(value).digest("hex");

export async function original(path:string,report:Intake,proofs:Provenance[]){
  need(proofs.length<=128,"proof_limit",0,"一次选择的佐证过多");
  const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try{
    const before=await file.stat();
    need(before.isFile()&&before.size===report.length,"proof_size",0,"原始声明字节长度不同");
    const result=[];
    for(const proof of proofs){
      const {from,to}=proof.body;
      need(from>=0&&to<=before.size&&to>from&&to-from<=65536,"proof_range",from,"佐证范围不合法");
      const data=Buffer.alloc(to-from);
      let position=0;
      while(position<data.length){
        const {bytesRead}=await file.read(data,position,data.length-position,from+position);
        need(bytesRead,"proof_size",from+position,"原始声明已经截短");
        position+=bytesRead;
      }
      need(rawDigest(data)===proof.hash,"proof_digest",from,"原始声明片段已经变化");
      result.push({proof,text:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(data)});
    }
    const after=await file.stat();
    need(before.size===after.size&&before.mtimeMs===after.mtimeMs,"proof_changed",0,"回查过程中原件被更改");
    return result;
  } finally {
    await file.close();
  }
}

export function locate(report:Intake,range:Range){
  const overlap=(a:Range)=>a.from<range.to&&a.to>range.from;
  need(range.from>=0&&range.to>range.from&&range.to<=report.length,"range",range.from,"请选择声明内有效字节");
  return report.ledger.records().filter(row=>overlap(row.range)).map(row=>({
    batch:row.batch,source:row.source,date:row.date,range:row.range,status:row.status,
    matches:row.documents.filter(proof=>overlap(proof.range)),
  }));
}

export async function save(path:string,bytes:string|Uint8Array) {
  const dir=dirname(path);
  const pending=join(dir,"."+basename(path)+"-"+randomUUID()+".pending");
  const handle=await open(pending,"wx",0o600);
  try{
    try{
      await handle.writeFile(bytes);
      await handle.sync();
    }finally{
      await handle.close();
    }
    try{
      await link(pending,path);
    }catch(error){
      if((error as NodeJS.ErrnoException).code==="EEXIST") throw new IntakeError("output",0,"目标报告已存在");
      throw error;
    }
    const directory=await open(dir,"r");
    try{await directory.sync();}finally{await directory.close();}
  }finally{
    await unlink(pending);
  }
}
