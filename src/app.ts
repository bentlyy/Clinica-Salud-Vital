import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import 'dotenv/config';
import { resolve } from 'path';
import fs from 'fs';

import { seed, backfillInvoices, backfillMedicalHistory, backfillLabRequests, backfillLabNotifications, backfillUser1Data } from './seed/seed.js';
import { markSeedComplete, markSeedFailed } from './shared/seed-status.js';
import { pool } from './shared/db.js';
import { tenantService } from './shared/multi-tenant.service.js';
import { seedDefaultTenant, seedSuperAdmin, seedTestTenants, spreadSeedDates } from './seed/admin.seed.js';
import { startReminderJob } from './jobs/reminder.job.js';
import { verifyAuditChain } from './jobs/audit-integrity.job.js';
import { runFullCleanup } from './shared/cleanup.service.js';
import { securityMiddleware, validateEnvSecurity } from './middlewares/security.middleware.js';
import { tenantMiddleware } from './middlewares/tenant.middleware.js';
import { optionalAuth } from './middlewares/auth.middleware.js';
import { amgRouter, mountAmgAuthMiddleware } from './sso/amgSso.js';
import { verifyControlCenterRequest } from './sso/controlCenterMetrics.js';
import { getGlobalStats } from './modules/super-admin/super-admin.service.js';
import { validateEmailConfig } from './shared/email.service.js';
import { requestLogger } from './middlewares/requestLogger.middleware.js';
import { correlationIdMiddleware } from './middlewares/correlationId.middleware.js';
import { metricsMiddleware } from './middlewares/metrics.middleware.js';
import { metricsHandler } from './shared/metrics.service.js';
import { csrfProtection } from './middlewares/csrf.middleware.js';
import { errorHandler, notFoundHandler } from './middlewares/errorHandler.middleware.js';
import { trackActivity, stopSessionCleanup } from './middlewares/sessionActivity.middleware.js';
import { initSentry, setupExpressErrorHandler } from './shared/sentry.service.js';
import Sentry from './shared/sentry.service.js';
import { logger } from './utils/logger.js';
import { toError } from './utils/errors.js';
import cron from 'node-cron';
import { registerWorkers, startQueueProcessor, stopQueueProcessor } from './shared/queue.service.js';
import pkg from '../package.json';
import type { QueryConfig } from 'pg';

declare global {
  var mercadopagoWarning: boolean | undefined;
}

import doctorRoutes from './modules/doctor/doctor.routes.js';
import authRoutes from './modules/auth/auth.routes.js';
import bookingRoutes from './modules/booking/booking.routes.js';
import { availabilityRouter, exceptionRouter } from './modules/availability/availability.routes.js';
import guestRoutes from './modules/guest/guest.routes.js';

import clinicalRecordRoutes from './modules/clinical-record/clinical-record.routes.js';
import clinicalTemplateRoutes from './modules/clinical-templates/clinical-template.routes.js';
import auditRoutes from './modules/audit/audit.routes.js';
import analyticsRoutes from './modules/analytics/analytics.routes.js';
import billingRoutes from './modules/billing/billing.routes.js';
import laboratoryRoutes from './modules/laboratory/laboratory.routes.js';
import specialtiesRoutes from './modules/specialties/specialties.routes.js';
import saasRoutes from './modules/saas/saas.routes.js';
import currenciesRoutes from './modules/currencies/currencies.routes.js';
import { refreshRates } from './shared/currencies.js';
import superAdminRoutes from './modules/super-admin/super-admin.routes.js';
import medicalHistoryRoutes from './modules/medical-history/medical-history.routes.js';
import reportRoutes from './modules/reports/report.routes.js';
import waitlistRoutes from './modules/waitlist/waitlist.routes.js';
import holidaysRoutes from './modules/holidays/holidays.routes.js';
import attachmentsRoutes from './modules/attachments/attachments.routes.js';
import dataPortabilityRoutes from './modules/data-portability/data-portability.routes.js';
import webhooksRoutes from './modules/webhooks/webhooks.routes.js';
import calendarRoutes from './modules/calendar/calendar.routes.js';
import notificationRoutes from './modules/notifications/notification.routes.js';

