import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { PiManager, provider } from '../src/services/pi-manager.js'

const model={id:randomUUID(),key:'test-key-credential',model:'test',provider:'Anthropic',baseUrl:'https://example.test',revision:'1'}
test('agent provider configuration only injects allowlisted env',()=>{
  for(const name of ['Anthropic','OpenAI','DeepSeek','vLLM','OpenAI Compatible']){
    const {env,config}=provider({...model,provider:name},randomUUID(),8080)
    assert.equal(Object.keys(env).length,6)
    assert(Object.keys(env).every(k=>['HOME','PATH','PAAS_WORKSPACE_ID','PAAS_INTERNAL_URL'].includes(k)||/^(ANTHROPIC|OPENAI|DEEPSEEK)_(API_KEY|BASE_URL)$/.test(k)))
    assert(!JSON.stringify(config).includes(model.key))
    assert.equal(config.providers.viberun.api,name==='Anthropic'?'anthropic-messages':'openai-completions')
  }
})

test('RPC handles split records, concurrent workspaces, redaction, recycle and stop',{timeout:6000},async t=>{
  const children:ChildProcess[]=[]
  const tokens:string[]=[]
  const pool=new PiManager('','',8080,200,(_root,_sessions,_port,_id,_model,token)=>{
    const child=spawn(process.execPath,['-e',`
      process.stdin.on('data',chunk=>{
        const {message}=JSON.parse(chunk)
        if(message==='hold')return
        const line=JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:message}})
        process.stdout.write(line.slice(0,15))
        setTimeout(()=>console.log(line.slice(15)+'\\n'+JSON.stringify({type:'agent_settled'})),5)
      })
    `],{detached:true,env:{}})
    children.push(child)
    tokens.push(token)
    return child
  })
  t.after(()=>pool.close())
  const a=randomUUID(),b=randomUUID()
  const out:Record<string,unknown>[]=[]
  const ask=(id:string,message:string)=>new Promise<void>(resolve=>pool.prompt(id,model,message,e=>out.push(e),resolve))
  const holding=ask(a,'hold')
  assert(pool.authorized(a,tokens[0]))
  assert(!pool.authorized(b,tokens[0]))
  await assert.rejects(ask(a,'busy'),{statusCode:409})
  await ask(b,'foo\u2028'+model.key)
  assert.equal(out[0].delta,'foo\u2028[redacted]')
  assert(!pool.authorized(b,tokens[1]))
  await ask(b,'again')
  assert.equal(children.length,2)
  pool.invalidate(id=>id===a?'2':'1')
  await holding
  assert.equal(out.at(-1)?.status,'stopped')
  const [code,signal]=await once(children[1],'exit')
  assert.equal(code,null)
  assert.equal(signal,'SIGTERM')
})
