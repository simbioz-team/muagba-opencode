import assert from "node:assert/strict"
import {createHash} from "node:crypto"
import test from "node:test"
import {execFileSync} from "node:child_process"
import {correlate, stoppedHistory} from "../../src/orchestration/history.ts"

const user = {id:"dispatch",type:"user",text:"review",metadata:{dispatch:"dispatch"}}
const delivery = {id:user.id,digest:createHash("sha256").update(user.text).digest("hex")}
const answer = {type:"assistant",id:"answer",finish:"stop",content:[{type:"text",text:"changes needed"}]}
const idle = {id:"idle",type:"idle",outcome:"succeeded"}
const success = {outcome:"succeeded",answer:answer.id}
const read = {type:"tool",name:"read",state:{status:"error",input:{path:"node_modules"},
  error:{type:"tool.execution",message:"File not found: node_modules"}}}
const tools = (...content)=>({type:"assistant",id:"tools",finish:"tool-calls",content})
const source = "api/muagba-journal"
const notice = {type:"system",id:"notice",metadata:{notice:"instructions",instructionSources:[source],
  instructionDelta:{[source]:"a".repeat(64)}},
  text:'<context key="muagba-journal">\nКонтекст вырос до ~154k токенов. Обнови `docs/journal/`: что сделано, что осталось, следующий шаг.\n</context>'}
const update = {...notice,id:"update",text:'The context under "muagba-journal" changed and supersedes the previous value:\n'+notice.text.replace("154","467")}
const check = (...middle)=>correlate([user,...middle,answer,idle],[delivery])

test("stopped recovery pairs a background shell result with its original call only",async()=>{
  const directory=process.cwd(), base="a".repeat(40)
  const shellID="sh_1234",command="node --test"
  const start=tools({type:"tool",name:"shell",state:{status:"completed",input:{command},
    metadata:{status:"running",shellID}}})
  const output={id:"shell-end",type:"synthetic",description:command,
    metadata:{source:"shell",shellID,jobID:shellID,state:"completed",exit:0,truncated:false,outputLength:3},
    text:`<background-result kind="shell" id="${shellID}" state="completed" command="${command}">\nok\n\n</background-result>`}
  const stopped=(...middle)=>stoppedHistory([user,...middle,answer,idle],[delivery],directory,base)
  assert.equal(check(start,output),undefined)
  assert.deepEqual(await stopped(start,notice,output),success)
  const second=structuredClone(start)
  second.id="tools2"
  second.content[0].state.metadata.shellID="sh_second"
  const done={...output,id:"second-end",text:output.text.replace("sh_1234","sh_second"),
    metadata:{...output.metadata,shellID:"sh_second",jobID:"sh_second"}}
  assert.deepEqual(await stopped(start,second,done,output),success)
  assert.equal(check(start),undefined)
  assert.equal(await stopped(start),undefined)
  assert.equal(await stopped(start,second,output),undefined)
  for (const outcome of ["failed","interrupted"]) {
    const end={...idle,outcome}
    assert.equal(correlate([user,start,end],[delivery]),undefined)
    assert.equal(await stoppedHistory([user,start,second,output,end],[delivery],directory,base),undefined)
    const aborted={...tools(...start.content,{...read,state:{...read.state,error:{type:"aborted",message:"cancelled"}}}),
      finish:"error",error:{type:"aborted"}}
    assert.equal(await stoppedHistory([user,aborted,end],[delivery],directory,base),undefined)
  }
  for (const change of [{description:"other"},{text:output.text+"extra"},
    {metadata:{...output.metadata,source:"other"}},{metadata:{...output.metadata,shellID:"sh_other"}},
    {metadata:{...output.metadata,jobID:"sh_other"}},{metadata:{...output.metadata,state:"running"}},
    {metadata:{...output.metadata,truncated:true}},{metadata:{...output.metadata,outputLength:99}}])
    assert.equal(await stopped(start,{...output,...change}),undefined)
  assert.equal(await stopped(output,start),undefined)
  assert.equal(await stopped(start,output,{...output,id:"again"}),undefined)
  assert.equal(await stoppedHistory([user,start,output,idle],[delivery],directory,base),undefined)
})

test("stopped review interrupted before shell start requires terminal interrupted idle",async()=>{
  const directory=execFileSync("git",["rev-parse","--show-toplevel"],{encoding:"utf8"}).trim()
  const base=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim()
  const skipped={type:"tool",name:"shell",state:{status:"error",input:{command:"pwd"},
    error:{type:"tool.execution",message:"Command interrupted by the user before it started."}}}
  const aborted={...tools(skipped,skipped,skipped),finish:"error",error:{type:"aborted"}}
  const end={...idle,outcome:"interrupted"}
  const stopped=(...rows)=>stoppedHistory([user,...rows],[delivery],directory,base)
  assert.equal(correlate([user,aborted,end],[delivery]),undefined)
  assert.deepEqual(await stopped(aborted,end),{outcome:"interrupted",answer:undefined})
  for (const tail of [[],[idle],[{...idle,outcome:"failed"}],[answer,idle],[{...user,id:"other"},end]])
    assert.equal(await stopped(aborted,...tail),undefined)
  for (const part of [read,{...skipped,name:"read"},{...skipped,state:{status:"running"}},{type:"text",text:"ok"}])
    assert.equal(await stopped({...aborted,content:[skipped,part]},end),undefined)
})