const app: Express = express();

app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);

initSentry(app);

const healthHandler = async (_req: Request, res: Response) => {
  try {
    const startDb = Date.now();
    let dbStatus = 'ok';
    let dbLatency = 0;
    try {
      await pool.query('SELECT 1');
      dbLatency = Date.now() - startDb;
    } catch {
      dbStatus = 'error';
    }

    const statusCode = dbStatus === 'ok' ? 200 : 503;

    const body: Record<string, unknown> = {
      status: dbStatus === 'ok' ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      version: pkg.version,
    };

    if (!isProduction) {
      const mem = process.memoryUsage();
      const memUsed = Math.round(mem.heapUsed / 1024 / 1024);
      const memTotal = Math.round(mem.heapTotal / 1024 / 1024);
      let mpStatus = 'configured';
      if (global.mercadopagoWarning) mpStatus = 'stub_mode';
      body.checks = {
        database: { status: dbStatus, latency_ms: dbLatency, pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } },
        mercadopago: { status: mpStatus },
        memory: { status: 'ok', heap_used_mb: memUsed, heap_total_mb: memTotal },
      };
    } else {
      body.checks = {
        database: { status: dbStatus },
      };
    }

    res.status(statusCode).json(body);
  } catch {
    res.status(500).json({
      status: 'error',
      timestamp: new Date().toISOString(),
      version: pkg.version,
    });
  }
};

app.use(securityMiddleware);
app.use(compression({
  threshold: 1024,
  level: 6,
}));

