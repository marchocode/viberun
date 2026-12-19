import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import Docker from 'dockerode'

const origin='http://127.0.0.1:'+process.env.PORT
const headers={'Content-Type':'application/json'}
async function call(method,path,data,status=200){
  const res=await fetch(origin+path,{method,headers:data?headers:{Authorization:headers.Authorization},body:JSON.stringify(data)})
  const text=await res.text()
  assert.equal(res.status,status,path+' '+text)
  return text && JSON.parse(text)
}
const login=await call('POST','/api/login',{password:process.env.ADMIN_PASSWORD})
headers.Authorization='Bearer '+login.token
const name='test-'+randomUUID().slice(0,8)
const space=await call('POST','/api/workspaces',{name},201)
const base='/api/workspaces/'+space.id
const app=base+'/apps/'+name
const file=join(process.env.WORKSPACES_DIR,space.id,'Dockerfile')
const deploy=(port,status)=>call('POST','/internal/deploy',{workspace_id:space.id,app_name:name,port},status)
const controller=new AbortController()
const events=await fetch(origin+base+'/apps/events',{headers,signal:controller.signal})
assert.equal(events.status,200)
let output=''
const reading=(async()=>{
  try {for await(const chunk of events.body) output+=Buffer.from(chunk).toString()}
  catch(e){if(e.name!=='AbortError')throw e}
})()
try {
  writeFileSync(file,'INVALID step\n')
  assert.equal((await deploy(8080,502)).stage,'build')
  console.log('bad Dockerfile rejected')
  writeFileSync(join(process.env.WORKSPACES_DIR,space.id,'.dockerignore'),'private.txt\n')
  writeFileSync(join(process.env.WORKSPACES_DIR,space.id,'private.txt'),'excluded')
  writeFileSync(file,`FROM busybox:1.37
COPY . /src/
RUN test ! -e /src/private.txt && mkdir /www && echo hello > /www/index.html
CMD ["sh","-c","echo ready; exec httpd -f -p 0.0.0.0:8080 -h /www"]
`)
  const bad=await deploy(8082,502)
  assert.equal(bad.stage,'health',JSON.stringify(bad))
  assert.match(bad.logs,/ready/)
  console.log('health failure returned logs')
  const result=await deploy(8080)
  assert.equal(result.url,'https://'+name+'.'+process.env.DOMAIN)
  const docker=new Docker()
  const info=await docker.getContainer('viberun-app-'+name).inspect()
  assert.equal(info.HostConfig.Memory,536870912)
  assert.equal(info.HostConfig.NanoCpus,1e9)
  assert.equal(info.HostConfig.PidsLimit,100)
  assert(info.NetworkSettings.Networks['paas-net'])
  assert.equal(info.Config.Labels['traefik.http.routers.viberun-app-'+name+'.rule'],'Host(`'+name+'.'+process.env.DOMAIN+'`)')
  assert.match((await call('GET',app+'/logs')).logs,/ready/)
  const live=await fetch(origin+app+'/logs/stream',{headers,signal:AbortSignal.timeout(4000)})
  assert.equal(live.status,200)
  const reader=live.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value),/ready/)
  await reader.cancel()
  console.log('live container logs passed')
  assert.match(output,/tool_log/)
  assert.match(output,/deploy_success/)
  console.log('redeploy, SSE, network, labels and limits passed')
  await call('DELETE',base,null,409)
  for(const action of ['stop','start','restart']){
    await call('POST',app+'/'+action)
    assert.equal((await call('GET',base+'/apps'))[0].state,action==='stop'?'exited':'running')
  }
  console.log('stop, start and restart passed')
} finally {
  controller.abort()
  await reading
  if((await call('GET',base+'/apps')).length) await call('DELETE',app)
  await call('DELETE',base,null,204)
  console.log('cleanup passed')
}
