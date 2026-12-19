import { reactive,ref } from 'vue'
import { fetchEventSource } from '@microsoft/fetch-event-source'

export type Model={id:string,name:string,provider:string,model:string,baseUrl:string,isDefault:boolean,apiKeyMasked:string}
export type AppInfo={name:string,state:string,url:string}
export type Space={id:string,name:string,llmConfigId:string|null}
export type Workspace=Space & {apps:AppInfo[],draft:string,busy:boolean,loaded:boolean,turns:Turn[]}
export type EventData={type:string,toolCallId?:string,name?:string,args?:Record<string,unknown>,log?:string,final?:boolean,delta?:string,ok?:boolean,message?:string,status?:string,app_name?:string,url?:string}
type Tool={type:'tool',id:string,name:string,detail:string,log:string,status:string}
type Block=Tool|{type:'text',text:string}|{type:'deploy',name:string}
export type Turn={message:string,time:number,blocks:Block[],error:string,done:boolean}
export type History={message:string,time:number,events:EventData[],truncated:boolean}
export const spaces=reactive<Workspace[]>([])
export const models=ref<Model[]>([])
export const token=ref(sessionStorage.getItem('token')||'')
export const streams=new Set<AbortController>()
export function logout(){
  token.value=''
  sessionStorage.removeItem('token')
  for(const c of streams)c.abort()
  spaces.splice(0)
  models.value=[]
}
async function check(res:Response,auth:string){
  if(res.ok)return
  if(res.status===401){
    if(auth&&auth===token.value)logout()
    throw Error(auth?'登录已过期，请重新登录':'管理员密码错误')
  }
  const message=({400:'输入无效，请检查配置',404:'记录不存在',409:'名称重复、资源占用或存在关联应用',429:'登录尝试过多，请稍后再试',503:'Agent 服务未就绪'} as Record<number,string>)[res.status]
  const data=await res.json().catch(()=>null)
  throw Error(data?.error==='Configure a model first'?'请先配置模型':message||data?.error||'请求失败')
}
export async function api<T=void>(path:string,method='GET',body?:unknown):Promise<T>{
  const auth=token.value
  const res=await fetch('/api'+path,{method,headers:{
    ...(auth?{Authorization:'Bearer '+auth}:{}),
    ...(body?{'Content-Type':'application/json'}:{})
  },body:JSON.stringify(body)})
  await check(res,auth)
  if(auth!==token.value)throw Error('会话已结束')
  if(res.status===204)return undefined as T
  return res.json()
}
export async function stream(path:string,receive:(e:EventData)=>void,controller:AbortController,message?:string){
  const auth=token.value
  streams.add(controller)
  try{
    await fetchEventSource('/api'+path,{
      method:message?'POST':'GET',headers:{Authorization:'Bearer '+auth,...(message?{'Content-Type':'application/json'}:{})},
      body:message?JSON.stringify({message}):undefined,signal:controller.signal,openWhenHidden:true,
      async onopen(res){
        await check(res,auth)
        if(!res.headers.get('content-type')?.startsWith('text/event-stream'))throw Error('未收到事件流')
      },
      onmessage(e){if(e.data)receive(JSON.parse(e.data))},
      // Reconnecting a POST would submit the same prompt again.
      onerror(e){throw e}
    })
  }finally{streams.delete(controller)}
}
export function workspace(s:Space):Workspace{
  return reactive({...s,apps:[],draft:'',busy:false,loaded:false,turns:[]})
}
export function turn(message:string,time=Date.now()):Turn{
  return reactive({message,time,blocks:[],error:'',done:false})
}
export function applyEvent(row:Turn,e:EventData){
  const last=row.blocks.at(-1)
  if(e.type==='text_delta'&&e.delta){
    if(last?.type==='text')last.text+=e.delta
    else row.blocks.push({type:'text',text:e.delta})
  }else if(e.type==='tool_start'){
    const args=e.args||{}
    row.blocks.push({type:'tool',id:e.toolCallId!,name:e.name||'tool',
      detail:String(args.path||args.command||args.app_name||''),log:'',status:'busy'})
  }else if(e.type==='deploy_success'&&e.app_name){
    row.blocks.push({type:'deploy',name:e.app_name})
  }else if(e.type==='tool_log'||e.type==='tool_end'){
    const t=row.blocks.find((b):b is Tool=>b.type==='tool'&&b.id===e.toolCallId)
    if(!t)return
    if(e.type==='tool_end')t.status=e.ok?'ok':'error'
    else if(e.log){
      if(t.name==='deploy_app')t.log=(t.log+e.log).slice(-65536)
      else t.log=(e.final||e.log.startsWith(t.log)?e.log:t.log+e.log).slice(-65536)
    }
  }else if(e.type==='error')row.error=e.message||'生成失败'
  else if(e.type==='done'){
    row.done=true
    if(!row.error&&e.status!=='ok')row.error=e.status==='stopped'?'已停止生成':e.status==='timeout'?'生成超时':'生成失败'
    for(const b of row.blocks)if(b.type==='tool'&&b.status==='busy')b.status='error'
  }
}
export async function refreshModels(){
  models.value=(await api<Model[]>('/llm-configs')).sort((a,b)=>Number(b.isDefault)-Number(a.isDefault))
  for(const s of spaces)if(!models.value.some(m=>m.id===s.llmConfigId))s.llmConfigId=null
}
export const base=(s:Space)=>'/workspaces/'+s.id
export async function refreshApps(s:Workspace){
  s.apps=await api<AppInfo[]>(base(s)+'/apps')
}
