import {test} from "node:test"
import assert from "node:assert/strict"
import {migrate,nativeGrant} from "../migrate-unlisted.mjs"

const row={id:"psv_123",projectID:"project",action:"muagba_unlisted",resource:"shell:fixturecli *"}
test("preview and migrate only an explicitly selected project permission",()=>{
  const rows=[{...row},{...row,id:"psv_456",projectID:"other"},{...row,id:"psv_999",action:"shell",resource:"git version *"}]
  const api=(method,url,body)=>{
    if(method==="get") return structuredClone(rows)
    assert.equal(method,"patch")
    assert.equal(url,"/api/permission/saved/psv_123")
    Object.assign(rows[0],body)
  }
  const proposed={action:"shell",resource:"fixturecli *"}
  assert.deepEqual(migrate("project",undefined,api),[{id:row.id,proposed}])
  assert.deepEqual(rows[0],row)
  assert.throws(()=>migrate("project","psv_456",api))
  assert.deepEqual(migrate("project",row.id,api),proposed)
  assert.deepEqual(migrate("project",undefined,api),[])
  assert.throws(()=>migrate("project",row.id,api))
  assert.deepEqual(nativeGrant({...row,resource:"tool:fixture_read"}),{action:"fixture_read",resource:"*"})
  assert.deepEqual(nativeGrant({...row,resource:"tool:muagba_route"}),{action:"muagba_route",resource:"*"})
})
test("private arguments, reserved actions and wildcards never become native grants",()=>{
  for(const resource of ["shell:*","shell:a secret *","tool:*","tool:edit","tool:shell","tool:muagba_project_operation",
    "tool:external_directory","tool:read","tool:fixture\n","shell:a *\n"])
    assert.equal(nativeGrant({...row,resource}),undefined)
  assert.throws(()=>migrate("../project",undefined,()=>assert.fail()))
  assert.throws(()=>migrate("global",undefined,()=>assert.fail()))
})
test("failed, duplicate or revoked migrations do not recreate approvals",()=>{
  assert.throws(()=>migrate("project",row.id,()=>[]),/Нет переносимого/)
  assert.throws(()=>migrate("project",row.id,()=>[row,{...row,...nativeGrant(row)}]),/уже существует/)
  assert.throws(()=>migrate("project",row.id,()=>[row]),/Проверьте/)
  assert.throws(()=>migrate("project",row.id,()=>{throw Error("offline")}),/offline/)
})
