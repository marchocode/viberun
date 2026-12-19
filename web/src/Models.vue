<script setup lang="ts">
import {computed,ref} from 'vue'
import {api,models,refreshModels,type Model} from './api'
import {Pencil,Trash2,Plus} from 'lucide-vue-next'
const urls:Record<string,string>={Anthropic:'https://api.anthropic.com',OpenAI:'https://api.openai.com/v1',DeepSeek:'https://api.deepseek.com',vLLM:'http://localhost:8000/v1','OpenAI Compatible':''}
const editing=ref(false),original=ref<Model>(),status=ref(''),error=ref(''),busy=ref(false)
const blank=()=>({name:'',provider:'DeepSeek',baseUrl:urls.DeepSeek,model:'deepseek-flash',apiKey:''})
const f=ref(blank())
const reuse=computed(()=>original.value?.provider===f.value.provider&&original.value?.baseUrl===f.value.baseUrl&&original.value?.apiKeyMasked)
function edit(m?:Model){
  original.value=m
  f.value=m?{name:m.name,provider:m.provider,baseUrl:m.baseUrl,model:m.model,apiKey:''}:blank()
  editing.value=true
  status.value=error.value=''
}
async function act(path:string,method:string,data?:unknown){
  if(busy.value)return
  busy.value=true
  status.value=error.value=''
  try{
    const result=await api<{ms:number}>('/llm-configs'+path,method,data)
    if(path==='/test'){status.value='连接成功 · '+result.ms+' ms';return}
    await refreshModels()
    editing.value=false
    f.value=blank()
  }catch(e){error.value=String(e)}
  finally{busy.value=false}
}
function save(test=false){
  const id=original.value?.id
  const body={...f.value,apiKey:f.value.apiKey||(reuse.value?undefined:'')}
  if(test)return act('/test','POST',{...body,id})
  return act(id?'/'+id:'',id?'PATCH':'POST',body)
}
function remove(m:Model){
  if(confirm('删除 '+m.name+'？绑定的工作区将跟随默认模型。'))act('/'+m.id,'DELETE')
}
</script>
<template>
<template v-if="!editing">
<p v-if="!models.length">添加一个模型后即可开始对话。</p>
<div v-for="m in models" :key="m.id" class="flex items-center gap-2 py-4 border-b border-gray-100">
<div class="flex-1 min-w-0"><b class="block truncate">{{m.name}}</b><small class="block truncate">{{m.provider}} · {{m.apiKeyMasked||'无密钥'}}</small></div>
<button v-if="!m.isDefault" :disabled="busy" @click="act('/'+m.id,'PATCH',{isDefault:true})">设为默认</button><span v-else class="purple">默认</span>
<button :disabled="busy" title="编辑" @click="edit(m)"><Pencil/></button>
<button :disabled="busy" title="删除" @click="remove(m)"><Trash2/></button>
</div>
<button class="primary mt-5" :disabled="busy" @click="edit()"><Plus/>新增模型</button>
</template>
<form v-else @submit.prevent="save()" @input="status=error=''">
<fieldset :disabled="busy">
<label>名称<input required v-model.trim="f.name"></label>
<label>Provider<select v-model="f.provider" @change="f.baseUrl=urls[f.provider];f.model=f.provider==='DeepSeek'?'deepseek-flash':'';f.apiKey=''"><option v-for="(_,p) in urls">{{p}}</option></select></label>
<label>Model<input required v-model.trim="f.model"></label>
<label>Base URL<input type="url" required v-model.trim="f.baseUrl"></label>
<label>API Key<input type="password" autocomplete="off" :required="!reuse&&f.provider!=='vLLM'" :placeholder="reuse?reuse+' · 留空保留':'输入密钥'" v-model.trim="f.apiKey"></label>
<small>测试会向该地址发送一次简短的模型请求，可能产生费用。</small>
<p class="purple">{{busy?'请求中…':status}}</p>
<div class="flex mt-5 gap-2"><button type="button" @click="save(true)">测试连通性</button><button type="button" class="ml-auto" @click="editing=false;error=''">返回</button><button class="primary">保存</button></div>
</fieldset>
</form>
<p role="alert" class="text-red-600">{{error}}</p>
</template>
