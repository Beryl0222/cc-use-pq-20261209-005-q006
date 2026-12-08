import { createHash } from "node:crypto";

export interface Range {
  from:number;
  to:number;
}

export class IntakeError extends Error {
  constructor(readonly code:string,readonly at:number,message:string) {
    super(message);
  }
}

export function need(value:unknown,code:string,at:number,message:string): asserts value {
  if(!value) throw new IntakeError(code,at,message);
}

export interface Record {
  value:unknown;
  bytes:Range;
  body:Range;
  hash:string;
}

const decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
const limit=64*1024;
const rs=30;
const lf=10;

export class Reader {
  private readonly buffer=Buffer.alloc(limit);
  private used=0;
  private frame=0;
  private position=0;
  private phase:"marker"|"json"|"suffix"="marker";
  private close:number[]=[];
  private quote=false;
  private escaped=false;
  private contentEnd=0;
  private stopped=false;

  get at(){
    return this.position;
  }

  private bodyByte(byte:number,at:number){
    need(byte!==rs,"marker",at,"声明中的分隔标记不合法");
    if(this.quote) {
      need(byte>=32,"string",at,"字符串含未转义字节");
      if(this.escaped) this.escaped=false;
      else if(byte===92) this.escaped=true;
      else if(byte===34) this.quote=false;
      return;
    }
    if(byte===34) this.quote=true;
    else if(byte===123||byte===91){
      need(this.close.length<48,"depth",at,"声明结构超过嵌套限制");
      this.close.push(byte===123?125:93);
    }else if(byte===125||byte===93){
      need(this.close.pop()===byte,"brace",at,"声明缺少成对括号");
      if(!this.close.length){
        this.contentEnd=this.position;
        this.phase="suffix";
      }
    }
  }

  private accept(emit:(record:Record)=>void){
    const bytes={from:this.frame,to:this.position};
    const body={from:this.frame+1,to:this.contentEnd};
    const raw=this.buffer.subarray(0,body.to-body.from);
    let text:string;
    try {text=decoder.decode(raw);} catch {throw new IntakeError("utf8",body.from,"声明不是合法 UTF-8");}
    const value=parseJson(text,body.from);
    const hash=createHash("sha256").update(raw).digest("hex");
    this.used=0;
    this.phase="marker";
    emit({value,bytes,body,hash});
  }

  push(bytes:Uint8Array,emit:(record:Record)=>void){
    need(!this.stopped,"stopped",this.position,"声明流已停止");
    try{
      for(const byte of bytes){
        const at=this.position++;
        if(this.phase==="marker"){
          need(byte===rs,"marker",at,"新声明须以记录分隔符开始");
          this.frame=at;
          this.phase="json";
        }else if(this.phase==="suffix"){
          if(byte===lf) this.accept(emit);
          else{
            need(byte===32||byte===9||byte===13,"suffix",at,"JSON 对象后只能接空白和换行");
            need(this.position-this.frame<=limit+1,"length",at,"声明超过最大长度");
          }
        }else{
          need(this.used<limit,"length",at,"声明超过最大长度");
          if(this.used===0){
            need(byte===123,"root",at,"每条声明须直接从对象开始");
          }
          this.buffer[this.used++]=byte;
          this.bodyByte(byte,at);
        }
      }
    }catch(error){
      this.stopped=true;
      throw error;
    }
  }

  finish(){
    need(!this.stopped,"stopped",this.position,"声明流已停止");
    this.stopped=true;
    need(this.phase==="marker","truncated",this.position,"最后一条声明残缺");
  }
}

const numeric=/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?/y;

class StrictJson {
  private index=0;
  private items=0;
  constructor(private text:string,private base:number) {}

  private fail(code:string,message:string):never {
    throw new IntakeError(code,this.base+Buffer.byteLength(this.text.slice(0,this.index)),message);
  }

  private blank(){
    while(this.index<this.text.length && /[ \n\r\t]/.test(this.text[this.index])) this.index++;
  }

  private take(letter:string){
    if(this.text[this.index]!==letter) return false;
    this.index++;
    return true;
  }

  private string(){
    const start=this.index++;
    while(this.index<this.text.length){
      const byte=this.text[this.index++];
      if(byte==="\\"){
        this.index++;
      }else if(byte==='"'){
        let decoded:string;
        try{decoded=JSON.parse(this.text.slice(start,this.index)) as string;}
        catch{this.fail("json_string","声明字符串转义无效");}
        if(/[\uD800-\uDFFF]/u.test(decoded)) this.fail("json_string","字符串存在孤立代理项");
        return decoded;
      }
    }
    this.fail("json_string","声明字符串未结束");
  }

  private body(depth:number){
    const value:{[name:string]:unknown}=Object.create(null);
    this.blank();
    if(this.take("}")) return value;
    for(;;){
      this.blank();
      if(this.text[this.index]!=='"') this.fail("json_key","声明字段名称须为字符串");
      const key=this.string();
      if(Object.hasOwn(value,key)) this.fail("json_duplicate","同一个对象存在重复字段");
      this.blank();
      if(!this.take(":")) this.fail("json_key","字段缺少冒号");
      value[key]=this.value(depth+1);
      this.blank();
      if(this.take("}")) return value;
      if(!this.take(",")) this.fail("json_object","对象未结束或缺少逗号");
    }
  }

  private list(depth:number):unknown[]{
    this.blank();
    const values:unknown[]=[];
    if(this.take("]")) return values;
    for(;;){
      values.push(this.value(depth+1));
      this.blank();
      if(this.take("]")) return values;
      if(!this.take(",")) this.fail("json_list","数组未结束或缺少逗号");
    }
  }

  private value(depth:number):unknown {
    this.blank();
    if(++this.items>12000||depth>48) this.fail("json_size","声明结构超过容量");
    if(this.take("{")) return this.body(depth);
    if(this.take("[")) return this.list(depth);
    if(this.text[this.index]==='"') return this.string();
    for(const [word,value] of [["true",true],["false",false],["null",null]] as const){
      if(this.text.startsWith(word,this.index)){
        this.index+=word.length;
        return value;
      }
    }
    numeric.lastIndex=this.index;
    const match=numeric.exec(this.text);
    if(!match) this.fail("json_value","未识别的声明数据");
    this.index=numeric.lastIndex;
    const number=Number(match[0]);
    if(!Number.isFinite(number)) this.fail("json_number","声明数字无法表示");
    return number;
  }

  all(){
    const value=this.value(0);
    this.blank();
    if(this.index!==this.text.length) this.fail("json_extra","声明包含额外数据");
    return value;
  }
}

export function parseJson(text:string,at:number){
  return new StrictJson(text,at).all();
}
