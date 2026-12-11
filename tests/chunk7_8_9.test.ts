import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createDatabase, DbClient } from '../src/server/db';
import { createApiApp } from '../src/server/app';
import { UserRole } from '../src/shared/types';
import type express from 'express';

describe('Chunks 7, 8 & 9: Buyer Collections (AT-09), Expenses, Day-Close (AT-15), SMS (AT-12), Reports, Backup (AT-18) & Security Hardening', () => {
  let db: DbClient;
  let app: express.Express;
  let ownerId: string;
  let tradingStaffId: string;
  let sunflowerId: string;
  let buyerId: string;

  beforeEach(async () => {
    db = await createDatabase(':memory:');
    app = createApiApp(db);

    // 1. Create Owner and Trading Staff users
    const ownerRes = await request(app).post('/api/users').send({
      username: 'owner_sgt',
      password: 'StrongPassword#2026',
      fullName: 'Basavaraj Patil (Owner)',
      role: UserRole.OWNER,
      canViewSensitiveKyc: true,
    });
    expect(ownerRes.status).toBe(200);
    ownerId = ownerRes.body.user.id;

    const staffRes = await request(app)
      .post('/api/users')
      .set('x-sgt-user-id', ownerId)
      .send({
        username: 'trader_staff',
        password: 'StaffPassword#2026',
        fullName: 'Mallikarjun (Trading Staff)',
        role: UserRole.TRADING_STAFF,
        canViewSensitiveKyc: false,
      });
    expect(staffRes.status).toBe(200);
    tradingStaffId = staffRes.body.user.id;

    // 2. Seed commodities and record owned Goods In stock
    const seedRes = await request(app)
      .post('/api/stock/commodities/seed-standard')
      .set('x-sgt-user-id', ownerId);
    expect(seedRes.status).toBe(200);
    const sunflower = seedRes.body.stockStatuses.find(
      (s: any) => s.commodity.code === 'SUNFLOWER'
    );
    sunflowerId = sunflower.commodity.id;

    // 3. Register Buyer Party
    const buyerRes = await request(app)
      .post('/api/parties')
      .set('x-sgt-user-id', ownerId)
      .send({
        partyType: 'BUYER',
        name: 'Kalyani Agro Oils Pvt Ltd',
        village: 'Raichur Industrial Area',
        phonePrimary: '9880011223',
        gstin: '29AABCK1234F1Z5',
      });
    expect(buyerRes.status).toBe(200);
    buyerId = buyerRes.body.party.id;

    // 4. Record Owned Goods In (100 bags, 50 Quintals @ ₹6,000/Q = ₹3,00,000)
    const giRes = await request(app)
      .post('/api/stock/movements')
      .set('x-sgt-user-id', ownerId)
      .send({
        commodityId: sunflowerId,
        transactionDate: '2026-10-25',
        direction: 'GOODS_IN',
        ownershipType: 'SGT_OWNED',
        bags: 100,
        weightGrams: 5_000_000,
        ratePerQuintalPaise: 600_000,
        partyName: 'Local Mandi Purchase',
        settlementMode: 'CASH',
        reason: 'Initial stock for Chunk 7-9 tests',
      });
    expect(giRes.status).toBe(200);
  });

  it('rejects misallocated collections, keeps cheques pending and reverses stock at original cost',async()=>{
    const post=(url:string,body:object)=>request(app).post('/api/'+url).set('x-sgt-user-id',ownerId).send(body);
    const other=(await post('parties',{partyType:'BUYER',name:'Another buyer',village:'Another',phonePrimary:'9800001234'}).expect(200)).body.party;
    const sale=await post('bills/cash-credit',{billDate:'2026-10-26',billKind:'CREDIT_BILL',buyerId,ownershipMode:'SGT_OWNED',
      items:[{commodityId:sunflowerId,bags:40,netWeightGrams:2000000,ratePerQuintalPaise:650000}],paymentMode:'CREDIT'}).expect(200);
    const billId=sale.body.cashCreditBill.id;
    const receipt={buyerId,targetBillType:'CASH_CREDIT_BILL',targetBillId:billId,amountPaise:10000};
    await post('collections',{...receipt,buyerId:other.id}).expect(400);
    await post('collections',{...receipt,paymentMode:'CHEQUE'}).expect(400);
    await post('expenses',{paymentMode:'CHEQUE',payeeName:'Example',category:'HAMALI_LABOR',amountPaise:10000}).expect(400);
    expect(await db.get('SELECT COUNT(*) AS n FROM collections_receipts')).toEqual({n:0});
    const reversal=await post('bills/cash-credit/'+billId+'/reverse',{reversalDate:'2026-10-27',reason:'Customer returned goods'}).expect(200);
    expect(reversal.body.stockStatuses.find((s:any)=>s.commodity.id===sunflowerId)).toMatchObject({
      closingOwnedBags:100,closingStockValuationPaise:30000000});
  });

  it('1. Chunk 7 (AT-09 & DR-12): Records partial Buyer Collection against Credit Bill and enforces privacy on restricted Expenses/Drawings', async () => {
    // Issue a Credit Bill for 40 bags (20 Quintals) @ ₹6,500/Q = ₹1,30,000 on CREDIT
    const billRes = await request(app)
      .post('/api/bills/cash-credit')
      .set('x-sgt-user-id', ownerId)
      .send({
        billDate: '2026-10-26',
        billKind: 'CREDIT_BILL',
        buyerId,
        ownershipMode: 'SGT_OWNED',
        items: [
          {
            commodityId: sunflowerId,
            bags: 40,
            netWeightGrams: 2_000_000,
            ratePerQuintalPaise: 650_000,
            gstApplicable: false,
          },
        ],
        paymentMode: 'CREDIT',
        amountReceivedNowPaise: 0,
      });
    expect(billRes.status).toBe(200);
    const bill = billRes.body.cashCreditBill;
    expect(bill.netBillAmountPaise).toBe(13_000_000); // ₹1,30,000
    expect(bill.balanceReceivablePaise).toBe(13_000_000);

    // Record Partial Buyer Collection of ₹50,000 (5,000,000 paise) against the Credit Bill (AT-09)
    const colRes = await request(app)
      .post('/api/collections')
      .set('x-sgt-user-id', ownerId)
      .send({
        receiptDate: '2026-10-27',
        buyerId,
        targetBillType: 'CASH_CREDIT_BILL',
        targetBillId: bill.id,
        amountPaise: 5_000_000,
        discountAllowedPaise: 0,
        paymentMode: 'CASH',
        referenceNo: 'CASH-PART-01',
        notes: 'First partial payment against SGT-CB-000001',
      });
    expect(colRes.status).toBe(200);
    expect(colRes.body.collection.receiptNo).toBe('SGT-RC-000001');
    expect(colRes.body.collection.billBalanceBeforePaise).toBe(13_000_000);
    expect(colRes.body.collection.billBalanceAfterPaise).toBe(8_000_000); // ₹80,000 remaining due

    // Verify updated bill balance
    const updatedBillRes = await request(app)
      .get(`/api/bills/cash-credit/${bill.id}`)
      .set('x-sgt-user-id', ownerId);
    expect(updatedBillRes.body.cashCreditBill.balanceReceivablePaise).toBe(8_000_000);

    // Record 1 Public Operating Expense & 1 Restricted Personal Insurance Voucher (DR-12)
    const exp1 = await request(app)
      .post('/api/expenses')
      .set('x-sgt-user-id', ownerId)
      .send({
        voucherDate: '2026-10-27',
        category: 'HAMALI_LABOR',
        accountingClassification: 'OPERATING_EXPENSE',
        payeeName: 'Mandi Hamali Sangha',
        amountPaise: 250_000, // ₹2,500
        paymentMode: 'CASH',
        isRestrictedPersonal: false,
      });
    expect(exp1.status).toBe(200);
    expect(exp1.body.voucher.voucherNo).toBe('SGT-EX-000001');

    const exp2 = await request(app)
      .post('/api/expenses')
      .set('x-sgt-user-id', ownerId)
      .send({
        voucherDate: '2026-10-27',
        category: 'INSURANCE_POLICY',
        accountingClassification: 'OWNER_DRAWING',
        partyId: buyerId,
        payeeName: 'LIC Personal Family Policy',
        amountPaise: 1_500_000, // ₹15,000
        paymentMode: 'CASH',
        isRestrictedPersonal: true,
      });
    expect(exp2.status).toBe(200);
    expect(exp2.body.voucher.voucherNo).toBe('SGT-EX-000002');

    const ledgerUrl = '/api/parties/'+buyerId+'/ledger';
    const ownerLedger = await request(app).get(ledgerUrl).set('x-sgt-user-id',ownerId).expect(200);
    const staffLedger = await request(app).get(ledgerUrl).set('x-sgt-user-id',tradingStaffId).expect(200);
    expect(ownerLedger.text).toContain('LIC Personal Family Policy');
    expect(staffLedger.text).not.toContain('LIC Personal Family Policy');

    // Owner sees both vouchers (2), Trading Staff sees only non-restricted (1)
    const ownerList = await request(app).get('/api/expenses').set('x-sgt-user-id', ownerId);
    expect(ownerList.body.expensesCommitments).toHaveLength(2);

    const staffList = await request(app)
      .get('/api/expenses')
      .set('x-sgt-user-id', tradingStaffId);
    expect(staffList.body.expensesCommitments).toHaveLength(1);
    expect(staffList.body.expensesCommitments[0].voucherNo).toBe('SGT-EX-000001');
  });

  it('2. Chunk 8 (AT-15 & AT-12): Enforces Day-End Close date lock, authorized Reopen with audit trail, and idempotent SMS retry without ledger duplication', async () => {
    const targetDate = '2026-10-28';

    // Close Business Day 2026-10-28
    const closeRes = await request(app)
      .post('/api/day-close')
      .set('x-sgt-user-id', ownerId)
      .send({
        businessDate: targetDate,
        physicalCashCountedPaise: 0,
        notes: 'EOD Cash verified and locked',
      });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.dayCloseStatus.status).toBe('CLOSED');

    // Attempt to post an Expense on closed date 2026-10-28 -> Must be blocked with 423 DAY_CLOSED
    const blockedExp = await request(app)
      .post('/api/expenses')
      .set('x-sgt-user-id', ownerId)
      .send({
        voucherDate: targetDate,
        category: 'OPERATING_EXPENSE',
        payeeName: 'Shop Electricity',
        amountPaise: 100_000,
        paymentMode: 'CASH',
      });
    expect(blockedExp.status).toBe(423);
    expect(blockedExp.body.error).toContain('DAY_CLOSED:');

    // Trading Staff (without REOPEN_CLOSED_DAY) attempts to reopen -> Must fail with 403 PERMISSION_DENIED
    const unauthorizedReopen = await request(app)
      .post('/api/day-close/reopen')
      .set('x-sgt-user-id', tradingStaffId)
      .send({
        businessDate: targetDate,
        reopenReason: 'Trying to reopen without permission',
      });
    expect(unauthorizedReopen.status).toBe(403);

    // Owner (with REOPEN_CLOSED_DAY) reopens with mandatory audit reason -> Succeeds
    const reopenRes = await request(app)
      .post('/api/day-close/reopen')
      .set('x-sgt-user-id', ownerId)
      .send({
        businessDate: targetDate,
        reopenReason: 'Late evening electricity voucher entry approved by Owner',
      });
    expect(reopenRes.status).toBe(200);
    expect(reopenRes.body.dayCloseStatus.status).toBe('REOPENED');

    // Posting on 2026-10-28 now succeeds
    const allowedExp = await request(app)
      .post('/api/expenses')
      .set('x-sgt-user-id', ownerId)
      .send({
        voucherDate: targetDate,
        category: 'OPERATING_EXPENSE',
        payeeName: 'Shop Electricity',
        amountPaise: 100_000,
        paymentMode: 'CASH',
      });
    expect(allowedExp.status).toBe(200);

    // SMS Outbox Simulator (AT-12): Simulate gateway failure and retry without affecting Khata entries
    const khataBeforeSms = await request(app).get('/api/khata').set('x-sgt-user-id', ownerId);
    const entryCountBefore = khataBeforeSms.body.khata.journalEntries.length;

    const smsFailRes = await request(app)
      .post('/api/sms/send')
      .set('x-sgt-user-id', ownerId)
      .send({
        eventType: 'FARMER_PATTI',
        recipientPhone: '9900112233',
        recipientName: 'Sharanappa Farmer',
        language: 'kn',
        messageBody: 'ಶ್ರೀ ಗುರು ಟ್ರೇಡರ್ಸ್: ಪಟ್ಟಿ ಪಾವತಿ ₹45,000 ಯಶಸ್ವಿಯಾಗಿದೆ.',
        sourceDocNo: 'SGT-FP-000001',
        simulateProviderFailure: true,
      });
    expect(smsFailRes.status).toBe(200);
    expect(smsFailRes.body.sms.status).toBe('FAILED');
    expect(smsFailRes.body.sms.retryCount).toBe(0);

    const smsRetryRes = await request(app)
      .post(`/api/sms/${smsFailRes.body.sms.id}/retry`)
      .set('x-sgt-user-id', ownerId);
    expect(smsRetryRes.status).toBe(200);
    expect(smsRetryRes.body.sms.status).toBe('SENT');
    expect(smsRetryRes.body.sms.retryCount).toBe(1);

    const khataAfterSms = await request(app).get('/api/khata').set('x-sgt-user-id', ownerId);
    expect(khataAfterSms.body.khata.journalEntries.length).toBe(entryCountBefore);
  });

  it('3. Chunk 9 (AT-18) & Security Hardening: Verifies Trial Balance, P&L, Checksummed Backup/Restore Integrity, Security Headers & Spoofed Principal Rejection', async () => {
    // 1. Verify Financial Statements & Trial Balance
    const repRes = await request(app)
      .get('/api/reports/financials')
      .set('x-sgt-user-id', ownerId);
    expect(repRes.status).toBe(200);
    expect(repRes.headers['x-content-type-options']).toBe('nosniff');
    expect(repRes.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(repRes.headers['content-security-policy']).toContain("default-src 'self'");

    const report = repRes.body.financialReport;
    expect(report.trialBalance.isBalanced).toBe(true);
    expect(report.trialBalance.totalDebitPaise).toBe(report.trialBalance.totalCreditPaise);
    expect(report.trialBalance.totalDebitPaise).toBeGreaterThan(0);

    // 2. Generate Checksummed Backup Snapshot & Verify Restore Integrity (AT-18)
    const bkpRes = await request(app)
      .post('/api/system/backup')
      .set('x-sgt-user-id', ownerId);
    expect(bkpRes.status).toBe(200);
    const snapshot = bkpRes.body.snapshot;
    expect(snapshot.formatVersion).toBe('SGT-BACKUP-V2');
    expect(snapshot.trialBalanceVerified).toBe(true);
    expect(snapshot.checksumSha256).toMatch(/^[a-f0-9]{64}$/);

    const verifyRes = await request(app)
      .post('/api/system/verify-backup')
      .set('x-sgt-user-id', ownerId)
      .send({ snapshot });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.verification.valid).toBe(true);
    expect(verifyRes.body.verification.checksumMatches).toBe(true);
    expect(verifyRes.body.verification.trialBalanceVerified).toBe(true);

    // 3. Security Audit Verification: Reject spoofed/unknown x-sgt-user-id header with 401
    const spoofedRes = await request(app)
      .post('/api/system/backup')
      .set('x-sgt-user-id', 'USR-SPOOFED-NONEXISTENT-999');
    expect(spoofedRes.status).toBe(401);
    expect(spoofedRes.body.error).toContain('AUTHENTICATION_FAILED:');
  });
});
