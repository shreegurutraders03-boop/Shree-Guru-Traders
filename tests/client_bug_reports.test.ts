import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createDatabase } from '../src/server/db';
import { createApiApp } from '../src/server/app';
import { CorePlatformService } from '../src/server/services/coreService';
import { calculateStatutoryCharge, formatTime12Hour, isSameDayInIST } from '../src/shared/math';

it('loads the PostgreSQL workspace audit feed without SQLite rowid', async () => {
  const db = await createDatabase(':memory:');
  try {
    const service = new CorePlatformService({
      dialect: 'postgres',
      get: db.get.bind(db),
      run: db.run.bind(db),
      transaction: db.transaction.bind(db),
      exec: db.exec.bind(db),
      all: (sql, ...params) => {
        expect(sql).not.toMatch(/\browid\b/i);
        expect(sql).toContain('ORDER BY created_at DESC, id DESC');
        return db.all(sql, ...params);
      },
    });
    await service.getAuditLogs({ limit: 10 });
  } finally {
    await db.close();
  }
});

describe('Client Bug & Change Request List Verifications', () => {
  let app: ReturnType<typeof createApiApp>;

  beforeEach(async () => {
    const db = await createDatabase(':memory:');
    app = createApiApp(db);
  });

  it('Section B1: creates Commodity Master with one-time opening stock quantity and posts initial inventory movement', async () => {
    const res = await request(app).post('/api/stock/commodities').send({
      code: 'REDCHILLI',
      nameEn: 'Byadgi Red Chilli',
      nameKn: 'ಬ್ಯಾಡಗಿ ಮೆಣಸಿನಕಾಯಿ',
      gradeVariety: 'Kaddi Deluxe',
      hsnCode: '0904',
      referenceBagWeightKg: 40,
      lowStockThresholdQuintals: 15,
      standardRatePerQuintalPaise: 25000_00,
      openingQuantityQuintals: 12, // 12 Quintals @ 40kg/bag = 30 bags
      openingStorageLocation: 'MAIN GODOWN',
    });

    expect(res.status).toBe(200);
    expect(res.body.commodity.code).toBe('REDCHILLI');
    const status = res.body.stockStatuses.find(
      (s: { commodity: { code: string } }) => s.commodity.code === 'REDCHILLI'
    );
    expect(status).toBeDefined();
    expect(status.closingOwnedWeightGrams).toBe(12_00_000);
    expect(status.closingOwnedBags).toBe(30);
    expect(status.closingStockValuationPaise).toBe(12 * 25000_00);
  });

  it('Section E: supports Direct Settlement of finalized unpaid Farmer Pattis and blocks premature or duplicate settlements', async () => {
    // 1. Add commodity
    const cmdRes = await request(app).post('/api/stock/commodities').send({
      code: 'COTTON',
      nameEn: 'Cotton',
      nameKn: 'ಹತ್ತಿ',
      referenceBagWeightKg: 50,
      standardRatePerQuintalPaise: 7000_00,
    });
    const commodityId = cmdRes.body.commodity.id;

    // 2. Register Farmer
    const farmerRes = await request(app).post('/api/parties').send({
      partyType: 'FARMER',
      name: 'Basavaraj Gowda',
      village: 'Haveri',
      phone: '9900112233',
    });
    const farmerId = farmerRes.body.party.id;

    // 3. Premature settlement check: attempting direct settlement with no pattis fails
    const prematureRes = await request(app)
      .post('/api/pattis/farmer/direct-settlement')
      .send({
        farmerId,
        pattiIds: ['NON-EXISTENT'],
        paymentMode: 'CASH',
      });
    expect(prematureRes.status).toBe(400);

    // 4. Finalize a Farmer Patti as CREDIT_PAYABLE (unpaid balance ₹68,000)
    const fpRes = await request(app).post('/api/pattis/farmer').send({
      pattiDate: '2025-04-01',
      farmerId,
      ownershipMode: 'FARMER_AGENCY',
      items: [
        {
          commodityId,
          bags: 20,
          grossWeightGrams: 10_10_000,
          tareWeightGrams: 10_000, // 20 bags * 0.5kg = 10kg
          netWeightGrams: 10_00_000, // 10 Q
          ratePerQuintalPaise: 7000_00, // Gross ₹70,000
        },
      ],
      commissionRateBps: 200,
      commissionAmountPaise: 1400_00,
      hamaliAmountPaise: 400_00,
      weighmentFeePaise: 200_00,
      paymentMode: 'CREDIT_PAYABLE',
      amountPaidNowPaise: 0,
    });
    expect(fpRes.status).toBe(200);
    const pattiId = fpRes.body.farmerPatti.id;
    expect(fpRes.body.farmerPatti.balancePayablePaise).toBe(68000_00);
    expect(fpRes.body.farmerPatti.items[0].tareWeightGrams).toBe(10_000);

    // 5. Execute Direct Settlement via CASH
    const dsRes = await request(app)
      .post('/api/pattis/farmer/direct-settlement')
      .send({
        farmerId,
        pattiIds: [pattiId],
        settlementDate: '2025-04-01',
        paymentMode: 'CASH',
        notes: 'Direct settlement in full',
      });
    expect(dsRes.status).toBe(200);
    expect(dsRes.body.receipt.settlementAmountPaidPaise).toBe(68000_00);
    expect(dsRes.body.receipt.grossCropValuePaise).toBe(70000_00);
    expect(dsRes.body.receipt.commissionDeductionPaise).toBe(1400_00);
    expect(dsRes.body.receipt.hamaliDeductionPaise).toBe(400_00);

    // Verify patti balance is now 0
    const updatedPatti = dsRes.body.farmerPattis.find(
      (p: { id: string }) => p.id === pattiId
    );
    expect(updatedPatti.balancePayablePaise).toBe(0);
    expect(updatedPatti.amountPaidNowPaise).toBe(68000_00);

    // 6. Duplicate settlement guard: trying to settle the same patti again is rejected
    const dupRes = await request(app)
      .post('/api/pattis/farmer/direct-settlement')
      .send({
        farmerId,
        pattiIds: [pattiId],
        settlementDate: '2025-04-01',
        paymentMode: 'CASH',
      });
    expect(dupRes.status).toBe(400);
    expect(dupRes.body.error).toContain('Duplicate settlement prevented');
  });

  it('Task 1: Live Floor Feed isolates current businessDate in IST (Asia/Kolkata) and formats 12-hour timestamps', () => {
    const today = '2026-11-04';
    // 4:30 PM UTC on Nov 4 = 10:00 PM IST on Nov 4 -> matches today in IST
    const eveningIstUtc = '2026-11-04T16:30:00.000Z';
    expect(isSameDayInIST(eveningIstUtc, today)).toBe(true);
    expect(formatTime12Hour(eveningIstUtc)).toBe('10:00 PM');

    // 7:00 PM UTC on Nov 4 = 12:30 AM IST on Nov 5 -> next day in IST
    const nextDayIstUtc = '2026-11-04T19:00:00.000Z';
    expect(isSameDayInIST(nextDayIstUtc, today)).toBe(false);
    expect(formatTime12Hour(nextDayIstUtc)).toBe('12:30 AM');

    // Previous day transaction
    const prevDay = '2026-11-03T10:00:00.000Z';
    expect(isSameDayInIST(prevDay, today)).toBe(false);

    // Plain YYYY-MM-DD
    expect(isSameDayInIST('2026-11-04', today)).toBe(true);
    expect(isSameDayInIST('2026-11-03', today)).toBe(false);
  });

  it('Task 2: calculateStatutoryCharge computes percentage-based statutory fees (RMC, CESS) accurately', () => {
    // 1.5% on ₹1,00,000 (10,000,000 paise) = ₹1,500 (150,000 paise)
    const valResult = calculateStatutoryCharge(100000_00, 1.5, 'VALUE');
    expect(valResult.ratePercentage).toBe(1.5);
    expect(valResult.deductionAmountPaise).toBe(1500_00);

    // 0.6% on ₹50,230.50 (5,023,050 paise) = ₹301.38 (30,138 paise)
    const valResult2 = calculateStatutoryCharge(50230_50, 0.6, 'VALUE');
    expect(valResult2.ratePercentage).toBe(0.6);
    expect(valResult2.deductionAmountPaise).toBe(301_38);

    // WEIGHT basis: 10 Quintals (1,000,000 grams) with 0.5% rate -> ₹5.00 (500 paise)
    const wtResult = calculateStatutoryCharge(1000000, 0.5, 'WEIGHT');
    expect(wtResult.ratePercentage).toBe(0.5);
    expect(wtResult.deductionAmountPaise).toBe(5_00);
  });
});
