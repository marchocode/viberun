import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Writable } from 'node:stream'
import { fault } from './docker.js'

export type Model = {id:string,provider:string,model:string,baseUrl:string,key:string,revision:string}
type Emit = (event:Record<string,unknown>)=>void
type Run = {emit:Emit,done:()=>void,request:string,error?:string,timer:NodeJS.Timeout}
type Worker = {
  child:ChildProcess,token:string,revision:string,run?:Run,idle?:NodeJS.Timeout,
  deployId?:string
}
const modules=fileURLToPath(new URL('../../../node_modules',import.meta.url))
const extension=fileURLToPath(new URL('../pi-extension',import.meta.url))
const ext=existsSync(join(extension,'index.js'))?'index.js':'index.ts'
const home='/home/agent'
const agentDir=home+'/.pi/agent'

export function provider(model:Model,id:string,port:number){
  const anthropic=model.provider==='Anthropic'
  const prefix=anthropic?'ANTHROPIC':model.provider==='DeepSeek'?'DEEPSEEK':'OPENAI'
  const key=prefix+'_API_KEY'
  const env={
    PATH:'/runtime/bin:/usr/bin:/bin',HOME:home,
    PAAS_INTERNAL_URL:'http://127.0.0.1:'+port,PAAS_WORKSPACE_ID:id,
    [key]:model.key||'local-vllm',[prefix+'_BASE_URL']:model.baseUrl
  }
  const config={providers:{viberun:{
    baseUrl:model.baseUrl,apiKey:'$'+key,
    api:anthropic?'anthropic-messages':'openai-completions',
    models:[{id:model.model}]
  }}}
  return {env,config}
}

function launch(root:string,sessions:string,port:number,id:string,model:Model,token:string){
  if(process.platform!=='linux'||!existsSync('/usr/bin/bwrap')) throw fault(503)
  const cwd=resolve(root,id)
  const session=resolve(sessions,id)
  mkdirSync(session,{recursive:true,mode:0o700})
  if(realpathSync(cwd)!==cwd || realpathSync(session)!==session) throw fault(400)
  const inside='/workspaces/'+id
  const {env,config}=provider(model,id,port)
  const npm=resolve(dirname(process.execPath),'../lib/node_modules/npm')
  const args=[
    '--unshare-user','--unshare-pid','--unshare-ipc','--unshare-uts','--die-with-parent',
    '--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib',
    '--symlink','usr/lib64','/lib64','--proc','/proc','--dev','/dev','--tmpfs','/tmp',
    ...['/etc/hosts','/etc/resolv.conf','/etc/ssl/certs','/etc/nsswitch.conf'].flatMap(p=>['--ro-bind-try',p,p]),
    '--ro-bind',process.execPath,'/runtime/bin/node',
    ...(existsSync(npm)?[
      '--ro-bind',npm,'/runtime/npm','--symlink','../npm/bin/npm-cli.js','/runtime/bin/npm',
      '--symlink','../npm/bin/npx-cli.js','/runtime/bin/npx'
    ]:[]),
    '--ro-bind',modules,'/runtime/node_modules','--ro-bind',extension,'/runtime/extension',
    '--dir',agentDir,'--ro-bind-data','3',agentDir+'/models.json',
    '--ro-bind-data','4','/run/deploy-token','--bind',session,'/sessions',
    '--bind',cwd,inside,'--chdir',inside,
    '/runtime/bin/node','/runtime/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
    '--mode','rpc','--offline','--no-approve','--no-extensions','--no-mcp','--no-skills',
    '--no-context-files','--no-prompt-templates','--no-themes',
    '--extension','/runtime/extension/'+ext,'--append-system-prompt','/runtime/extension/SYSTEM.md',
    '--session-dir','/sessions','--session-id',id,'--provider','viberun','--model',model.model
  ]
  const child=spawn('/usr/bin/bwrap',args,{cwd,env,detached:true,stdio:['pipe','pipe','pipe','pipe','pipe']})
  for(const [i,value] of [JSON.stringify(config),token].entries()){
    const pipe=child.stdio[i+3] as Writable
    pipe.on('error',()=>{}).end(value)
  }
  return child
}

function signal(child:ChildProcess,sig:NodeJS.Signals){
  if(!child.pid || child.exitCode!==null || child.signalCode!==null) return
  try {process.kill(-child.pid,sig)} catch(e){if((e as NodeJS.ErrnoException).code!=='ESRCH') throw e}
}

export class PiManager {
  private pool=new Map<string,Worker>()
  constructor(private root:string,private sessions:string,private port:number,
    private idleMs=900000,private start:typeof launch=launch){}

  // A deployment capability is valid only for its workspace while a prompt is running.
  authorized(id:string,token:string){
    const worker=this.pool.get(id)
    return !!worker?.run && worker.token===token
  }

  deployment(id:string,event:Record<string,unknown>){
    const worker=this.pool.get(id)
    if(worker?.deployId && event.type!=='tool_end')
      worker.run?.emit({...event,toolCallId:worker.deployId})
  }

