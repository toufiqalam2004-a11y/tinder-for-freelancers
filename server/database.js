import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = process.env.DATA_DIR || process.env.DATABASE_DIR || path.join(__dirname, '../data');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const { Pool } = pg;
const DATABASE_ENGINE = (process.env.DATABASE_ENGINE || '').toLowerCase();
const DATABASE_URL = process.env.DATABASE_URL;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Determine whether active engine is Supabase PostgreSQL
const IS_POSTGRES =
  DATABASE_ENGINE === 'supabase' ||
  (DATABASE_ENGINE !== 'json' &&
    Boolean(DATABASE_URL && (DATABASE_URL.startsWith('postgres://') || DATABASE_URL.startsWith('postgresql://'))));

/**
 * Robust JSON File Storage Engine with Atomic Writes & Corrupt-File Protection
 */
class JsonDatabase {
  constructor(filePath, tableName = '') {
    this.filePath = filePath;
    this.tableName = tableName;
    this.data = [];
    this._loaded = false;
    this._mtimeMs = 0;
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const stat = fs.statSync(this.filePath);
        if (this._loaded && stat.mtimeMs === this._mtimeMs) {
          return;
        }
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        if (!raw || !raw.trim()) {
          if (!this._loaded) {
            this.data = [];
            this._loaded = true;
          }
          return;
        }
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.data = parsed;
          this._loaded = true;
          this._mtimeMs = stat.mtimeMs;
        }
      } else {
        this.data = [];
        this._loaded = true;
        this.save();
      }
    } catch (e) {
      console.error(`[JsonDatabase] Failed to parse ${this.filePath}:`, e.message);
      try {
        if (fs.existsSync(this.filePath)) {
          const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
          fs.copyFileSync(this.filePath, backupPath);
        }
      } catch {
        // Ignore backup error
      }
      if (!this._loaded) {
        this.data = [];
        this._loaded = true;
      }
    }
  }

  save() {
    const payload = JSON.stringify(this.data, null, 2);
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(tmpPath, payload, 'utf-8');
      try {
        fs.renameSync(tmpPath, this.filePath);
      } catch {
        fs.writeFileSync(this.filePath, payload, 'utf-8');
        try { fs.unlinkSync(tmpPath); } catch {}
      }
      try {
        this._mtimeMs = fs.statSync(this.filePath).mtimeMs;
      } catch {}
      this._loaded = true;
    } catch (e) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      console.error('[JsonDatabase] Failed to write to file:', this.filePath, e.message);
      throw e;
    }
  }

  findAll(predicate = null) {
    this.load();
    if (!predicate) return [...this.data];
    return this.data.filter(predicate);
  }

  findById(id) {
    this.load();
    return this.data.find((item) => item.id === id || item._id === id || item.phone === id || item.token === id);
  }

  findOne(predicate) {
    this.load();
    return this.data.find(predicate);
  }

  insert(record) {
    this.load();
    const existingIndex = this.data.findIndex(
      (item) =>
        (record.id && item.id === record.id) ||
        (record.token && item.token === record.token) ||
        (record.phone && this.tableName === 'users' && item.phone === record.phone) ||
        (record.phone && this.tableName === 'otp_verifications' && item.phone === record.phone)
    );
    let savedRecord;
    if (existingIndex !== -1) {
      savedRecord = {
        ...this.data[existingIndex],
        ...record,
        updatedAt: new Date().toISOString(),
      };
      this.data[existingIndex] = savedRecord;
    } else {
      savedRecord = {
        ...record,
        createdAt: record.createdAt || new Date().toISOString(),
      };
      this.data.push(savedRecord);
    }
    this.save();
    return savedRecord;
  }

  update(id, updates) {
    this.load();
    const idx = this.data.findIndex((item) => item.id === id || item.phone === id || item.token === id);
    if (idx !== -1) {
      this.data[idx] = { ...this.data[idx], ...updates, updatedAt: new Date().toISOString() };
      this.save();
      return this.data[idx];
    }
    return null;
  }

  delete(id) {
    this.load();
    const prevLen = this.data.length;
    this.data = this.data.filter((item) => item.id !== id && item.phone !== id && item.token !== id);
    if (this.data.length !== prevLen) {
      this.save();
      return true;
    }
    return false;
  }

  async insertAsync(record) {
    return this.insert(record);
  }

  async updateAsync(id, updates) {
    return this.update(id, updates);
  }

  async deleteAsync(id) {
    return this.delete(id);
  }

  count(predicate = null) {
    this.load();
    if (!predicate) return this.data.length;
    return this.data.filter(predicate).length;
  }
}

