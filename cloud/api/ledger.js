import {get,put,head} from '@vercel/blob';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
function ledger(path,options,handle,saved){
const db={run:(sql,args)=>args?handle.prepare(sql).run(...args):handle.exec(sql)};
if(!saved)db.run(`CREATE TABLE accounts(account_id INTEGER PRIMARY KEY,account_name TEXT UNIQUE,balance INTEGER CHECK(balance>=0),created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE contracts(contract_id INTEGER PRIMARY KEY,contract_name TEXT UNIQUE,description TEXT,min_sender_balance INTEGER,max_transfer_amount INTEGER,is_active INTEGER DEFAULT 1,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE transactions(transaction_id INTEGER PRIMARY KEY,sender_id INTEGER,receiver_id INTEGER,contract_id INTEGER,amount INTEGER,status TEXT,message TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
INSERT INTO accounts(account_name,balance) VALUES ('Asha',100000),('Dev',30000);INSERT INTO contracts(contract_name,description,min_sender_balance,max_transfer_amount) VALUES('Standard','Keep 200 in reserve',20000,50000);`);
const u=new URL(path,'https://localhost'),p=u.pathname,b=options.body,q=(sql,args=[])=>handle.prepare(sql).all(...args);
function money(x){if(!/^\d{1,9}(\.\d{1,2})?$/.test(String(x)))throw Error();return Math.round(Number(x)*100)}
function name(x){if(typeof x!=='string'||!x.trim()||/[<>]/.test(x)||x.length>100)throw Error();return x.trim()}
let result;
if(options.body){
if(p==='/api/accounts'){db.run('insert into accounts(account_name,balance)values(?,?)',[name(b.account_name),money(b.initial_balance)]);result=q('select account_id,balance/100.0 balance from accounts order by account_id desc limit 1')[0]}
else if(p.endsWith('/status')){db.run('update contracts set is_active=? where contract_id=?',[+b.is_active,+p.split('/')[3]]);result={}}
else if(p==='/api/contracts'){db.run('insert into contracts(contract_name,description,min_sender_balance,max_transfer_amount)values(?,?,?,?)',[name(b.contract_name),b.description||'',money(b.min_sender_balance),money(b.max_transfer_amount)]);result=q('select contract_id from contracts order by contract_id desc limit 1')[0]}
else{let x=+b.sender_id,y=+b.receiver_id,z=+b.contract_id,a=money(b.amount);
db.run('begin immediate');try{let c=q('select * from contracts where contract_id=?',[z])[0],v=q('select balance from accounts where account_id=?',[x])[0];if(!c||!v||!q('select 1 from accounts where account_id=?',[y]).length)throw Error('Check selections');
let fail=x===y||!a?'Choose different accounts and a positive amount':!c.is_active?'Inactive contract':a>c.max_transfer_amount?'Transfer limit exceeded':v.balance-a<c.min_sender_balance?'Minimum balance violation':'';
if(!fail){db.run('update accounts set balance=balance-? where account_id=?',[a,x]);db.run('update accounts set balance=balance+? where account_id=?',[a,y])}
db.run('insert into transactions(sender_id,receiver_id,contract_id,amount,status,message)values(?,?,?,?,?,?)',[x,y,z,a,fail?'REJECTED':'SUCCESS',fail||'Transfer completed']);result=q('select * from transactions order by transaction_id desc limit 1')[0];db.run('commit')}catch(e){db.run('rollback');throw e}}
return result}
let accounts=q('select account_id,account_name,balance/100.0 balance,created_at from accounts');
if(p==='/api/accounts')return accounts;
if(p==='/api/contracts')return q('select contract_id,contract_name,description,min_sender_balance/100.0 min_sender_balance,max_transfer_amount/100.0 max_transfer_amount,is_active,created_at from contracts');
let ts=q('select t.*,a.account_name sender_name,b.account_name receiver_name,c.contract_name from transactions t join accounts a on t.sender_id=a.account_id join accounts b on t.receiver_id=b.account_id join contracts c on t.contract_id=c.contract_id order by transaction_id desc').map(t=>({...t,amount:t.amount/100}));
if(p==='/api/dashboard'){let ok=ts.filter(t=>t.status==='SUCCESS');return {accounts,total_accounts:accounts.length,successful_transactions:ok.length,rejected_transactions:ts.length-ok.length,total_volume:ok.reduce((a,t)=>a+t.amount,0)}}
let f=u.searchParams,id=+f.get('account_id');return ts.filter(t=>(!id||[t.sender_id,t.receiver_id].includes(id))&&(!f.get('status')||t.status===f.get('status'))).slice(0,+f.get('limit')||ts.length)
}
export default async function handler(req,res){
res.setHeader('Cache-Control','private, no-store');
const url=new URL(req.url,'https://local'),route=url.searchParams.get('route')||url.pathname.slice(5),verb=req.method;
if(!/^(dashboard|accounts|contracts|transactions|health|contracts\/\d+\/status)$/.test(route))return res.status(404).json({error:'Unknown endpoint'});
if(verb!=='GET'&&!(verb==='POST'&&['accounts','contracts','transactions'].includes(route))&&!(verb==='PATCH'&&route.endsWith('/status')))return res.status(405).json({error:'Method not allowed'});
const change=verb!=='GET';
if(change&&(!req.headers['content-type']?.startsWith('application/json')||!req.body||JSON.stringify(req.body).length>1800||req.headers['sec-fetch-site']==='cross-site'))return res.status(400).json({error:'Invalid request'});
let sid=req.headers.cookie?.match(/(?:^|; )ledger=([a-f0-9]{64})(?:;|$)/)?.[1];
if(!sid){sid=randomBytes(32).toString('hex');if(change||route==='dashboard')res.setHeader('Set-Cookie','ledger='+sid+'; Path=/; Max-Age=2592000; Secure; HttpOnly; SameSite=Strict')}
let dir=mkdtempSync('/tmp/ledger-'),file=dir+'/data.db',db,key='accounts/'+sid+'.sqlite';
try{
const old=await get(key,{access:'private',useCache:false});
const before=old?Buffer.from(await new Response(old.stream).arrayBuffer()):null;if(old)writeFileSync(file,before);
db=new DatabaseSync(file);
if(route==='health')return res.json({status:'ok',sqlite:db.prepare('select 1 as ok').get().ok,storage:'connected'});
let result;
try{result=ledger('/api/'+route+url.search,{body:change?req.body:null},db,old)}catch{return res.status(400).json({error:'Check names, balances and transfer limits. Duplicate names are not allowed.'})}
db.close();db=null;
if(change){const bytes=readFileSync(file);if(bytes.length>1000000)return res.status(413).json({error:'Ledger capacity reached.'});const opts={access:'private',addRandomSuffix:false,allowOverwrite:!!old};
if(!old)await put(key,bytes,opts);
else{
const version=await head(key);
const current=await get(key,{access:'private',useCache:false});
if(!version.etag||!current||!before.equals(Buffer.from(await new Response(current.stream).arrayBuffer())))return res.status(409).json({error:'Ledger updated. Refresh before retrying.'});
await put(key,bytes,{...opts,ifMatch:version.etag})}}
return res.json(result)
}catch(e){console.error(e.name,e.constructor.name);return res.status(503).json({error:'Storage busy. Refresh before retrying.'})}finally{db?.close();rmSync(dir,{recursive:true,force:true})}
}
