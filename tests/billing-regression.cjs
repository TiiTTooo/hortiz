const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {stripTypeScriptTypes}=require('node:module');
const code=stripTypeScriptTypes(fs.readFileSync('supabase/functions/smart-service/index.ts','utf8').replace(/^import .*;$/m,''));
const ref='hortiz-loja-9001';
const recurring={id:'sub_1',customer:'cus_1',status:'ACTIVE',value:10,cycle:'MONTHLY',externalReference:ref};
async function scenario({status='ativa',admin=true,action='assinar',payments=[],subs=[recurring],failRead=false}={}){
  let handler;
  const records={id:73,loja_id:9001,status,valor_mensal:10,asaas_customer_id:'cus_1',asaas_sub_id:'sub_1'};
  const calls=[];
  const database={
    auth:{getUser:async()=>({data:{user:{id:'u'}}})},
    from(table){
      let operation='select',payload={},isOther=false;
      const chain={
        select(){return chain},eq(){return chain},neq(){isOther=true;return chain},in(){return chain},or(){return chain},not(){return chain},limit(){return chain},
        update(p){operation='update';payload=p;return chain},
        single(){return result()},maybeSingle(){return result()},
        then(resolve,reject){return Promise.resolve(result()).then(resolve,reject)}
      };
      function result(){
        if(table==='perfis')return {data:{is_admin:admin}};
        if(table==='config_sistema')return {data:[{chave:'asaas_key',valor:'mock'},{chave:'asaas_modo',valor:'sandbox'}]};
        if(table==='lojas')return {data:{id:9001,nome:'Loja fictícia de testes',ativa:true,cnpj:'12345678901',cobranca_para:'loja'}};
        if(table==='loja_membros')return {data:{role:'manager'}};
        if(table==='assinaturas'){
          if(isOther)return {data:[]};
          if(operation==='update')Object.assign(records,payload);
          return {data:{...records}};
        }
        throw new Error(table);
      }
      return chain;
    }
  };
  const fakeFetch=async(url,init={})=>{
    const u=new URL(url), method=init.method||'GET';calls.push([method,u.pathname]);
    if(u.pathname.includes('/customers/'))return Response.json({id:'cus_1'});
    if(u.pathname.includes('/subscriptions/')){
      if(method==='DELETE')return Response.json({deleted:true});
      if(failRead)return Response.json({error:'temporary'},{status:503});
      return Response.json(recurring);
    }
    if(u.pathname.endsWith('/subscriptions')){
      if(method==='POST')return Response.json(recurring);
      return Response.json({data:subs,hasMore:false});
    }
    if(u.pathname.endsWith('/payments'))return Response.json({data:payments,hasMore:false});
    if(u.pathname.includes('/pixQrCode'))return Response.json({});
    throw new Error('unexpected fetch '+url);
  };
  vm.runInNewContext(code,{Deno:{serve:fn=>handler=fn,env:{get:()=>''}},createClient:()=>database,Response,Request,AbortSignal,fetch:fakeFetch,Date,console,URL,Map,Number,encodeURIComponent});
  const response=await handler(new Request('https://example.com',{method:'POST',body:JSON.stringify({loja_id:9001,plano:'mensal',action})}));
  return {status:response.status,body:await response.json(),calls,records};
}
(async()=>{
 const noPending=await scenario();assert.equal(noPending.status,409);assert(!noPending.calls.some(([m,p])=>m==='POST'&&p.endsWith('/subscriptions')));
 const overdue=await scenario({payments:[{id:'pay_1',status:'OVERDUE',dueDate:'2026-12-01',invoiceUrl:'http://example.test',value:10}]});assert.equal(overdue.status,200);assert.equal(overdue.body.payment_id,'pay_1');assert(!overdue.calls.some(([m,p])=>m==='POST'&&p.endsWith('/subscriptions')));
 const failed=await scenario({failRead:true});assert.equal(failed.status,500);assert(!failed.calls.some(([m,p])=>m==='POST'&&p.endsWith('/subscriptions')));
 const duplicates=await scenario({subs:[recurring,{...recurring,id:'sub_2'}]});assert.equal(duplicates.status,409);assert(!duplicates.calls.some(([m,p])=>m==='POST'&&p.endsWith('/subscriptions')));
 const exempt=await scenario({status:'cortesia'});assert.equal(exempt.status,409);assert.equal(exempt.calls.length,0);
 const forbidden=await scenario({action:'isentar',admin:false});assert.equal(forbidden.status,403);assert.equal(forbidden.calls.length,0);
 const exempted=await scenario({action:'isentar',subs:[recurring,{...recurring,id:'sub_2'}]});assert.equal(exempted.status,200);assert.equal(exempted.records.status,'cortesia');assert.equal(exempted.records.asaas_sub_id,null);assert.equal(exempted.calls.filter(([m])=>m==='DELETE').length,2);
 console.log('7 cenários de cobrança validados (Asaas simulado)');
})().catch(e=>{console.error(e);process.exit(1)});
