import { count,day,id,language,list,note,object,distinct } from "./fields.js";
import { need,type Range,type Record } from "./wire.js";

export interface Label {
  locale:string;
  name:string;
}

export interface Sample {
  type:"sample";
  booth:string;
  product:string;
  origin:string;
  lot:string;
  grams:number;
  labels:Label[];
}

export interface Notice {
  type:"withdraw";
  booth:string;
  lot:string;
  reason:string;
}

export interface Start {
  type:"open";
  batch:string;
  source:string;
  at:string;
  version:number;
}

export interface Close {
  type:"seal" | "abandon";
  batch:string;
  expected:number;
}

export type Entry=Sample|Notice;
export type Message=Entry|Start|Close;

export interface Provenance {
  range:Range;
  body:Range;
  hash:string;
}

export interface Located<T> {
  value:T;
  proof:Provenance;
}

function labels(raw:unknown,at:number){
  const rows=list(raw,16,"labels",at).map(item=>{
    const row=object(item,["locale","name"],at);
    return {locale:language(row.locale,at),name:note(row.name,"name",120,at)};
  });
  need(rows.length,"labels",at,"至少登记一个语言的标注");
  return distinct(rows,row=>row.locale,"labels",at);
}

export function fromRecord(record:Record):Located<Message>{
  const at=record.body.from;
  const raw=record.value as {type?:unknown} | null;
  const type=raw?.type;
  let value:Message;
  switch(type){
    case "open":{
      const row=object(raw,["type","batch","source","at","version"],at);
      value={type,batch:id(row.batch,"batch",at),source:id(row.source,"source",at),
        at:day(row.at,at),version:count(row.version,"version",1,1_000_000,at)};
      break;
    }
    case "sample":{
      const row=object(raw,["type","booth","product","origin","lot","grams","labels"],at);
      value={type,booth:id(row.booth,"booth",at),product:id(row.product,"product",at),
        origin:id(row.origin,"origin",at),lot:id(row.lot,"lot",at),
        grams:count(row.grams,"grams",1,1_000_000,at),labels:labels(row.labels,at)};
      break;
    }
    case "withdraw":{
      const row=object(raw,["type","booth","lot","reason"],at);
      value={type,booth:id(row.booth,"booth",at),lot:id(row.lot,"lot",at),reason:note(row.reason,"reason",180,at)};
      break;
    }
    case "abandon":
    case "seal":{
      const row=object(raw,["type","batch","expected"],at);
      value={type,batch:id(row.batch,"batch",at),expected:count(row.expected,"expected",0,2048,at)};
      break;
    }
    default:
      need(false,"type",at,"未知的声明种类");
  }
  return {value,proof:{range:record.bytes,body:record.body,hash:record.hash}};
}

interface Active {
  start:Located<Start>;
  records:Located<Entry>[];
}

export interface Packet extends Active {
  end:Located<Close>;
  bytes:Range;
}

export class Assembly {
  private active:Active|undefined;

  constructor(private readonly received:(item:Packet)=>void) {}

  push(raw:Record){
    const {value,proof}=fromRecord(raw);
    const at=proof.range.from;
    if(value.type==="open"){
      need(!this.active,"open",at,"上一份声明仍未封口");
      this.active={start:{value,proof},records:[]};
      return;
    }
    const packet=this.active;
    need(packet,"open",at,"声明需要先建立批次");
    if(value.type==="sample"||value.type==="withdraw"){
      need(packet.records.length<2048,"entries",at,"批次条目超过容量");
      packet.records.push({value,proof});
      return;
    }
    need(value.batch===packet.start.value.batch,"batch",at,"封口与声明批次不符");
    need(value.expected===packet.records.length,"count",at,"封口计数不一致");
    this.received({...packet,end:{value,proof},bytes:{from:packet.start.proof.range.from,to:proof.range.to}});
    this.active=undefined;
  }

  finish(at:number){
    need(!this.active,"open",at,"文件结束时批次尚未封口");
  }
}