const livenessHandler = (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    version: pkg.version,
  });
};

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);
app.get('/health/live', livenessHandler);
app.get('/api/health/live', livenessHandler);
function verifyCC(req: Request, res: Response, actionId?: string, body?: unknown): boolean {
  const secret = process.env.CC_VITARIA_METRICS_SECRET || process.env.AMG_CONTROL_CENTER_METRICS_SECRET;
  if (!verifyControlCenterRequest(req.query as Record<string, unknown>, 'vitaria', secret, actionId, body)) { res.status(403).end(); return false; }
  return true;
}
app.get('/api/control-center/v2/health', (req: Request, res: Response) => {
  if (!verifyCC(req,res)) return;
  res.json({version:2,product:'vitaria',status:'ok',generatedAt:new Date().toISOString()});
});
app.get('/api/control-center/v1/summary', async (req: Request, res: Response) => {
  if (!verifyCC(req,res)) return;
  try {
    const stats = await getGlobalStats();
    res.json({status:'ok',slug:'vitaria',generatedAt:new Date().toISOString(),summary:{clinicsTotal:stats.total_tenants,clinicsActive:stats.active_tenants}});
  } catch { res.status(503).json({status:'degraded'}); }
});
app.get('/api/control-center/v2/summary', async (req: Request, res: Response) => {
  if (!verifyCC(req,res)) return;
  try {
    const stats = await getGlobalStats() as any;
    res.json({version:2,contractVersion:2,product:'vitaria',installationId:'vitaria-default',environment:process.env.NODE_ENV==='production'?'production':'development',generatedAt:new Date().toISOString(),status:'ok',organizations:{provisioned:Number(stats.total_tenants||0),withData:null,active30d:null,linked:null,unlinked:null},metrics:[{key:'clinics.total',value:Number(stats.total_tenants||0),unit:'count',period:'all_time'},{key:'clinics.active',value:Number(stats.active_tenants||0),unit:'count',period:'current'},{key:'users.total',value:Number(stats.total_users||0),unit:'count',period:'all_time'},{key:'appointments.total',value:Number(stats.total_bookings||0),unit:'count',period:'all_time'}].filter((m:any)=>Number.isFinite(m.value)),capabilities:['summary','organizations','sections'],sections:['overview','clinics']});
  } catch { res.status(503).json({status:'degraded',version:2,product:'vitaria'}); }
});
app.get('/api/control-center/v2/organizations', async (req: Request, res: Response) => {
  if (!verifyCC(req,res)) return;
  try {
    const limit=Math.min(200,Math.max(1,Number(req.query?.limit||50)||50));
    const offset=Math.max(0,Number(req.query?.cursor||0)||0);
    const tenants = tenantService.getAll() || [];
    const all = tenants.map((t:any)=>({localOrgId:String(t.id),coreOrgId:t.sso_org_id||t.ssoOrgId||null,status:t.activo===false?'inactive':'active',lastBusinessActivityAt:t.updated_at||t.updatedAt||t.created_at||t.createdAt||null,metrics:{users:null,appointments:null},plan:t.plan||null}));
    const items = all.slice(offset,offset+limit);
    const next = offset+limit < all.length ? String(offset+limit) : null;
    res.json({version:2,product:'vitaria',generatedAt:new Date().toISOString(),items,total:all.length,limit,offset,nextCursor:next});
  } catch { res.status(503).json({status:'degraded',version:2,product:'vitaria'}); }
});
app.get('/api/control-center/v2/usage', async (req: Request, res: Response) => {
  if (!verifyCC(req,res)) return;
  res.json({version:2,product:'vitaria',generatedAt:new Date().toISOString(),window:'last_90_days',series:[],coverage:'not_implemented_safe'});
});
app.get('/api/control-center/v2/sections/:sectionId', async (req: Request, res: Response) => {
  if (!verifyCC(req,res)) return;
  const sectionId = String(req.params.sectionId || '');
  if (!['overview','clinics'].includes(sectionId)) { res.status(404).json({status:'error',message:'Sección no registrada.'}); return; }
  try {
    const base = {version:2,contractVersion:2,product:'vitaria',installationId:'vitaria-default',environment:process.env.NODE_ENV==='production'?'production':'development',generatedAt:new Date().toISOString(),sectionId};
    if (sectionId === 'overview') {
      const stats = await getGlobalStats() as any;
      const active = Number(stats.active_tenants||0);
      res.json({...base,title:'Resumen de clínicas',description:'Conteos agregados; sin fichas clínicas ni datos de pacientes.',coverage:'partial',blocks:[
        {id:'clinicas-totales',kind:'kpi',metricKey:'clinics.total',value:Number(stats.total_tenants||0),unit:'count',period:'all_time',coverage:'measured'},
        {id:'clinicas-activas',kind:'kpi',metricKey:'clinics.active',value:active,unit:'count',period:'current',coverage:'measured'},
        {id:'usuarios',kind:'kpi',metricKey:'users.total',value:Number(stats.total_users||0),unit:'count',period:'all_time',coverage:'measured'},
        {id:'reservas',kind:'kpi',metricKey:'appointments.total',value:Number(stats.total_bookings||0),unit:'count',period:'all_time',coverage:'measured'},
        {id:'estado-clinicas',kind:'distribution',items:[{label:'Activas',value:active,unit:'count'},{label:'Inactivas',value:Math.max(0,Number(stats.total_tenants||0)-active),unit:'count'}],coverage:'measured'},
      ]}); return;
    }
    const tenants = (tenantService.getAll() || []) as any[];
    res.json({...base,title:'Clínicas',description:'Clínicas locales vinculadas a Core; sin nombres de pacientes ni correos de terceros.',coverage:'partial',blocks:[
      {id:'clinicas',kind:'table',columns:[{key:'localOrgId',label:'ID local'},{key:'coreOrgId',label:'ID Core'},{key:'status',label:'Estado'},{key:'plan',label:'Plan'},{key:'lastBusinessActivityAt',label:'Última actividad'}],rows:tenants.slice(0,100).map((t:any)=>({localOrgId:String(t.id||''),coreOrgId:t.sso_org_id||t.ssoOrgId||null,status:t.activo===false?'inactive':'active',plan:t.plan||null,lastBusinessActivityAt:t.updated_at||t.updatedAt||t.created_at||t.createdAt||null})),coverage:'partial'},
    ]}); return;
  } catch { res.status(503).json({status:'degraded',version:2,product:'vitaria'}); }
});
app.post('/api/control-center/v2/actions/:actionId', async (req: Request, res: Response) => {
  const actionId = String(req.params.actionId || '');
  if (!/^[a-z][a-z0-9._-]{2,63}$/.test(actionId)) return res.status(400).json({status:'error',message:'Acción inválida.'});
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body as Record<string, unknown> : {};
  if (!verifyCC(req,res,actionId,body)) return;
  if (body.actionId !== actionId) return res.status(400).json({status:'error',message:'Acción no coincide.'});
  if (body.target !== 'vitaria') return res.status(400).json({status:'error',message:'Target no coincide.'});
  if (actionId === 'collector.health.check') return res.json({actionId,target:'vitaria',status:'ok',correlationId:String(body.correlationId||''),idempotencyKey:String(body.idempotencyKey||''),message:'Producto saludable.',data:{state:'up',product:'vitaria'},completedAt:new Date().toISOString()});
  return res.status(404).json({status:'error',actionId,target:'vitaria',message:'Acción no habilitada para este producto.',completedAt:new Date().toISOString()});
});

