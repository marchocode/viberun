import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contextDir, deployment, options } from '../src/services/docker.js'
import { createApp } from '../src/app.js'

const spec={workspace_id:randomUUID(),app_name:'hello-world',port:8080}
test('deployment input, network, limits and Traefik labels',()=>{
  for(const app_name of ['../foo','Foo','-test','a-','foo.bar','a'.repeat(64)]){
    assert(!deployment.safeParse({...spec,app_name}).success)
  }
  for(const port of [0,-1,65536,2.5]) assert(!deployment.safeParse({...spec,port}).success)
  const opts = options(spec,'viberun.dev')
  assert.equal(opts.HostConfig?.NetworkMode,'paas-net')
  assert.equal(opts.HostConfig?.PidsLimit,100)
  assert.equal(opts.HostConfig?.Memory,536870912)
  assert.equal(opts.HostConfig?.NanoCpus,1e9)
  assert.equal(opts.Labels?.['traefik.http.routers.viberun-app-hello-world.rule'],'Host(`hello-world.viberun.dev`)')
})
test('reject symlink workspaces, Dockerfiles and traversal',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'context-')))
  t.after(()=>rmSync(root,{recursive:true}))
  const id=randomUUID()
  mkdirSync(join(root,id))
  writeFileSync(join(root,id,'Dockerfile'),'FROM scratch')
  assert.equal(await contextDir(root,id),join(root,id))
  const link=randomUUID()
  symlinkSync(join(root,id),join(root,link))
  await assert.rejects(contextDir(root,link))
  await assert.rejects(contextDir(root,'../'))
  const other=randomUUID()
  mkdirSync(join(root,other))
  symlinkSync(join(root,id,'Dockerfile'),join(root,other,'Dockerfile'))
  await assert.rejects(contextDir(root,other))
})
test('deploy requires loopback and authentication',async t=>{
  const app=createApp({ADMIN_PASSWORD:'testing-only-pass',MASTER_KEY:'02'.repeat(32),JWT_SECRET:'03'.repeat(32),DB_PATH:':memory:',DOMAIN:'viberun.dev'})
  t.after(()=>app.close())
  for(const [remoteAddress,status] of [['127.0.0.1',401],['192.0.2.1',403]] as const){
    assert.equal((await app.inject({method:'POST',url:'/internal/deploy',payload:spec,remoteAddress})).statusCode,status)
  }
})
