import {get,put,head,BlobPreconditionFailedError} from '@vercel/blob';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {initialize,ledger,RequestError} from '../lib/ledger.js';

const methods={dashboard:['GET'],accounts:['GET','POST'],contracts:['GET','POST'],transactions:['GET','POST'],health:['GET']};
const conflict='Ledger updated. Refresh before retrying.';
const read=key=>get(key,{access:'private',useCache:false});
const bytes=async object=>Buffer.from(await new Response(object.stream).arrayBuffer());

export default async function handler(req,res) {
  const started=performance.now();
  const send=(status,body)=>{
    res.setHeader('Server-Timing','ledger;dur='+Math.round(performance.now()-started));
    return res.status(status).json(body);
  };
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  const url=new URL(req.url,'https://local'), route=url.searchParams.get('route')||url.pathname.slice(5);
  const allowed=/^contracts\/\d+\/status$/.test(route)?['PATCH']:Object.hasOwn(methods,route)?methods[route]:null;
  if(!allowed)return send(404,{error:'Unknown endpoint'});
  if(!allowed.includes(req.method)){
    res.setHeader('Allow',allowed.join(', '));
    return send(405,{error:'Method not allowed'});
  }
  const write=req.method!=='GET';
  if(write){
    if(req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'Use this app to make changes.'});
    if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return send(415,{error:'Expected JSON.'});
    if(!req.body||typeof req.body!=='object'||Array.isArray(req.body))return send(400,{error:'Expected a JSON object.'});
    if(Buffer.byteLength(JSON.stringify(req.body))>4096)return send(413,{error:'Request too large.'});
  }
  let sid=req.headers.cookie?.match(/(?:^|;\s*)ledger=([a-f0-9]{64})(?:;|$)/)?.[1];
  if(!sid){
    sid=randomBytes(32).toString('hex');
    if(write||route==='dashboard')res.setHeader('Set-Cookie','ledger='+sid+'; Path=/; Max-Age=2592000; Secure; HttpOnly; SameSite=Strict');
  }
  const key='accounts/'+sid+'.sqlite';
  let dir,db;
  try{
    const old=await read(key);
    dir=mkdtempSync('/tmp/ledger-');
    const file=dir+'/data.db',before=old?await bytes(old):null;
    if(old)writeFileSync(file,before);
    db=new DatabaseSync(file);
    if(!old)initialize(db);
    if(route==='health')return send(200,{status:'ok',sqlite:db.prepare('SELECT 1 AS ok').get().ok,storage:'connected'});
    const result=ledger(db,route,url.searchParams,write?req.body:null,req.headers['idempotency-key']);
    db.close(); db=null;
    if(write&&!result.replayed){
      const data=readFileSync(file);
      if(data.length>1000000)return send(413,{error:'Ledger capacity reached.'});
      const opts={access:'private',addRandomSuffix:false,allowOverwrite:!!old};
      if(old){
        const version=await head(key);
        const current=await read(key);
        if(!version.etag||!current||!before.equals(await bytes(current)))return send(409,{error:conflict});
        opts.ifMatch=version.etag;
      }
      await put(key,data,opts);
    }
    return send(req.method==='POST'&&!result.replayed?201:200,result);
  } catch(e){
    if(e instanceof RequestError)return send(e.status,{error:e.message});
    if(e.errcode===2067)return send(409,{error:'That name already exists.'});
    if(e instanceof BlobPreconditionFailedError)return send(409,{error:conflict});
    console.error(JSON.stringify({service:'ledger',method:req.method,kind:e.name,duration:Math.round(performance.now()-started)}));
    return send(503,{error:'Storage busy. Refresh and check your history before retrying.'});
  }finally{
    db?.close();
    if(dir)rmSync(dir,{recursive:true,force:true});
  }
}
