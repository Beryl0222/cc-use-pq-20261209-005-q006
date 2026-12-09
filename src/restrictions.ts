import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { count, day, distinct, id, list, object, order } from "./fields.js";
import { need, IntakeError, Reader, parseJson, type Record as WireRecord } from "./wire.js";
import type { Provenance } from "./declaration.js";
import type { Ledger } from "./ledger.js";
import { review, request, type Request } from "./cards.js";
import type { Scope } from "./scope.js";

/*
 * 临场限用通知（spot restriction notices）。
 *
 * 每份通知按三个维度收窄准用：一段半开日期 [from, until)、一个展厅 hall
 * （展厅下的全部展位）、以及部分批号 lots。多份通知可以同时命中同一签，
 * 柜台取并集停止；撤回其中一份后，只有被它单独挡住的签会重新可签。
 *
 * 通知来件与声明流使用同一套 RS 分帧与字节佐证：任意读取分块得到相同的
 * 事件、佐证范围与有效板摘要。未收齐整份通知时由调用方按既有核准范围办理。
 */

export interface Restriction {
  id:string;
  hall:string;
  from:string;
  until:string;
  lots:string[];
}

export interface LocatedRestriction extends Restriction {
  proof:Provenance | null;
}

export interface RestrictEvent {
  kind:"restrict";
  restriction:Restriction;
  proof:Provenance | null;
}

export interface ReleaseEvent {
  kind:"release";
  id:string;
  proof:Provenance | null;
}

export type RestrictionEvent = RestrictEvent | ReleaseEvent;

export interface RestrictionBinding {
  digest:string;
  notices:LocatedRestriction[];
  withdrawn:string[];
}

export interface LoadedRestrictions {
  board:RestrictionBoard;
  failure:{code:string;at:number;message:string}|null;
  read:number;
  length:number;
  digest:string;
  source:"stream"|"document";
  events:number;
}

const RESTRICT_TYPES=new Set(["restrict","restriction","notice","limit","ban"]);
const RELEASE_TYPES=new Set(["release","revoke","withdraw-notice","notice-withdraw","retract","withdraw_restriction"]);

const canonical=(row:Restriction):Restriction=>
  ({id:row.id,hall:row.hall,from:row.from,until:row.until,lots:[...row.lots].sort(order)});

export function restriction(raw:unknown,at=0):Restriction {
  const row=object(raw,["id","hall","from","until","lots"],at);
  const from=day(row.from,at);
  const until=day(row.until,at);
  need(from<until,"restriction_period",at,"限用区间须由较早日期开始");
  const lots=distinct(list(row.lots,4096,"lots",at).map(value=>id(value,"lot",at)),value=>value,"lots",at);
  need(lots.length>0,"restriction_lots",at,"限用通知须列明至少一个批号");
  return {id:id(row.id,"restriction",at),hall:id(row.hall,"hall",at),from,until,
    lots:lots.sort(order)};
}

function releaseId(raw:unknown,at:number):string {
  const row=object(raw,["type","id"],at);
  return id(row.id,"restriction",at);
}

/** 解析一条通知来件记录（不含字节佐证）。 */
export function restrictionEvent(raw:unknown,at=0):RestrictionEvent {
  const envelope=raw as {type?:unknown}|null;
  const type=envelope?.type;
  need(typeof type==="string","restriction_type",at,"限用通知须声明种类");
  if(RESTRICT_TYPES.has(type)){
    const row=raw as {id?:unknown;hall?:unknown;from?:unknown;until?:unknown;lots?:unknown};
    return {kind:"restrict",
      restriction:restriction({id:row.id,hall:row.hall,from:row.from,until:row.until,lots:row.lots},at),
      proof:null};
  }
  if(RELEASE_TYPES.has(type)){
    return {kind:"release",id:releaseId(raw,at),proof:null};
  }
  throw new IntakeError("restriction_type",at,"未知的限用通知种类");
}

function provenance(record:WireRecord):Provenance {
  return {range:record.bytes,body:record.body,hash:record.hash};
}

