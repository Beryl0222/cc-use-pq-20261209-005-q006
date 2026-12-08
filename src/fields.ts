import { need } from "./wire.js";

export function object(raw:unknown,fields:string[],at=0){
  need(raw!==null&&typeof raw==="object"&&!Array.isArray(raw),"fields",at,"需要一条登记对象");
  const row=raw as {[name:string]:unknown};
  need(Object.keys(row).length===fields.length&&fields.every(name=>Object.hasOwn(row,name)),
    "fields",at,"存在缺少或未知的登记字段");
  return row;
}

export function id(raw:unknown,name:string,at=0){
  need(typeof raw==="string"&&/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(raw),name,at,"编号格式不正确");
  return raw;
}

export function note(raw:unknown,name:string,limit:number,at=0){
  need(typeof raw==="string"&&raw.trim()&&Array.from(raw).length<=limit&&
    !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(raw),name,at,"文字超出范围或含控制字符");
  return raw.normalize("NFC");
}

export function count(raw:unknown,name:string,from:number,to:number,at=0){
  need(typeof raw==="number"&&Number.isSafeInteger(raw)&&raw>=from&&raw<=to,name,at,"整数超出允许范围");
  return raw;
}

export function day(raw:unknown,at=0){
  need(typeof raw==="string"&&/^\d{4}-\d\d-\d\d$/.test(raw),"day",at,"日期需要年、月、日");
  const value=Date.parse(raw);
  need(Number.isFinite(value)&&new Date(value).toISOString().slice(0,10)===raw,"day",at,"登记日期无效");
  return raw;
}

export function list(raw:unknown,size:number,name:string,at=0){
  need(Array.isArray(raw)&&raw.length<=size,name,at,"登记列表超过允许容量");
  return raw as unknown[];
}

export function language(raw:unknown,at=0){
  need(typeof raw==="string"&&/^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(raw),"language",at,"语种编号无效");
  return raw;
}

export function distinct<T>(rows:T[],key:(row:T)=>string,group:string,at=0){
  const keys=rows.map(key);
  need(keys.length===new Set(keys).size,group,at,"同一登记条目重复出现");
  return rows;
}

export function checksum(raw:unknown,at=0){
  need(typeof raw==="string"&&/^[a-f0-9]{64}$/.test(raw),"checksum",at,"需要 64 字符的 SHA-256 摘要");
  return raw;
}

export function order(a:string,b:string){
  return a<b?-1:Number(a>b);
}
