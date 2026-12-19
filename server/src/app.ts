import { PiManager } from './services/pi-manager.js'
import { Apps, appName, deployment, fault } from './services/docker.js'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import limit from '@fastify/rate-limit'
import files from '@fastify/static'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { database, models, spaces, turns } from './db.js'
import { settings, vault } from './secrets.js'

const name = z.string().trim().min(1).max(100)
const workspace = z.strictObject({name, llmConfigId:z.uuid().nullable().optional()})
const model = z.strictObject({
  name, model:name,
  provider:z.enum(['Anthropic','OpenAI','DeepSeek','vLLM','OpenAI Compatible']),
  baseUrl:z.url({protocol:/^https?$/}).max(2048).refine(s=>{
    const u = new URL(s)
    return !u.username && !u.password && !u.search && !u.hash
  }),
  apiKey:z.string().trim().max(8192).optional(),
  isDefault:z.boolean().optional()
})
const digest = (s:string)=>createHash('sha256').update(s).digest()
const getId = (params:unknown)=>z.object({id:z.uuid()}).parse(params).id
function required<T>(value:T|undefined):T {
  if (!value) throw Object.assign(new Error(),{statusCode:404})
  return value
}

export function createApp(env:unknown) {
  const config = settings.parse(env)
  const db = database(config.DB_PATH)
  const keys = vault(config.MASTER_KEY)
  const app = Fastify({bodyLimit:32768})
  app.addHook('onClose',async()=>db.$client.close())
  app.register(jwt,{secret:config.JWT_SECRET,sign:{expiresIn:'8h',algorithm:'HS256'},verify:{algorithms:['HS256']}})
  app.register(limit,{global:false})
  app.setErrorHandler((err:any,_,reply)=>{
    const status = err instanceof z.ZodError ? 400 :
      err.code?.startsWith('SQLITE_CONSTRAINT') ? 409 :
      err.statusCode>=400 && err.statusCode<500 ? err.statusCode : 500
    reply.code(status).send({error:({400:'Invalid input',404:'Not found',409:'Duplicate name or invalid reference',429:'Too many attempts'} as Record<number,string>)[status] || 'Request failed'})
  })
  const apps = config.DOMAIN ? new Apps(config.WORKSPACES_DIR,config.DOMAIN,config.DOCKER_HOST_MODE==='1') : null
  const findSpace = (id:string)=>required(db.select().from(spaces).where(eq(spaces.id,id)).get())
  const pi=new PiManager(config.WORKSPACES_DIR,'data/sessions',config.PORT)
  app.addHook('preClose',async()=>pi.close())
  function selected(id:string){
    const space=findSpace(id)
    return db.select().from(models).where(space.llmConfigId?
      eq(models.id,space.llmConfigId):eq(models.isDefault,true)).get()
  }
  const revision=(m:typeof models.$inferSelect)=>digest(m.id+m.encrypted).toString('hex')
  const refresh=()=>pi.invalidate(id=>{
    const model=selected(id)
    return model && revision(model)
  })
  app.post('/internal/deploy',async(req,reply)=>{
    if(!apps) throw fault(503)
    if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress||'')) throw fault(403)
    const spec = deployment.parse(req.body)
    const id=spec.workspace_id
    const token=req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    const agent=!!token && pi.authorized(id,token)
    if(!agent){
      const user = await req.jwtVerify<{sub:string}>().catch(()=>null)
      if(user?.sub!=='admin') throw fault(401)
    }
    findSpace(id)
    const forward=(event:Record<string,unknown>)=>{
      if(agent && pi.authorized(id,token!) && event.app_name===spec.app_name) pi.deployment(id,event)
    }
    apps.events.on(id,forward)
    try {
      const result = await apps.deploy(spec)
      return reply.code(result.ok?200:502).send(result)
    } finally {apps.events.off(id,forward)}
  })
  app.get('/health',()=>({ok:true}))
  app.register(async api=>{
    api.addHook('onRequest',async(_,reply)=>{reply.header('Cache-Control','no-store')})
    api.post('/login',{config:{rateLimit:{max:8,timeWindow:'1 minute'}}},async(req,reply)=>{
      const {password} = z.strictObject({password:z.string().max(512)}).parse(req.body)
      if(!timingSafeEqual(digest(password),digest(config.ADMIN_PASSWORD)))
        return reply.code(401).send({error:'Unauthorized'})
      return {token:await reply.jwtSign({sub:'admin'})}
    })
    api.register(async secure=>{
      secure.addHook('onRequest',async(req,reply)=>{
        try {
          const user = await req.jwtVerify<{sub:string}>()
          if(user.sub==='admin') return
        } catch {}
        return reply.code(401).send({error:'Unauthorized'})
      })
      secure.get('/workspaces/:id/chat',req=>{
        const id=findSpace(getId(req.params)).id
        const rows=db.select().from(turns).where(eq(turns.workspaceId,id)).orderBy(desc(turns.id)).limit(50).all()
        return rows.reverse().map(row=>JSON.parse(keys.open('chat:'+id,row.encrypted)))
      })
      if(apps){
        secure.post('/workspaces/:id/chat',async(req,reply)=>{
          const id=getId(req.params)
          const {message}=z.strictObject({message:z.string().trim().min(1).max(30000)}).parse(req.body)
          const m=selected(id)
          if(!m) return reply.code(409).send({error:'Configure a model first'})
          const res=reply.raw
          const events:Record<string,unknown>[]=[]
          const time=Date.now()
          let remaining=256*1024
          const cancel=pi.prompt(id,{
            id:m.id,model:m.model,provider:m.provider,baseUrl:m.baseUrl,
            key:keys.open(m.id,m.encrypted),revision:revision(m)
          },message,event=>{
            const size=JSON.stringify(event).length
            if(size<=remaining || event.type==='done'||event.type==='deploy_success'){
              const last=events.at(-1)
              if(event.type==='text_delta' && last?.type==='text_delta') last.delta=String(last.delta)+event.delta
              else events.push(event)
              remaining-=size
            }else remaining=-1
            if(res.destroyed || res.writableEnded) return
            res.write('data: '+JSON.stringify(event)+'\n\n')
            if(res.writableLength>4194304) res.destroy()
          },()=>{
            try {
              const payload=JSON.stringify({message,time,events,truncated:remaining<0})
              db.insert(turns).values({workspaceId:id,encrypted:keys.seal('chat:'+id,payload)}).run()
            } catch {app.log.error('Chat history write failed')}
            res.end()
          })
          reply.hijack()
          res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no'})
          res.write(': ready\n\n')
          const ping=setInterval(()=>res.write(': ping\n\n'),15000)
          res.once('close',()=>{clearInterval(ping);cancel()})
        })
        secure.post('/workspaces/:id/stop',req=>{
          pi.stop(findSpace(getId(req.params)).id)
          return {ok:true}
        })
        const base = '/workspaces/:id/apps'
        const spaceId = (params:unknown)=>findSpace(getId(params)).id
        secure.get(base,req=>apps.list(spaceId(req.params)))
        secure.get(base+'/events',(req,reply)=>{
          const id=spaceId(req.params)
          reply.hijack()
          const res=reply.raw
          res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no'})
          const send=(event:object)=>{
            if(!res.write('data: '+JSON.stringify(event)+'\n\n')) res.end()
          }
          apps.events.on(id,send)
          const heartbeat=setInterval(()=>res.write(': ping\n\n'),15000)
          res.once('close',()=>{clearInterval(heartbeat);apps.events.off(id,send)})
          res.write(': ready\n\n')
        })
        const route=base+'/:name'
        const getName=(params:unknown)=>z.object({name:appName}).parse(params).name
        secure.get(route+'/logs/stream',async(req,reply)=>{
          const logs=await apps.follow(spaceId(req.params),getName(req.params))
          reply.hijack()
          const res=reply.raw
          res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no'})
          res.flushHeaders()
          res.once('close',()=>logs.destroy())
          logs.once('close',()=>res.end())
          logs.on('data',log=>{
            if(!res.write('data: '+JSON.stringify({log})+'\n\n')) res.end()
          })
        })
        secure.get(route+'/logs',req=>apps.manage(spaceId(req.params),getName(req.params),'logs'))
        for(const action of ['start','stop','restart'] as const){
          secure.post(route+'/'+action,req=>apps.manage(spaceId(req.params),getName(req.params),action))
        }
        secure.delete(route,req=>apps.manage(spaceId(req.params),getName(req.params),'destroy'))
      }
      secure.get('/workspaces',()=>db.select().from(spaces).all())
      secure.get('/workspaces/:id',req=>findSpace(getId(req.params)))
      secure.post('/workspaces',(req,reply)=>{
        const data = workspace.parse(req.body)
        const id=randomUUID()
        const row=db.transaction(tx=>{
          const value=tx.insert(spaces).values({...data,id}).returning().get()
          if(apps) mkdirSync(join(config.WORKSPACES_DIR,id),{recursive:true,mode:0o700})
          return value
        })
        return reply.code(201).send(row)
      })
      secure.patch('/workspaces/:id',req=>{
        const data = workspace.partial().refine(v=>Object.keys(v).length>0).parse(req.body)
        const row=required(db.update(spaces).set(data).where(eq(spaces.id,getId(req.params))).returning().get())
        refresh()
        return row
      })
      secure.delete('/workspaces/:id',async(req,reply)=>{
        if(apps) await apps.guardDelete(findSpace(getId(req.params)).id)
        pi.stop(getId(req.params))
        required(db.delete(spaces).where(eq(spaces.id,getId(req.params))).returning().get())
        return reply.code(204).send()
      })

      function present({encrypted,...row}:typeof models.$inferSelect) {
        const raw = keys.open(row.id,encrypted)
        return {...row,apiKeyMasked:raw ? '••••••••'+(raw.length>8?raw.slice(-4):'') : ''}
      }
      const findModel = (id:string)=>required(db.select().from(models).where(eq(models.id,id)).get())
      function resolveKey(old:typeof models.$inferSelect|undefined,fields:{baseUrl:string,provider:string},key?:string){
        if(key!==undefined) return key
        if(!old) return ''
        if(old.baseUrl!==fields.baseUrl || old.provider!==fields.provider) throw fault(400)
        return keys.open(old.id,old.encrypted)
      }
      secure.post('/llm-configs/test',async(req,reply)=>{
        const data=model.extend({id:z.uuid().optional()}).parse(req.body)
        const key=resolveKey(data.id?findModel(data.id):undefined,data,data.apiKey)
        if(!key && data.provider!=='vLLM') throw fault(400)
        const anthropic=data.provider==='Anthropic'
        const base=data.baseUrl.replace(/\/+$/,'')
        const endpoint=anthropic ? base.replace(/\/v1$/,'')+'/v1/messages' : base+'/chat/completions'
        const start=Date.now()
        try {
          const response=await fetch(endpoint,{
            method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
            headers:{'content-type':'application/json',...(anthropic?
              {'x-api-key':key,'anthropic-version':'2023-06-01'}:
              {Authorization:'Bearer '+(key||'local-vllm')})},
            body:JSON.stringify({model:data.model,messages:[{role:'user',content:'Say OK'}],max_tokens:8})
          })
          if(!response.ok){
            await response.body?.cancel()
            return reply.code(502).send({error:'模型请求失败 · HTTP '+response.status})
          }
          const json=await response.json() as {content?:unknown[],choices?:unknown[]}
          if(!(anthropic?json.content:json.choices)?.length) throw Error()
          return {ms:Date.now()-start}
        }catch{return reply.code(502).send({error:'连接失败，请检查地址、模型、密钥和响应格式'})}
      })
      function save(body:unknown,id?:string) {
        const saved=db.transaction(tx=>{
          const old = id ? findModel(id) : undefined
          const changes = model.partial().parse(body)
          const data = model.parse({
            name:old?.name, model:old?.model, provider:old?.provider, baseUrl:old?.baseUrl,
            ...changes
          })
          const {apiKey,isDefault,...fields} = data
          const raw = resolveKey(old,fields,apiKey)
          if(!raw && fields.provider!=='vLLM') throw Object.assign(new Error(),{statusCode:400})
          const makeDefault = !!(isDefault || old?.isDefault || !tx.select().from(models).get())
          if(makeDefault) tx.update(models).set({isDefault:false}).where(eq(models.isDefault,true)).run()
          const key = id ?? randomUUID()
          const row = {...fields,id:key,isDefault:makeDefault,encrypted:keys.seal(key,raw)}
          if(old) tx.update(models).set(row).where(eq(models.id,key)).run()
          else tx.insert(models).values(row).run()
          return present(row)
        })
        refresh()
        return saved
      }
      secure.get('/llm-configs',()=>db.select().from(models).all().map(present))
      secure.get('/llm-configs/:id',req=>present(findModel(getId(req.params))))
      secure.post('/llm-configs',(req,reply)=>reply.code(201).send(save(req.body)))
      secure.patch('/llm-configs/:id',req=>save(req.body,getId(req.params)))
      secure.delete('/llm-configs/:id',(req,reply)=>{
        db.transaction(tx=>{
          const row = required(tx.delete(models).where(eq(models.id,getId(req.params))).returning().get())
          const next = tx.select().from(models).get()
          if(row.isDefault && next) tx.update(models).set({isDefault:true}).where(eq(models.id,next.id)).run()
        })
        refresh()
        return reply.code(204).send()
      })
    })
  },{prefix:'/api'})
  const root = fileURLToPath(new URL('../../web/dist/',import.meta.url))
  if(existsSync(root)) app.register(files,{root})
  return app
}
