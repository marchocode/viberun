import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import SQLite from 'better-sqlite3'
import { createApp } from '../src/app.js'
import { vault } from '../src/secrets.js'

const env = {ADMIN_PASSWORD:'testing-only-pass',MASTER_KEY:'02'.repeat(32),JWT_SECRET:'03'.repeat(32),DB_PATH:':memory:'}
test('AES-GCM round trip and row binding',()=>{
  const keys = vault(env.MASTER_KEY)
  const value = keys.seal('a','example')
  assert.notEqual(value,keys.seal('a','example'))
  assert.equal(keys.open('a',value),'example')
  assert.throws(()=>keys.open('b',value))
  const bytes = Buffer.from(value,'base64')
  bytes[15]^=1
  assert.throws(()=>keys.open('a',bytes.toString('base64')))
})
test('protected routes and login limit',async t=>{
  const app = createApp(env)
  t.after(()=>app.close())
  for(const url of ['/api/workspaces','/api/llm-configs']){
    assert.equal((await app.inject({url})).statusCode,401)
    assert.equal((await app.inject({url,headers:{authorization:'Bearer invalid'}})).statusCode,401)
  }
  for(let i=0;i<9;i++){
    const res = await app.inject({method:'POST',url:'/api/login',payload:{password:'bad'}})
    assert.equal(res.statusCode,i===8?429:401)
  }
})
test('model and workspace lifecycle, rollback, persistence and key masking',async t=>{
  const dir = mkdtempSync(join(tmpdir(),'viberun-'))
  const config = {...env,DB_PATH:join(dir,'db.sqlite')}
  let app = createApp(config)
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true})})
  const login = await app.inject({method:'POST',url:'/api/login',payload:{password:env.ADMIN_PASSWORD}})
  const headers = {authorization:'Bearer '+login.json().token}
  const apiKey='test-private-value-9876'
  async function call(method:'POST'|'GET'|'PATCH'|'DELETE',path:string,payload?:object,status=200){
    const res = await app.inject({method,url:'/api/'+path,headers,payload})
    assert.equal(res.statusCode,status,method+' '+path+' '+res.body)
    assert(!res.body.includes(apiKey))
    return res.body && res.json()
  }
  const data = {name:'test',model:'test',baseUrl:'https://example.org/v1',provider:'OpenAI',apiKey}
  const a = await call('POST','llm-configs',data,201)
  assert(a.isDefault)
  assert.equal(a.apiKeyMasked,'••••••••9876')
  const raw = new SQLite(config.DB_PATH,{readonly:true})
  const row = raw.prepare('select api_key_encrypted from llm_configs').get() as any
  raw.close()
  assert.equal(vault(env.MASTER_KEY).open(a.id,row.api_key_encrypted),apiKey)
  const b = await call('POST','llm-configs',{...data,name:'local',provider:'vLLM',apiKey:''},201)
  await call('PATCH','llm-configs/'+b.id,{isDefault:true})
  await call('POST','llm-configs',{...data,isDefault:true},409)
  assert((await call('GET','llm-configs/'+b.id)).isDefault)
  const w = await call('POST','workspaces',{name:'project'},201)
  await call('PATCH','workspaces/'+w.id,{llmConfigId:b.id,name:'renamed'})
  await app.close()
  app = createApp(config)
  assert.equal((await call('GET','workspaces'))[0].llmConfigId,b.id)
  await call('DELETE','llm-configs/'+b.id,undefined,204)
  assert((await call('GET','llm-configs'))[0].isDefault)
  assert.equal((await call('GET','workspaces/'+w.id)).llmConfigId,null)
  await call('PATCH','workspaces/'+w.id,{llmConfigId:b.id},409)
  await call('DELETE','workspaces/'+w.id,undefined,204)
  await call('GET','workspaces/'+w.id,undefined,404)
})

test('chat history is authenticated, scoped and deleted with its workspace',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'viberun-'))
  const DB_PATH=join(dir,'test.sqlite')
  const app=createApp({...env,DB_PATH})
  const db=new SQLite(DB_PATH)
  t.after(async()=>{db.close();await app.close();rmSync(dir,{recursive:true})})
  const login=await app.inject({method:'POST',url:'/api/login',payload:{password:env.ADMIN_PASSWORD}})
  const headers={authorization:'Bearer '+login.json().token}
  const create=async(name:string)=>(await app.inject({method:'POST',url:'/api/workspaces',headers,payload:{name}})).json().id
  const one=await create('one'),two=await create('two')
  const row={message:'private',time:Date.now(),events:[{type:'done',status:'ok'}]}
  db.prepare('INSERT INTO chat_turns(workspace_id,payload) VALUES(?,?)').run(one,vault(env.MASTER_KEY).seal('chat:'+one,JSON.stringify(row)))
  const url='/api/workspaces/'+one
  assert.equal((await app.inject({url:url+'/chat'})).statusCode,401)
  assert.deepEqual((await app.inject({url:url+'/chat',headers})).json(),[row])
  assert.deepEqual((await app.inject({url:'/api/workspaces/'+two+'/chat',headers})).json(),[])
  assert.equal((await app.inject({method:'DELETE',url,headers})).statusCode,204)
  assert.equal(db.prepare('SELECT * FROM chat_turns').all().length,0)
})

test('changing the endpoint cannot reuse an encrypted provider credential',async t=>{
  const app=createApp(env)
  t.after(()=>app.close())
  const login=await app.inject({method:'POST',url:'/api/login',payload:{password:env.ADMIN_PASSWORD}})
  const headers={authorization:'Bearer '+login.json().token}
  const data={name:'test',model:'flash',provider:'DeepSeek',baseUrl:'https://example.org'}
  const url='/api/llm-configs'
  const {id}=(await app.inject({method:'POST',url,headers,payload:{...data,apiKey:'private-key-0123'}})).json()
  const baseUrl='https://other.invalid'
  assert.equal((await app.inject({method:'POST',url:url+'/test',headers,payload:{...data,id,baseUrl}})).statusCode,400)
  assert.equal((await app.inject({method:'PATCH',url:url+'/'+id,headers,payload:{baseUrl}})).statusCode,400)
})