// Shared schema column metadata cache across all PostgresCollectionAdapter instances
const schemaColumnsCache = new Map();
let schemaLoadPromise = null;
let postgresHydratedOk = false;

async function loadSchemaMetadata(pool, force = false) {
  if (!pool) return schemaColumnsCache;
  if (schemaColumnsCache.size > 0 && !force) return schemaColumnsCache;
  if (schemaLoadPromise && !force) return schemaLoadPromise;

  schemaLoadPromise = (async () => {
    try {
      const res = await pool.query(
        `SELECT table_name, column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = current_schema()`
      );
      if (res && Array.isArray(res.rows)) {
        const nextMap = new Map();
        for (const row of res.rows) {
          if (!nextMap.has(row.table_name)) {
            nextMap.set(row.table_name, new Map());
          }
          nextMap.get(row.table_name).set(row.column_name, {
            dataType: row.data_type,
            isNullable: row.is_nullable === 'YES',
            hasDefault: row.column_default !== null && row.column_default !== undefined,
          });
        }
        schemaColumnsCache.clear();
        for (const [tbl, cols] of nextMap.entries()) {
          schemaColumnsCache.set(tbl, cols);
        }
      }
    } catch (err) {
      console.warn('[Database Engine] Could not introspect PostgreSQL schema:', err.message);
    } finally {
      schemaLoadPromise = null;
    }
    return schemaColumnsCache;
  })();

  return schemaLoadPromise;
}

const SINGLE_USER_UNIQUE_TABLES = new Set([
  'profiles',
  'subscriptions',
  'quotas',
  'rewards',
  'preferences',
]);