app.get('/metrics', metricsHandler);
app.get('/api/metrics', metricsHandler);

const isProduction = process.env.NODE_ENV === 'production';

const frontendUrl = process.env.FRONTEND_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:5173';
const stripTrailingSlash = (value: string): string => value.replace(/\/+$/, '');
const allowedOrigins = [
  'http://localhost:5173',
  frontendUrl,
  process.env.APP_URL,
  process.env.PUBLIC_URL,
  process.env.RENDER_EXTERNAL_URL,
].filter((origin): origin is string => Boolean(origin)).map(stripTrailingSlash);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) {
      return callback(null, true);
    }
    if (allowedOrigins.length === 0 && isProduction) {
      return callback(new Error('CORS misconfigured: no allowed origins in production'));
    }
    if (allowedOrigins.includes(origin)) {
      callback(null, origin);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  maxAge: 86400,
}));

const frontendPath = resolve(__dirname, '../frontend/dist');
const indexPath = resolve(frontendPath, 'index.html');

if (process.env.NODE_ENV === 'production') {
  // Los assets del build quedan pÃºblicos; el shell SPA y las rutas de cliente
  // pasan por el guard SSO (ver mÃ¡s abajo), por eso no servimos index.html acÃ¡.
  app.use(express.static(frontendPath, { index: false }));
}

// COOKIE_SECRET must be set independently of JWT_SECRET; do not share secrets between mechanisms
app.use(cookieParser(process.env.COOKIE_SECRET));
app.use(express.json({
  limit: '100kb',
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}));

// Guard SSO del Core: valida la cookie `app_session` y deja `req.amg` (o redirige
// al login central). Cubre el shell SPA y toda la API salvo `amgPublicPaths`.
// Debe ir antes de las rutas y del catch-all del SPA.
app.use(mountAmgAuthMiddleware());
app.use('/api', amgRouter);

app.use(csrfProtection);
app.use(optionalAuth);
app.use(tenantMiddleware);
app.use(trackActivity);

