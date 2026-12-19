import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { once } from 'node:events'

const app='pi-'+randomUUID().slice(0,8)
const key=randomUUID()
const calls=[]
const model=createServer(async(req,res)=>{
  let body=''
  for await(const data of req) body+=data
  const request=JSON.parse(body)
  calls.push({request,auth:req.headers.authorization})
  const n=calls.length
  console.log('Model request',n,req.url,request.model)
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({
    id:'chatcmpl-'+n,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),
    model:request.model,choices:[{index:0,delta,finish_reason}]
  })+'\n\n')
  send({role:'assistant'})
  const tools=[
    ['bash',{command:'npm --version && test "$PWD" = "/workspaces/$PAAS_WORKSPACE_ID" && test ! -e /var/run/docker.sock && test ! -e /app/server/.env && test ! -e /app/server/data/control.sqlite && test ! -e /opt/viberun-p3/app/server/.env && test -z "$MASTER_KEY$JWT_SECRET$ADMIN_PASSWORD" && echo isolation-ok'}],
    ['write',{path:'Dockerfile',content:'FROM busybox:1.37\nRUN mkdir /www && echo hello >/www/index.html\nCMD ["sh","-c","echo healthy-marker; exec httpd -f -p 0.0.0.0:8080 -h /www"]\n'}],
    ['deploy_app',{app_name:app,port:9090}],
    ['deploy_app',{app_name:app,port:8080}]
  ]
  if(n===7) return
  if(n<=tools.length){
    const [name,args]=tools[n-1]
    send({tool_calls:[{index:0,id:'call_'+n,type:'function',function:{name,arguments:JSON.stringify(args)}}]})
    send({},'tool_calls')
  } else {
    send({content:'verified-'+n})
    send({},'stop')
  }
  res.end('data: [DONE]\n\n')
})
model.listen(0,'127.0.0.1')
await once(model,'listening')
const origin='http://127.0.0.1:'+ (process.env.PORT || '8080') +'/api'
const headers={}
async function api(path,data,method=data?'POST':'GET'){
  const res=await fetch(origin+path,{method,headers:data?{...headers,'Content-Type':'application/json'}:headers,
    body:JSON.stringify(data),signal:AbortSignal.timeout(45000)})
  if(!res.ok) throw Error(path+' '+res.status+' '+await res.text())
  if(res.status===204)return
  if(!path.endsWith('/chat'))return res.json()
  const text=await res.text()
  const events=text.split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)))
  console.log(events.map(e=>e.type==='tool_start'?e.name:e.type==='done'?e.status:e.type).join(' '))
  for(const e of events)if(e.type==='error')console.log(e.message.replaceAll(key,'***'))
  assert(!text.includes(key))
  return events
}
let ws,config
try {
  headers.Authorization='Bearer '+(await api('/login',{password:process.env.ADMIN_PASSWORD})).token
  config=await api('/llm-configs',{name:app,model:'test-model',provider:'OpenAI Compatible',apiKey:key,
    baseUrl:'http://127.0.0.1:'+model.address().port+'/v1'})
  ws='/workspaces/'+(await api('/workspaces',{name:app,llmConfigId:config.id})).id
  const events=await api(ws+'/chat',{message:'Build '+app})
  assert(events.some(e=>e.type==='deploy_success'))
  assert(events.some(e=>e.type==='tool_end' && e.name==='deploy_app' && !e.ok))
  assert(events.some(e=>e.type==='tool_end' && e.name==='deploy_app' && e.ok))
  assert(events.some(e=>e.delta==='verified-5'))
  assert.equal(calls[0].auth,'Bearer '+key)
  assert(calls[0].request.tools.some(t=>t.function.name==='deploy_app'))
  assert(JSON.stringify(calls[1].request.messages.at(-1)).includes('isolation-ok'))
  assert(JSON.stringify(calls[3].request.messages.at(-1)).includes('healthy-marker'))
  assert(JSON.stringify(calls[4].request.messages.at(-1)).includes('https://'+app+'.'))
  await api('/llm-configs/'+config.id,{apiKey:key+'2',model:'second-model'},'PATCH')
  const next=await api(ws+'/chat',{message:'Resume'})
  assert(next.some(e=>e.delta==='verified-6'))
  assert.equal(calls[5].auth,'Bearer '+key+'2')
  assert.equal(calls[5].request.model,'second-model')
  assert(JSON.stringify(calls[5].request.messages).includes('verified-5'))
  const pending=api(ws+'/chat',{message:'Wait'})
  for(let i=0;calls.length<7&&i<100;i++)await new Promise(r=>setTimeout(r,50))
  await api(ws+'/stop',undefined,'POST')
  assert.equal((await pending).at(-1).status,'stopped')
  console.log('Agent smoke passed')
} finally {
  if(ws){
    for(const item of await api(ws+'/apps'))await api(ws+'/apps/'+item.name,undefined,'DELETE')
    await api(ws,undefined,'DELETE')
  }
  if(config)await api('/llm-configs/'+config.id,undefined,'DELETE')
  model.close()
  model.closeAllConnections()
}
