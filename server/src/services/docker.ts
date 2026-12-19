import Docker from 'dockerode'
import tar from 'tar-fs'
import ignore from '@balena/dockerignore'
import { PassThrough, Readable } from 'node:stream'
import { constants } from 'node:fs'
import { open, lstat, realpath } from 'node:fs/promises'
import { basename, join, resolve, relative } from 'node:path'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'

export const appName = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
export const deployment = z.strictObject({
  workspace_id:z.uuid(), app_name:appName, port:z.number().int().min(1).max(65535)
})
type Spec = z.infer<typeof deployment>
const network = 'paas-net'
const owner = 'viberun.workspace'
const containerName = (name:string)=>'viberun-app-'+name
export const fault = (statusCode:number)=>Object.assign(new Error(),{statusCode})

export async function contextDir(root:string,id:string){
  const path = join(resolve(root),z.uuid().parse(id))
  if(await realpath(path).catch(()=>null)!==path) throw fault(400)
  const file = await lstat(join(path,'Dockerfile')).catch(()=>null)
  if(!file?.isFile() || file.nlink!==1) throw fault(400)
  return path
}

async function buildContext(dir:string){
  const rules=(ignore as unknown as typeof ignore.default)({ignorecase:false})
  const file=await open(join(dir,'.dockerignore'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    .catch(e=>{if(e.code!=='ENOENT') throw e})
  if(file){
    try {
      const stat=await file.stat()
      if(!stat.isFile() || stat.nlink!==1 || stat.size>1048576) throw fault(400)
      rules.add(await file.readFile('utf8'))
    } finally {await file.close()}
  }
  return tar.pack(dir,{dereference:false,ignore:path=>{
    const file=basename(path)
    return ['.git','.pi','node_modules'].includes(file)||file==='.env'||file.startsWith('.env.')||
      (relative(dir,path)!=='Dockerfile' && rules.ignores(relative(dir,path)))
  }})
}

export function options(spec:Spec,domain:string):Docker.ContainerCreateOptions {
  const name = containerName(spec.app_name)
  const router = 'traefik.http.routers.'+name
  return {
    name, Image:name+':latest',
    Labels:{
      [owner]:spec.workspace_id,'viberun.app':spec.app_name,
      'traefik.enable':'true','traefik.docker.network':network,
      [router+'.rule']:'Host(`'+spec.app_name+'.'+domain+'`)',
      [router+'.entrypoints']:'websecure',[router+'.tls']:'true',
      [router+'.tls.certresolver']:'letsencrypt',[router+'.service']:name,
      ['traefik.http.services.'+name+'.loadbalancer.server.port']:String(spec.port)
    },
    HostConfig:{
      NetworkMode:network, Memory:512*1024*1024, NanoCpus:1e9, PidsLimit:100,
      RestartPolicy:{Name:'unless-stopped'}, SecurityOpt:['no-new-privileges'],
      LogConfig:{Type:'json-file',Config:{'max-size':'10m','max-file':'3'}}
    }
  }
}

export function unpack(buffer:Buffer) {
  const output:Buffer[]=[]
  for(let offset=0;offset+8<=buffer.length;){
    const end=offset+8+buffer.readUInt32BE(offset+4)
    output.push(buffer.subarray(offset+8,end))
    offset=end
  }
  return Buffer.concat(output).toString('utf8')
}

export class Apps {
  readonly events = new EventEmitter()
  private readonly locks = new Map<string,string>()
  private readonly docker = new Docker({socketPath:'/var/run/docker.sock'})
  constructor(private root:string, private domain:string, private hostMode:boolean) {}

  private async exclusive<T>(id:string,name:string,work:()=>Promise<T>) {
    if(this.locks.has(name)) throw fault(409)
    this.locks.set(name,id)
    try { return await work() } finally { this.locks.delete(name) }
  }

  private async lookup(id:string,name:string) {
    const info = await this.docker.getContainer(containerName(name)).inspect()
      .catch(e=>{if(e.statusCode!==404) throw e})
    if(!info) return
    if(info.Config.Labels[owner]!==id || info.Config.Labels['viberun.app']!==name) throw fault(409)
    return this.docker.getContainer(info.Id)
  }

  async list(id:string){
    const all = await this.docker.listContainers({all:true,filters:{label:[owner+'='+id]}})
    return all.map(c=>({name:c.Labels['viberun.app'],state:c.State,
      url:'https://'+c.Labels['viberun.app']+'.'+this.domain}))
  }

  async guardDelete(id:string){
    if([...this.locks.values()].includes(id) || (await this.list(id)).length) throw fault(409)
    if([...this.locks.values()].includes(id)) throw fault(409)
  }

  private async tail(c:Docker.Container){
    return unpack(await c.logs({stdout:true,stderr:true,tail:50,follow:false})).slice(-65536)
  }

  async follow(id:string,name:string){
    const c=await this.lookup(id,name)
    if(!c) throw fault(404)
    const stream=await c.logs({stdout:true,stderr:true,tail:50,follow:true}) as Readable
    const output=new PassThrough()
    output.setEncoding('utf8')
    stream.once('error',()=>output.destroy())
    stream.once('end',()=>output.end())
    output.once('close',()=>stream.destroy())
    this.docker.modem.demuxStream(stream,output,output)
    return output
  }

  async manage(id:string,name:string,action:'logs'|'start'|'stop'|'restart'|'destroy'){
    const work = async()=>{
      const container = await this.lookup(id,name)
      if(!container) throw fault(404)
      if(action==='logs') return {logs:await this.tail(container)}
      if(action==='destroy') await container.remove({force:true,v:true})
      else {
        const task = action==='start'?container.start():action==='stop'?container.stop():container.restart()
        await task.catch(e=>{if(e.statusCode!==304) throw e})
      }
      if(action!=='destroy'){
        const expected=action==='stop'?'exited':'running'
        for(let attempt=0;attempt<20;attempt++){
          const current=(await this.list(id)).find(c=>c.name===name)
          if(current?.state===expected) return {ok:true,state:expected}
          await sleep(100)
        }
        throw fault(409)
      }
      return {ok:true}
    }
    return action==='logs'?work():this.exclusive(id,name,work)
  }

  async deploy(input:unknown){
    const spec = deployment.parse(input)
    const {workspace_id:id,app_name:name,port} = spec
    return this.exclusive(id,name,async()=>{
      const dir = await contextDir(this.root,id)
      const old = await this.lookup(id,name)
      const opts = options(spec,this.domain)
      const emit = (type:string,data:object)=>this.events.emit(id,{type,app_name:name,...data})
      let history=''
      const log = (line:string)=>{
        history=(history+line).slice(-16384)
        emit('tool_log',{log:line})
      }
      const fail = (stage:string,logs:string)=>{
        const result={ok:false,stage,logs}
        emit('tool_end',result)
        return result
      }
      log('Building '+name+'\n')
      const archive = await buildContext(dir)
      const cancel = new AbortController()
      archive.on('error',err=>cancel.abort(err))
      try {
        const stream = await this.docker.buildImage(archive as unknown as NodeJS.ReadableStream,{
          t:opts.Image,rm:true,forcerm:true,
          abortSignal:AbortSignal.any([cancel.signal,AbortSignal.timeout(600000)])
        })
        const lines = createInterface({input:stream})
        for await(const line of lines){
          if(!line.trim()) continue
          const event=JSON.parse(line)
          if(event.error) return fail('build',history+event.error)
          if(event.stream || event.status) log(event.stream || event.status+'\n')
        }
        if(!(stream as any).complete) return fail('build',history+'Incomplete Docker response')
      } catch(e){
        return fail('build',history+String(e))
      } finally {archive.destroy()}
      await this.docker.getNetwork(network).inspect()
      if(old) await old.remove({force:true,v:true})
      let container:Docker.Container
      try {
        container=await this.docker.createContainer(opts)
        await container.start()
      } catch(e){return fail('start',String(e))}
      log('Checking HTTP readiness…\n')
      await sleep(3000)
      try {
        const host=this.hostMode
          ? (await container.inspect()).NetworkSettings.Networks[network].IPAddress
          : containerName(name)
        if(!host) throw Error('No network address')
        const response=await fetch('http://'+host+':'+port+'/',{
          signal:AbortSignal.timeout(5000),redirect:'manual'
        })
        await response.body?.cancel()
        if(response.status>=400) throw Error('HTTP '+response.status)
      } catch(e){
        const logs=await this.tail(container).catch(()=>history)
        return fail('health',String(e)+'\n'+logs)
      }
      const result={ok:true,url:'https://'+name+'.'+this.domain}
      emit('deploy_success',result)
      return result
    })
  }
}
