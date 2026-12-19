<script setup lang="ts">
import {ref,computed,nextTick,watch,onMounted,onUnmounted} from 'vue'
import MarkdownIt from 'markdown-it'
import hl from 'highlight.js/lib/common'
import {Plus,PanelLeft,Settings2,LogOut,Pencil,Trash2,ChevronDown,ChevronRight,Box,ArrowUpRight,ArrowUp,Square,Terminal,FilePlus2,FilePenLine,Rocket,Check,LoaderCircle,X} from 'lucide-vue-next'
import Mark from './Mark.vue'
import Models from './Models.vue'
import {spaces,models,workspace,api,stream,base,refreshModels,refreshApps,turn,applyEvent,token,logout,type Space,type Workspace,type History} from './api'
import Deploy from './Deploy.vue'
const icons:Record<string,typeof Rocket>={write_file:FilePlus2,edit_file:FilePenLine,bash:Terminal}
const md=new MarkdownIt({highlight:(s,l)=>hl.getLanguage(l)?hl.highlight(s,{language:l}).value:''})
md.disable('image')
const mobile=()=>window.innerWidth<760
const side=ref(!mobile()),w=ref<Workspace>(),feed=ref<HTMLElement>(),dialog=ref<HTMLDialogElement>(),modal=ref(''),name=ref(''),target=ref<Workspace>()
const password=ref(''),error=ref(''),pending=ref(false),modalError=ref('')
const active=computed(()=>w.value?.apps.find(a=>a.state==='running'))
const extra=computed(()=>w.value?.apps.filter(a=>!w.value?.turns.some(t=>t.blocks.some(b=>b.type==='deploy'&&b.name===a.name))))
const selected=computed(()=>models.value.find(m=>m.id===w.value?.llmConfigId)??models.value[0])
function scroll(force=false){
 const el=feed.value
 if(el&&(force||el.scrollHeight-el.scrollTop-el.clientHeight<120))nextTick(()=>el.scrollTop=el.scrollHeight)
}
function report(e:unknown){error.value=String(e).replace(/^Error: /,'')}
watch(token,t=>{if(!t){w.value=undefined;modal.value='';target.value=undefined}})
async function init(){
 pending.value=true
 error.value=''
 try{
   if(!token.value){
     const result=await api<{token:string}>('/login','POST',{password:password.value})
     token.value=result.token
     sessionStorage.setItem('token',result.token)
   }
   const [rows]=await Promise.all([api<Space[]>('/workspaces'),refreshModels()])
   spaces.splice(0,spaces.length,...rows.map(workspace))
   const first=spaces.find(s=>s.id===sessionStorage.getItem('workspace'))||spaces[0]
   if(first)await choose(first)
   for(const s of spaces)if(s!==first)refreshApps(s).catch(report)
 }catch(e){logout();report(e)}
 finally{pending.value=false;password.value=''}
}
onMounted(()=>{if(token.value)init()})
const poll=setInterval(()=>{if(w.value&&!document.hidden&&!w.value.busy)refreshApps(w.value).catch(report)},30000)
onUnmounted(()=>clearInterval(poll))
async function choose(s:Workspace){
 w.value=s
 sessionStorage.setItem('workspace',s.id)
 if(mobile())side.value=false
 try{
   if(s.loaded)await refreshApps(s)
   else{
     const [history]=await Promise.all([api<History[]>(base(s)+'/chat'),refreshApps(s)])
     if(s.loaded)return
     s.turns=history.map(h=>{
       const row=turn(h.message,h.time)
       h.events.forEach(e=>applyEvent(row,e))
       if(h.truncated)row.error+=' 历史内容过长，部分已省略'
       return row
     })
     s.loaded=true
   }
   if(s===w.value)nextTick(()=>scroll(true))
 }catch(e){report(e)}
}
function open(title:string,s=w.value){
 target.value=s
 name.value=title==='重命名'?s!.name:''
 modalError.value=''
 modal.value=title
 dialog.value?.showModal()
}
async function save(){
 if(!name.value||pending.value)return
 pending.value=true
 try{
   if(modal.value==='重命名'){
     const s=target.value!
     s.name=(await api<Space>(base(s),'PATCH',{name:name.value})).name
   }else{
     const s=workspace(await api<Space>('/workspaces','POST',{name:name.value}))
     spaces.unshift(s)
     await choose(s)
   }
   dialog.value?.close()
 }catch(e){modalError.value=String(e)}
 finally{pending.value=false}
}
async function remove(s:Workspace){
 if(!confirm('删除 '+s.name+' 及对话记录？工作目录将保留。'))return
 try{
   await api(base(s),'DELETE')
   spaces.splice(spaces.indexOf(s),1)
   if(w.value===s){
     w.value=undefined
     if(spaces[0])await choose(spaces[0])
   }
 }catch(e){report(e)}
}
async function switchModel(s:Workspace,e:Event){
 const el=e.target as HTMLSelectElement
 try{s.llmConfigId=(await api<Space>(base(s),'PATCH',{llmConfigId:el.value||null})).llmConfigId}
 catch(e){el.value=s.llmConfigId||'';report(e)}
}
async function stop(s:Workspace){
 try{await api(base(s)+'/stop','POST')}catch(e){report(e)}
}
async function send(){
 const s=w.value
 if(!s?.draft.trim()||s.busy||!s.loaded)return
 if(!models.value.length)return open('模型配置')
 const row=turn(s.draft.trim())
 s.busy=true
 s.draft=''
 s.turns.push(row)
 nextTick(()=>scroll(true))
 try{
   await stream(base(s)+'/chat',e=>{
     applyEvent(row,e)
     if(e.type==='deploy_success'&&e.app_name&&e.url){
       s.apps=[{name:e.app_name,state:'running',url:e.url},...s.apps.filter(a=>a.name!==e.app_name)]
     }
     if(w.value===s)scroll()
   },new AbortController(),row.message)
   if(!row.done)throw Error('连接已断开')
 }catch(e){
   row.error=String(e)
   applyEvent(row,{type:'done',status:'error'})
   if(!row.blocks.length&&!s.draft)s.draft=row.message
 }finally{
   s.busy=false
   if(token.value&&spaces.includes(s))refreshApps(s).catch(report)
 }
}
</script>
<template>
<section v-if="!token" class="grid place-items-center h-dvh bg-zinc-50">
<form class="panel text-center" @submit.prevent="init"><Mark class="purple mx-auto size-12"/><h2>登录 VibeRun</h2><input required v-model="password" autocomplete="current-password" type="password" placeholder="管理员密码"><button :disabled="pending" class="primary w-full my-4">{{pending?'正在登录…':'登录'}}</button><p role="alert" class="text-red-600">{{error}}</p></form>
</section>
<div v-else class="flex h-dvh">
<div v-if="side" class="shade" @click="side=false"></div>
<aside v-if="side">
<div class="brand"><Mark class="purple size-8"/>VibeRun<button class="ml-auto" title="收起侧栏" @click="side=false"><PanelLeft/></button></div>
<button class="new" @click="open('新建 Workspace')"><Plus/>新建 Workspace</button>
<small class="block mt-8 mb-3 ml-3 tracking-widest font-semibold">WORKSPACES</small>
<nav class="flex-1 overflow-auto">
<div v-for="s in spaces" class="space" :class="{selected:w===s}" :key="s.id">
<button class="min-w-0 flex-1" @click="choose(s)"><i :class="{on:s.apps.some(a=>a.state==='running')}"/><span class="truncate">{{s.name}}</span></button>
<div class="actions"><button title="重命名" @click="open('重命名',s)"><Pencil/></button><button title="删除" @click="remove(s)"><Trash2/></button></div>
</div></nav>
<div class="flex border-t border-gray-200 pt-3"><button class="flex-1 justify-start!" @click="open('模型配置')"><Settings2/>模型配置</button><button title="退出登录" @click="logout()"><LogOut/></button></div>
</aside>
<main class="flex flex-1 min-w-0 flex-col">
<div v-if="error" role="alert" class="flex items-center bg-red-50 text-red-700 px-4">{{error}}<button class="ml-auto" @click="error=''"><X/></button></div>
<header><button v-if="!side" @click="side=true"><PanelLeft/></button>
<template v-if="w"><Box class="text-zinc-500"/><strong class="truncate">{{w.name}}</strong>
<div class="picker ml-auto" v-if="models.length"><span class="spark">✳</span>{{selected?.name}}<ChevronDown/><select aria-label="切换模型" :value="w.llmConfigId||''" :disabled="w.busy" @change="switchModel(w,$event)"><option value="">跟随默认</option><option v-for="m in models" :key="m.id" :value="m.id">{{m.name}}</option></select></div>
<button v-else class="ml-auto" @click="open('模型配置')">配置模型</button>
<a v-if="active" :href="active.url" target="_blank" rel="noopener noreferrer" class="visit"><i class="on"/><span>访问应用</span><ArrowUpRight/></a>
</template></header>
<template v-if="w">
<div ref="feed" class="overflow-auto flex-1" :key="w.id">
<div v-if="!w.loaded" class="empty"><LoaderCircle v-if="!error" class="animate-spin purple"/><button v-else @click="error='';choose(w)">重新加载</button></div>
<div v-else-if="!w.turns.length&&!extra?.length" class="empty"><Mark class="purple size-12"/><h2>想构建什么应用？</h2><small>{{models.length?'描述你的需求，Agent 会在当前工作区编写代码并部署。':'请先添加一个模型，开始第一次对话。'}}</small></div>
<div v-if="w.loaded" class="wrap py-7">
<article v-for="(r,j) in w.turns" :key="j">
<div class="question">{{r.message}}</div>
<div class="flex items-center gap-2 mb-3"><div class="avatar"><Mark/></div><strong>VibeRun</strong><small>{{new Date(r.time).toLocaleString()}}</small></div>
<div class="reply">
<template v-for="(t,i) in r.blocks" :key="i">
<div v-if="t.type==='text'" class="markdown" v-html="md.render(t.text)"></div>
<Deploy v-else-if="t.type==='deploy'" :space="w" :name="t.name"/>
<div class="tools" v-else>
<details>
<summary><ChevronRight class="arrow"/><component :is="icons[t.name]||Rocket"/><b>{{t.name}}</b><code class="truncate">{{t.detail}}</code>
<LoaderCircle v-if="t.status==='busy'" class="animate-spin ml-auto purple"/><Check v-else-if="t.status==='ok'" class="ml-auto green"/><X v-else class="ml-auto text-red-500"/></summary><pre>{{t.log}}</pre>
</details></div>
</template>
<p v-if="r.error" class="text-red-600">{{r.error}}</p>
<p v-if="!r.done" class="flex items-center gap-2 purple"><LoaderCircle class="animate-spin"/>正在生成…</p>
</div></article>
<Deploy v-for="a in extra" :key="a.name" :space="w" :name="a.name"/>
</div></div>
<footer class="wrap">
<div class="compose"><textarea :disabled="!w.loaded||pending" placeholder="描述你的需求，或继续修改应用…" v-model="w.draft" @keydown="e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();send()}}"></textarea>
<div class="flex items-center gap-2"><Terminal class="purple"/>Agent <small class="ml-auto">Shift + Enter 换行</small>
<button class="primary" v-if="w.busy" title="停止生成" @click="stop(w)"><Square fill="white"/></button><button v-else title="发送" :disabled="!w.loaded||!w.draft.trim()" class="primary" @click="send"><ArrowUp/></button></div></div>
<small class="block text-center py-3">容器状态来自 Docker · 首次部署签发 HTTPS 证书可能需要几分钟</small></footer>
</template>
<div v-else class="empty text-center"><Mark class="purple size-12"/><h2>{{pending?'正在加载…':'欢迎使用 VibeRun'}}</h2>
<template v-if="!pending"><small>{{models.length?'创建一个工作区，开始构建你的应用。':'添加模型并创建第一个工作区。'}}</small>
<button class="primary" v-if="!models.length" @click="open('模型配置')"><Settings2/>配置模型</button>
<button :class="{primary:models.length}" @click="open('新建 Workspace')"><Plus/>新建 Workspace</button></template></div>
</main>
<dialog ref="dialog" @close="modal=''" class="panel"><div class="flex items-center mb-4"><h2>{{modal}}</h2><button class="ml-auto" title="关闭" @click="dialog?.close()"><X/></button></div>
<Models v-if="modal==='模型配置'"/>
<form v-else-if="modal" @submit.prevent="save"><input autofocus required maxlength="48" placeholder="Workspace 名称" v-model.trim="name"><button class="primary ml-auto mt-5" :disabled="pending">确定</button></form>
<p class="text-red-600">{{modalError}}</p></dialog>
</div>
</template>