/** 解析整份 JSON 文档：`{notices:[...]}`、`{events:[...]}` 或通知/事件数组。 */
export function restrictionDocument(raw:unknown):RestrictionEvent[] {
  let rows:unknown[];
  if(Array.isArray(raw)) rows=raw;
  else{
    need(raw!==null&&typeof raw==="object"&&!Array.isArray(raw),"restriction_doc",0,"限用通知文档须为数组或对象");
    const doc=raw as {[name:string]:unknown};
    const key=Object.hasOwn(doc,"notices")?"notices":Object.hasOwn(doc,"events")?"events":null;
    need(key,"restriction_doc",0,"限用通知文档须含 notices 或 events 列表");
    rows=list(doc[key],20000,key);
  }
  return rows.map(item=>{
    const value=item as {type?:unknown};
    if(value&&typeof value==="object"&&typeof value.type==="string"&&
      (RESTRICT_TYPES.has(value.type)||RELEASE_TYPES.has(value.type))){
      return restrictionEvent(item,0);
    }
    return {kind:"restrict" as const,restriction:restriction(item,0),proof:null};
  });
}

export class RestrictionBoard {
  private readonly active=new Map<string,LocatedRestriction>();
  private readonly withdrawn=new Map<string,Provenance|null>();
  readonly events:RestrictionEvent[]=[];

  constructor(events:RestrictionEvent[]=[]) {
    for(const event of events) this.apply(event);
  }

  apply(event:RestrictionEvent):void {
    this.events.push(event);
    if(event.kind==="restrict"){
      const next={...event.restriction,lots:[...event.restriction.lots].sort(order),proof:event.proof};
      const previous=this.active.get(next.id);
      if(previous){
        need(JSON.stringify(canonical(previous))===JSON.stringify(canonical(next)),
          "restriction_conflict",
          event.proof?.range.from??0,"同一限用通知编号的内容发生变化");
        return;
      }
      need(!this.withdrawn.has(next.id),"restriction_reissued",
        event.proof?.range.from??0,"已撤回的限用通知不能以同一编号重新签发");
      this.active.set(next.id,next);
      return;
    }
    const current=this.active.get(event.id);
    need(current,"restriction_unknown",event.proof?.range.from??0,"撤回的限用通知不在有效清单中");
    this.active.delete(event.id);
    this.withdrawn.set(event.id,event.proof);
  }

  /** 当前有效通知，按编号排序。 */
  notices():LocatedRestriction[] {
    return [...this.active.values()].sort((a,b)=>order(a.id,b.id));
  }

  ids():string[] { return this.notices().map(row=>row.id); }
  withdrawnIds():string[] { return [...this.withdrawn.keys()].sort(order); }

  /** 有效限用状态的规范摘要（与分块、列序、字节位置无关）。 */
  digest():string {
    const canonicalRows=this.notices().map(row=>canonical(row));
    return createHash("sha256").update(JSON.stringify(canonicalRows)).digest("hex");
  }

  /** 签发展签时绑定的快照：规范摘要 + 每条通知及其字节佐证 + 撤回编号。 */
  binding():RestrictionBinding {
    return {digest:this.digest(),notices:this.notices(),withdrawn:this.withdrawnIds()};
  }

  static fromBinding(value:unknown):RestrictionBoard {
    const row=object(value,["digest","notices","withdrawn"]);
    need(typeof row.digest==="string"&&/^[a-f0-9]{64}$/.test(row.digest),"restriction_binding",0,"限用绑定摘要格式不符");
    const notices=list(row.notices,20000,"notices");
    const events:RestrictionEvent[]=notices.map(raw=>{
      const located=raw as {id?:unknown;hall?:unknown;from?:unknown;until?:unknown;lots?:unknown;proof?:unknown};
      const item=restriction({id:located.id,hall:located.hall,from:located.from,
        until:located.until,lots:located.lots},0);
      const proof=(located.proof===undefined?null:located.proof) as Provenance|null;
      return {kind:"restrict" as const,restriction:item,proof};
    });
    const board=new RestrictionBoard(events);
    const withdrawn=distinct(list(row.withdrawn,20000,"withdrawn").map(value=>id(value,"restriction",0)),
      value=>value,"withdrawn",0);
    for(const id of withdrawn){
      need(!board.active.has(id),"restriction_binding",0,"限用绑定中撤回编号与有效通知冲突");
      board.withdrawn.set(id,null);
    }
    need(board.digest()===row.digest,"restriction_binding",0,"限用绑定与通知内容不复算");
    return board;
  }

