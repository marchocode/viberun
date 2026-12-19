import assert from 'node:assert/strict'
const base = 'http://127.0.0.1:'+(process.env.PORT || 8080)
assert.equal((await fetch(base+'/health')).status,200)
assert.equal((await fetch(base+'/')).status,200)
assert.equal((await fetch(base+'/api/workspaces')).status,401)
const login = await fetch(base+'/api/login',{
  method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({password:process.env.ADMIN_PASSWORD})
})
assert.equal(login.status,200)
const {token} = await login.json()
for(const endpoint of ['workspaces','llm-configs']){
  const res = await fetch(base+'/api/'+endpoint,{headers:{Authorization:'Bearer '+token}})
  assert.equal(res.status,200)
  assert(Array.isArray(await res.json()))
}
console.log('HTTP smoke passed')