app.use(correlationIdMiddleware);
app.use(requestLogger);
app.use(metricsMiddleware);

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' },
  keyGenerator: (req) => {
    if (req.tenant_id) return `tenant:${req.tenant_id}:${req.ip || 'unknown'}`;
    return `ip:${req.ip || 'unknown'}`;
  },
  skip: (req) => req.path === '/health' || req.path === '/api/health' || req.path === '/health/live' || req.path === '/api/health/live' || req.path === '/metrics' || req.path === '/api/metrics',
  handler: (req, res) => {
    logger.warn('Rate limit exceeded (global)', { path: req.path, ip: req.ip, tenant_id: req.tenant_id });
    res.status(429).json({ error: 'Too many requests, please try again later' });
  },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos. Intenta de nuevo en 15 minutos.' },
  keyGenerator: (req: Request) => `auth:${req.ip}:${(req.body?.email || '') as string}`,
  handler: (req: Request, res: Response) => {
    logger.warn('Rate limit exceeded (auth)', { email: req.body?.email, ip: req.ip });
    res.status(429).json({ error: 'Demasiados intentos. Intenta de nuevo en 15 minutos.' });
  },
});

const phiWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many PHI write requests. Please slow down.' },
  keyGenerator: (req) => req.tenant_id ? `phi:${req.tenant_id}:${req.user?.id || req.ip}` : `phi:${req.ip}`,
});

app.use(globalLimiter);

// Limiter for the only remaining credential-ish endpoint: el alta por invitaciÃ³n.
// El login/refresh/logout locales se retiraron (los maneja el Core).
app.use('/api/auth/register', authLimiter);

const API_PREFIX = '/api';

app.use(`${API_PREFIX}/auth`, authRoutes);
app.use(`${API_PREFIX}/doctors`, doctorRoutes);
app.use(`${API_PREFIX}/bookings`, bookingRoutes);
app.use(`${API_PREFIX}/availability`, availabilityRouter);
app.use(`${API_PREFIX}/availability-exceptions`, exceptionRouter);
app.use(`${API_PREFIX}/guest`, guestRoutes);

app.use(`${API_PREFIX}/clinical-records`, phiWriteLimiter);
app.use(`${API_PREFIX}/clinical-records`, clinicalRecordRoutes);
app.use(`${API_PREFIX}/clinical-templates`, clinicalTemplateRoutes);
app.use(`${API_PREFIX}/audit`, auditRoutes);
app.use(`${API_PREFIX}/analytics`, analyticsRoutes);
app.use(`${API_PREFIX}/billing`, billingRoutes);
app.use(`${API_PREFIX}/laboratory`, laboratoryRoutes);
app.use(`${API_PREFIX}/specialties`, specialtiesRoutes);
app.use(`${API_PREFIX}/saas`, saasRoutes);
  app.use(`${API_PREFIX}/currencies`, currenciesRoutes);
app.use(`${API_PREFIX}/super-admin`, superAdminRoutes);
app.use(`${API_PREFIX}/medical-history`, medicalHistoryRoutes);
app.use(`${API_PREFIX}/reports`, reportRoutes);
app.use(`${API_PREFIX}/waitlist`, waitlistRoutes);
app.use(`${API_PREFIX}/holidays`, holidaysRoutes);
app.use(`${API_PREFIX}/attachments`, attachmentsRoutes);
app.use(`${API_PREFIX}/export`, dataPortabilityRoutes);
app.use(`${API_PREFIX}/webhooks`, webhooksRoutes);
app.use(`${API_PREFIX}/calendar`, calendarRoutes);
app.use(`${API_PREFIX}/notifications`, notificationRoutes);

if (process.env.NODE_ENV === 'production') {
  app.get(/^\/(?!api\/)/, (_req, res) => {
    res.sendFile(indexPath);
  });
}

setupExpressErrorHandler(app);
app.use(notFoundHandler);
app.use(errorHandler);

const PORT = process.env.PORT || 3000;

const step = (label: string) => logger.info(`[STARTUP] ${label}`);

