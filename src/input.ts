import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Assembly } from "./declaration.js";
import { count } from "./fields.js";
import { IntakeError,need,Reader,parseJson } from "./wire.js";
import { Scope } from "./scope.js";
import { Ledger } from "./ledger.js";

export interface Intake {
  ledger:Ledger;
  failure:{code:string;at:number;message:string}|null;
  read:number;
  length:number;
  digest:string;
}

export async function intake(path:string,scope:Scope,chunk:number,salvage:boolean):Promise<Intake>{
  const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try {
    const before=await file.stat();
    const limit=48*1024*1024;
    need(before.isFile()&&before.size<=limit,"file",0,"声明须为容量受限的普通文件");
    const buffer=Buffer.alloc(count(chunk,"chunk",1,1024*1024));
    const reader=new Reader();
    const ledger=new Ledger(scope);
    const assembly=new Assembly(packet=>ledger.accept(packet));
    const fingerprint=createHash("sha256");
    let position=0;
    let failure:{code:string;at:number;message:string}|null=null;
    function fail(reason:unknown){
      if(!salvage||!(reason instanceof IntakeError)) throw reason;
      failure={code:reason.code,at:reason.at,message:reason.message};
    }
    for(;;){
      const {bytesRead}=await file.read(buffer,0,buffer.length,position);
      if(!bytesRead) break;
      position+=bytesRead;
      need(position<=limit,"file",position,"来件超过总字节限制");
      const bytes=buffer.subarray(0,bytesRead);
      fingerprint.update(bytes);
      if(!failure){
        try {reader.push(bytes,next=>assembly.push(next));} catch(error) {fail(error);}
      }
    }
    const after=await file.stat();
    need(before.size===after.size&&before.mtimeMs===after.mtimeMs&&position===after.size,
      "changed",position,"读取过程中发现源文件变化");
    if(!failure){
      try {reader.finish(); assembly.finish(reader.at);} catch(error) {fail(error);}
    }
    return {ledger,failure,read:reader.at,length:position,digest:fingerprint.digest("hex")};
  }finally{
    await file.close();
  }
}


export async function configuration(path:string,limit=1024*1024){
  const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try {
    const stats=await file.stat();
    need(stats.isFile()&&stats.size<=limit,"config",0,"登记文件须为不过量的普通文件");
    const data=Buffer.alloc(limit+1);
    let position=0;
    while(position<data.length){
      const got=await file.read(data,position,data.length-position,position);
      if(!got.bytesRead) break;
      position+=got.bytesRead;
    }
    need(position<=limit,"config",0,"登记文件超过容量");
    let text:string;
    try {text=new TextDecoder("utf-8",{fatal:true}).decode(data.subarray(0,position));}
    catch{throw new IntakeError("config_utf8",0,"登记文件含无效文字");}
    return parseJson(text,0);
  }finally{
    await file.close();
  }
}
