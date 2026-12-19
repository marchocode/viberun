import { existsSync } from 'node:fs'
import { createApp } from './app.js'
import { settings } from './secrets.js'

process.umask(0o077)
if(existsSync('.env')) process.loadEnvFile()
const env = settings.safeParse(process.env)
if(!env.success) throw new Error('Check server/.env and required credentials')
const app = createApp(env.data)
for(const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>app.close())
console.log(await app.listen({host:process.env.LISTEN_HOST==='0.0.0.0'?'0.0.0.0':'127.0.0.1',port:env.data.PORT}))
