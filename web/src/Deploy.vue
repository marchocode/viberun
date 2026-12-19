<script setup lang="ts">
import {computed,ref,onUnmounted,nextTick} from 'vue'
import {Boxes,Copy,ArrowUpRight,Terminal,RotateCw,Trash2,Check,X,Play,Square} from 'lucide-vue-next'
import {api,base,stream,refreshApps,type Workspace} from './api'
const props=defineProps<{space:Workspace,name:string}>()
const app=computed(()=>props.space.apps.find(a=>a.name===props.name))
const running=computed(()=>app.value?.state==='running')
const path=computed(()=>base(props.space)+'/apps/'+props.name)
const dialog=ref<HTMLDialogElement>(),logBox=ref<HTMLElement>(),logs=ref(''),error=ref(''),busy=ref(false),copied=ref(false)
let controller:AbortController|undefined
onUnmounted(()=>controller?.abort())
async function show(){
  dialog.value?.showModal()
  logs.value=''
  const c=controller=new AbortController()
  try{
    await stream(path.value+'/logs/stream',e=>{
      logs.value=(logs.value+(e.log||'')).slice(-100000)
      nextTick(()=>{if(logBox.value)logBox.value.scrollTop=logBox.value.scrollHeight})
    },c)
    if(!c.signal.aborted)logs.value+='\n日志流已结束'
  }catch(e){logs.value+=String(e)}
}
async function manage(action:string){
  if(!action&&!confirm('销毁 '+props.name+' 的容器和匿名卷？工作区源码会保留。'))return
  busy.value=true
  error.value=''
  try{
    await api(path.value+action,action?'POST':'DELETE')
    await refreshApps(props.space)
  }catch(e){error.value=String(e)}
  finally{busy.value=false}
}
async function copy(){
  try{
    await navigator.clipboard.writeText(app.value!.url)
    copied.value=true
    setTimeout(()=>copied.value=false,1500)
  }catch{error.value='请手动复制应用链接'}
}
</script>
<template>
<div class="deploy">
<div class="art"><Boxes/></div>
<div class="flex items-center gap-3"><strong>{{name}}</strong><small class="badge"><i :class="{on:running}"/>{{busy?'操作中…':running?'运行中':app?.state==='exited'?'已停止':app?.state||'已销毁'}}</small></div>
<template v-if="app">
<div class="flex items-center gap-1 my-2"><a :href="app.url" target="_blank" rel="noopener noreferrer">{{app.url}} <ArrowUpRight/></a><button title="复制链接" @click="copy"><Check v-if="copied"/><Copy v-else/></button></div>
<div class="controls flex-wrap">
<button @click="show"><Terminal/>实时日志</button>
<button :disabled="busy" @click="manage(running?'/stop':'/start')"><component :is="running?Square:Play"/>{{running?'停止':'启动'}}</button>
<button :disabled="busy" @click="manage('/restart')"><RotateCw/>重启</button>
<button :disabled="busy" @click="manage('')"><Trash2/>销毁</button>
</div></template>
<p class="text-red-600">{{error}}</p>
<dialog ref="dialog" class="panel logs" @close="controller?.abort()">
<div class="flex items-center mb-4"><h2>实时日志 · {{name}}</h2><button class="ml-auto" @click="dialog?.close()"><X/></button></div>
<pre ref="logBox">{{logs||'等待日志…'}}</pre>
</dialog>
</div>
</template>
