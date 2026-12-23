// Integer paise in SQLite. The HTTP boundary always uses rupees.
export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function check(condition, message, status=422) {
  if (!condition) throw new RequestError(status, message);
}
function money(value) {
  check(['number','string'].includes(typeof value) && /^\d{1,9}(\.\d{1,2})?$/.test(String(value)),
    'Use a nonnegative amount with at most two decimal places and nine whole digits.');
  const [whole, fraction=''] = String(value).split('.');
  return Number(whole)*100 + Number(fraction.padEnd(2,'0'));
}
function id(value) {
  check(['number','string'].includes(typeof value) && /^[1-9]\d{0,8}$/.test(String(value)), 'Choose a valid ID.');
  return Number(value);
}
function name(value) {
  check(typeof value==='string' && value.trim() && !/[<>\x00-\x1f]/.test(value) && value.length<=100,
    'Enter a name of up to 100 characters without angle brackets.');
  return value.trim();
}
export function initialize(db) {
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE accounts(account_id INTEGER PRIMARY KEY, account_name TEXT NOT NULL UNIQUE,
      balance INTEGER NOT NULL CHECK(balance>=0), created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE contracts(contract_id INTEGER PRIMARY KEY, contract_name TEXT NOT NULL UNIQUE, description TEXT,
      min_sender_balance INTEGER NOT NULL CHECK(min_sender_balance>=0),
      max_transfer_amount INTEGER NOT NULL CHECK(max_transfer_amount>0),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)), created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE transactions(transaction_id INTEGER PRIMARY KEY,
      sender_id INTEGER NOT NULL REFERENCES accounts(account_id),
      receiver_id INTEGER NOT NULL REFERENCES accounts(account_id),
      contract_id INTEGER NOT NULL REFERENCES contracts(contract_id),
      amount INTEGER NOT NULL CHECK(amount>0), status TEXT CHECK(status IN ('REJECTED','SUCCESS')),
      message TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, CHECK(sender_id<>receiver_id));
    INSERT INTO accounts(account_name,balance) VALUES ('Asha',100000),('Dev',30000);
    INSERT INTO contracts(contract_name,description,min_sender_balance,max_transfer_amount)
      VALUES('Standard','Keep 200 in reserve',20000,50000);`);
}
function transfer(db,b,key) {
  const sender=id(b.sender_id), receiver=id(b.receiver_id), contract=id(b.contract_id), amount=money(b.amount);
  check(amount>0 && sender!==receiver,'Choose different accounts and a positive amount.');
  if (key!==undefined) check(typeof key==='string' && /^[a-zA-Z0-9_-]{16,80}$/.test(key),'Invalid idempotency key.');
  db.exec('BEGIN IMMEDIATE');
  try {
    // Additive migration also applies to existing browser ledgers.
    db.exec(`CREATE TABLE IF NOT EXISTS transfer_keys(
      request_id TEXT PRIMARY KEY, transaction_id INTEGER UNIQUE NOT NULL REFERENCES transactions(transaction_id))`);
    const previous=key && db.prepare('SELECT t.* FROM transfer_keys k JOIN transactions t USING(transaction_id) WHERE request_id=?').get(key);
    if (previous) {
      check(previous.sender_id===sender && previous.receiver_id===receiver && previous.contract_id===contract &&
        previous.amount===amount,'Request key already used with different details.',409);
      db.exec('COMMIT');
      return {...previous,amount:previous.amount/100,replayed:true};
    }
    const rules=db.prepare('SELECT * FROM contracts WHERE contract_id=?').get(contract);
    const balance=db.prepare('SELECT balance FROM accounts WHERE account_id=?');
    const from=balance.get(sender), to=balance.get(receiver);
    check(rules && from && to,'Account or contract not found.',404);
    const reason=rules.is_active!==1 ? 'Inactive contract' :
      amount>rules.max_transfer_amount ? 'Transfer limit exceeded' :
      from.balance<amount ? 'Insufficient balance' :
      from.balance-amount<rules.min_sender_balance ? 'Minimum balance violation' : '';
    if (!reason) {
      check(Number.isSafeInteger(to.balance+amount),'Receiver balance limit reached.');
      const update=db.prepare('UPDATE accounts SET balance=balance+? WHERE account_id=?');
      update.run(-amount,sender); update.run(amount,receiver);
    }
    const tx=db.prepare(`INSERT INTO transactions(sender_id,receiver_id,contract_id,amount,status,message)
      VALUES (?,?,?,?,?,?) RETURNING *`).get(sender,receiver,contract,amount,reason?'REJECTED':'SUCCESS',reason||'Transfer completed');
    if(key) db.prepare('INSERT INTO transfer_keys VALUES (?,?)').run(key,tx.transaction_id);
    db.exec('COMMIT');
    return {...tx,amount:tx.amount/100};
  } catch(error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
export function ledger(db,route,params,b,key) {
  const accounts=()=>db.prepare('SELECT account_id,account_name,balance/100.0 balance,created_at FROM accounts ORDER BY account_id').all();
  if(b) {
    if(route==='accounts') return db.prepare(`INSERT INTO accounts(account_name,balance) VALUES(?,?)
      RETURNING account_id,balance/100.0 balance`).get(name(b.account_name),money(b.initial_balance??0));
    if(route==='contracts') {
      const max=money(b.max_transfer_amount), desc=b.description??'';
      check(max>0,'The transfer limit must be positive.');
      check(typeof desc==='string' && desc.length<=500,'Use a description up to 500 characters.');
      return db.prepare(`INSERT INTO contracts(contract_name,description,min_sender_balance,max_transfer_amount)
        VALUES (?,?,?,?) RETURNING contract_id`).get(name(b.contract_name),desc.trim(),money(b.min_sender_balance??0),max);
    }
    if(route.endsWith('/status')) {
      check(typeof b.is_active==='boolean','Supply a boolean contract status.');
      const changed=db.prepare('UPDATE contracts SET is_active=? WHERE contract_id=? RETURNING contract_id,is_active')
        .get(Number(b.is_active),id(route.split('/')[1]));
      check(changed,'Contract not found.',404);
      return changed;
    }
    return transfer(db,b,key);
  }
  if(route==='accounts') return accounts();
  if(route==='contracts') return db.prepare(`SELECT contract_id,contract_name,description,min_sender_balance/100.0 min_sender_balance,
    max_transfer_amount/100.0 max_transfer_amount,is_active,created_at FROM contracts ORDER BY contract_id`).all();
  const dashboard=route==='dashboard';
  const account=dashboard?null:params.get('account_id'), status=dashboard?null:params.get('status');
  check(!status || ['REJECTED','SUCCESS'].includes(status),'Invalid status filter.');
  const limit=dashboard?10:params.has('limit')?id(params.get('limit')):-1;
  const offset=dashboard?0:Number(params.get('offset')||0);
  check(Number.isSafeInteger(offset) && offset>=0 && offset<=1000000,'Invalid page offset.');
  const where=[], args=[];
  if(account) {where.push('(t.sender_id=? OR t.receiver_id=?)');args.push(id(account),id(account));}
  if(status) {where.push('t.status=?');args.push(status);}
  const rows=db.prepare(`SELECT t.*,a.account_name sender_name,b.account_name receiver_name,c.contract_name
    FROM transactions t JOIN accounts a ON t.sender_id=a.account_id JOIN accounts b ON t.receiver_id=b.account_id
    JOIN contracts c ON t.contract_id=c.contract_id ${where.length?'WHERE '+where.join(' AND '):''}
    ORDER BY transaction_id DESC LIMIT ? OFFSET ?`).all(...args,limit,offset).map(t=>({...t,amount:t.amount/100}));
  if (!dashboard) return rows;
  const list=accounts();
  return {accounts:list,total_accounts:list.length,recent:rows,...db.prepare(`
    SELECT count(*) FILTER(WHERE status='SUCCESS') successful_transactions,
      count(*) FILTER(WHERE status='REJECTED') rejected_transactions,
      coalesce(sum(amount) FILTER(WHERE status='SUCCESS'),0)/100.0 total_volume FROM transactions`).get()};
}