  /**
   * 返回命中某签的全部有效通知，按编号排序。
   * 通知的 hall 维度按展厅编号匹配；为兼容以展位编号指代展厅的来件，
   * 传入 booth 时也接受 notice.hall 等于展位编号。
   */
  matches(selection:{hall:string;booth?:string;date:string;lot:string}):LocatedRestriction[] {
    return this.notices().filter(row=>
      (row.hall===selection.hall||(selection.booth!==undefined&&row.hall===selection.booth))&&
      row.from<=selection.date&&selection.date<row.until&&
      row.lots.includes(selection.lot));
  }

  blockedBy(selection:{hall:string;booth?:string;date:string;lot:string}):string[] {
    return this.matches(selection).map(row=>row.id);
  }

  /** 该展厅在指定日期是否被任一有效通知的时窗与展厅覆盖（不看批号）。 */
  hallTouched(hall:string,date:string):LocatedRestriction[] {
    return this.notices().filter(row=>row.hall===hall&&row.from<=date&&date<row.until);
  }

  report(){
    return {digest:this.digest(),active:this.notices(),withdrawn:this.withdrawnIds(),
      events:this.events.length};
  }
}

/** 别名，便于按“通知板”语义引用。 */
export const NoticeBoard=RestrictionBoard;
/** 按“限制登记”语义引用同一有效板。 */
export { RestrictionBoard as Restrictions };
export type RestrictionNotice=Restriction;

async function readStream(path:string,chunkSize:number,salvage:boolean):Promise<LoadedRestrictions> {
  const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try{
    const before=await file.stat();
    const limit=16*1024*1024;
    need(before.isFile()&&before.size<=limit,"restriction_file",0,"限用通知须为容量受限的普通文件");
    const buffer=Buffer.alloc(count(chunkSize,"chunk",1,1024*1024));
    const reader=new Reader();
    const board=new RestrictionBoard();
    const fingerprint=createHash("sha256");
    let position=0;
    let events=0;
    let failure:LoadedRestrictions["failure"]=null;
    const fail=(reason:unknown)=>{
      if(!salvage||!(reason instanceof IntakeError)) throw reason;
      failure={code:reason.code,at:reason.at,message:reason.message};
    };
    for(;;){
      const {bytesRead}=await file.read(buffer,0,buffer.length,position);
      if(!bytesRead) break;
      position+=bytesRead;
      need(position<=limit,"restriction_file",position,"限用通知超过总字节限制");
      const bytes=buffer.subarray(0,bytesRead);
      fingerprint.update(bytes);
      if(!failure){
        try{
          reader.push(bytes,record=>{
            const event=restrictionEvent(record.value,record.body.from);
            board.apply({...event,proof:provenance(record)});
            events++;
          });
        }catch(error){fail(error);}
      }
    }
    const after=await file.stat();
    need(before.size===after.size&&before.mtimeMs===after.mtimeMs&&position===after.size,
      "restriction_changed",position,"读取限用通知过程中发现源文件变化");
    if(!failure){
      try{reader.finish();}catch(error){fail(error);}
    }
    return {board,failure,read:reader.at,length:position,digest:fingerprint.digest("hex"),
      source:"stream",events};
  }finally{
    await file.close();
  }
}

async function readDocument(path:string,salvage:boolean):Promise<LoadedRestrictions> {
  const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try{
    const stats=await file.stat();
    const limit=16*1024*1024;
    need(stats.isFile()&&stats.size<=limit,"restriction_file",0,"限用通知须为容量受限的普通文件");
    const data=Buffer.alloc(stats.size+1);
    let position=0;
    while(position<data.length){
      const got=await file.read(data,position,data.length-position,position);
      if(!got.bytesRead) break;
      position+=got.bytesRead;
    }
    const bytes=data.subarray(0,position);
    let text:string;
    try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}
    catch{throw new IntakeError("restriction_utf8",0,"限用通知含无效文字");}
    const digest=createHash("sha256").update(bytes).digest("hex");
    let value:unknown;
    try{
      value=parseJson(text,0);
    }catch(error){
      if(!salvage||!(error instanceof IntakeError)) throw error;
      // 整份 JSON 文档无法收齐/解析时，不启用任何通知，回落到此前核准范围。
      return {board:new RestrictionBoard(),
        failure:{code:error.code,at:error.at,message:error.message},
        read:position,length:position,digest,source:"document",events:0};
    }
    const events=restrictionDocument(value);
    const board=new RestrictionBoard(events);
    return {board,failure:null,read:position,length:position,digest,source:"document",events:events.length};
  }finally{
    await file.close();
  }
}

