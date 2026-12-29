import assert from "node:assert/strict"
import {createHash} from "node:crypto"
import test from "node:test"
import {correlate} from "../../src/orchestration/history.ts"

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