  invalidate(revision:(id:string)=>string|undefined){
    for(const [id,w] of this.pool) if(w.revision!==revision(id)) this.stop(id)
  }

  close(){for(const id of this.pool.keys()) this.stop(id)}

  stop(id:string,reason='stopped'){
    const w=this.pool.get(id)
    if(!w) return
    this.pool.delete(id)
    clearTimeout(w.idle)
    signal(w.child,reason==='idle'?'SIGTERM':'SIGKILL')
    if(reason==='idle') setTimeout(()=>signal(w.child,'SIGKILL'),2000).unref()
    this.finish(id,w,reason)
  }

  private finish(id:string,w:Worker,status:string){
    const run=w.run
    if(!run) return
    clearTimeout(run.timer)
    w.run=undefined
    w.deployId=undefined
    if(this.pool.get(id)===w) w.idle=setTimeout(()=>this.stop(id,'idle'),this.idleMs).unref()
    run.emit({type:'done',status})
    run.done()
  }

  private handle(id:string,w:Worker,e:any){
    const run=w.run
    if(!run) return
    const event=e.assistantMessageEvent
    const tool={toolCallId:e.toolCallId,name:({write:'write_file',edit:'edit_file'} as Record<string,string>)[e.toolName]??e.toolName}
    switch(e.type){
      case 'response':
        if(e.id!==run.request) break
        if(!e.success){
          run.emit({type:'error',message:e.error})
          this.finish(id,w,'error')
        } else if(e.data?.disposition==='handled') this.finish(id,w,'ok')
        break
      case 'message_update':
        if(event?.type==='text_delta') run.emit({type:'text_delta',delta:event.delta})
        break
      case 'message_end':
        if(e.message?.role==='assistant') run.error=e.message.errorMessage
        break
      case 'tool_execution_start':
        if(e.toolName==='deploy_app') w.deployId=e.toolCallId
        run.emit({type:'tool_start',...tool,args:e.args})
        break
      case 'tool_execution_update':
      case 'tool_execution_end': {
        const end=e.type==='tool_execution_end'
        const content=(end?e.result:e.partialResult)?.content
        const log=content?.map((x:{text?:string})=>x.text||'').join('\n')
        if(log) run.emit({type:'tool_log',...tool,log,final:end})
        if(end){
          run.emit({type:'tool_end',...tool,ok:!e.isError})
          if(w.deployId===e.toolCallId) w.deployId=undefined
        }
        break
      }
      case 'agent_settled':
        if(run.error) run.emit({type:'error',message:run.error})
        this.finish(id,w,e.aborted?'stopped':run.error?'error':'ok')
    }
  }

  private create(id:string,model:Model){
    const token=randomBytes(32).toString('hex')
    const child=this.start(this.root,this.sessions,this.port,id,model,token)
    const w:Worker={child,token,revision:model.revision}
    this.pool.set(id,w)
    const failed=()=>{
      if(this.pool.get(id)!==w) return
      w.run?.emit({type:'error',message:'pi process or RPC failed'})
      this.stop(id,'error')
    }
    child.once('error',failed).once('exit',failed)
    child.stdin!.on('error',failed)
    child.stderr!.setEncoding('utf8').on('data',(text:string)=>{
      if(text.startsWith('bwrap: ')) console.warn('Agent sandbox could not start')
    })
    let buffer=''
    child.stdout!.setEncoding('utf8').on('data',(chunk:string)=>{
      // Only LF terminates a pi record. Unicode line separators are valid JSON text.
      buffer+=chunk
      let idx
      while((idx=buffer.indexOf('\n'))!==-1){
        const line=buffer.slice(0,idx)
        buffer=buffer.slice(idx+1)
        if(!line.trim()) continue
        try { this.handle(id,w,JSON.parse(line)) } catch {failed();return}
      }
      if(buffer.length>16*1024*1024) failed()
    })
    return w
  }

  prompt(id:string,model:Model,message:string,emit:Emit,done:()=>void){
    const existing=this.pool.get(id)
    if(existing?.run) throw fault(409)
    if(existing && existing.revision!==model.revision) this.stop(id)
    const w=this.pool.get(id)??this.create(id,model)
    clearTimeout(w.idle)
    const request=randomUUID()
    const timer=setTimeout(()=>this.stop(id,'timeout'),30*60*1000).unref()
    const secrets=[model.key,w.token].filter(Boolean)
    w.run={request,done,timer,emit:event=>{
      const text=JSON.stringify(event,(_,v)=>typeof v==='string'
        ?secrets.reduce((s,k)=>s.replaceAll(k,'[redacted]'),v):v)
      emit(JSON.parse(text))
    }}
    w.child.stdin!.write(JSON.stringify({id:request,type:'prompt',message})+'\n')
    return ()=>{if(w.run?.request===request) this.stop(id)}
  }
}