function toSnakeCase(key) {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function toCamelCase(key) {
  return key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

function generateFallbackReferralCode() {
  return `TF-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
}

function structuredCloneSafe(obj) {
  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return { ...obj };
  }
}

/**
 * PostgreSQL / Supabase Connected Collection Adapter
 * Provides synchronous in-memory/JSON access plus strict, ordered write-through persistence to PostgreSQL.
 */
export class PostgresCollectionAdapter extends JsonDatabase {
  constructor(pool, tableName, jsonFallbackPath) {
    super(jsonFallbackPath, tableName);
    this.pool = pool;
    this.tableName = tableName;
    this.hasSynced = false;
    this._writeQueue = Promise.resolve();
    this._pendingErrors = [];
    this._tableExists = true;
  }

  load() {
    if (this.hasSynced && Array.isArray(this.data) && !fs.existsSync(this.filePath)) {
      return;
    }
    super.load();
  }

  enqueueWrite(fn, { recordError = true } = {}) {
    const run = this._writeQueue.then(() => fn());
    // Keep queue alive even if an individual write rejects
    this._writeQueue = run.catch((err) => {
      if (recordError) {
        this._pendingErrors.push(err);
      }
      console.error(`[PostgresCollectionAdapter:${this.tableName}] Write error:`, err.message);
    });
    return run;
  }

  async waitForPendingWrites({ throwOnError = false } = {}) {
    await this._writeQueue;
    if (throwOnError && this._pendingErrors.length > 0) {
      const firstErr = this._pendingErrors[0];
      this._pendingErrors = [];
      throw firstErr;
    }
    this._pendingErrors = [];
  }

  clearPendingErrors() {
    this._pendingErrors = [];
  }

  async syncFromPostgres(force = false) {
    if (!this.pool || (this.hasSynced && !force)) return;
    try {
      await loadSchemaMetadata(this.pool, force);
      if (schemaColumnsCache.size > 0 && !schemaColumnsCache.has(this.tableName)) {
        this._tableExists = false;
        this.hasSynced = true;
        return;
      }
      this._tableExists = true;

      const res = await this.pool.query(`SELECT * FROM ${this.tableName}`);
      if (res && Array.isArray(res.rows)) {
        this.data = res.rows.map((r) => this.normalizePostgresRow(r));
        this.save();
      }
      this.hasSynced = true;
    } catch (err) {
      if (err.code === '42P01') {
        this._tableExists = false;
        this.hasSynced = true;
        return;
      }
      throw err;
    }
  }

  normalizePostgresRow(row) {
    const obj = {};
    for (const [k, v] of Object.entries(row)) {
      const camel = toCamelCase(k);
      let val = v instanceof Date ? v.toISOString() : v;
      if ((k === 'window_start' || k === 'window_end') && typeof val === 'string' && /^\d+$/.test(val)) {
        val = Number(val);
      }
      if ((k === 'price' || k === 'amount' || k === 'amount_major' || k === 'expected_salary_min' || k === 'expected_salary_max') && typeof val === 'string' && val !== '') {
        const num = Number(val);
        if (!Number.isNaN(num)) val = num;
      }
      obj[camel] = val;
      obj[k] = val;
    }

    // Rehydrate structured JSONB bags back onto top-level convenience properties without overwriting canonical columns
    const bag = (obj.data && typeof obj.data === 'object') ? obj.data : ((obj.metadata && typeof obj.metadata === 'object') ? obj.metadata : null);
    if (bag) {
      const merged = { ...bag, ...obj };
      if (this.tableName === 'applications' && bag.originalJobId && !merged.jobId) {
        merged.jobId = bag.originalJobId;
      }
      return merged;
    }

    return obj;
  }

  insert(record) {
    const saved = super.insert(record);
    if (this.pool) {
      const snapshot = structuredCloneSafe(saved);
      this.enqueueWrite(() => this.persistToPostgres(snapshot)).catch(() => {});
    }
    return saved;
  }

  update(id, updates) {
    const updated = super.update(id, updates);
    if (this.pool && updated) {
      const snapshot = structuredCloneSafe(updated);
      this.enqueueWrite(() => this.persistToPostgres(snapshot)).catch(() => {});
    }
    return updated;
  }

  delete(id) {
    const deleted = super.delete(id);
    if (this.pool && deleted) {
      this.enqueueWrite(() => this.deleteFromPostgres(id)).catch(() => {});
    }
    return deleted;
  }

  async insertAsync(record) {
    const prevSnapshot = structuredCloneSafe(this.data);
    const saved = super.insert(record);
    if (this.pool && (postgresHydratedOk || process.env.NODE_ENV === 'production' || this._forcePostgres)) {
      const snapshot = structuredCloneSafe(saved);
      try {
        await this.enqueueWrite(() => this.persistToPostgres(snapshot, { throwOnError: true }), { recordError: false });
      } catch (err) {
        this.data = prevSnapshot;
        this.save();
        throw err;
      }
    }
    return saved;
  }

  async updateAsync(id, updates) {
    const prevSnapshot = structuredCloneSafe(this.data);
    const updated = super.update(id, updates);
    if (this.pool && updated && (postgresHydratedOk || process.env.NODE_ENV === 'production' || this._forcePostgres)) {
      const snapshot = structuredCloneSafe(updated);
      try {
        await this.enqueueWrite(() => this.persistToPostgres(snapshot, { throwOnError: true }), { recordError: false });
      } catch (err) {
        this.data = prevSnapshot;
        this.save();
        throw err;
      }
    }
    return updated;
  }

  async deleteAsync(id) {
    const prevSnapshot = structuredCloneSafe(this.data);
    const deleted = super.delete(id);
    if (this.pool && deleted && (postgresHydratedOk || process.env.NODE_ENV === 'production' || this._forcePostgres)) {
      try {
        await this.enqueueWrite(() => this.deleteFromPostgres(id, { throwOnError: true }), { recordError: false });
      } catch (err) {
        this.data = prevSnapshot;
        this.save();
        throw err;
      }
    }
    return deleted;
  }

  async deleteFromPostgres(id, { throwOnError = false } = {}) {
    if (!this.pool || !this._tableExists) return;
    try {
      const colMap = await this.getTableColumns();
      if (!colMap || colMap.size === 0) return;

      const conditions = [];
      if (colMap.has('id')) conditions.push('id = $1');
      if (colMap.has('token') && this.tableName === 'sessions') conditions.push('token = $1');
      if (colMap.has('phone') && (this.tableName === 'users' || this.tableName === 'otp_verifications')) {
        conditions.push('phone = $1');
      }

      if (conditions.length === 0) return;
      await this.pool.query(`DELETE FROM ${this.tableName} WHERE ${conditions.join(' OR ')}`, [String(id)]);
    } catch (e) {
      if (e.code === '42P01') return;
      console.error(`[PostgresCollectionAdapter:${this.tableName}] Delete failed:`, e.message);
      if (throwOnError) throw e;
    }
  }

  async getTableColumns() {
    await loadSchemaMetadata(this.pool);
    return schemaColumnsCache.get(this.tableName) || null;
  }

  coerceValueForColumn(val, colMeta, snakeKey) {
    if (val === undefined) return undefined;
    const dt = colMeta?.dataType || '';
    if (val === null) return null;

    if (dt === 'jsonb' || dt === 'json') {
      if (typeof val === 'string') {
        try {
          JSON.parse(val);
          return val;
        } catch {
          return JSON.stringify(val);
        }
      }
      return JSON.stringify(val);
    }

    if (dt === 'boolean') return Boolean(val);

    if (dt === 'integer' || dt === 'bigint' || dt === 'smallint') {
      if (val === '') return null;
      const n = Number(val);
      return Number.isFinite(n) ? Math.trunc(n) : null;
    }

    if (dt === 'numeric' || dt === 'double precision' || dt === 'real') {
      if (val === '') return null;
      const n = Number(val);
      return Number.isFinite(n) ? n : null;
    }

    if (dt.includes('timestamp') || dt === 'date') {
      if (val === '' || val === 'null') return null;
      if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
      if (typeof val === 'number') return new Date(val).toISOString();
      const d = new Date(val);
      return Number.isNaN(d.getTime()) ? null : (dt === 'date' ? d.toISOString().slice(0, 10) : d.toISOString());
    }

    if ((snakeKey === 'username' || snakeKey === 'email' || snakeKey === 'provider_order_id' || snakeKey === 'provider_payment_id' || snakeKey === 'receipt_number') && colMeta?.isNullable && String(val).trim() === '') {
      return null;
    }

    if (typeof val === 'object') return JSON.stringify(val);
    return val;
  }

  buildNormalizedRowMap(record, colMap) {
    const prepared = { ...record };

    if (this.tableName === 'users') {
      if (!prepared.referralCode && !prepared.referral_code) {
        prepared.referralCode = generateFallbackReferralCode();
      }
      if (!prepared.countryCode && !prepared.country_code) prepared.countryCode = '+91';
      if (!prepared.localNumber && !prepared.local_number) {
        const digits = String(prepared.phone || '').replace(/\D/g, '');
        prepared.localNumber = digits.slice(-10) || '0000000000';
      }
      if (prepared.name === undefined || prepared.name === null) prepared.name = '';
      if (!prepared.role) prepared.role = 'user';
      if (prepared.isAdmin === undefined && prepared.is_admin === undefined) prepared.isAdmin = prepared.role === 'admin';
      if (!prepared.plan) prepared.plan = 'free';
      if (!prepared.status) prepared.status = 'active';
      if (prepared.isNewUser === undefined && prepared.is_new_user === undefined) prepared.isNewUser = true;
    }

    if (this.tableName === 'profiles') {
      if (prepared.name === undefined || prepared.name === null) prepared.name = '';
      if (!prepared.email || String(prepared.email).trim() === '') {
        prepared.email = 'pending@tinderforfreelancers.in';
      }
    }

    if (this.tableName === 'sessions') {
      if (!prepared.countryCode && !prepared.country_code) prepared.countryCode = '+91';
      if (!prepared.localNumber && !prepared.local_number) {
        const ph = String(prepared.phone || '').replace(/\D/g, '');
        prepared.localNumber = ph.slice(-10) || '0000000000';
      }
      if (!prepared.role) prepared.role = 'user';
      if (prepared.isAdmin === undefined && prepared.is_admin === undefined) prepared.isAdmin = prepared.role === 'admin';
    }

    if (this.tableName === 'otp_verifications') {
      if (!prepared.countryCode && !prepared.country_code) prepared.countryCode = '+91';
      if (!prepared.localNumber && !prepared.local_number) {
        const ph = String(prepared.phone || '').replace(/\D/g, '');
        prepared.localNumber = ph.slice(-10) || '0000000000';
      }
      if (prepared.attempts === undefined) prepared.attempts = 0;
    }

    if (this.tableName === 'applications') {
      if (prepared.title === undefined || prepared.title === null) prepared.title = 'Opportunity';
      if (prepared.message === undefined || prepared.message === null) prepared.message = '';
      if (!prepared.status) prepared.status = 'applied';
      if (prepared.demo === undefined) prepared.demo = false;

      const jobIdVal = prepared.jobId || prepared.job_id;
      if (jobIdVal && db.jobs) {
        const jobExists = db.jobs.findById(jobIdVal);
        if (!jobExists) {
          prepared.metadata = {
            ...(typeof prepared.metadata === 'object' && prepared.metadata ? prepared.metadata : {}),
            originalJobId: jobIdVal,
          };
          prepared.jobId = null;
          prepared.job_id = null;
        }
      }
    }

    if (this.tableName === 'subscriptions') {
      if (!prepared.plan) prepared.plan = 'free';
      if (!prepared.billingCycle && !prepared.billing_cycle) prepared.billingCycle = 'monthly';
      if (!prepared.status) prepared.status = 'active';
      if (!prepared.currency) prepared.currency = 'INR';
      const priceNum = Number(prepared.amountMajor ?? prepared.amount_major ?? prepared.price ?? 0) || 0;
      if (prepared.amountMajor === undefined && prepared.amount_major === undefined) prepared.amountMajor = priceNum;
      if (prepared.amountMinor === undefined && prepared.amount_minor === undefined) prepared.amountMinor = Math.round(priceNum * 100);
      if (prepared.autoRenew === undefined && prepared.auto_renew === undefined) prepared.autoRenew = true;
      if (prepared.cancelAtPeriodEnd === undefined && prepared.cancel_at_period_end === undefined) prepared.cancelAtPeriodEnd = false;
      if (prepared.retryCount === undefined && prepared.retry_count === undefined) prepared.retryCount = 0;
      if (prepared.isDemo === undefined && prepared.is_demo === undefined) prepared.isDemo = true;
    }

    if (this.tableName === 'preferences') {
      if (prepared.autoDeleteApplicationsAfter7Days === undefined && prepared.auto_delete_applications_after_7_days === undefined) {
        prepared.autoDeleteApplicationsAfter7Days = false;
      }
    }

    // Preserve any non-column extended keys inside `data` or `metadata` JSONB so user data is never discarded
    const bagCol = colMap?.has('data') ? 'data' : (colMap?.has('metadata') ? 'metadata' : null);
    if (colMap && bagCol) {
      const existingBag = typeof prepared[bagCol] === 'object' && prepared[bagCol] !== null ? { ...prepared[bagCol] } : {};
      for (const k of Object.keys(prepared)) {
        if (typeof prepared[k] === 'function' || k === '_id' || k === bagCol) continue;
        if (k === 'id' && (this.tableName === 'sessions' || this.tableName === 'otp_verifications')) continue;
        const snakeKey = toSnakeCase(k);
        if (!colMap.has(snakeKey) && prepared[k] !== undefined) {
          existingBag[k] = prepared[k];
        }
      }
      prepared[bagCol] = existingBag;
    }

    const entryMap = new Map();
    for (const k of Object.keys(prepared)) {
      if (typeof prepared[k] === 'function' || k === '_id') continue;
      if (k === 'id' && (this.tableName === 'sessions' || this.tableName === 'otp_verifications')) continue;

      const snakeKey = toSnakeCase(k);
      if (colMap && !colMap.has(snakeKey)) {
        continue;
      }

      if (!entryMap.has(snakeKey) || k === snakeKey) {
        const colMeta = colMap ? colMap.get(snakeKey) : null;
        const coerced = this.coerceValueForColumn(prepared[k], colMeta, snakeKey);
        if (coerced !== undefined) {
          entryMap.set(snakeKey, coerced);
        }
      }
    }

    return entryMap;
  }

  async persistToPostgres(record, { throwOnError = false } = {}) {
    if (!this.pool || !this._tableExists) return;
    try {
      const colMap = await this.getTableColumns();
      if (!colMap && schemaColumnsCache.size > 0) {
        this._tableExists = false;
        return;
      }

      const entryMap = this.buildNormalizedRowMap(record, colMap);
      const snakeKeys = Array.from(entryMap.keys());
      if (snakeKeys.length === 0) return;

      let conflictTarget = 'id';
      if (this.tableName === 'sessions') {
        conflictTarget = 'token';
      } else if (this.tableName === 'otp_verifications') {
        conflictTarget = 'phone';
      } else if (SINGLE_USER_UNIQUE_TABLES.has(this.tableName) && entryMap.has('user_id')) {
        conflictTarget = 'user_id';
      } else if (this.tableName === 'daily_usage' && entryMap.has('user_id') && entryMap.has('date')) {
        conflictTarget = 'user_id, date';
      } else if (this.tableName === 'referrals' && entryMap.has('referee_id')) {
        conflictTarget = 'referee_id';
      }

      const executeUpsert = async (mapToSave, conflictCols) => {
        const keys = Array.from(mapToSave.keys());
        const values = Array.from(mapToSave.values());
        const cols = keys.join(', ');
        const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
        const conflictSet = new Set(conflictCols.split(',').map((s) => s.trim()));
        const updateCols = keys.filter((c) => !conflictSet.has(c) && c !== 'id' && c !== 'created_at');
        const onConflictClause =
          updateCols.length > 0
            ? `ON CONFLICT (${conflictCols}) DO UPDATE SET ${updateCols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`
            : `ON CONFLICT (${conflictCols}) DO NOTHING`;
        const sql = `INSERT INTO ${this.tableName} (${cols}) VALUES (${placeholders}) ${onConflictClause}`;
        await this.pool.query(sql, values);
      };

      try {
        await executeUpsert(entryMap, conflictTarget);
      } catch (pgErr) {
        if (pgErr.code === '23503' && this.tableName === 'applications' && entryMap.get('job_id')) {
          const origJobId = entryMap.get('job_id');
          entryMap.set('job_id', null);
          if (colMap?.has('metadata')) {
            let meta = {};
            try { meta = JSON.parse(entryMap.get('metadata') || '{}'); } catch {}
            meta.originalJobId = origJobId;
            entryMap.set('metadata', JSON.stringify(meta));
          }
          await executeUpsert(entryMap, conflictTarget);
          return;
        }
        if (pgErr.code === '23505') {
          if (this.tableName === 'applications' && entryMap.has('user_id') && entryMap.get('job_id')) {
            await executeUpsert(entryMap, 'user_id, job_id');
            return;
          }
          if (this.tableName === 'users' && entryMap.has('phone')) {
            await executeUpsert(entryMap, 'phone');
            return;
          }
        }
        throw pgErr;
      }
    } catch (e) {
      if (e.code === '42P01') {
        this._tableExists = false;
        return;
      }
      console.error(`[PostgresCollectionAdapter:${this.tableName}] Persist failed:`, e.code || '', e.message);
      if (throwOnError) throw e;
      throw e;
    }
  }
}

// Global Postgres Pool (instantiated when PostgreSQL is active)
let globalPool = null;
let supabaseClient = null;

if (IS_POSTGRES && DATABASE_URL) {
  try {
    globalPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1') ? false : { rejectUnauthorized: false },
      max: 15,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
    globalPool.on('error', (err) => {
      console.error('[Database Engine] PostgreSQL idle client error:', err.message);
    });
  } catch (err) {
    console.error('[Database Engine] Failed to initialize PostgreSQL pool:', err.message);
  }
}

if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
  try {
    supabaseClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  } catch (err) {
    console.error('[Database Engine] Failed to initialize Supabase client:', err.message);
  }
}

function createCollection(name, fileName) {
  const jsonPath = path.join(DATA_DIR, fileName);
  if (IS_POSTGRES && globalPool) {
    return new PostgresCollectionAdapter(globalPool, name, jsonPath);
  }
  return new JsonDatabase(jsonPath, name);
}

export const db = {
  engine: IS_POSTGRES ? 'supabase' : 'json',
  isPostgres: IS_POSTGRES,
  get postgresAvailable() {
    return postgresHydratedOk;
  },

  users: createCollection('users', 'users.json'),
  profiles: createCollection('profiles', 'profiles.json'),
  preferences: createCollection('preferences', 'preferences.json'),
  jobs: createCollection('jobs', 'jobs.json'),
  sources: createCollection('sources', 'sources.json'),
  applications: createCollection('applications', 'applications.json'),
  leads: createCollection('leads', 'leads.json'),
  activities: createCollection('activities', 'activities.json'),
  notifications: createCollection('notifications', 'notifications.json'),
  tasks: createCollection('tasks', 'tasks.json'),
  sourceHealth: createCollection('source_health', 'source_health.json'),
  subscriptions: createCollection('subscriptions', 'subscriptions.json'),
  dailyUsage: createCollection('daily_usage', 'daily_usage.json'),
  quotas: createCollection('quotas', 'quotas.json'),
  rewards: createCollection('rewards', 'rewards.json'),
  referrals: createCollection('referrals', 'referrals.json'),
  transactions: createCollection('transactions', 'transactions.json'),

  // V1 Real Payment & Persistent Auth Collections
  sessions: createCollection('sessions', 'sessions.json'),
  otpVerifications: createCollection('otp_verifications', 'otp_verifications.json'),
  deviceBindings: createCollection('device_bindings', 'device_bindings.json'),
  paymentCustomers: createCollection('payment_customers', 'payment_customers.json'),
  paymentOrders: createCollection('payment_orders', 'payment_orders.json'),
  paymentTransactions: createCollection('payment_transactions', 'payment_transactions.json'),
  paymentWebhooks: createCollection('payment_webhooks', 'payment_webhooks.json'),

  async checkHealth() {
    if (!IS_POSTGRES || !globalPool) {
      return {
        engine: this.engine,
        isPostgres: false,
        connected: true,
        status: 'connected',
        latencyMs: 0,
      };
    }

    const start = Date.now();
    try {
      await Promise.race([
        globalPool.query('SELECT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Database ping timeout')), 3000)),
      ]);
      return {
        engine: this.engine,
        isPostgres: true,
        connected: true,
        status: 'connected',
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        engine: this.engine,
        isPostgres: true,
        connected: false,
        status: 'fallback_json',
        latencyMs: Date.now() - start,
        error: err.message,
      };
    }
  },

  async waitForPendingWrites({ throwOnError = false } = {}) {
    const collections = Object.values(this).filter(
      (v) => v && typeof v.waitForPendingWrites === 'function'
    );
    const results = await Promise.allSettled(
      collections.map((c) => c.waitForPendingWrites({ throwOnError }))
    );
    if (throwOnError) {
      const rejected = results.find((r) => r.status === 'rejected');
      if (rejected) {
        throw rejected.reason;
      }
    }
  },

  async commitWrites() {
    if (!IS_POSTGRES || (!postgresHydratedOk && process.env.NODE_ENV !== 'production')) {
      const collections = Object.values(this).filter(
        (v) => v && typeof v.clearPendingErrors === 'function'
      );
      collections.forEach((c) => c.clearPendingErrors());
      return;
    }
    await this.waitForPendingWrites({ throwOnError: true });
  },

  // Hydrate all collections from PostgreSQL
  async syncAll(options = {}) {
    if (!IS_POSTGRES || !globalPool) {
      postgresHydratedOk = false;
      return { synced: false, engine: this.engine, count: 0 };
    }

    const client = await globalPool.connect();
    try {
      await client.query('SELECT 1');
    } finally {
      client.release();
    }

    await loadSchemaMetadata(globalPool, Boolean(options.force));

    const collections = Object.entries(this).filter(
      ([k, v]) => v && typeof v.syncFromPostgres === 'function'
    );

    let syncedCount = 0;
    for (const [name, col] of collections) {
      await col.syncFromPostgres(Boolean(options.force));
      syncedCount++;
    }

    postgresHydratedOk = true;
    return {
      synced: true,
      engine: this.engine,
      count: syncedCount,
    };
  },

  async query(sql, params = []) {
    if (globalPool) {
      return globalPool.query(sql, params);
    }
    return { rows: [], rowCount: 0 };
  },

  async transaction(fn) {
    if (globalPool) {
      try {
        const client = await globalPool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn(client);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      } catch (poolErr) {
        if (
          poolErr.code === 'XX000' ||
          poolErr.code === 'ECONNREFUSED' ||
          poolErr.code === '28P01' ||
          poolErr.message?.includes('ECIRCUITBREAKER') ||
          poolErr.message?.includes('authentication failed')
        ) {
          return fn(null);
        }
        throw poolErr;
      }
    }
    return fn(null);
  },

  getSupabase() {
    return supabaseClient;
  },

  getPool() {
    return globalPool;
  },

  flushAll() {
    Object.values(this).forEach((val) => {
      if (val && typeof val.save === 'function') {
        val.save();
      }
    });
  },

  createBackup(backupDir = path.join(DATA_DIR, 'backups')) {
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFile = path.join(backupDir, `tf_backup_${timestamp}.json`);
    const dump = {
      timestamp: new Date().toISOString(),
      version: '6.1.0',
      users: this.users.findAll(),
      profiles: this.profiles.findAll(),
      preferences: this.preferences.findAll(),
      jobs: this.jobs.findAll(),
      sources: this.sources.findAll(),
      applications: this.applications.findAll(),
      leads: this.leads.findAll(),
      activities: this.activities.findAll(),
      notifications: this.notifications.findAll(),
      tasks: this.tasks.findAll(),
      sourceHealth: this.sourceHealth.findAll(),
      subscriptions: this.subscriptions.findAll(),
      dailyUsage: this.dailyUsage.findAll(),
      quotas: this.quotas.findAll(),
      rewards: this.rewards.findAll(),
      referrals: this.referrals.findAll(),
      transactions: this.transactions.findAll(),
      sessions: this.sessions.findAll(),
      otpVerifications: this.otpVerifications.findAll(),
      deviceBindings: this.deviceBindings.findAll(),
      paymentOrders: this.paymentOrders.findAll(),
      paymentTransactions: this.paymentTransactions.findAll(),
      paymentWebhooks: this.paymentWebhooks.findAll(),
    };
    fs.writeFileSync(backupFile, JSON.stringify(dump, null, 2), 'utf-8');
    return backupFile;
  },
};