test("Q-167: only stopped recovery recognizes an aborted tool and a verified AGENTS.md",async()=>{
  const git=(...args)=>execFileSync("git",args,{encoding:"utf8"})
  const directory=git("rev-parse","--show-toplevel").trim()
  const base=git("rev-parse","HEAD").trim()
  const path=directory+"/template/AGENTS.md"
  const instruction={id:"loaded",type:"synthetic",description:"Loaded template/AGENTS.md",
    metadata:{instruction:{paths:[path]}},text:`Instructions from: ${path}\n${git("show",base+":template/AGENTS.md")}`}
  const aborted={...tools({...read,state:{...read.state,error:{type:"aborted",message:"cancelled"}}}),
    finish:"error",error:{type:"aborted"}}
  const stopped=rows=>stoppedHistory(rows,[delivery],directory,base)
  const rows=[user,aborted,notice,instruction,answer,idle]
  assert.equal(correlate(rows,[delivery]),undefined)
  assert.deepEqual(await stopped(rows),success)
  for (const bad of [{...instruction,text:instruction.text+"extra"},
    {...instruction,metadata:{instruction:{paths:[directory+"/../AGENTS.md"]}}},
    {...instruction,description:"other"},{...user,id:"foreign"},
    {...aborted,error:{type:"other"}},{...aborted,content:[...aborted.content,{type:"tool",state:{status:"running"}}]}])
    assert.equal(await stopped([user,bad,answer,idle]),undefined)
  assert.equal(await stopped([user,aborted,idle]),undefined)
  assert.equal(await stopped([user,answer,instruction,idle]),undefined)
  assert.equal(await stopped([user,instruction,instruction,answer,idle]),undefined)
  assert.equal(await stopped([{...user,text:"different"},aborted,answer,idle]),undefined)
})

test("T-2678: only a standalone Code Mode catalogue update during the dispatch is tolerated",()=>{
  const key = "core/codemode"
  const metadata = {notice:"instructions",instructionSources:[key],instructionDelta:{[key]:"a".repeat(64)}}
  const catalog = {id:"catalog",type:"system",description:"Instructions updated: core/codemode",metadata,
    text:"Code Mode catalog updated.\n\nAdded or updated tools (replaces any earlier signature):\n- tools.example({\n}): Promise<void>"}
  assert.deepEqual(check(catalog,notice),success)
  for (const change of [{type:"user"},{text:"other"},{description:"other"},
    {metadata:{...metadata,instructionSources:[key,source]}},
    {metadata:{...metadata,instructionDelta:{[key]:"bad"}}},
    {metadata:{...metadata,instructionDelta:{...metadata.instructionDelta,other:"b"}}}])
    assert.equal(check({...catalog,...change}),undefined)
  assert.equal(correlate([user,answer,catalog,idle],[delivery]),undefined)
})

test("Q-159: terminal tool failures and journal updates are independent of Narta",()=>{
  for (const prefix of [[],["get_task"],["take_tool_request","take_task","get_task"]]) {
    const calls = prefix.map((name,i)=>({...tools({type:"tool",name:`narta-agent_${name}`,
      state:{status:"completed",input:{},content:[{type:"text",text:"ok"}]}}),id:`narta-${i}`}))
    for (const middle of [[],[tools(read)],[notice],[update],[tools(read),notice,update]])
      assert.deepEqual(check(...calls,...middle),success)
  }
})

test("unfinished or malformed calls, unknown instructions and mixed messages remain blocked",()=>{
  for (const state of [{status:"running"},{status:"pending"},{status:"error"},
    {...read.state,error:{}},{...read.state,input:null},{...read.state,error:{type:"tool.execution",message:""}}])
    assert.equal(check(tools(read,{...read,state})),undefined)
  for (const change of [{text:notice.text+"\nother"},{metadata:{}},
    {metadata:{...notice.metadata,instructionSources:[source,"other"]}},
    {metadata:{...notice.metadata,instructionDelta:{[source]:"a".repeat(64),other:"b"}}},
    {type:"user"},{id:answer.id}])
    assert.equal(check({...notice,...change}),undefined)
  assert.equal(check(notice,notice),undefined)
  assert.equal(check({...user,id:"foreign"}),undefined)
  assert.equal(correlate([{...user,text:"different"},tools(read),answer,idle],[delivery]),undefined)
  assert.equal(correlate([user,notice,answer,idle],[{...delivery,answerID:"old"}]),undefined)
})

test("an error is never a final response or a successful outcome",()=>{
  assert.equal(correlate([user,tools(read),idle],[delivery]),undefined)
  assert.equal(correlate([user,tools(read),answer],[delivery]),undefined)
  assert.equal(correlate([user,answer,notice,idle],[delivery]),undefined)
  for (const outcome of ["failed","interrupted"])
    assert.deepEqual(correlate([user,tools(read),notice,{...idle,outcome}],[delivery]),{outcome,answer:undefined})
})
