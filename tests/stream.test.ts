import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { parseJson,IntakeError,Reader } from "../src/wire.js";
import { fromRecord } from "../src/declaration.js";
import { ledger,parse,sample,wire,frame,start,end,tea,temporary,put } from "./support.js";
import { configuration,intake } from "../src/input.js";
import { reportDigest } from "../src/history.js";

test("内嵌对象、数组、换行和中文在任意切点后都得到相同记录",()=>{
  const expected=[{a:"甲说 \"你好\"",other:[{nested:true},[null,"林"]],sequence:1},{payload:"乙"}];
  const bytes=wire(expected,true);
  const whole=parse(bytes,[]);
  for(let cut=0;cut<=bytes.length;cut++){
    assert.deepEqual(parse(bytes,[cut,cut]),whole,"offset "+cut);
  }
  const all=Array.from({length:bytes.length-1},(_,i)=>i+1);
  assert.deepEqual(parse(bytes,all),whole);
  assert.deepEqual(whole.map(row=>JSON.parse(JSON.stringify(row.value))),expected);
  assert.equal(whole[0].bytes.from,0);
  assert.equal(whole[0].bytes.to,whole[1].bytes.from);
  assert.equal(whole[1].bytes.to,bytes.length);
  for(const row of whole){
    const body=bytes.subarray(row.body.from,row.body.to);
    assert.equal(row.hash,createHash("sha256").update(body).digest("hex"));
    assert.equal(bytes[row.body.from-1],30);
    assert.equal(bytes[row.bytes.to-1],10);
  }
});

test("转义和字符串中的括号不改变分帧，后缀空白不改变正文哈希",()=>{
  const text='{"a":"} [ \\\" \\\\","b":{"k":5},"c":"\\u4f60"}';
  const raw=frame(text);
  const [item]=parse(raw,[1,4,13,28]);
  assert.equal(raw.subarray(item.body.from,item.body.to).toString(),text);
  assert.deepEqual(JSON.parse(JSON.stringify(item.value)),JSON.parse(text));
  assert.equal(item.body.from,1);
  assert.equal(item.body.to,raw.length-1);
  const [padded]=parse(Buffer.from("\x1e"+text+" \t\r\n"),[10,14]);
  assert.equal(padded.hash,item.hash);
  assert.equal(padded.bytes.to-item.bytes.to,3);
});

test("重复键经过转义也拒绝，中文前缀的位置以原始字节计算",()=>{
  const raw=frame('{"名":"城","k":1,"\\u006b":2}');
  for(const cuts of [[],[1,3,10],[4,9,15,21]]){
    assert.throws(()=>parse(raw,cuts),(e:unknown)=>e instanceof IntakeError&&e.code==="json_duplicate"&&
      e.at===1+Buffer.byteLength('{"名":"城","k":1,"\\u006b"'));
  }
  const model=parseJson('{"__proto__":{"value":7}}',0) as Record<string,unknown>;
  assert.equal(Object.getPrototypeOf(model),null);
  assert.equal(Object.hasOwn(model,"__proto__"),true);
});

test("不同读取长度给出相同失败类型，报错以后停止扫描",()=>{
  const invalid:Array<[Buffer,string]>=[
    [Buffer.from("{}\n"),"marker"],
    [frame("[]"),"root"],
    [frame('{"a":[}'),"brace"],
    [frame('{"a":3}x'),"suffix"],
    [frame('{"a":1e9999}'),"json_number"],
    [frame('{"a":1,}'),"json_key"],
    [frame('{"a":"\\ud800"}'),"json_string"],
    [frame('{"a":}'),"json_value"],
    [frame('{"a":"hello\nworld"}'),"string"],
    [Buffer.concat([Buffer.from('\x1e{"a":"'),Buffer.from([0xc1]),Buffer.from('"}\n')]),"utf8"],
    [Buffer.from('\x1e{"a":true}'),"truncated"],
    [frame('{"a":'+'['.repeat(50)+'0'+']'.repeat(50)+'}'),"depth"],
    [frame('{"a":"'+'x'.repeat(65536)+'"}'),"length"],
  ];
  for(const [input,code] of invalid){
    let first:number|undefined;
    for(const width of [1,3,29,65545]){
      const reader=new Reader();
      assert.throws(()=>{
        for(let i=0;i<input.length;i+=width) reader.push(input.subarray(i,i+width),()=>assert.fail("unexpected emission"));
        reader.finish();
      },(e:unknown)=>{
        assert.ok(e instanceof IntakeError);
        assert.equal(e.code,code);
        first??=e.at;
        assert.equal(e.at,first);
        return true;
      });
      assert.throws(()=>reader.push(frame("{}"),()=>{}),/已停止/);
    }
  }
});

test("完整语法还须符合声明批次的业务约定",async()=>{
  const {scope}=await sample();
  assert.throws(()=>ledger(scope,wire([tea()])),(e:unknown)=>e instanceof IntakeError&&e.code==="open");
  assert.throws(()=>ledger(scope,wire([start(),tea(),end("B")])),/封口与声明批次/);
  assert.throws(()=>ledger(scope,wire([start(),tea(),end("A",0)])),/封口计数/);
  assert.throws(()=>ledger(scope,wire([start(),start("B")])),/仍未封口/);
  assert.throws(()=>ledger(scope,wire([start(),tea()])),/尚未封口/);
  assert.throws(()=>ledger(scope,wire([start("A","Board","2026-02-30")])),/日期无效/);
  assert.throws(()=>ledger(scope,wire([start(),tea({labels:[]}),end()])),/至少登记/);
  assert.throws(()=>ledger(scope,wire([start(),tea({grams:0}),end()])),/整数超出/);
  assert.throws(()=>fromRecord(parse(frame('{"type":"void"}'),[])[0]),/未知的声明/);
});

test("坏尾可定位，旧有效批次保持一致且不改变当前台账",async()=>{
  const {scope}=await sample();
  await temporary(async dir=>{
    const full=wire([start(),tea(),end()]);
    const suffix=wire([start("Next","Board","2026-12-08",2),tea({lot:"Later",grams:2}),end("Next")]);
    const material=await put(dir,"flow",Buffer.concat([full,suffix.subarray(0,-1)]));
    const a=await intake(material,scope,1,true);
    const b=await intake(material,scope,4096,true);
    assert.equal(a.failure?.code,"truncated");
    assert.equal(a.ledger.items().length,1);
    assert.equal(a.ledger.records().length,1);
    assert.equal(a.ledger.records()[0].range.to,full.length);
    assert.equal(reportDigest(a),reportDigest(b));
    await assert.rejects(intake(material,scope,19,false),/残缺/);
    await assert.rejects(intake(material,scope,0,false),/整数超出/);
    await assert.rejects(configuration(await put(dir,"conf",Buffer.from([0xfa]))),/无效文字/);
    await assert.rejects(configuration(await put(dir,"huge"," ".repeat(120)),100),/不过量/);
  });
});
