import { createHash } from "node:crypto";
import { type Packet,type Sample,type Notice,type Located,type Provenance } from "./declaration.js";
import { Scope } from "./scope.js";
import { need,type Range } from "./wire.js";
import { order } from "./fields.js";

export interface Accepted {
  source:string;
  batch:string;
  when:string;
  value:Sample;
  proof:Provenance;
  withdrawal:{batch:string;when:string;reason:string;proof:Provenance}|null;
}

export interface Receipt {
  source:string;
  batch:string;
  date:string;
  version:number;
  range:Range;
  status:"accepted"|"abandoned"|"duplicate";
  semantic:string;
  documents:Provenance[];
}

const lotKey=(source:string,booth:string,lot:string)=>[source,booth,lot].join("/");
const permitKey=(source:string,booth:string,origin:string)=>[source,booth,origin].join("/");

function semantic(packet:Packet){
  const data=packet.records.map(({value})=>value.type==="sample"?
    {...value,labels:[...value.labels].sort((a,b)=>order(a.locale,b.locale))}:value);
  return createHash("sha256").update(JSON.stringify([packet.start.value,data,packet.end.value])).digest("hex");
}

interface State {
  items:Map<string,Accepted>;
  booths:Map<string,number>;
  permit:Map<string,number>;
}

function state():State{
  return {items:new Map(),booths:new Map(),permit:new Map()};
}

export class Ledger {
  private readonly current=state();
  private readonly identities=new Map<string,string>();
  private readonly sequence=new Map<string,{version:number;date:string}>();
  private history:Receipt[]=[];
  private latestDate="";

  constructor(readonly scope:Scope) {}

  items(){ return [...this.current.items.values()]; }
  records(){ return [...this.history]; }
  total(booth:string){ return this.current.booths.get(booth)??0; }
  get(source:string,booth:string,lot:string){ return this.current.items.get(lotKey(source,booth,lot)); }

  private insert(draft:State,packet:Packet,row:Located<Sample>){
    const batch=packet.start.value;
    const {value,proof}=row;
    const at=proof.range.from;
    const key=lotKey(batch.source,value.booth,value.lot);
    need(!draft.items.has(key)&&!this.current.items.has(key),"lot_used",at,"同机构展位的批号已经登记");
    const {boothInfo,permission}=this.scope.validate(value,batch,at);
    const booth=(draft.booths.get(value.booth)??this.total(value.booth))+value.grams;
    need(booth<=boothInfo.maximum,"booth_capacity",at,"展位同时展样重量超过限额");
    const authorization=permitKey(batch.source,value.booth,value.origin);
    const grams=(draft.permit.get(authorization)??this.current.permit.get(authorization)??0)+value.grams;
    need(grams<=permission.maximum,"permit_capacity",at,"机构在此展位的产区样品超过限额");
    draft.booths.set(value.booth,booth);
    draft.permit.set(authorization,grams);
    draft.items.set(key,{source:batch.source,batch:batch.batch,when:batch.at,value,proof,withdrawal:null});
  }

  private withdraw(draft:State,packet:Packet,row:Located<Notice>){
    const batch=packet.start.value;
    const {value,proof}=row;
    const at=proof.range.from;
    const key=lotKey(batch.source,value.booth,value.lot);
    const before=draft.items.get(key)??this.current.items.get(key);
    need(before&&!before.withdrawal,"lot_state",at,"找不到由本机构登记且仍展示的批号");
    need(before.when<=batch.at,"withdraw_order",at,"撤样日期早于登记");
    const auth=permitKey(before.source,value.booth,before.value.origin);
    const weight=before.value.grams;
    draft.booths.set(value.booth,(draft.booths.get(value.booth)??this.total(value.booth))-weight);
    draft.permit.set(auth,(draft.permit.get(auth)??this.current.permit.get(auth)??0)-weight);
    draft.items.set(key,{...before,withdrawal:{batch:batch.batch,when:batch.at,reason:value.reason,proof}});
  }

  accept(packet:Packet){
    const {source,batch,at:date,version}=packet.start.value;
    const at=packet.bytes.from;
    need(this.history.length<4000,"ledger_limit",at,"一次来件超出批次数量限制");
    this.scope.source(source,at);
    const signature=semantic(packet);
    const identity=source+"/"+batch;
    const previous=this.identities.get(identity);
    const receipt={source,batch,date,version,range:packet.bytes,semantic:signature,
      documents:[packet.start.proof,...packet.records.map(row=>row.proof),packet.end.proof]};
    if(previous!==undefined){
      need(previous===signature,"batch_conflict",at,"同一批次的声明内容发生变化");
      this.history.push({...receipt,status:"duplicate"});
      return;
    }
    const recent=this.sequence.get(source);
    need(!recent||recent.version<version&&recent.date<=date,"sequence",at,"机构批次版次或声明日期倒退");
    need(this.latestDate<=date,"calendar_order",at,"接收批次日期早于上一份已确认来件");
    if(packet.end.value.type==="seal"){
      const draft=state();
      for(const row of packet.records){
        if(row.value.type==="sample") this.insert(draft,packet,row as Located<Sample>);
        else this.withdraw(draft,packet,row as Located<Notice>);
      }
      let newItems=0;
      for(const key of draft.items.keys()) if(!this.current.items.has(key)) newItems++;
      need(this.current.items.size+newItems<=32000,"item_limit",at,"已登记样品数超过容量");
      for(const [key,value] of draft.items) this.current.items.set(key,value);
      for(const [key,value] of draft.booths) this.current.booths.set(key,value);
      for(const [key,value] of draft.permit) this.current.permit.set(key,value);
    }
    this.latestDate=date;
    this.sequence.set(source,{version,date});
    this.identities.set(identity,signature);
    this.history.push({...receipt,status:packet.end.value.type==="seal"?"accepted":"abandoned"});
  }
}