const runMigration = async (): Promise<void> => {
  const { rows: [{ exists }] } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'users')`
  );
  if (!exists) {
    const initPath = resolve(__dirname, '../db/init.sql');
    if (fs.existsSync(initPath)) {
      const initSql = fs.readFileSync(initPath, 'utf-8');
      await pool.query(initSql);
      logger.info('Esquema inicial (init.sql) aplicado');
    }
    const migrationsDir = resolve(__dirname, '../db/migrations');
    if (fs.existsSync(migrationsDir)) {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS _migrations (id SERIAL PRIMARY KEY, name VARCHAR(255) UNIQUE NOT NULL, applied_at TIMESTAMP DEFAULT NOW())`
      );
      await pool.query('DELETE FROM _migrations');
      logger.info('Migraciones previas limpiadas para re-ejecuciÃ³n');
    }
  }

  const migrationsDir = resolve(__dirname, '../db/migrations');
  if (!fs.existsSync(migrationsDir)) {
    logger.warn(`[MIGRATION] directorio de migraciones NO encontrado: ${migrationsDir} â€” se omiten migraciones`);
    return;
  }

  await pool.query(
    `CREATE TABLE IF NOT EXISTS _migrations (id SERIAL PRIMARY KEY, name VARCHAR(255) UNIQUE NOT NULL, applied_at TIMESTAMP DEFAULT NOW())`
  );

  if (!exists) {
    await pool.query('DELETE FROM _migrations');
    logger.info('Migraciones previas limpiadas para re-ejecuciÃ³n');
  }

  const appliedRes = await pool.query('SELECT name FROM _migrations');
  logger.info(`[MIGRATION] migraciones registradas (${appliedRes.rows.length}): ${appliedRes.rows.map((r: { name: string }) => r.name).join(', ')}`);

  const migrationFiles = fs.readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  for (const file of migrationFiles) {
    const already = await pool.query('SELECT 1 FROM _migrations WHERE name = $1', [file]);
    if (already.rows.length > 0) continue;

    logger.info(`Aplicando migraciÃ³n ${file}...`);
    const sql = fs.readFileSync(resolve(migrationsDir, file), 'utf-8');
    const MAX_MIGRATION_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= MAX_MIGRATION_ATTEMPTS; attempt++) {
      try {
        await pool.query(sql);
        await pool.query('INSERT INTO _migrations (name) VALUES ($1)', [file]);
        logger.info(`MigraciÃ³n ${file} aplicada`);
        break;
      } catch (migErr) {
        const isLastAttempt = attempt === MAX_MIGRATION_ATTEMPTS;
        const reason = (migErr as Error).message;
        logger.error(`Error en migraciÃ³n ${file} (intento ${attempt}/${MAX_MIGRATION_ATTEMPTS})`, {
          error: reason,
          sql: sql.slice(0, 200),
        });
        if (isLastAttempt) {
          logger.error(
            `MigraciÃ³n ${file} NO aplicada (${reason}). No se bloquean migraciones posteriores; ` +
            `se reintentarÃ¡ automÃ¡ticamente en el prÃ³ximo arranque.`
          );
          break;
        }
        await new Promise((r: (value: unknown) => void) => setTimeout(r, attempt * 2000));
      }
    }
  }

  // ReconciliaciÃ³n: si una migraciÃ³n quedÃ³ registrada pero su tabla principal no
  // existe (ej. boot previo fallÃ³ a medias), se re-aplica.
  const RECONCILE: Array<{ file: string; table: string }> = [
    { file: '012_booking_status_history.sql', table: 'booking_status_history' },
  ];
  for (const rec of RECONCILE) {
    if (!migrationFiles.includes(rec.file)) continue;
    const registered = (await pool.query('SELECT 1 FROM _migrations WHERE name = $1', [rec.file])).rows.length > 0;
    const tablePresent = (await pool.query(
      'SELECT 1 FROM information_schema.tables WHERE table_name = $1',
      [rec.table]
    )).rows.length > 0;
    if (registered && !tablePresent) {
      logger.warn(`[MIGRATION] ${rec.file} registrada pero tabla "${rec.table}" no existe â€” re-aplicando`);
      const sql = fs.readFileSync(resolve(migrationsDir, rec.file), 'utf-8');
      await pool.query(sql);
      logger.info(`[MIGRATION] ${rec.file} re-aplicada correctamente`);
    }
  }
};

