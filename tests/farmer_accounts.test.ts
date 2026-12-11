import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FarmerAccount } from '../src/components/FarmerAccount';
import { createDatabase, type DbClient } from '../src/server/db';
import { createApiApp } from '../src/server/app';
import { restoreImage } from '../src/server/restore';

describe('Farmer accounts and security boundaries',()=>{
  let db: DbClient;
  let app: ReturnType<typeof createApiApp>;
  let farmerId: string;
  const date='2026-01-01';
  beforeEach(async()=>{
    db=await createDatabase(':memory:');
    app=createApiApp(db);
    farmerId=(await request(app).post('/api/parties').send({partyType:'FARMER',name:'Test Farmer',village:'Test',phone:'9876501234'}).expect(200)).body.party.id;
  });
  afterEach(async()=>{await db.close()});
  async function loan(amount:number,rate:number,index=0) {
    const res=await request(app).post('/api/loans').send({farmerId,principalPaise:amount*100,
      disbursementDate:'2025-01-01',dueDate:date,interestRateBps:rate,rateUnit:'YEARLY',
      interestMethod:'SIMPLE',dayCountConvention:'ACT_365',paymentMode:'CASH',idempotencyKey:'test-'+index}).expect(200);
    expect(res.body.loan.dueDate).toBe(date);
    return res.body.loan.id;
  }
  async function ledger() {
    return (await request(app).get('/api/parties/'+farmerId+'/ledger').expect(200)).body.statement;
  }
  it('posts a backdated loan once across retries but allows a separate identical loan', async () => {
    const draft = { farmerId, disbursementDate: '2024-12-11', dueDate: null,
      principalPaise: 15000000, interestRateBps: 1200, paymentMode: 'CASH', idempotencyKey: 'loan-draft-1' };
    const post = (payload: typeof draft) => request(app).post('/api/loans').send(payload);
    const retries = await Promise.all(Array.from({ length: 5 }, () => post(draft).expect(200)));
    expect(new Set(retries.map(r => r.body.loan.id)).size).toBe(1);
    await post({ ...draft, principalPaise: 16000000 }).expect(409);
    const second = await post({ ...draft, idempotencyKey: 'loan-draft-2' }).expect(200);
    expect(second.body.loan.loanNo).not.toBe(retries[0].body.loan.loanNo);
    expect(second.body.loans).toHaveLength(2);
    expect(second.body.loanTransactions).toHaveLength(2);
    expect(second.body.khata.journalEntries).toHaveLength(2);
    expect(await db.get('SELECT COUNT(*) AS n FROM issued_numbers_log WHERE doc_type = ?', 'LOAN')).toEqual({ n: 2 });
  });
  it('shows ten loans, settles 1.5 lakh principal plus 50,000 interest and retains one lakh',async()=>{
    for(let i=0;i<10;i++) await loan(i<5?10000:20000,i<5?0:5000,i);
    const before=await request(app).get('/api/loans').query({farmerId,asOfDate:date}).expect(200);
    expect(before.body.loans).toHaveLength(10);
    const html=renderToStaticMarkup(createElement(FarmerAccount,{id:farmerId,data:{
      asOf:date,loans:before.body.loans,transactions:before.body.loanTransactions,pattis:[],credits:{}
    }}));
    expect(html.match(/<summary/g)).toHaveLength(10);
    expect(html).toContain('1,50,000');
    expect(html).toContain('50,000');
    expect(html).toContain('2,00,000');
    expect(html).toContain('DISBURSEMENT');
    expect(before.body.loans.reduce((s:number,l:any)=>s+l.totalOutstandingAsOfTodayPaise,0)).toBe(20000000);
    const commodityId=(await request(app).post('/api/stock/commodities').send({code:'CROP',nameEn:'Crop'}).expect(200)).body.commodity.id;
    const response=await request(app).post('/api/pattis/farmer').send({farmerId,pattiDate:date,
      ownershipMode:'SGT_OWNED',items:[{commodityId,bags:200,grossWeightGrams:10000000,netWeightGrams:10000000,ratePerQuintalPaise:300000}],
      recoverLoanInPatti:true,paymentMode:'CREDIT_PAYABLE'}).expect(200);
    const fp=response.body.farmerPatti;
    expect(fp).toMatchObject({loanPrincipalRecoveredPaise:15000000,loanInterestRecoveredPaise:5000000,balancePayablePaise:10000000,amountPaidNowPaise:0});
    expect(response.body.loanTransactions.filter((t:any)=>t.txnType==='PATTI_RECOVERY')).toHaveLength(10);
    expect(response.body.loans.every((l:any)=>l.status==='CLOSED')).toBe(true);
    expect(await ledger()).toMatchObject({closingBalancePaise:10000000,closingBalanceType:'CR'});
    const historical=await request(app).get('/api/parties/'+farmerId+'/ledger?toDate=2025-12-31').expect(200);
    expect(historical.body.statement.bucketSummary.loanPrincipalReceivablePaise).toBe(15000000);
    const payment={farmerId,pattiIds:[fp.id],settlementDate:date,paymentMode:'CASH',settlementAmountPaise:2500000,idempotencyKey:'pay'};
    await request(app).post('/api/pattis/farmer/direct-settlement').send(payment).expect(200);
    await request(app).post('/api/pattis/farmer/direct-settlement').send(payment).expect(400);
    expect(await ledger()).toMatchObject({closingBalancePaise:7500000,closingBalanceType:'CR'});
    const backup=(await request(app).post('/api/system/backup').expect(200)).body;
    expect(backup.verification.valid).toBe(true);
    expect(JSON.stringify(backup.snapshot)).not.toContain('Test Farmer');
    const restored=new Database(await restoreImage(backup.snapshot));
    try {
      expect(restored.prepare('SELECT count(*) AS n FROM loan_transactions').get()).toEqual({n:20});
      expect(restored.prepare('SELECT count(*) AS n FROM farmer_patti_items').get()).toEqual({n:1});
      expect(restored.prepare('SELECT balance_payable_paise AS n FROM farmer_pattis').get()).toEqual({n:7500000});
    }finally{restored.close()}
  });
  it('holds excess cash once, supports partial refund and rejects overdrawing',async()=>{
    await loan(100000,5000);
    const post=(key:string,amountPaise:number,refund=false)=>request(app).post('/api/farmers/settle-cash').send({farmerId,date,amountPaise,key,refund,paymentMode:'CASH'});
    expect((await post('a',25000000).expect(200)).body.heldPaise).toBe(10000000);
    await post('a',25000000).expect(400);
    await post('b',2000000,true).expect(200);
    await post('c',9000000,true).expect(400);
    expect((await request(app).get('/api/bootstrap')).body.farmerCashCredits[farmerId]).toBe(8000000);
    expect(await ledger()).toMatchObject({closingBalancePaise:8000000,closingBalanceType:'CR'});
  });
  it('replays manual interest allocation and rejects excess',async()=>{
    const id=await loan(100,1000);
    const path='/api/loans/'+id+'/due-date';
    await request(app).put(path).send({dueDate:'2024-12-31'}).expect(400);
    await request(app).put(path).send({dueDate:'2026-02-01'}).expect(200);
    const url='/api/loans/'+id+'/repayments';
    await request(app).post(url).send({repaymentDate:date,amountPaise:12000}).expect(400);
    await request(app).post(url).send({repaymentDate:date,amountPaise:1000,allocationOverride:'MANUAL',manualPrincipalPaise:0,manualInterestPaise:1000}).expect(200);
    const loans=(await request(app).get('/api/loans').query({asOfDate:date})).body.loans;
    expect(loans[0]).toMatchObject({dueDate:"2026-02-01",principalOutstandingPaise:10000,accruedInterestAsOfTodayPaise:0});
  });
  it('rolls back a failed opening and preserves distinct rates and QR',async()=>{
    await request(app).post('/api/day-close').send({businessDate:date,physicalCashCountedPaise:0}).expect(200);
    const item={nameEn:'Wheat',code:'WHEAT',qrCode:'W01',purchaseGstBps:500,salesGstBps:1200,openingQuantityQuintals:1,openingDate:date};
    await request(app).post('/api/stock/commodities').send(item).expect(423);
    expect(await db.get("SELECT id FROM commodities WHERE code='WHEAT'")).toBeUndefined();
    const created=await request(app).post('/api/stock/commodities').send({...item,openingDate:'2026-01-02'}).expect(200);
    expect(created.body.stockStatuses[0].commodity).toMatchObject({qrCode:'W01',purchaseGstBps:500,salesGstBps:1200});
  });
  it('verifies an export over 1 MB without posting it back to Express', async()=>{
    await db.run('UPDATE parties SET signature_data_url = ? WHERE id = ?', 'x'.repeat(1100000), farmerId);
    const res=await request(app).post('/api/system/backup').expect(200);
    expect(res.text.length).toBeGreaterThan(1048576);
    expect(res.body.verification.valid).toBe(true);
    const check = await request(app).post('/api/system/verify-backup').send({snapshot:res.body.snapshot}).expect(200);
    expect(check.body.verification.valid).toBe(true);
  });
  it('does not guess between identical withdrawals',async()=>{
    const bank=(await request(app).post('/api/banks').send({bankName:'Example Bank',accountLabel:'Test account',
      accountNumber:'112233445566',ifscCode:'CNRB0001122',accountType:'CURRENT',openingDate:date,openingBalancePaise:100000}).expect(200)).body.bankAccount;
    for (const ref of ['aa','bb']) await request(app).post('/api/banks/transfers').send({
      transferType:'BANK_TO_CASH',transactionDate:date,amountPaise:10000,fromBankAccountId:bank.id,referenceNo:ref,idempotencyKey:ref}).expect(200);
    const path='/api/banks/'+bank.id;
    await request(app).post(path+'/statement-lines').send({lines:[{valueDate:date,description:'Withdrawal',referenceNo:'',debitPaise:10000,creditPaise:0}]}).expect(200);
    expect((await request(app).post(path+'/reconcile').expect(200)).body.reconciliation.matchedCount).toBe(0);
  });

  it('requires a session outside fixture mode and revokes it after self-change',async()=>{
    const owner=(await request(app).post('/api/users').send({username:'testowner',password:'test-password',role:'OWNER',fullName:'Fixture Owner'}).expect(200)).body.user;
    Object.defineProperty(db,'testFixture',{value:false});
    await request(app).get('/api/bootstrap').set('x-sgt-user-id',owner.id).expect(401);
    await request(app).post('/api/admin/migrations/purge-sample-data').expect(404);
    const token=(await request(app).post('/api/auth/login').send({username:'testowner',password:'test-password'})).body.sessionToken;
    const change=(currentPassword?:string)=>request(app).post('/api/auth/change-password').set('x-sgt-session-token',token).send({currentPassword,newPassword:'second-password'});
    await change().expect(401);
    await change('test-password').expect(200);
    await request(app).get('/api/bootstrap').set('x-sgt-session-token',token).expect(401);
    await db.run('DELETE FROM users');
    await request(app).get('/api/bootstrap').expect(401);
  });
});
