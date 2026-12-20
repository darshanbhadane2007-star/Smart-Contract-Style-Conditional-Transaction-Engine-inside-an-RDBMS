import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initialize,ledger} from '../lib/ledger.js';
const tx={sender_id:1,receiver_id:2,contract_id:1,amount:'12.34'};
function setup(t){
 const db=new DatabaseSync(':memory:');initialize(db);t.after(()=>db.close());
 const run=(route,body,key,query)=>ledger(db,route,new URLSearchParams(query),body,key);
 const send=(changes,key)=>run('transactions',{...tx,...changes},key);
 const balances=()=>run('accounts').map(a=>a.balance);
 return {db,run,send,balances};
}
test('exact debit and credit, safe retry, conflicting retry',t=>{
 const {send,balances,run}=setup(t), key='transfer-test-123';
 assert.equal(send({},key).amount,12.34);
 assert.equal(send({},key).replayed,true);
 assert.throws(()=>send({amount:4},key),{status:409});
 assert.deepEqual(balances(),[987.66,312.34]);
 assert.equal(run('dashboard').total_volume,12.34);
 assert.equal(run('transactions').length,1);
});
test('enforces maximum, funds, reserve and inactive rules',t=>{
 const {send,balances,run}=setup(t);
 assert.equal(send({amount:500}).status,'SUCCESS');
 assert.match(send({amount:501}).message,/limit/);
 assert.match(send({amount:301}).message,/Minimum/);
 assert.equal(send({amount:300}).status,'SUCCESS');
 assert.match(send({amount:201}).message,/Insufficient/);
 run('contracts/1/status',{is_active:false});
 assert.match(send().message,/Inactive/);
 assert.deepEqual(balances(),[200,1100]);
 assert.equal(run('transactions',null,null,'status=REJECTED&account_id=2').length,4);
 assert.equal(run('dashboard').rejected_transactions,4);
});
test('invalid money, references and types do not touch balances',t=>{
 const {send,balances,run}=setup(t);
 for(const amount of [0,-1,NaN,Infinity,'1.002',true,null,[],{},1000000000])assert.throws(()=>send({amount}),{status:422});
 assert.throws(()=>send({receiver_id:1}),{status:422});
 assert.throws(()=>send({sender_id:9}),{status:404});
 assert.throws(()=>run('contracts/1/status',{is_active:'false'}),{status:422});
 assert.deepEqual(balances(),[1000,300]);assert.equal(run('transactions').length,0);
});
test('audit failure rolls back both balances',t=>{
 const {db,send,balances}=setup(t);
 db.exec("CREATE TRIGGER fail BEFORE INSERT ON transactions BEGIN SELECT RAISE(ABORT,'failure'); END");
 assert.throws(()=>send(),/failure/);assert.deepEqual(balances(),[1000,300]);
});