/**
 * 载入限用通知。以 RS(0x1e) 开头的文件按分帧序列处理（与声明流相同的任意
 * 分块一致性）；否则按整份 JSON 文档（通知数组或 {notices:[...]}）处理。
 * salvage 时保留坏尾之前已完整收到的通知并带回 failure（文档型则整体回落）；
 * 默认严格抛出。
 */
export async function loadRestrictions(path:string,chunk=8192,salvage=false):Promise<LoadedRestrictions> {
  const handle=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  let first=0;
  try{
    const got=await handle.read(Buffer.alloc(1),0,1,0);
    if(got.bytesRead) first=Buffer.from(got.buffer)[0];
  }finally{
    await handle.close();
  }
  if(first===30) return readStream(path,chunk,salvage);
  return readDocument(path,salvage);
}

export const intakeRestrictions=loadRestrictions;
export const loadNotices=loadRestrictions;

/* ----------------------------- 柜台判定 ----------------------------- */

export interface SignRef {
  booth:string;
  source:string;
  lot:string;
}

export const signKey=(row:SignRef)=>[row.booth,row.source,row.lot].join("/");

export type SignState="continue"|"stop"|"hold";

export interface SignVerdict extends SignRef {
  id:string;
  hall:string;
  date:string;
  state:SignState;
  status:string;
  title:string|null;
  grams:number;
  blockedBy:string[];
  notices:Restriction[];
  holdReason?:string;
}

function toVerdict(scope:Scope,date:string,row:{
  booth:string;source:string;lot:string;grams:number;status:string;title:string|null;
},notices:LocatedRestriction[]):SignVerdict {
  const hall=scope.booth(row.booth).hall;
  const stopped=row.status==="restricted";
  return {
    id:signKey(row),booth:row.booth,source:row.source,lot:row.lot,hall,date,
    state:stopped?"stop":row.status==="approved"?"continue":"hold",
    status:row.status,title:row.title,grams:row.grams,
    blockedBy:stopped?notices.map(n=>n.id):[],
    notices:stopped?notices:[],
    holdReason:row.status==="approved"?undefined:row.status,
  };
}

/** 以现行有效通知复核一份场次申请（与 review 同一条资格链，仅叠加限用层）。 */
export function evaluateRequest(ledger:Ledger,find:Request,board:RestrictionBoard):{
  find:Request;
  restrictions:ReturnType<RestrictionBoard["report"]>;
  review:ReturnType<typeof review>;
  verdicts:SignVerdict[];
  sessions:SessionVerdict[];
} {
  const checked=review(ledger,find,board);
  const rows=[...checked.passing,...checked.hold];
  const verdicts=rows.map(row=>{
    const hall=ledger.scope.booth(row.booth).hall;
    const hits=row.status==="restricted"
      ? board.matches({hall,booth:row.booth,date:find.date,lot:row.lot})
      : [];
    return toVerdict(ledger.scope,find.date,row,hits);
  }).sort((a,b)=>order(a.id,b.id));
  const sessions=find.booths.map(booth=>sessionVerdict(ledger.scope,booth,find.date,verdicts.filter(v=>v.booth===booth)));
  return {find,restrictions:board.report(),review:checked,verdicts,sessions};
}

export interface SessionVerdict {
  booth:string;
  hall:string;
  title:string;
  date:string;
  decision:"stopped"|"partial"|"running";
  touchedBy:string[];
  stop:SignVerdict[];
  continue:SignVerdict[];
  hold:SignVerdict[];
}

