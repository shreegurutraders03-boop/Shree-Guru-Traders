import crypto from 'crypto';
import express, { Request, Response } from 'express';
import { CorePlatformService } from './services/coreService';
import { DbClient, getBootstrapSystemActor } from './db';
import { calculateInterest } from '../shared/math';
import {
  DayCountConvention,
  DocumentSeriesType,
  InterestMethod,
  PermissionKey,
  RateUnit,
  RepaymentAllocationOrder,
  RoundingMode,
  UserProfile,
  UserRole,
} from '../shared/types';

export function createApiApp(db: DbClient): express.Express {
  const app = express();
  app.disable('x-powered-by');
  const parseJson = express.json({limit:'1mb'});
  const parseBackup = express.json({limit:'32mb'});
  app.use(async (req,res,next)=>{
    if (req.method !== 'POST' || req.path !== '/api/system/verify-backup') return parseJson(req,res,next);
    try {
      coreService.requirePermission(await resolveActor(req), PermissionKey.EXPORT_SENSITIVE_DATA);
      return parseBackup(req,res,next);
    } catch (err) { return handleError(res,err); }
  });

  // Defensive Security Headers Middleware (CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self';"
    );
    next();
  });

  // Sliding-window rate limiter for authentication & sensitive administrative endpoints
  const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();
  function checkRateLimit(bucketKey: string, maxRequests: number, windowMs: number): boolean {
    const now = Date.now();

    // Prune expired entries to prevent unbounded memory growth (SEC-05)
    if (rateLimitBuckets.size > 200) {
      for (const [key, b] of rateLimitBuckets.entries()) {
        if (now >= b.resetAt) rateLimitBuckets.delete(key);
      }
    }

    const entry = rateLimitBuckets.get(bucketKey);
    if (!entry || now >= entry.resetAt) {
      rateLimitBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= maxRequests) {
      return false;
    }
    entry.count += 1;
    return true;
  }

  // Persistent session helpers backed by user_sessions table (survives Render restarts)
  async function pruneExpiredSessions(): Promise<void> {
    await db.run('DELETE FROM user_sessions WHERE expires_at <= ?', Date.now());
  }

  const coreService = new CorePlatformService(db);

  // Only isolated in-memory fixtures may bypass the session check.
  // Rejects missing, invalid, or spoofed credentials with AUTHENTICATION_FAILED.
  async function resolveActor(req: Request): Promise<UserProfile> {
    const allUsers = db.testFixture ? await coreService.listUsers() : [];
    if (db.testFixture && !allUsers.length) return getBootstrapSystemActor();

    const sessionToken = req.header('x-sgt-session-token');
    if (sessionToken && sessionToken.trim()) {
      const session = await db.get<{ user_id: string; expires_at: number }>(
        'SELECT user_id, expires_at FROM user_sessions WHERE token = ?',
        sessionToken.trim()
      );
      if (session && Date.now() < Number(session.expires_at)) {
        const user = await coreService.getUserById(session.user_id);
        if (user && user.status === 'ACTIVE') {
          return user;
        }
      }
      throw new Error('AUTHENTICATION_FAILED: Invalid or expired session token.');
    }

    const headerUserId = db.testFixture ? req.header('x-sgt-user-id') : undefined;
    if (headerUserId && headerUserId.trim()) {
      const cleanId = headerUserId.trim();
      const user = await coreService.getUserById(cleanId);
      if (user && user.status === 'ACTIVE') {
        return user;
      }
      // In test environment, allow USR-OWNER-01 backwards compatibility for test fixtures
      if (process.env.NODE_ENV === 'test' && cleanId === 'USR-OWNER-01' && allUsers.length > 0) {
        return allUsers[0];
      }
      throw new Error(
        `AUTHENTICATION_FAILED: Unrecognized or inactive user principal (${cleanId}).`
      );
    }

    throw new Error(
      'AUTHENTICATION_FAILED: Sign in with a valid session.'
    );
  }

  function handleError(res: Response, err: unknown) {
    const rawMessage = err instanceof Error ? err.message : 'Unexpected server error';
    if (rawMessage.startsWith('AUTHENTICATION_FAILED:')) {
      return res.status(401).json({ error: rawMessage });
    }
    if (rawMessage.startsWith('PERMISSION_DENIED:')) {
      return res.status(403).json({ error: rawMessage });
    }
    if (rawMessage.startsWith('DAY_CLOSED:')) {
      return res.status(423).json({ error: rawMessage });
    }
    if (rawMessage.startsWith('VERSION_CONFLICT:') || rawMessage.startsWith('DUPLICATE_WARNING:')) {
      return res.status(409).json({ error: rawMessage });
    }
    // Scrub low-level SQLite / Postgres engine details if an unexpected database constraint error occurs
    const pgCode = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
    const isDbError = /SQLITE_/i.test(rawMessage) || ['23505', '23503', '23514', '23502', '22P02'].includes(pgCode);
    const safeMessage = isDbError
      ? 'Database constraint or integrity check failed.'
      : rawMessage;
    return res.status(400).json({ error: safeMessage });
  }

  // Lightweight unauthenticated health check for UptimeRobot & Render
  app.get('/api/health', async (_req, res) => {
    try {
      await db.get('SELECT 1 as ok');
      return res.json({
        status: 'ok',
        database: db.dialect,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(503).json({
        status: 'error',
        error: err instanceof Error ? err.message : 'Database unreachable',
      });
    }
  });

  // Health & Bootstrap
  app.get('/api/bootstrap', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const settings = await coreService.getCompanySettings();
      const users = await coreService.listUsers();
      const series = await coreService.listNumberSeries(settings.currentFinancialYear);
      const policyVersions = await coreService.getPolicyVersions();
      const issuedNumbers = await coreService.listIssuedNumbers();
      const canViewAuditAndReports = coreService.hasPermission(actor, PermissionKey.VIEW_REPORTS_AND_AUDIT);
      const auditLogs = canViewAuditAndReports
        ? await coreService.getAuditLogs({ limit: 50, actor })
        : [];
      const kycSample = await coreService.getRoleFilteredKycSample(actor, false);
      const stockStatuses = await coreService.listCommodityStockStatus();
      const stockMovements = await coreService.listStockMovements();
      const migrations = await coreService.listMigrations();
      const parties = await coreService.listParties();
      const khata = await coreService.getCompanyKhataBook({ actor });
      const bankAccounts = await coreService.listBankAccounts();
      const cheques = await coreService.listCheques();
      const loans = await coreService.listLoans();
      const loanTransactions = await coreService.listLoanTransactions();
      const farmerPattis = await coreService.listFarmerPattis();
      const kharidiPattis = await coreService.listKharidiPattis();
      const dalaliVikriPattis = await coreService.listDalaliVikriPattis();
      const dalaliKharidiPattis = await coreService.listDalaliKharidiPattis();
      const cashCreditBills = await coreService.listCashCreditBills();
      const buyerCollections = await coreService.listBuyerCollections();
      const expensesCommitments = await coreService.listExpensesAndCommitments(actor);
      const gstRegisters = canViewAuditAndReports
        ? await coreService.getGstSalesPurchaseRegisters()
        : [];
      const dayCloseStatus = await coreService.getDayCloseStatus();
      const dayCloses = await coreService.listDayCloses();
      const validationIssues = await coreService.getValidationIssues();
      const smsOutbox = await coreService.listSmsOutbox();
      const financialReport = canViewAuditAndReports
        ? await coreService.getComprehensiveFinancialReport()
        : null;

      res.json({
        activeUser: actor,
        settings,
        users,
        series,
        policyVersions,
        issuedNumbers,
        auditLogs,
        kycSample,
        stockStatuses,
        stockMovements,
        migrations,
        parties,
        khata,
        bankAccounts,
        cheques,
        loans,
        loanTransactions,
        farmerCashCredits: await coreService.farmerCashCredits(),
        farmerPattis,
        kharidiPattis,
        dalaliVikriPattis,
        dalaliKharidiPattis,
        cashCreditBills,
        buyerCollections,
        expensesCommitments,
        gstRegisters,
        dayCloseStatus,
        dayCloses,
        validationIssues,
        smsOutbox,
        financialReport,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Production Database Migration Endpoints
  app.get('/api/admin/migrations', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      coreService.requirePermission(actor, PermissionKey.MANAGE_SETTINGS);
      res.json({ migrations: await coreService.listMigrations() });
    } catch (err) {
      handleError(res, err);
    }
  });


  // Stock Status, Commodity Master & Stock Movements (SRS Section 6.1, 6.3, 6.4)
  app.get('/api/stock/status', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const commodityId = req.query.commodityId ? String(req.query.commodityId) : undefined;
      res.json({
        stockStatuses: await coreService.listCommodityStockStatus(),
        stockMovements: await coreService.listStockMovements(commodityId),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/stock/commodities', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const created = await db.transaction(async tx => {
        const service = new CorePlatformService(tx);
        const created = await service.createCommodity({
          qrCode: String(req.body.qrCode || '').trim(),
          purchaseGstBps: req.body.purchaseGstBps,
          salesGstBps: req.body.salesGstBps,
          code: String(req.body.code || ''),
          nameEn: String(req.body.nameEn || ''),
          nameKn: String(req.body.nameKn || ''),
          gradeVariety: String(req.body.gradeVariety || ''),
          hsnCode: String(req.body.hsnCode || ''),
          referenceBagWeightKg:
            req.body.referenceBagWeightKg !== undefined &&
            req.body.referenceBagWeightKg !== null &&
            req.body.referenceBagWeightKg !== ''
              ? Number(req.body.referenceBagWeightKg)
              : null,
          lowStockThresholdQuintals: Number(req.body.lowStockThresholdQuintals ?? 0),
          standardRatePerQuintalPaise: Number(req.body.standardRatePerQuintalPaise ?? 0),
          stockTrackingMode: req.body.stockTrackingMode,
          gstApplicableDefault: Boolean(req.body.gstApplicableDefault),
          cgstRateBps: Number(req.body.cgstRateBps ?? 0),
          sgstRateBps: Number(req.body.sgstRateBps ?? 0),
          igstRateBps: Number(req.body.igstRateBps ?? 0),
          commissionRateBps: Number(req.body.commissionRateBps ?? 0),
          hamaliPerBagPaise: Number(req.body.hamaliPerBagPaise ?? 0),
          actor,
        });

        const openingQtyQ = Number(req.body.openingQuantityQuintals ?? 0);
        if (!Number.isFinite(openingQtyQ) || openingQtyQ < 0 || (created.referenceBagWeightKg !== null && !(created.referenceBagWeightKg > 0)))
          throw new Error('Invalid opening quantity or bag weight.');
        if (openingQtyQ > 0) {
          const openingGrams = Math.round(openingQtyQ * 100_000);
          const openingRatePaise = Number(
            req.body.openingRatePerQuintalPaise ?? req.body.standardRatePerQuintalPaise ?? 0
          );
          const godownLoc = String(req.body.godownLocation || req.body.openingStorageLocation || 'MANDI').trim();
          await service.recordStockMovement({
            commodityId: created.id,
            transactionDate: String(req.body.openingDate || new Date().toISOString().slice(0, 10)),
            direction: 'OPENING',
            ownershipType: 'SGT_OWNED',
            bags: Number(req.body.openingBags ?? Math.ceil(openingGrams / ((created.referenceBagWeightKg || 50) * 1000))),
            weightGrams: openingGrams,
            ratePerQuintalPaise: openingRatePaise,
            partyName: `Opening Stock (${godownLoc})`,
            referenceBillNo: `OPN-${created.code}`,
            idempotencyKey: `OPENING-STOCK-${created.id}`,
            reason: `Opening Stock in ${godownLoc}`,
            actor,
          });
        }
        return created;
      });
      res.json({
        commodity: created,
        stockStatuses: await coreService.listCommodityStockStatus(),
        stockMovements: await coreService.listStockMovements(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/stock/commodities/seed-standard', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const created = await coreService.seedSrsStandardCommodities(actor);
      res.json({
        created,
        stockStatuses: await coreService.listCommodityStockStatus(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.put('/api/stock/commodities/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const updated = await coreService.updateCommodity({
        id: req.params.id,
        nameEn: String(req.body.nameEn || ''),
        nameKn: String(req.body.nameKn || ''),
        gradeVariety: String(req.body.gradeVariety || ''),
        hsnCode: String(req.body.hsnCode || ''),
        referenceBagWeightKg:
          req.body.referenceBagWeightKg !== undefined &&
          req.body.referenceBagWeightKg !== null &&
          req.body.referenceBagWeightKg !== ''
            ? Number(req.body.referenceBagWeightKg)
            : null,
        lowStockThresholdQuintals: Number(req.body.lowStockThresholdQuintals ?? 0),
        standardRatePerQuintalPaise: Number(req.body.standardRatePerQuintalPaise ?? 0),
        status: req.body.status === 'INACTIVE' || req.body.isActive === false ? 'INACTIVE' : 'ACTIVE',
        reason: String(req.body.reason || ''),
        actor,
      });
      res.json({
        commodity: updated,
        stockStatuses: await coreService.listCommodityStockStatus(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/stock/movements', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const movement = await coreService.recordStockMovement({
        commodityId: String(req.body.commodityId || ''),
        transactionDate: String(req.body.transactionDate || new Date().toISOString().slice(0, 10)),
        direction: req.body.direction,
        ownershipType: req.body.ownershipType || 'SGT_OWNED',
        bags: Number(req.body.bags || 0),
        weightGrams: Number(req.body.weightGrams || 0),
        grossWeightGrams:
          req.body.grossWeightGrams !== undefined ? Number(req.body.grossWeightGrams) : undefined,
        tareWeightGrams:
          req.body.tareWeightGrams !== undefined ? Number(req.body.tareWeightGrams) : undefined,
        moisturePct:
          req.body.moisturePct !== undefined ? Number(req.body.moisturePct) : undefined,
        ratePerQuintalPaise: Number(req.body.ratePerQuintalPaise || 0),
        gstAmountPaise: Number(req.body.gstAmountPaise || 0),
        partyId: req.body.partyId ? String(req.body.partyId) : null,
        partyName: String(req.body.partyName || ''),
        settlementMode: req.body.settlementMode || 'CREDIT',
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        referenceBillNo: req.body.referenceBillNo ? String(req.body.referenceBillNo) : undefined,
        vehicleNo: req.body.vehicleNo ? String(req.body.vehicleNo) : undefined,
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        reason: String(req.body.reason || ''),
        actor,
      });
      res.json({
        movement,
        stockStatuses: await coreService.listCommodityStockStatus(),
        stockMovements: await coreService.listStockMovements(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Auth login with sliding-window brute-force rate limit
  app.post('/api/auth/login', async (req, res) => {
    try {
      const ipKey = `auth:${req.ip || 'local'}`;
      if (!checkRateLimit(ipKey, 15, 60_000)) {
        return res.status(429).json({ error: 'RATE_LIMITED: Too many login attempts. Please wait 60 seconds.' });
      }
      const { username, password } = req.body;
      const user = await coreService.authenticateUser(String(username || ''), String(password || ''));
      if (!user) {
        return res.status(401).json({ error: 'Invalid username or password' });
      }
      const sessionToken = crypto.randomBytes(32).toString('hex');
      await pruneExpiredSessions();
      const nowIso = new Date().toISOString();
      const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
      await db.run(
        'INSERT INTO user_sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
        sessionToken,
        user.id,
        expiresAt,
        nowIso
      );
      return res.json({ user, sessionToken });
    } catch (err) {
      return handleError(res, err);
    }
  });

  app.post('/api/auth/logout', async (req, res) => {
    try {
      const sessionToken = req.header('x-sgt-session-token');
      if (sessionToken && sessionToken.trim()) {
        await db.run('DELETE FROM user_sessions WHERE token = ?', sessionToken.trim());
      }
      return res.json({ success: true, message: 'Logged out successfully.' });
    } catch (err) {
      return handleError(res, err);
    }
  });

  app.post('/api/auth/change-password', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const targetUserId = req.body.targetUserId ? String(req.body.targetUserId) : actor.id;
      const currentPasswordPlain = req.body.currentPassword ? String(req.body.currentPassword) : undefined;
      const newPasswordPlain = String(req.body.newPassword || '');
      const result = await coreService.changeUserPassword({
        targetUserId,
        currentPasswordPlain,
        newPasswordPlain,
        actor,
      });
      return res.json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // Users & RBAC
  app.get('/api/users', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      coreService.requirePermission(actor, PermissionKey.VIEW_REPORTS_AND_AUDIT);
      res.json({ users: await coreService.listUsers() });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/users', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const created = await coreService.createUser({
        id: req.body.id ? String(req.body.id) : undefined,
        username: String(req.body.username || ''),
        passwordPlain: String(req.body.password || ''),
        fullName: String(req.body.fullName || ''),
        role: (req.body.role as UserRole) || UserRole.TRADING_STAFF,
        permissions: Array.isArray(req.body.permissions) ? req.body.permissions : undefined,
        canViewSensitiveKyc:
          req.body.canViewSensitiveKyc !== undefined
            ? Boolean(req.body.canViewSensitiveKyc)
            : undefined,
        actor,
      });
      res.json({ user: created, users: await coreService.listUsers() });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.put('/api/users/:id/permissions', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const updated = await coreService.updateUserPermissions({
        targetUserId: req.params.id,
        permissions: (req.body.permissions || []) as PermissionKey[],
        canViewSensitiveKyc: Boolean(req.body.canViewSensitiveKyc),
        reason: String(req.body.reason || ''),
        actor,
      });
      res.json({ user: updated });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/kyc-preview', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const unmask = req.query.unmask === 'true';
      const sample = await coreService.getRoleFilteredKycSample(actor, unmask, {
        farmerId: req.query.farmerId ? String(req.query.farmerId) : undefined,
        farmerName: req.query.farmerName ? String(req.query.farmerName) : undefined,
        bankAccountNo: req.query.bankAccountNo ? String(req.query.bankAccountNo) : undefined,
        idProofNo: req.query.idProofNo ? String(req.query.idProofNo) : undefined,
      });
      res.json({ kycSample: sample });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Company Settings & Policies
  app.get('/api/settings', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        settings: await coreService.getCompanySettings(),
        policyVersions: await coreService.getPolicyVersions(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.put('/api/settings', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const { updates, expectedVersion, reason } = req.body;
      const updated = await coreService.updateCompanySettings({
        updates: updates || {},
        expectedVersion: Number(expectedVersion),
        reason: String(reason || ''),
        actor,
      });
      res.json({
        settings: updated,
        policyVersions: await coreService.getPolicyVersions(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Document Number Series & Allocation
  app.get('/api/numbering/series', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const fy = req.query.fy ? String(req.query.fy) : undefined;
      res.json({
        series: await coreService.listNumberSeries(fy),
        issuedNumbers: await coreService.listIssuedNumbers(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.put('/api/numbering/series/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const updated = await coreService.updateNumberSeriesConfig({
        id: req.params.id,
        prefix: String(req.body.prefix || ''),
        paddingLength: Number(req.body.paddingLength || 6),
        includeFyInNumber: Boolean(req.body.includeFyInNumber),
        reason: String(req.body.reason || ''),
        actor,
      });
      res.json({ series: updated });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/numbering/allocate', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      if (
        !actor.permissions.includes(PermissionKey.CREATE_TRADING_BILLS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_CASH_BANK) &&
        !actor.permissions.includes(PermissionKey.MANAGE_LOANS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_SETTINGS)
      ) {
        throw new Error(
          `PERMISSION_DENIED: Role "${actor.role}" lacks permission to allocate document numbers.`
        );
      }
      const issued = await coreService.allocateDocumentNumber({
        docType: req.body.docType as DocumentSeriesType,
        financialYear: req.body.financialYear,
        referenceEntityId: String(req.body.referenceEntityId || `REF-${Date.now()}`),
        transactionDate: String(req.body.transactionDate || new Date().toISOString().slice(0, 10)),
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });
      res.json({ issued });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/numbering/cancel', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      coreService.requirePermission(actor, PermissionKey.APPROVE_CORRECTIONS);
      const cancelled = await coreService.cancelIssuedDocumentNumber({
        formattedNumber: String(req.body.formattedNumber || ''),
        cancelReason: String(req.body.cancelReason || ''),
        actor,
      });
      res.json({ cancelled });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Non-Posting Interest Calculator Endpoint (AT-04)
  app.post('/api/calculator/interest', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const settings = await coreService.getCompanySettings();
      const result = calculateInterest({
        principalPaise: Number(req.body.principalPaise),
        ratePercentage: Number(
          req.body.ratePercentage ?? settings.interestPolicy.defaultRateBps / 100
        ),
        rateUnit: (req.body.rateUnit as RateUnit) ?? settings.interestPolicy.defaultRateUnit,
        startDate: String(req.body.startDate),
        endDate: String(req.body.endDate),
        method: (req.body.method as InterestMethod) ?? settings.interestPolicy.defaultMethod,
        dayCountConvention:
          (req.body.dayCountConvention as DayCountConvention) ??
          settings.interestPolicy.dayCountConvention,
        repaymentAllocationOrder:
          (req.body.repaymentAllocationOrder as RepaymentAllocationOrder) ??
          settings.interestPolicy.repaymentAllocationOrder,
        roundingMode:
          (req.body.roundingMode as RoundingMode) ?? settings.interestPolicy.roundingMode,
        gracePeriodDays: Number(
          req.body.gracePeriodDays ?? settings.interestPolicy.gracePeriodDays
        ),
        repayments: Array.isArray(req.body.repayments) ? req.body.repayments : [],
      });
      res.json({ result, calculatedBy: actor.fullName });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Audit Logs
  app.get('/api/audit-logs', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      coreService.requirePermission(actor, PermissionKey.VIEW_REPORTS_AND_AUDIT);
      const logs = await coreService.getAuditLogs({
        entityType: req.query.entityType ? String(req.query.entityType) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 100,
        actor,
      });
      res.json({ auditLogs: logs });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // CHUNK 2 ROUTES: FARMER REGISTRATION, PARTY MASTER & CENTRAL KHATA BOOK
  // ==========================================================================

  app.get('/api/parties', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const parties = await coreService.listParties({
        partyType: req.query.partyType ? String(req.query.partyType) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
        status: req.query.status ? String(req.query.status) : undefined,
      });
      res.json({ parties });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/parties/check-duplicates', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const warnings = await coreService.checkPartyDuplicates({
        name: String(req.body.name || ''),
        village: String(req.body.village || ''),
        phonePrimary: String(req.body.phonePrimary || ''),
        phoneSecondary: req.body.phoneSecondary ? String(req.body.phoneSecondary) : undefined,
        bankAccountNo: req.body.bankAccountNo ? String(req.body.bankAccountNo) : undefined,
        idProofNo: req.body.idProofNo ? String(req.body.idProofNo) : undefined,
        excludePartyId: req.body.excludePartyId ? String(req.body.excludePartyId) : undefined,
      });
      res.json({ warnings });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/parties', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      if (
        !actor.permissions.includes(PermissionKey.CREATE_TRADING_BILLS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_LOANS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_SETTINGS)
      ) {
        throw new Error(
          `PERMISSION_DENIED: Role "${actor.role}" lacks permission to register parties.`
        );
      }
      const result = await coreService.registerParty({
        partyType: req.body.partyType || 'FARMER',
        name: String(req.body.name || ''),
        village: req.body.village ? String(req.body.village) : '',
        address: req.body.address ? String(req.body.address) : '',
        phonePrimary: req.body.phonePrimary ? String(req.body.phonePrimary) : '',
        phoneSecondary: req.body.phoneSecondary ? String(req.body.phoneSecondary) : '',
        smsConsent: req.body.smsConsent !== false,
        gstin: req.body.gstin ? String(req.body.gstin) : '',
        pan: req.body.pan ? String(req.body.pan) : '',
        nomineeName: req.body.nomineeName ? String(req.body.nomineeName) : '',
        nomineeRelation: req.body.nomineeRelation ? String(req.body.nomineeRelation) : '',
        nomineePhone: req.body.nomineePhone ? String(req.body.nomineePhone) : '',
        bankName: req.body.bankName ? String(req.body.bankName) : '',
        bankBranch: req.body.bankBranch ? String(req.body.bankBranch) : '',
        bankAccountHolder: req.body.bankAccountHolder ? String(req.body.bankAccountHolder) : '',
        bankAccountNo: req.body.bankAccountNo ? String(req.body.bankAccountNo) : '',
        bankIfsc: req.body.bankIfsc ? String(req.body.bankIfsc) : '',
        idProofType: req.body.idProofType ? String(req.body.idProofType) : '',
        idProofNo: req.body.idProofNo ? String(req.body.idProofNo) : '',
        idProofVerified: Boolean(req.body.idProofVerified),
        signatureDataUrl: req.body.signatureDataUrl ? String(req.body.signatureDataUrl) : null,
        openingBalancePaise: Number(req.body.openingBalancePaise || 0),
        openingBalanceType: req.body.openingBalanceType === 'CR' ? 'CR' : 'DR',
        openingBalanceDate: req.body.openingBalanceDate
          ? String(req.body.openingBalanceDate)
          : undefined,
        openingBalanceNotes: req.body.openingBalanceNotes
          ? String(req.body.openingBalanceNotes)
          : '',
        ignoreDuplicateWarning: Boolean(req.body.ignoreDuplicateWarning),
        duplicateOverrideReason: req.body.duplicateOverrideReason
          ? String(req.body.duplicateOverrideReason)
          : undefined,
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });
      res.json({
        party: result.party,
        duplicateWarnings: result.duplicateWarnings,
        parties: await coreService.listParties(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.put('/api/parties/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      if (
        !actor.permissions.includes(PermissionKey.CREATE_TRADING_BILLS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_LOANS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_SETTINGS)
      ) {
        throw new Error(
          `PERMISSION_DENIED: Role "${actor.role}" lacks permission to update parties.`
        );
      }
      const updated = await coreService.updateParty({
        id: req.params.id,
        name: String(req.body.name || ''),
        village: req.body.village !== undefined ? String(req.body.village) : undefined,
        address: req.body.address !== undefined ? String(req.body.address) : undefined,
        phonePrimary:
          req.body.phonePrimary !== undefined ? String(req.body.phonePrimary) : undefined,
        phoneSecondary:
          req.body.phoneSecondary !== undefined ? String(req.body.phoneSecondary) : undefined,
        smsConsent:
          req.body.smsConsent !== undefined ? Boolean(req.body.smsConsent) : undefined,
        gstin: req.body.gstin !== undefined ? String(req.body.gstin) : undefined,
        pan: req.body.pan !== undefined ? String(req.body.pan) : undefined,
        nomineeName:
          req.body.nomineeName !== undefined ? String(req.body.nomineeName) : undefined,
        nomineeRelation:
          req.body.nomineeRelation !== undefined ? String(req.body.nomineeRelation) : undefined,
        nomineePhone:
          req.body.nomineePhone !== undefined ? String(req.body.nomineePhone) : undefined,
        bankName: req.body.bankName !== undefined ? String(req.body.bankName) : undefined,
        bankBranch: req.body.bankBranch !== undefined ? String(req.body.bankBranch) : undefined,
        bankIfsc: req.body.bankIfsc !== undefined ? String(req.body.bankIfsc) : undefined,
        idProofVerified:
          req.body.idProofVerified !== undefined
            ? Boolean(req.body.idProofVerified)
            : undefined,
        status: req.body.status,
        expectedVersion:
          req.body.expectedVersion !== undefined ? Number(req.body.expectedVersion) : undefined,
        reason: String(req.body.reason || ''),
        actor,
      });
      res.json({ party: updated, parties: await coreService.listParties() });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.delete('/api/parties/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const reason = String(req.body.reason || req.query.reason || '');
      const result = await coreService.deleteParty({
        id: req.params.id,
        reason: reason || 'Deleted farmer/party via workspace management',
        actor,
      });
      res.json({ ...result, parties: await coreService.listParties() });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/parties/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const unmask = req.query.unmask === 'true';
      const party = await coreService.getPartyById(req.params.id, actor, unmask);
      res.json({ party });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/parties/:id/ledger', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const statement = await coreService.getPartyLedgerStatement({
        partyId: req.params.id,
        fromDate: req.query.fromDate ? String(req.query.fromDate) : undefined,
        toDate: req.query.toDate ? String(req.query.toDate) : undefined,
        actor,
      });
      res.json({ statement });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/khata', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const khata = await coreService.getCompanyKhataBook({
        fromDate: req.query.fromDate ? String(req.query.fromDate) : undefined,
        toDate: req.query.toDate ? String(req.query.toDate) : undefined,
        sourceType: req.query.sourceType ? String(req.query.sourceType) : undefined,
        accountCode: req.query.accountCode ? String(req.query.accountCode) : undefined,
        actor,
      });
      res.json({ khata });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/khata/entries', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      if (
        !actor.permissions.includes(PermissionKey.APPROVE_CORRECTIONS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_CASH_BANK)
      ) {
        throw new Error(
          `PERMISSION_DENIED: Role "${actor.role}" lacks permission to post manual journal entries.`
        );
      }
      if (['FARMER_DEPOSIT','FARMER_REFUND'].includes(req.body.sourceType)) throw new Error('Use farmer settlement.');
      const entry = await coreService.postJournalEntry({
        transactionDate: String(
          req.body.transactionDate || new Date().toISOString().slice(0, 10)
        ),
        sourceType: String(req.body.sourceType || 'MANUAL_JOURNAL'),
        sourceId: String(req.body.sourceId || `MAN-${Date.now()}`),
        idempotencyKey: String(
          req.body.idempotencyKey || `JE-MAN-${Date.now()}-${Math.random()}`
        ),
        narration: String(req.body.narration || ''),
        lines: Array.isArray(req.body.lines) ? req.body.lines : [],
        actor,
      });
      res.json({
        entry,
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/khata/entries/:id/reverse', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const reversalEntry = await coreService.reverseJournalEntry({
        entryId: req.params.id,
        reversalDate: String(
          req.body.reversalDate || new Date().toISOString().slice(0, 10)
        ),
        reason: String(req.body.reason || ''),
        actor,
      });
      res.json({
        reversalEntry,
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ==========================================================================
  // CHUNK 3 ROUTES: BANK ACCOUNTS, TRANSFERS, CHEQUES, RECONCILIATION & LOANS
  // ==========================================================================

  app.get('/api/banks', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        bankAccounts: await coreService.listBankAccounts(),
        cheques: await coreService.listCheques(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/banks', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const bankAccount = await coreService.createBankAccount({
        bankName: String(req.body.bankName || ''),
        branchName: req.body.branchName ? String(req.body.branchName) : '',
        accountLabel: String(req.body.accountLabel || ''),
        accountType: req.body.accountType || 'CURRENT',
        accountNumber: String(req.body.accountNumber || ''),
        ifscCode: req.body.ifscCode ? String(req.body.ifscCode) : '',
        openingBalancePaise: Number(req.body.openingBalancePaise || 0),
        openingBalanceType: req.body.openingBalanceType === 'CR' ? 'CR' : 'DR',
        openingDate: req.body.openingDate ? String(req.body.openingDate) : undefined,
        actor,
      });
      res.json({
        bankAccount,
        bankAccounts: await coreService.listBankAccounts(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/banks/transfers', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const entry = await coreService.recordInternalCashBankTransfer({
        transferType: req.body.transferType,
        transactionDate: String(
          req.body.transactionDate || new Date().toISOString().slice(0, 10)
        ),
        amountPaise: Number(req.body.amountPaise || 0),
        fromBankAccountId: req.body.fromBankAccountId
          ? String(req.body.fromBankAccountId)
          : null,
        toBankAccountId: req.body.toBankAccountId ? String(req.body.toBankAccountId) : null,
        referenceNo: req.body.referenceNo ? String(req.body.referenceNo) : undefined,
        narration: req.body.narration ? String(req.body.narration) : undefined,
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });
      res.json({
        entry,
        bankAccounts: await coreService.listBankAccounts(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/cheques', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const bankAccountId = req.query.bankAccountId
        ? String(req.query.bankAccountId)
        : undefined;
      res.json({ cheques: await coreService.listCheques(bankAccountId) });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/cheques', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const cheque = await coreService.createCheque({
        chequeNo: String(req.body.chequeNo || ''),
        chequeDate: String(req.body.chequeDate || new Date().toISOString().slice(0, 10)),
        direction: req.body.direction || 'RECEIVED',
        bankAccountId: String(req.body.bankAccountId || ''),
        partyId: req.body.partyId ? String(req.body.partyId) : null,
        partyName: String(req.body.partyName || ''),
        amountPaise: Number(req.body.amountPaise || 0),
        purpose: req.body.purpose ? String(req.body.purpose) : '',
        actor,
      });
      res.json({
        cheque,
        cheques: await coreService.listCheques(),
        bankAccounts: await coreService.listBankAccounts(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.put('/api/cheques/:id/status', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const cheque = await coreService.updateChequeStatus({
        chequeId: req.params.id,
        newStatus: req.body.newStatus,
        actionDate: String(req.body.actionDate || new Date().toISOString().slice(0, 10)),
        reason: req.body.reason ? String(req.body.reason) : undefined,
        actor,
      });
      res.json({
        cheque,
        cheques: await coreService.listCheques(),
        bankAccounts: await coreService.listBankAccounts(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/banks/:id/statement-lines', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        statementLines: await coreService.listBankStatementLines(req.params.id),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/banks/:id/statement-lines', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const statementLines = await coreService.addBankStatementLines({
        bankAccountId: req.params.id,
        lines: Array.isArray(req.body.lines) ? req.body.lines : [],
        actor,
      });
      res.json({ statementLines });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/banks/:id/reconcile', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const reconciliation = await coreService.reconcileBankStatement({
        bankAccountId: req.params.id,
        actor,
      });
      res.json({ reconciliation });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/farmers/settle-cash', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const b = req.body;
      const result = await coreService.settleFarmerCash({
        farmerId: String(b.farmerId || ''), date: String(b.date || ''), amountPaise: Number(b.amountPaise),
        key: String(b.key || '').trim(), refund: b.refund === true, paymentMode: b.paymentMode,
        bankAccountId: b.bankAccountId, notes: b.notes, referenceNo: b.referenceNo, actor,
      });
      res.json(result);
    } catch (err) { handleError(res, err); }
  });

  app.get('/api/loans', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const farmerId = req.query.farmerId ? String(req.query.farmerId) : undefined;
      const asOfDate = req.query.asOfDate ? String(req.query.asOfDate) : undefined;
      const loans = await coreService.listLoans(farmerId, asOfDate);
      const ids = new Set(loans.map(l=>l.id));
      res.json({
        loans,
        loanTransactions: (await coreService.listLoanTransactions()).filter(t=>ids.has(t.loanId) && (!asOfDate || t.transactionDate <= asOfDate)),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/loans', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const loan = await coreService.disburseFarmerLoan({
        farmerId: String(req.body.farmerId || ''),
        disbursementDate: String(
          req.body.disbursementDate || new Date().toISOString().slice(0, 10)
        ),
        dueDate: req.body.dueDate ? String(req.body.dueDate) : null,
        principalPaise: Number(req.body.principalPaise || 0),
        paymentMode: req.body.paymentMode || 'CASH',
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        bankReference: req.body.bankReference ? String(req.body.bankReference) : '',
        interestRateBps:
          req.body.interestRateBps !== undefined ? Number(req.body.interestRateBps) : undefined,
        rateUnit: req.body.rateUnit,
        interestMethod: req.body.interestMethod,
        dayCountConvention: req.body.dayCountConvention,
        repaymentOrder: req.body.repaymentOrder,
        notes: req.body.notes ? String(req.body.notes) : '',
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });
      res.json({
        loan,
        loans: await coreService.listLoans(),
        loanTransactions: await coreService.listLoanTransactions(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.put('/api/loans/:id/due-date', async (req,res)=>{
    try {
      await coreService.setLoanDueDate(req.params.id, String(req.body.dueDate || ''), await resolveActor(req));
      res.json({success:true});
    } catch (err) { handleError(res,err); }
  });

  app.post('/api/loans/:id/repayments', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const result = await coreService.recordLoanRepayment({
        loanId: req.params.id,
        repaymentDate: String(
          req.body.repaymentDate || new Date().toISOString().slice(0, 10)
        ),
        amountPaise: Number(req.body.amountPaise || 0),
        paymentMode: req.body.paymentMode || 'CASH',
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        referenceNo: req.body.referenceNo ? String(req.body.referenceNo) : '',
        allocationOverride: req.body.allocationOverride,
        manualPrincipalPaise:
          req.body.manualPrincipalPaise !== undefined
            ? Number(req.body.manualPrincipalPaise)
            : undefined,
        manualInterestPaise:
          req.body.manualInterestPaise !== undefined
            ? Number(req.body.manualInterestPaise)
            : undefined,
        notes: req.body.notes ? String(req.body.notes) : '',
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });
      res.json({
        loan: result.loan,
        transaction: result.transaction,
        loans: await coreService.listLoans(),
        loanTransactions: await coreService.listLoanTransactions(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ============================================================================
  // CHUNK 5: FARMER PATTI SETTLEMENT ENGINE (AT-08) & BUYER-SIDE KHARIDI PATTI
  // ============================================================================

  app.get('/api/pattis/farmer', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const farmerId = req.query.farmerId ? String(req.query.farmerId) : undefined;
      res.json({
        farmerPattis: await coreService.listFarmerPattis(farmerId),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/pattis/farmer/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        farmerPatti: await coreService.getFarmerPattiById(req.params.id),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/pattis/farmer', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const farmerPatti = await coreService.createFarmerPatti({
        pattiDate: req.body.pattiDate ? String(req.body.pattiDate) : undefined,
        farmerId: String(req.body.farmerId || ''),
        ownershipMode: req.body.ownershipMode,
        vehicleNo: req.body.vehicleNo ? String(req.body.vehicleNo) : '',
        items: Array.isArray(req.body.items) ? req.body.items : [],
        commissionRateBps:
          req.body.commissionRateBps !== undefined ? Number(req.body.commissionRateBps) : undefined,
        commissionAmountPaise:
          req.body.commissionAmountPaise !== undefined
            ? Number(req.body.commissionAmountPaise)
            : undefined,
        hamaliAmountPaise:
          req.body.hamaliAmountPaise !== undefined ? Number(req.body.hamaliAmountPaise) : undefined,
        weighmentFeePaise:
          req.body.weighmentFeePaise !== undefined ? Number(req.body.weighmentFeePaise) : undefined,
        mandiFeePaise:
          req.body.mandiFeePaise !== undefined ? Number(req.body.mandiFeePaise) : undefined,
        otherDeductionsPaise:
          req.body.otherDeductionsPaise !== undefined
            ? Number(req.body.otherDeductionsPaise)
            : undefined,
        otherDeductionsLabel: req.body.otherDeductionsLabel
          ? String(req.body.otherDeductionsLabel)
          : undefined,
        linkedLoanId: req.body.linkedLoanId ? String(req.body.linkedLoanId) : null,
        recoverLoanInPatti:
          req.body.recoverLoanInPatti !== undefined
            ? Boolean(req.body.recoverLoanInPatti)
            : undefined,
        loanRecoveryOverridePaise:
          req.body.loanRecoveryOverridePaise !== undefined
            ? Number(req.body.loanRecoveryOverridePaise)
            : undefined,
        paymentMode: req.body.paymentMode,
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        amountPaidNowPaise:
          req.body.amountPaidNowPaise !== undefined
            ? Number(req.body.amountPaidNowPaise)
            : undefined,
        notes: req.body.notes ? String(req.body.notes) : '',
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });

      res.json({
        farmerPatti,
        farmerPattis: await coreService.listFarmerPattis(),
        loans: await coreService.listLoans(),
        loanTransactions: await coreService.listLoanTransactions(),
        stockStatuses: await coreService.listCommodityStockStatus(),
        stockMovements: await coreService.listStockMovements(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/pattis/farmer/direct-settlement', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const result = await coreService.settleFarmerPattisDirect({
        farmerId: String(req.body.farmerId || ''),
        pattiIds: Array.isArray(req.body.pattiIds) ? req.body.pattiIds.map(String) : [],
        settlementDate: req.body.settlementDate ? String(req.body.settlementDate) : undefined,
        settlementAmountPaise:
          req.body.settlementAmountPaise !== undefined
            ? Number(req.body.settlementAmountPaise)
            : undefined,
        paymentMode: req.body.paymentMode === 'BANK' ? 'BANK' : 'CASH',
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        notes: req.body.notes ? String(req.body.notes) : '',
        actor,
      });

      res.json({
        receipt: result.receipt,
        updatedPattis: result.updatedPattis,
        farmerPattis: await coreService.listFarmerPattis(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/pattis/kharidi', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const buyerId = req.query.buyerId ? String(req.query.buyerId) : undefined;
      res.json({
        kharidiPattis: await coreService.listKharidiPattis(buyerId),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/pattis/kharidi/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        kharidiPatti: await coreService.getKharidiPattiById(req.params.id),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/pattis/kharidi', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const kharidiPatti = await coreService.createKharidiPatti({
        invoiceDate: req.body.invoiceDate ? String(req.body.invoiceDate) : undefined,
        buyerId: String(req.body.buyerId || ''),
        ownershipMode: req.body.ownershipMode,
        linkedFarmerPattiId: req.body.linkedFarmerPattiId
          ? String(req.body.linkedFarmerPattiId)
          : null,
        linkedFarmerId: req.body.linkedFarmerId ? String(req.body.linkedFarmerId) : null,
        vehicleNo: req.body.vehicleNo ? String(req.body.vehicleNo) : '',
        items: Array.isArray(req.body.items) ? req.body.items : [],
        buyerCommissionBps:
          req.body.buyerCommissionBps !== undefined
            ? Number(req.body.buyerCommissionBps)
            : undefined,
        buyerCommissionPaise:
          req.body.buyerCommissionPaise !== undefined
            ? Number(req.body.buyerCommissionPaise)
            : undefined,
        buyerHamaliPackingPaise:
          req.body.buyerHamaliPackingPaise !== undefined
            ? Number(req.body.buyerHamaliPackingPaise)
            : undefined,
        buyerMarketFeePaise:
          req.body.buyerMarketFeePaise !== undefined
            ? Number(req.body.buyerMarketFeePaise)
            : undefined,
        paymentMode: req.body.paymentMode,
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        amountReceivedNowPaise:
          req.body.amountReceivedNowPaise !== undefined
            ? Number(req.body.amountReceivedNowPaise)
            : undefined,
        notes: req.body.notes ? String(req.body.notes) : '',
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });

      res.json({
        kharidiPatti,
        kharidiPattis: await coreService.listKharidiPattis(),
        stockStatuses: await coreService.listCommodityStockStatus(),
        stockMovements: await coreService.listStockMovements(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ============================================================================
  // CHUNK 6: DALALI VIKRI PATTI, DALALI KHARIDI PATTI, CASH/CREDIT BILL & CREDIT NOTES
  // ============================================================================

  app.get('/api/pattis/dalali-vikri', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const farmerId = req.query.farmerId ? String(req.query.farmerId) : undefined;
      res.json({
        dalaliVikriPattis: await coreService.listDalaliVikriPattis(farmerId),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/pattis/dalali-vikri/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        dalaliVikriPatti: await coreService.getDalaliVikriPattiById(req.params.id),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/pattis/dalali-vikri', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const dalaliVikriPatti = await coreService.createDalaliVikriPatti({
        pattiDate: req.body.pattiDate ? String(req.body.pattiDate) : undefined,
        farmerId: String(req.body.farmerId || ''),
        counterpartyBuyerId: req.body.counterpartyBuyerId
          ? String(req.body.counterpartyBuyerId)
          : null,
        counterpartyBuyerName: req.body.counterpartyBuyerName
          ? String(req.body.counterpartyBuyerName)
          : '',
        classSerial: req.body.classSerial ? String(req.body.classSerial) : '',
        vehicleNo: req.body.vehicleNo ? String(req.body.vehicleNo) : '',
        items: Array.isArray(req.body.items) ? req.body.items : [],
        commissionRateBps:
          req.body.commissionRateBps !== undefined
            ? Number(req.body.commissionRateBps)
            : undefined,
        commissionAmountPaise:
          req.body.commissionAmountPaise !== undefined
            ? Number(req.body.commissionAmountPaise)
            : undefined,
        hamaliAmountPaise:
          req.body.hamaliAmountPaise !== undefined
            ? Number(req.body.hamaliAmountPaise)
            : undefined,
        niituFeePaise:
          req.body.niituFeePaise !== undefined ? Number(req.body.niituFeePaise) : undefined,
        tukadFeePaise:
          req.body.tukadFeePaise !== undefined ? Number(req.body.tukadFeePaise) : undefined,
        rmcFeePaise:
          req.body.rmcFeePaise !== undefined ? Number(req.body.rmcFeePaise) : undefined,
        vehicleRentPaise:
          req.body.vehicleRentPaise !== undefined
            ? Number(req.body.vehicleRentPaise)
            : undefined,
        handLoanAdvancePaise:
          req.body.handLoanAdvancePaise !== undefined
            ? Number(req.body.handLoanAdvancePaise)
            : undefined,
        otherDeductionsPaise:
          req.body.otherDeductionsPaise !== undefined
            ? Number(req.body.otherDeductionsPaise)
            : undefined,
        paymentMode: req.body.paymentMode,
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        amountPaidNowPaise:
          req.body.amountPaidNowPaise !== undefined
            ? Number(req.body.amountPaidNowPaise)
            : undefined,
        notes: req.body.notes ? String(req.body.notes) : '',
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });

      res.json({
        dalaliVikriPatti,
        dalaliVikriPattis: await coreService.listDalaliVikriPattis(),
        stockStatuses: await coreService.listCommodityStockStatus(),
        stockMovements: await coreService.listStockMovements(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/pattis/dalali-kharidi', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const buyerId = req.query.buyerId ? String(req.query.buyerId) : undefined;
      res.json({
        dalaliKharidiPattis: await coreService.listDalaliKharidiPattis(buyerId),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/pattis/dalali-kharidi/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        dalaliKharidiPatti: await coreService.getDalaliKharidiPattiById(req.params.id),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/pattis/dalali-kharidi', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const dalaliKharidiPatti = await coreService.createDalaliKharidiPatti({
        pattiDate: req.body.pattiDate ? String(req.body.pattiDate) : undefined,
        buyerId: String(req.body.buyerId || ''),
        linkedDalaliVikriId: req.body.linkedDalaliVikriId
          ? String(req.body.linkedDalaliVikriId)
          : null,
        linkedFarmerId: req.body.linkedFarmerId ? String(req.body.linkedFarmerId) : null,
        classSerial: req.body.classSerial ? String(req.body.classSerial) : '',
        vehicleNo: req.body.vehicleNo ? String(req.body.vehicleNo) : '',
        items: Array.isArray(req.body.items) ? req.body.items : [],
        commissionRateBps:
          req.body.commissionRateBps !== undefined
            ? Number(req.body.commissionRateBps)
            : undefined,
        commissionAmountPaise:
          req.body.commissionAmountPaise !== undefined
            ? Number(req.body.commissionAmountPaise)
            : undefined,
        hamaliAmountPaise:
          req.body.hamaliAmountPaise !== undefined
            ? Number(req.body.hamaliAmountPaise)
            : undefined,
        niituFeePaise:
          req.body.niituFeePaise !== undefined ? Number(req.body.niituFeePaise) : undefined,
        tukadFeePaise:
          req.body.tukadFeePaise !== undefined ? Number(req.body.tukadFeePaise) : undefined,
        rmcFeePaise:
          req.body.rmcFeePaise !== undefined ? Number(req.body.rmcFeePaise) : undefined,
        paymentMode: req.body.paymentMode,
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        amountReceivedNowPaise:
          req.body.amountReceivedNowPaise !== undefined
            ? Number(req.body.amountReceivedNowPaise)
            : undefined,
        notes: req.body.notes ? String(req.body.notes) : '',
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });

      res.json({
        dalaliKharidiPatti,
        dalaliKharidiPattis: await coreService.listDalaliKharidiPattis(),
        stockStatuses: await coreService.listCommodityStockStatus(),
        stockMovements: await coreService.listStockMovements(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/bills/cash-credit', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const buyerId = req.query.buyerId ? String(req.query.buyerId) : undefined;
      res.json({
        cashCreditBills: await coreService.listCashCreditBills(buyerId),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/bills/cash-credit/:id', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        cashCreditBill: await coreService.getCashCreditBillById(req.params.id),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/bills/cash-credit', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const cashCreditBill = await coreService.createCashCreditBill({
        billDate: req.body.billDate ? String(req.body.billDate) : undefined,
        billKind: req.body.billKind,
        buyerId: String(req.body.buyerId || ''),
        ownershipMode: req.body.ownershipMode,
        classSerial: req.body.classSerial ? String(req.body.classSerial) : '',
        transport: req.body.transport && typeof req.body.transport === 'object' ? req.body.transport : {},
        items: Array.isArray(req.body.items) ? req.body.items : [],
        commissionPaise:
          req.body.commissionPaise !== undefined ? Number(req.body.commissionPaise) : undefined,
        hamaliPackingPaise:
          req.body.hamaliPackingPaise !== undefined
            ? Number(req.body.hamaliPackingPaise)
            : undefined,
        rmcFeePaise:
          req.body.rmcFeePaise !== undefined ? Number(req.body.rmcFeePaise) : undefined,
        tukadFeePaise:
          req.body.tukadFeePaise !== undefined ? Number(req.body.tukadFeePaise) : undefined,
        cstOrOtherTaxLabel: req.body.cstOrOtherTaxLabel
          ? String(req.body.cstOrOtherTaxLabel)
          : undefined,
        cstOrOtherTaxPaise:
          req.body.cstOrOtherTaxPaise !== undefined
            ? Number(req.body.cstOrOtherTaxPaise)
            : undefined,
        paymentMode: req.body.paymentMode,
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        amountReceivedNowPaise:
          req.body.amountReceivedNowPaise !== undefined
            ? Number(req.body.amountReceivedNowPaise)
            : undefined,
        notes: req.body.notes ? String(req.body.notes) : '',
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });

      res.json({
        cashCreditBill,
        cashCreditBills: await coreService.listCashCreditBills(),
        stockStatuses: await coreService.listCommodityStockStatus(),
        stockMovements: await coreService.listStockMovements(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/bills/cash-credit/:id/reverse', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const cashCreditBill = await coreService.reverseCashCreditBill({
        billId: req.params.id,
        reversalDate: req.body.reversalDate ? String(req.body.reversalDate) : undefined,
        reason: String(req.body.reason || ''),
        actor,
      });

      res.json({
        cashCreditBill,
        cashCreditBills: await coreService.listCashCreditBills(),
        stockStatuses: await coreService.listCommodityStockStatus(),
        stockMovements: await coreService.listStockMovements(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ============================================================================
  // CHUNK 7 ROUTES: BUYER COLLECTION BOOK, EXPENSES/COMMITMENTS & GST REGISTERS
  // ============================================================================

  app.get('/api/collections', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const buyerId = req.query.buyerId ? String(req.query.buyerId) : undefined;
      res.json({
        buyerCollections: await coreService.listBuyerCollections(buyerId),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/collections', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const collection = await coreService.recordBuyerCollection({
        receiptDate: req.body.receiptDate ? String(req.body.receiptDate) : undefined,
        buyerId: String(req.body.buyerId || ''),
        targetBillType: req.body.targetBillType,
        targetBillId: req.body.targetBillId ? String(req.body.targetBillId) : null,
        amountPaise: Number(req.body.amountPaise || 0),
        discountAllowedPaise:
          req.body.discountAllowedPaise !== undefined
            ? Number(req.body.discountAllowedPaise)
            : undefined,
        paymentMode: req.body.paymentMode,
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        referenceNo: req.body.referenceNo ? String(req.body.referenceNo) : '',
        notes: req.body.notes ? String(req.body.notes) : '',
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });

      res.json({
        collection,
        buyerCollections: await coreService.listBuyerCollections(),
        cashCreditBills: await coreService.listCashCreditBills(),
        kharidiPattis: await coreService.listKharidiPattis(),
        dalaliKharidiPattis: await coreService.listDalaliKharidiPattis(),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/expenses', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        expensesCommitments: await coreService.listExpensesAndCommitments(actor),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/expenses', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const voucher = await coreService.recordExpenseOrCommitment({
        voucherDate: req.body.voucherDate ? String(req.body.voucherDate) : undefined,
        category: req.body.category || 'OPERATING_EXPENSE',
        accountingClassification: req.body.accountingClassification,
        payeeName: String(req.body.payeeName || ''),
        partyId: req.body.partyId ? String(req.body.partyId) : null,
        amountPaise: Number(req.body.amountPaise || 0),
        gstAmountPaise:
          req.body.gstAmountPaise !== undefined ? Number(req.body.gstAmountPaise) : undefined,
        paymentMode: req.body.paymentMode,
        bankAccountId: req.body.bankAccountId ? String(req.body.bankAccountId) : null,
        referenceNo: req.body.referenceNo ? String(req.body.referenceNo) : '',
        description: req.body.description ? String(req.body.description) : '',
        isRestrictedPersonal:
          req.body.isRestrictedPersonal !== undefined
            ? Boolean(req.body.isRestrictedPersonal)
            : undefined,
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        actor,
      });

      res.json({
        voucher,
        expensesCommitments: await coreService.listExpensesAndCommitments(actor),
        khata: await coreService.getCompanyKhataBook(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/registers/gst', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      coreService.requirePermission(actor, PermissionKey.VIEW_REPORTS_AND_AUDIT);
      res.json({
        gstRegisters: await coreService.getGstSalesPurchaseRegisters({
          fromDate: req.query.fromDate ? String(req.query.fromDate) : undefined,
          toDate: req.query.toDate ? String(req.query.toDate) : undefined,
        }),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ============================================================================
  // CHUNK 8 ROUTES: DAY-END CLOSE, VALIDATION ENGINE & SMS OUTBOX SIMULATOR
  // ============================================================================

  app.get('/api/day-close', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const businessDate = req.query.businessDate
        ? String(req.query.businessDate)
        : undefined;
      res.json({
        dayCloseStatus: await coreService.getDayCloseStatus(businessDate),
        dayCloses: await coreService.listDayCloses(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/day-close', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const dayCloseStatus = await coreService.closeBusinessDay({
        businessDate: req.body.businessDate ? String(req.body.businessDate) : undefined,
        physicalCashCountedPaise:
          req.body.physicalCashCountedPaise !== undefined
            ? Number(req.body.physicalCashCountedPaise)
            : undefined,
        notes: req.body.notes ? String(req.body.notes) : '',
        actor,
      });
      res.json({
        dayCloseStatus,
        dayCloses: await coreService.listDayCloses(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/day-close/reopen', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const dayCloseStatus = await coreService.reopenBusinessDay({
        businessDate: String(req.body.businessDate || ''),
        reopenReason: String(req.body.reopenReason || ''),
        actor,
      });
      res.json({
        dayCloseStatus,
        dayCloses: await coreService.listDayCloses(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/validation/issues', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        validationIssues: await coreService.getValidationIssues(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/sms', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      res.json({
        smsOutbox: await coreService.listSmsOutbox(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/sms/send', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      if (
        !actor.permissions.includes(PermissionKey.CREATE_TRADING_BILLS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_CASH_BANK) &&
        !actor.permissions.includes(PermissionKey.MANAGE_LOANS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_SETTINGS)
      ) {
        throw new Error(
          `PERMISSION_DENIED: Role "${actor.role}" lacks permission to send SMS.`
        );
      }
      const sms = await coreService.sendOrQueueSmsNotification({
        idempotencyKey: req.body.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
        eventType: req.body.eventType || 'CUSTOM',
        recipientPhone: String(req.body.recipientPhone || ''),
        recipientName: String(req.body.recipientName || ''),
        language: req.body.language === 'kn' ? 'kn' : 'en',
        messageBody: String(req.body.messageBody || ''),
        sourceDocNo: String(req.body.sourceDocNo || ''),
        simulateProviderFailure: Boolean(req.body.simulateProviderFailure),
        actor,
      });
      res.json({
        sms,
        smsOutbox: await coreService.listSmsOutbox(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/sms/:id/retry', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      if (
        !actor.permissions.includes(PermissionKey.CREATE_TRADING_BILLS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_CASH_BANK) &&
        !actor.permissions.includes(PermissionKey.MANAGE_LOANS) &&
        !actor.permissions.includes(PermissionKey.MANAGE_SETTINGS)
      ) {
        throw new Error(
          `PERMISSION_DENIED: Role "${actor.role}" lacks permission to retry SMS.`
        );
      }
      const sms = await coreService.retrySmsNotification({
        smsId: req.params.id,
        actor,
      });
      res.json({
        sms,
        smsOutbox: await coreService.listSmsOutbox(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ============================================================================
  // CHUNK 9 ROUTES: COMPREHENSIVE FINANCIAL REPORTS & BACKUP/RESTORE VERIFIER
  // ============================================================================

  app.get('/api/reports/financials', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      coreService.requirePermission(actor, PermissionKey.VIEW_REPORTS_AND_AUDIT);
      const asOfDate = req.query.asOfDate ? String(req.query.asOfDate) : undefined;
      res.json({
        financialReport: await coreService.getComprehensiveFinancialReport(asOfDate),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/system/backup', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const snapshot = await coreService.createSystemBackupSnapshot(actor);
      const verification = coreService.verifyBackupSnapshotIntegrity({snapshot, actor});
      res.json({ snapshot, verification });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/system/verify-backup', async (req, res) => {
    try {
      const actor = await resolveActor(req);
      const verification = coreService.verifyBackupSnapshotIntegrity({
        snapshot: req.body.snapshot,
        actor,
      });
      res.json({ verification });
    } catch (err) {
      handleError(res, err);
    }
  });

  return app;
}