const startServer = async (): Promise<void> => {
  const server = app.listen(PORT, () => {
    logger.info(`API running on http://localhost:${PORT}`);
  });
  server.on('error', (err: NodeJS.ErrnoException) => {
    logger.error(`SERVER BIND FAILED: port=${PORT} code=${err.code} message=${err.message}`);
    process.exit(1);
  });

  setImmediate(async () => {
    try {
      logger.info(`[STARTUP] begin PORT=${process.env.PORT || 'undefined'}`);

      step('validateEnvSecurity');
      validateEnvSecurity();

      step('validateEmailConfig');
      validateEmailConfig();

      if (process.env.NODE_ENV === 'production') {
        const mpToken = process.env.MERCADOPAGO_ACCESS_TOKEN || '';
        if (!mpToken.startsWith('APP_USR-')) {
          logger.error('â–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆ');
          logger.error('â–ˆ CRITICAL: MERCADOPAGO_ACCESS_TOKEN no configurada            â–ˆ');
          logger.error('â–ˆ El sistema SaaS NO procesarÃ¡ pagos reales                    â–ˆ');
          logger.error('â–ˆ Configure APP_USR-... en las variables de entorno            â–ˆ');
          logger.error('â–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆâ–ˆ');
          global.mercadopagoWarning = true;
        }
      }

      step('DB retry loop');
      for (let attempt = 1; attempt <= 10; attempt++) {
        try {
          await pool.query({ text: 'SELECT 1', signal: AbortSignal.timeout(10000) } as QueryConfig & { signal: AbortSignal });
          break;
        } catch (dbErr) {
          logger.warn(`DB connection attempt ${attempt}/10 failed`, { error: (dbErr as Error).message, code: (dbErr as NodeJS.ErrnoException).code });
          if (attempt === 10) throw dbErr;
          await new Promise((r: (value: unknown) => void) => setTimeout(r, attempt * 2000));
        }
      }
      logger.info('DB conectada');

      step('Set database timeouts');
      try {
        const dbName = process.env.DATABASE_URL?.split('/').pop()?.split('?')[0] || 'clinic';
        await pool.query(`ALTER DATABASE "${dbName}" SET statement_timeout = 30000`);
        await pool.query(`ALTER DATABASE "${dbName}" SET idle_in_transaction_session_timeout = 60000`);
        logger.info('Database timeouts configured');
      } catch {
        logger.warn('Could not set database-wide timeouts (non-superuser) â€” OK');
      }

      step('runMigration');
      try {
        await runMigration();
      } catch (migErr) {
        logger.error('Migration error (non-fatal, continuing startup)', { error: toError(migErr).message });
      }
      step('registerWorkers');
      registerWorkers();
      step('startQueueProcessor');
      startQueueProcessor();
      step('loadFromDB');
      await tenantService.loadFromDB();
      step('SET SESSION tenant_id');
      try {
        await pool.query(`SELECT set_tenant_id('default')`);
      } catch {
        // Managed PostgreSQL may not support custom GUCs â€” non-fatal
      }
      const seedsEnabled = process.env.NODE_ENV !== 'production' || process.env.RUN_SEEDS === 'true';
      if (seedsEnabled) {
        step('seedDefaultTenant');
        try {
          await seedDefaultTenant();
        } catch (seedErr) {
          logger.error('seedDefaultTenant failed (non-fatal, continuing startup)', { error: String(seedErr) });
        }
        step('seedSuperAdmin');
        try {
          await seedSuperAdmin();
        } catch (seedErr) {
          logger.error('seedSuperAdmin failed (non-fatal, continuing startup)', { error: String(seedErr) });
        }
        step('seedTestTenants');
        try {
          await seedTestTenants();
        } catch (seedErr) {
          logger.error('seedTestTenants failed (non-fatal, continuing startup)', { error: String(seedErr) });
        }
        step('seed');
        try {
          await seed();
        } catch (seedErr) {
          logger.error('seed failed (non-fatal, continuing startup)', { error: String(seedErr) });
        }
        await backfillInvoices();
        await backfillMedicalHistory();
        await backfillLabRequests();
        await backfillLabNotifications();
        await backfillUser1Data();
        await spreadSeedDates();
        markSeedComplete();
      } else {
        logger.info('[STARTUP] Seeds de demo deshabilitados en producciÃ³n (RUN_SEEDS=true para forzar)');
        markSeedComplete();
      }

      startReminderJob();

      // Carga tasas de cambio al boot (usa fallback si el proveedor falla) y
      // las refresca cada 6h. La Landing y el checkout las consumen en vivo.
      void refreshRates();
      cron.schedule('0 */6 * * *', () => {
        void refreshRates();
      });
      logger.info('Exchange rates refresh scheduled (every 6 hours)');

      cron.schedule('0 */6 * * *', async () => {
        try {
          const result = await verifyAuditChain();
          if (!result.valid) {
            logger.warn(`Audit chain integrity check: ${result.brokenLinks} broken links out of ${result.checked}`);
          } else {
            logger.info(`Audit chain integrity check passed: ${result.checked} logs verified`);
          }
        } catch (error) {
          logger.error('Audit chain integrity cron job failed', { error: toError(error).message });
        }
      });
      logger.info('Audit chain integrity cron scheduled (every 6 hours)');

      cron.schedule('0 3 * * *', async () => {
        try {
          await runFullCleanup();
        } catch (error) {
          logger.error('Session/token cleanup cron job failed', { error: toError(error).message });
        }
      });
      logger.info('Session/token cleanup cron scheduled (daily at 03:00)');
    } catch (error) {
      logger.error('Post-boot initialization failed', { error: toError(error).message, stack: toError(error).stack });
      markSeedFailed(toError(error));
    }
  });
};