function sessionVerdict(scope:Scope,booth:string,date:string,rows:SignVerdict[]):SessionVerdict {
  const info=scope.booth(booth);
  const stop=rows.filter(row=>row.state==="stop");
  const continuing=rows.filter(row=>row.state==="continue");
  const hold=rows.filter(row=>row.state==="hold");
  const touched=new Set<string>();
  for(const row of stop) for(const id of row.blockedBy) touched.add(id);
  const decision=stop.length&&!continuing.length?"stopped":stop.length?"partial":"running";
  return {booth,hall:info.hall,title:info.title,date,decision,
    touchedBy:[...touched].sort(order),stop,continue:continuing,hold};
}

interface CertificateCard extends SignRef {
  title:string;
  origin:string;
  grams:number;
}

/** 用当前有效通知判定已经预发并封存的展签（凭据本身仍由 verifyCards 原样复算）。 */
export function evaluateCertificate(scope:Scope,certificate:unknown,board:RestrictionBoard):{
  find:Request;
  seal:string;
  verdicts:SignVerdict[];
  sessions:SessionVerdict[];
  stop:SignVerdict[];
  continuing:SignVerdict[];
} {
  need(certificate!==null&&typeof certificate==="object"&&!Array.isArray(certificate),
    "card",0,"展签回执格式不符");
  const row=certificate as Record<string,unknown>;
  for(const field of ["schema","find","input","scope","cards","held","seal"]){
    need(Object.hasOwn(row,field),"card",0,"展签回执缺少字段 "+field);
  }
  const find=request(row.find);
  const cards=list(row.cards,32000,"cards") as CertificateCard[];
  const verdicts=cards.map(card=>{
    const hall=scope.booth(card.booth).hall;
    const hits=board.matches({hall,booth:card.booth,date:find.date,lot:card.lot});
    const verdict:SignVerdict={
      id:signKey(card),booth:card.booth,source:card.source,lot:card.lot,hall,date:find.date,
      state:hits.length?"stop":"continue",status:hits.length?"restricted":"approved",
      title:card.title,grams:card.grams,blockedBy:hits.map(n=>n.id),notices:hits,
    };
    return verdict;
  }).sort((a,b)=>order(a.id,b.id));
  const sessions=find.booths.map(booth=>sessionVerdict(scope,booth,find.date,verdicts.filter(v=>v.booth===booth)));
  return {find,seal:row.seal as string,verdicts,sessions,
    stop:verdicts.filter(v=>v.state==="stop"),continuing:verdicts.filter(v=>v.state==="continue")};
}

export interface VerdictChange {
  id:string;
  before:{state:SignState;blockedBy:string[]};
  after:{state:SignState;blockedBy:string[]};
  reissue:boolean;
}

/**
 * 对比撤回前后两块有效通知板，只列出实际变化的签。
 * reissue=true 表示该签由被限用变为可签（最后一份挡住它的通知被撤回），
 * 即柜台需要重新办理的预发签；仍被另一份有效通知挡住的签不会进入 reissue。
 */
export function transition(before:SignVerdict[],after:SignVerdict[]):{
  changes:VerdictChange[];
  reissue:SignVerdict[];
  stillStopped:SignVerdict[];
} {
  const previous=new Map(before.map(row=>[row.id,row]));
  const next=new Map(after.map(row=>[row.id,row]));
  const changes:VerdictChange[]=[];
  for(const id of [...new Set([...previous.keys(),...next.keys()])].sort(order)){
    const a=previous.get(id);
    const b=next.get(id);
    const beforeState=a?{state:a.state,blockedBy:[...a.blockedBy].sort(order)}:
      {state:"hold" as SignState,blockedBy:[]};
    const afterState=b?{state:b.state,blockedBy:[...b.blockedBy].sort(order)}:
      {state:"hold" as SignState,blockedBy:[]};
    const same=beforeState.state===afterState.state&&
      JSON.stringify(beforeState.blockedBy)===JSON.stringify(afterState.blockedBy);
    if(same) continue;
    changes.push({id,before:beforeState,after:afterState,
      reissue:!!(a&&a.state==="stop"&&b&&b.state==="continue")});
  }
  const reissue=after.filter(row=>row.state==="continue"&&
    previous.get(row.id)?.state==="stop");
  const stillStopped=after.filter(row=>row.state==="stop");
  return {changes,reissue,stillStopped};
}
