import { readFileSync } from 'node:fs'

type Args = {app_name:string,port:number}

export default function register(pi:{registerTool(tool:object):void}) {
  pi.registerTool({
    name:'deploy_app',
    label:'Deploy application',
    description:'Build the current Dockerfile and deploy. Fix failures using the returned logs.',
    parameters:{
      type:'object',additionalProperties:false,required:['app_name','port'],
      properties:{
        app_name:{type:'string',maxLength:63,pattern:'^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$'},
        port:{type:'integer',minimum:1,maximum:65535}
      }
    },
    async execute(_id:string,{app_name,port}:Args,signal?:AbortSignal){
      const token=readFileSync('/run/deploy-token','utf8')
      const res=await fetch(process.env.PAAS_INTERNAL_URL+'/internal/deploy',{
        method:'POST',redirect:'error',signal,
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
        body:JSON.stringify({workspace_id:process.env.PAAS_WORKSPACE_ID,app_name,port})
      })
      const text=await res.text()
      if(!res.ok) throw new Error('Deployment failed. Diagnose and repair before retrying. '+text)
      return {content:[{type:'text',text}],details:JSON.parse(text)}
    }
  })
}