let shuttingDown = false;

const shutdown = (signal: string, exitCode = 0): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received. Shutting down gracefully...`);
  stopSessionCleanup();
  stopQueueProcessor();
  const forceExit = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Shutdown timeout')), 5000));
  Promise.race([pool.end(), forceExit])
    .catch((err: unknown) => logger.warn('Pool close error during shutdown', toError(err).message))
    .finally(() => {
      if (Sentry.getClient && Sentry.getClient()) {
        Sentry.close(2000).then(() => process.exit(exitCode));
      } else {
        process.exit(exitCode);
      }
    });
};

process.on('unhandledRejection', (reason) => {
  const mem = process.memoryUsage();
  logger.error('Unhandled Rejection', { reason, memory: { heapUsed: `${Math.round(mem.heapUsed / 1024 / 1024)}MB`, rss: `${Math.round(mem.rss / 1024 / 1024)}MB` } });
});

process.on('uncaughtException', (err) => {
  const mem = process.memoryUsage();
  logger.error('UNCAUGHT EXCEPTION', { error: toError(err).message, stack: toError(err).stack, memory: { heapUsed: `${Math.round(mem.heapUsed / 1024 / 1024)}MB`, rss: `${Math.round(mem.rss / 1024 / 1024)}MB` } });
  shutdown('UNCAUGHT_EXCEPTION', 1);
});

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));

export { app };
export { startServer };

if (process.env.NODE_ENV !== 'test') {
  startServer().catch((err) => {
    logger.error('Fatal startup error', { error: toError(err).message, stack: toError(err).stack });
    process.exit(1);
  });
}

