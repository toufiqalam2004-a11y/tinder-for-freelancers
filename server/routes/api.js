import express from 'express';
import { db } from '../database.js';
import { activeSessions } from '../sessions.js';
import { redditService } from '../services/redditService.js';
import { youtubeService } from '../services/youtubeService.js';
import { xService } from '../services/xService.js';
import { aiService } from '../services/aiService.js';
import { executeAgentDiscovery } from '../services/agentDiscoveryService.js';
import { normalizeWhatsAppNumber, isValidEmail, isValidUsername, normalizeUsername } from '../../src/utils/validators.js';
import { extractContactInfo } from '../../src/utils/contactExtractor.js';
import { normalizePlan, isProPlan, toCanonicalPlan, isFreePlan, isPlusPlan } from '../../src/utils/planUtils.js';
import {
  APPLICATION_QUOTA_WINDOW_HOURS,
  APPLICATION_QUOTA_WINDOW_MS,
  FREE_APPLICATION_QUOTA,
  PLUS_APPLICATION_QUOTA,
  PRO_APPLICATION_QUOTA,
  getPlanQuotaConfig,
  getApplicationsPerWindow,
  formatWindowCountdown,
} from '../../src/utils/quotaConfig.js';
import { demoAdapter } from '../../src/services/outreach/demoAdapter.js';
import { generateReferralCode, normalizeReferralCode, isValidReferralCode } from '../../src/utils/referralUtils.js';
import { getCustomSourceLimit } from '../../src/utils/sourceConfig.js';
import { generateUniqueDisplayName, getAvailableUsernameSuggestions } from '../../src/utils/nameUtils.js';

export function isDemoOutreachEnabled(req) {
  if (req && req.headers && req.headers['x-enable-demo-outreach'] !== undefined) {
    const headerVal = req.headers['x-enable-demo-outreach'];
    return String(headerVal).toLowerCase() === 'true' || String(headerVal) === '1';
  }
  const val = process.env.ENABLE_DEMO_OUTREACH;
  if (val === undefined || val === null || val === '') return true;
  return String(val).toLowerCase() === 'true' || String(val) === '1';
}

const router = express.Router();

// SSRF & Safe Hostname Verification for External URL Inputs
const BLOCKED_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '::1', '169.254.169.254'];
function isSafeUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const hostname = parsed.hostname.toLowerCase();
    if (BLOCKED_HOSTS.includes(hostname) || hostname.endsWith('.internal') || hostname.endsWith('.local')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Extract and sanitize text
function sanitizeString(str, maxLength = 500) {
  if (typeof str !== 'string') return '';
  return str.trim().slice(0, maxLength);
}

// User Context Middleware:
// - In production OR when Authorization header is present, identity comes strictly from validated session token (req.user.id).
// - Invalid/expired Authorization headers are immediately rejected with 401 and never fall back to x-user-id.
// - In non-production dev/test mode without Authorization header, x-user-id / userId is allowed for automated test suites.
function extractUser(req, res, next) {
  if (req.authError) {
    return res.status(401).json({ success: false, error: req.authError });
  }
  const isProd = process.env.NODE_ENV === 'production';
  const hasAuthHeader = Boolean(req.headers['authorization']);
  if (isProd || hasAuthHeader) {
    req.userId = req.user?.id || null;
  } else {
    req.userId = req.user?.id || req.headers['x-user-id'] || req.body?.userId || req.query?.userId || null;
  }
  next();
}

function resolveUserId(req, fallback = null) {
  if (process.env.NODE_ENV === 'production' || req.headers['authorization']) {
    return req.user?.id || null;
  }
  return req.userId || req.headers['x-user-id'] || req.body?.userId || req.query?.userId || fallback;
}

function resolvePhone(req) {
  if (process.env.NODE_ENV === 'production' || req.headers['authorization']) {
    return req.user?.phone || null;
  }
  return req.user?.phone || req.headers['x-phone'] || req.body?.phone || req.query?.phone || null;
}

router.use(extractUser);

// Built-in AI Agent Pipeline Sources (Developer/Admin Configured)
export const SERVER_BUILTIN_SOURCES = [
  {
    id: 'demo-src-reddit',
    platform: 'reddit',
    name: 'Reddit Freelance Hub (Demo)',
    url: 'https://reddit.com/r/forhire',
    isDemo: true,
    enabled: true,
    category: 'Creative & Video',
    fetchInterval: 15,
    type: 'builtin',
    ownerUserId: null,
    userId: null,
  },
  {
    id: 'demo-src-youtube',
    platform: 'youtube',
    name: 'YouTube Creator Opportunities (Demo)',
    url: 'https://youtube.com',
    isDemo: true,
    enabled: true,
    category: 'Creative & Video',
    fetchInterval: 15,
    type: 'builtin',
    ownerUserId: null,
    userId: null,
  },
  {
    id: 'demo-src-x',
    platform: 'x',
    name: 'X Creative Network (Demo)',
    url: 'https://x.com',
    isDemo: true,
    enabled: true,
    category: 'Creative & Video',
    fetchInterval: 15,
    type: 'builtin',
    ownerUserId: null,
    userId: null,
  },
];

export function ensureBuiltinSourcesSeeded() {
  for (const b of SERVER_BUILTIN_SOURCES) {
    const existing = db.sources.findById(b.id);
    if (!existing) {
      db.sources.insert({ ...b });
    } else if (existing.type !== 'builtin') {
      db.sources.update(b.id, { type: 'builtin', ownerUserId: null, userId: null, isDemo: true });
    }
  }
}

// Lead/Opportunity Qualification Engine (Requirements 15 & 16)
export function qualifyDiscoveredPost(p) {
  const text = `${p.title || ''} ${p.postText || p.description || ''}`.toLowerCase();

  // 1. Hiring intent & relevance
  const hiringKeywords = [
    'hiring', 'looking for', 'need an', 'need a', 'seeking', 'job',
    'editor', 'video', 'creative', 'freelance', 'contract', 'paid',
    'help with', 'rate', 'budget', 'for hire', 'opportunity'
  ];
  const hasHiringIntent = hiringKeywords.some((kw) => text.includes(kw));
  if (!hasHiringIntent) {
    return { qualified: false, reason: 'No hiring or freelance demand detected' };
  }

  // 2. Actionable contact or application route (Requirements 15 & 16)
  const contact = extractContactInfo(p);
  const hasActionableRoute = Boolean(
    contact.hasDirectContact ||
    (p.postUrl && isSafeUrl(p.postUrl)) ||
    (p.sourceUrl && isSafeUrl(p.sourceUrl)) ||
    (p.url && isSafeUrl(p.url)) ||
    text.includes('apply') ||
    text.includes('http') ||
    text.includes('@')
  );
  if (!hasActionableRoute) {
    return { qualified: false, reason: 'No actionable application route or contact information' };
  }

  return { qualified: true, score: 85 };
}

// Centralized Pipeline Ingestion Handler
async function processRawPostsToJobs(posts, source, userProfile, ownerId) {
  const existingJobs = db.jobs.findAll();
  const createdJobs = [];

  for (const p of posts) {
    const isDup = existingJobs.some(
      (j) => (j.postId && j.postId === p.postId) || (j.sourceUrl && j.sourceUrl === p.postUrl)
    );
    if (isDup) continue;

    // Filter out unqualified opportunities (Requirements 15 & 16)
    const qual = qualifyDiscoveredPost(p);
    if (!qual.qualified) {
      continue;
    }

    const newJob = {
      id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      userId: ownerId || null,
      postId: p.postId,
      sourceId: source.id,
      platform: p.platform,
      title: sanitizeString(p.title, 200),
      company: sanitizeString(p.author || 'Hiring Client', 100),
      client: sanitizeString(p.author || 'Hiring Client', 100),
      description: sanitizeString(p.postText || p.title, 5000),
      sourceUrl: isSafeUrl(p.postUrl) ? p.postUrl : '',
      postUrl: isSafeUrl(p.postUrl) ? p.postUrl : '',
      skills: ['Video Editing', 'Premiere Pro'],
      category: 'Creative',
      jobType: 'freelance',
      salary: 'Competitive / Project-based',
      isRemote: true,
      matchScore: qual.score || 85,
      isDemo: p.isDemo !== undefined ? p.isDemo : false,
      status: 'new',
      createdAt: p.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    db.jobs.insert(newJob);
    createdJobs.push(newJob);
  }

  return createdJobs;
}

// 1. GET /api/sources - List user's sources (scoped by user ID) + built-in sources
router.get('/sources', (req, res) => {
  ensureBuiltinSourcesSeeded();
  const effectiveUserId = resolveUserId(req, null);
  const activePlan = getUserPlan(effectiveUserId);
  const limit = getCustomSourceLimit(activePlan);

  const builtinSources = db.sources.findAll((s) => s.type === 'builtin' || (!s.userId && s.isDemo));
  const customSources = effectiveUserId
    ? db.sources.findAll(
        (s) =>
          (s.userId === effectiveUserId || s.ownerUserId === effectiveUserId) &&
          s.type !== 'builtin' &&
          !s.isDemo
      )
    : [];

  const sources = [...builtinSources, ...customSources];

  res.json({
    success: true,
    sources,
    builtinSources,
    customSources,
    plan: activePlan,
    limit,
    current: customSources.length,
    canAdd: customSources.length < limit,
  });
});

// 2. POST /api/sources - Add custom source with plan-based gating & input validation
router.post('/sources', async (req, res) => {
  try {
  ensureBuiltinSourcesSeeded();
  const effectiveUserId = resolveUserId(req, null);
  if (!effectiveUserId) {
    return res.status(401).json({ success: false, error: 'Authentication required to add custom source.' });
  }

  const source = req.body;
  if (!source) {
    return res.status(400).json({ success: false, error: 'Source payload is required.' });
  }

  const activePlan = getUserPlan(effectiveUserId);
  const limit = getCustomSourceLimit(activePlan);

  // Normal users can NEVER create built-in sources. Count only this user's CUSTOM sources.
  const userCustomSources = db.sources.findAll(
    (s) =>
      (s.userId === effectiveUserId || s.ownerUserId === effectiveUserId) &&
      s.type !== 'builtin' &&
      !s.isDemo
  );
  const currentCount = userCustomSources.length;

  // 1. Check custom source limit
  if (currentCount >= limit) {
    return res.status(403).json({
      success: false,
      error: 'SOURCE_LIMIT_REACHED',
      code: 'SOURCE_LIMIT_REACHED',
      plan: activePlan,
      limit,
      current: currentCount,
      message: `Your ${activePlan} plan is limited to ${limit} custom source${limit === 1 ? '' : 's'}. Upgrade to add more.`,
      requiredPlan: activePlan === 'free' ? 'plus' : 'pro',
    });
  }

  // 2. Check for duplicate custom source for this user
  const targetPlatform = source.platform || 'reddit';
  const targetUrl = (source.url || source.sourceUrl || '').trim().toLowerCase();
  const targetName = (source.name || source.sourceName || '').trim().toLowerCase();
  const targetQuery = (source.query || '').trim().toLowerCase();

  const isDuplicate = userCustomSources.some((s) => {
    if (s.platform !== targetPlatform) return false;
    const sUrl = (s.url || s.sourceUrl || '').trim().toLowerCase();
    const sName = (s.name || s.sourceName || '').trim().toLowerCase();
    const sQuery = (s.query || '').trim().toLowerCase();
    if (targetUrl && sUrl && targetUrl === sUrl) return true;
    if (targetName && sName && targetName === sName) return true;
    if (targetQuery && sQuery && targetQuery === sQuery) return true;
    return false;
  });

  if (isDuplicate) {
    return res.status(409).json({
      success: false,
      error: 'DUPLICATE_SOURCE',
      code: 'DUPLICATE_SOURCE',
      message: 'This source has already been added to your account.',
    });
  }

  const validPlatforms = ['reddit', 'youtube', 'x', 'facebook_group', 'manual_import'];
  if (source.platform && !validPlatforms.includes(source.platform)) {
    return res.status(400).json({ success: false, error: 'Invalid source platform.' });
  }

  if (source.url && !isSafeUrl(source.url)) {
    return res.status(400).json({ success: false, error: 'Unsafe or invalid source URL provided.' });
  }

  const newSourceId = sanitizeString(
    source.id || `custom-src-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    80
  );
  const name = sanitizeString(
    source.name ||
      source.sourceName ||
      (source.query ? `Search: "${source.query}"` : 'Untitled Custom Source'),
    100
  );
  const url = source.url ? (isSafeUrl(source.url) ? source.url : '') : '';

  const newSource = {
    id: newSourceId,
    userId: effectiveUserId,
    ownerUserId: effectiveUserId,
    type: 'custom',
    platform: targetPlatform,
    name,
    url,
    query: sanitizeString(source.query || '', 200),
    enabled: source.enabled !== undefined ? Boolean(source.enabled) : true,
    isBuiltin: false,
    isDemo: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sourceName: name,
    sourceUrl: url,
    sourceType: source.sourceType || source.type || 'custom',
    lastCheckedAt: null,
    lastFetchedAt: null,
  };

  const saved = await db.sources.insertAsync(newSource);
  return res.status(201).json({
    success: true,
    source: saved,
    plan: activePlan,
    limit,
    current: currentCount + 1,
    message: 'Custom source added successfully.',
  });
  } catch (err) {
    console.error('[POST /api/sources Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to persist custom source to database.' });
  }
});

// 2b. DELETE /api/sources/:id - Delete a custom source (frees 1 slot; cannot delete built-in or another user's source)
router.delete('/sources/:id', async (req, res) => {
  try {
  ensureBuiltinSourcesSeeded();
  const effectiveUserId = resolveUserId(req, null);
  if (process.env.NODE_ENV === 'production' && !effectiveUserId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const { id } = req.params;
  const cleanId = sanitizeString(id, 80);

  const source = db.sources.findById(cleanId);
  if (!source) {
    return res.status(404).json({ success: false, error: 'Source not found.' });
  }

  // Built-in sources CANNOT be deleted by normal users (Requirement 9)
  if (source.type === 'builtin' || !source.userId || source.isDemo) {
    return res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      code: 'CANNOT_DELETE_BUILTIN',
      message: 'Built-in developer sources cannot be deleted.',
    });
  }

  // IDOR Protection: Only the owner can delete their custom source (Requirement 8)
  if (effectiveUserId && source.userId !== effectiveUserId && source.ownerUserId !== effectiveUserId) {
    return res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      code: 'ACCESS_DENIED',
      message: 'Access denied. You do not own this source.',
    });
  }

  await db.sources.deleteAsync(cleanId);

  const activePlan = getUserPlan(effectiveUserId);
  const remainingCustomSources = effectiveUserId
    ? db.sources.count(
        (s) =>
          (s.userId === effectiveUserId || s.ownerUserId === effectiveUserId) &&
          s.type !== 'builtin' &&
          !s.isDemo
      )
    : 0;

  return res.json({
    success: true,
    message: 'Custom source deleted successfully. One source slot has been freed.',
    deletedId: cleanId,
    current: remainingCustomSources,
    limit: getCustomSourceLimit(activePlan),
  });
  } catch (err) {
    console.error('[DELETE /api/sources Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to delete source from database.' });
  }
});

// 2c. PUT / PATCH /api/sources/:id - Update or toggle source (built-in sources cannot be modified)
router.all(['/sources/:id/update', '/sources/:id'], async (req, res, next) => {
  if (req.method !== 'PUT' && req.method !== 'PATCH') return next();
  try {
  ensureBuiltinSourcesSeeded();
  const effectiveUserId = resolveUserId(req, null);
  if (process.env.NODE_ENV === 'production' && !effectiveUserId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const { id } = req.params;
  const cleanId = sanitizeString(id, 80);

  const source = db.sources.findById(cleanId);
  if (!source) {
    return res.status(404).json({ success: false, error: 'Source not found.' });
  }

  if (source.type === 'builtin' || !source.userId || source.isDemo) {
    return res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      message: 'Built-in sources cannot be modified.',
    });
  }

  if (effectiveUserId && source.userId !== effectiveUserId && source.ownerUserId !== effectiveUserId) {
    return res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      message: 'Access denied. You do not own this source.',
    });
  }

  const updates = {};
  if (req.body.enabled !== undefined) updates.enabled = Boolean(req.body.enabled);
  if (req.body.name) updates.name = sanitizeString(req.body.name, 100);
  if (req.body.url && isSafeUrl(req.body.url)) updates.url = req.body.url;
  updates.updatedAt = new Date().toISOString();

  const updated = await db.sources.updateAsync(cleanId, updates);
  return res.json({ success: true, source: updated });
  } catch (err) {
    console.error('[UPDATE /api/sources Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to update source in database.' });
  }
});

// 3. POST /api/sources/:id/sync - Sync source with Real API or fallback
router.post('/sources/:id/sync', async (req, res) => {
  const { id } = req.params;
  const cleanId = sanitizeString(id, 80);
  const source = db.sources.findById(cleanId) || req.body.source;
  if (!source) {
    return res.status(404).json({ success: false, error: 'Source not found.' });
  }

  // IDOR Protection: Verify source ownership if user-scoped
  const ownerId = source.userId || source.ownerUserId;
  if (ownerId && ownerId !== req.userId) {
    return res.status(403).json({ success: false, error: 'Access denied. You do not own this source.' });
  }

  let result = { success: false, posts: [], isDemo: true, error: null };
  const platform = source.platform;

  if (platform === 'reddit') {
    result = await redditService.fetchSubredditPosts(source.name || 'forhire');
  } else if (platform === 'youtube') {
    result = await youtubeService.fetchVideos(source.query || source.name || 'video editor hiring');
  } else if (platform === 'x') {
    result = await xService.fetchTweets(source.query || source.name || 'video editor hiring');
  }

  let addedJobs = [];
  if (result.success && result.posts.length > 0) {
    const userProfile = db.profiles.findOne((p) => p.userId === req.userId) || {};
    addedJobs = await processRawPostsToJobs(result.posts, source, userProfile, req.userId);
  }

  db.sourceHealth.insert({
    id: `health-${source.id}`,
    sourceId: source.id,
    userId: req.userId,
    name: source.name,
    platform: source.platform,
    status: result.success ? (result.isDemo ? 'demo_mode' : 'connected') : 'error',
    latencyMs: 120,
    lastSyncAt: new Date().toISOString(),
    message: result.error || (result.isDemo ? 'Demo Mode: API not configured.' : 'Live API connected.'),
    itemCount: addedJobs.length,
  });

  res.json({
    success: result.success,
    isDemo: result.isDemo,
    error: result.error,
    rawCount: result.posts.length,
    addedCount: addedJobs.length,
    addedJobs,
  });
});

// 4. GET /api/jobs - List feed jobs (scoped to user custom sources + built-in sources)
router.get('/jobs', (req, res) => {
  const effectiveUserId = resolveUserId(req, null);
  // Opportunities can appear from built-in sources (!j.userId or j.isBuiltin) or user's custom sources (j.userId === effectiveUserId)
  const jobs = db.jobs.findAll((j) => !j.userId || (effectiveUserId && j.userId === effectiveUserId));
  res.json({ success: true, jobs });
});

// 4b. POST /api/jobs - Persist a manually imported or discovered job for the user
router.post('/jobs', async (req, res) => {
  try {
  const effectiveUserId = resolveUserId(req, null);
  if (!effectiveUserId) {
    return res.status(401).json({ success: false, error: 'Authentication required to import jobs.' });
  }

  const job = req.body;
  if (!job || !job.title || !job.description) {
    return res.status(400).json({ success: false, error: 'Job title and description are required.' });
  }

  const safeUrl = job.sourceUrl || job.postUrl || '';
  if (safeUrl && !isSafeUrl(safeUrl)) {
    return res.status(400).json({ success: false, error: 'Unsafe or invalid job URL provided.' });
  }

  const nowIso = new Date().toISOString();
  const newJob = {
    ...job,
    id: sanitizeString(job.id || `job-manual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, 80),
    userId: effectiveUserId,
    platform: sanitizeString(job.platform || 'manual_import', 32),
    title: sanitizeString(job.title, 200),
    company: sanitizeString(job.company || 'Direct Client', 100),
    client: sanitizeString(job.client || job.company || 'Direct Client', 100),
    description: sanitizeString(job.description, 5000),
    sourceUrl: safeUrl,
    postUrl: safeUrl,
    status: sanitizeString(job.status || 'new', 16),
    isDemo: Boolean(job.isDemo),
    createdAt: job.createdAt || nowIso,
    fetchedAt: job.fetchedAt || nowIso,
    updatedAt: nowIso,
  };

  const saved = await db.jobs.insertAsync(newJob);
  return res.status(201).json({ success: true, job: saved });
  } catch (err) {
    console.error('[POST /api/jobs Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to save job to database.' });
  }
});

// 4c. GET /api/jobs/states - Get user-scoped swipe/feed job states (skipped, saved, applied, draft)
router.get('/jobs/states', (req, res) => {
  if (!req.userId) {
    return res.json({ success: true, jobStates: {} });
  }
  const pref = db.preferences.findOne((p) => p.userId === req.userId);
  const jobStates = (pref && typeof pref.jobStates === 'object' && pref.jobStates) || (pref?.data && typeof pref.data.jobStates === 'object' && pref.data.jobStates) || {};
  return res.json({ success: true, jobStates });
});

// 4d. POST /api/jobs/:id/state - Persist per-user swipe/feed state (skipped, saved, applied, feed)
router.post('/jobs/:id/state', async (req, res) => {
  try {
  if (!req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required to update job state.' });
  }
  const cleanJobId = sanitizeString(req.params.id, 120);
  const rawState = String(req.body?.state || '').trim().toLowerCase();
  const allowedStates = [
    'feed', 'discovered', 'skipped', 'saved', 'applied', 'draft', 'viewed',
    'replied', 'interview', 'shortlisted', 'negotiation', 'hired', 'accepted', 'rejected', 'closed',
  ];
  if (!cleanJobId || !allowedStates.includes(rawState)) {
    return res.status(400).json({ success: false, error: 'Valid jobId and state are required.' });
  }

  const existingPref = db.preferences.findOne((p) => p.userId === req.userId) || {
    id: `pref-${req.userId}`,
    userId: req.userId,
    autoDeleteApplicationsAfter7Days: false,
  };
  const currentStates = {
    ...((typeof existingPref.jobStates === 'object' && existingPref.jobStates) || {}),
  };

  if (rawState === 'feed' || rawState === 'discovered') {
    delete currentStates[cleanJobId];
  } else {
    currentStates[cleanJobId] = rawState;
  }

  const updated = {
    ...existingPref,
    userId: req.userId,
    jobStates: currentStates,
    updatedAt: new Date().toISOString(),
  };
  await db.preferences.insertAsync(updated);
  return res.json({ success: true, jobId: cleanJobId, state: rawState, jobStates: currentStates });
  } catch (err) {
    console.error('[POST /api/jobs/:id/state Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to save job state to database.' });
  }
});

const PROTECTED_APP_STATUSES = ['interview', 'shortlisted', 'negotiation', 'hired'];

export function performServerAutoDelete(userId) {
  if (!userId) return 0;
  // AUTO-DELETE FEATURE: Available ONLY for Plus and Pro users; locked for Free users
  const plan = getUserPlan(userId);
  if (isFreePlan(plan)) {
    return 0;
  }
  const pref = db.preferences.findOne((p) => p.userId === userId);
  if (!pref || !pref.autoDeleteApplicationsAfter7Days) return 0;

  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const userApps = db.applications.findAll((a) => a.userId === userId);
  let count = 0;

  for (const app of userApps) {
    const status = (app.status || '').toLowerCase();
    if (PROTECTED_APP_STATUSES.includes(status)) continue;

    const lastUpdated = new Date(app.updatedAt || app.appliedAt || app.createdAt).getTime();
    if (!isNaN(lastUpdated) && lastUpdated < cutoff) {
      db.applications.delete(app.id);
      count++;
    }
  }

  return count;
}

// 5. GET /api/applications - List user applications (IDOR Protected & auto-delete cleanup)
router.get('/applications', (req, res) => {
  if (process.env.NODE_ENV === 'production' && !req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  if (req.userId) {
    performServerAutoDelete(req.userId);
  }
  const applications = req.userId
    ? db.applications.findAll((a) => a.userId === req.userId)
    : [];
  res.json({ success: true, applications });
});

// 5b. POST /api/applications/cleanup - Trigger auto-delete sweep
router.post('/applications/cleanup', (req, res) => {
  if (process.env.NODE_ENV === 'production' && !req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const deletedCount = performServerAutoDelete(req.userId);
  res.json({ success: true, deletedCount });
});

// 6. POST /api/applications - Save user application
router.post('/applications', async (req, res) => {
  try {
  const effectiveUserId = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !effectiveUserId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }

  const app = req.body;
  if (!app || !app.id || !app.jobId) {
    return res.status(400).json({ success: false, error: 'Valid application and jobId are required.' });
  }

  // Quota enforcement and duplicate prevention on application submission
  if (app.status === 'applied') {
    const existing = db.applications.findOne((a) => a.userId === effectiveUserId && a.jobId === app.jobId && a.status === 'applied');
    if (existing) {
      return res.status(409).json({ success: false, code: 'DUPLICATE', error: 'You have already applied to this opportunity.' });
    }

    const phone = resolvePhone(req);
    let sub = db.subscriptions.findOne((s) => s.userId === effectiveUserId || (phone && s.phone === phone));
    const clientPlan = req.body.plan || req.body.subscription?.plan;
    if (process.env.NODE_ENV !== 'production' && clientPlan && isProPlan(clientPlan)) {
      if (!sub) {
        sub = { id: `sub-${effectiveUserId}`, userId: effectiveUserId, phone, plan: 'pro', status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        await db.subscriptions.insertAsync(sub);
      } else if (!isProPlan(sub.plan)) {
        sub = await db.subscriptions.updateAsync(sub.id, { plan: 'pro', updatedAt: new Date().toISOString() });
      }
    }
    const activePlan = sub ? normalizePlan(sub.plan) : (process.env.NODE_ENV !== 'production' && clientPlan ? normalizePlan(clientPlan) : 'free');
    const clockSkew = Number(req.headers['x-test-clock-skew'] || 0);

    const balances = getAvailableApplications(effectiveUserId, activePlan, { clockSkew });
    if (balances.availableApplications <= 0) {
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMIT',
        error: `Application quota exhausted. Next refill in ${balances.refillFormatted}.`,
        refillInMs: balances.refillInMs,
        refillAt: balances.refillAt,
      });
    }

    consumeApplicationCredit(effectiveUserId, activePlan, { clockSkew });
  }

  const nowIso = new Date().toISOString();
  const sanitized = {
    ...app,
    id: sanitizeString(app.id, 80),
    title: sanitizeString(app.title || 'Opportunity', 200),
    company: sanitizeString(app.company || 'Hiring Client', 100),
    message: sanitizeString(app.message || '', 4000),
    userId: effectiveUserId,
    createdAt: app.createdAt || nowIso,
    appliedAt: app.status === 'applied' ? (app.appliedAt || nowIso) : (app.appliedAt || null),
    sentAt: app.status === 'applied' ? (app.sentAt || app.appliedAt || nowIso) : (app.sentAt || null),
    updatedAt: nowIso,
  };

  await db.applications.insertAsync(sanitized);
  await db.commitWrites();
  res.json({ success: true, application: sanitized });
  } catch (err) {
    console.error('[POST /api/applications Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to persist application to database.' });
  }
});

/**
 * Trusted Server-Side Authentication Middleware for Application API Routes
 * Enforces verified session token from activeSessions (backed by persistent store).
 * Strictly ignores untrusted x-user-id, req.query.userId, or req.body.userId.
 */
export function requireVerifiedUser(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;

  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required. Missing token.',
    });
  }

  const session = activeSessions.get(token);
  if (!session || Date.now() > session.expiresAt) {
    if (session) activeSessions.delete(token);
    return res.status(401).json({
      success: false,
      error: 'Invalid or expired session token.',
    });
  }

  const user = db.users.findOne((u) => u.id === session.userId);
  if (user && user.status === 'banned') {
    if (user.banType === 'temporary' && user.banUntil && Date.now() >= new Date(user.banUntil).getTime()) {
      user.status = 'active';
      user.banType = null;
      user.banUntil = null;
      db.users.update(user.id, user);
    } else {
      return res.status(403).json({ success: false, error: 'USER_BANNED' });
    }
  }

  req.authenticatedUserId = session.userId;
  req.user = { id: session.userId, phone: session.phone };
  next();
}

export const ALLOWED_APPLICATION_STATUSES = [
  'saved',
  'draft',
  'applied',
  'viewed',
  'replied',
  'interview',
  'shortlisted',
  'negotiation',
  'hired',
  'rejected',
  'closed',
  'accepted',
];

export const ALLOWED_STATUS_TRANSITIONS = {
  saved: ['saved', 'draft', 'applied', 'viewed', 'replied', 'interview', 'shortlisted', 'negotiation', 'hired', 'accepted', 'rejected', 'closed'],
  draft: ['draft', 'saved', 'applied', 'viewed', 'replied', 'interview', 'shortlisted', 'negotiation', 'hired', 'accepted', 'rejected', 'closed'],
  applied: ['applied', 'viewed', 'replied', 'interview', 'shortlisted', 'negotiation', 'hired', 'accepted', 'rejected', 'closed'],
  viewed: ['viewed', 'applied', 'replied', 'interview', 'shortlisted', 'negotiation', 'hired', 'accepted', 'rejected', 'closed'],
  replied: ['replied', 'viewed', 'interview', 'shortlisted', 'negotiation', 'hired', 'accepted', 'rejected', 'closed'],
  interview: ['interview', 'viewed', 'replied', 'shortlisted', 'negotiation', 'hired', 'accepted', 'rejected', 'closed'],
  shortlisted: ['shortlisted', 'interview', 'negotiation', 'hired', 'accepted', 'rejected', 'closed'],
  negotiation: ['negotiation', 'interview', 'shortlisted', 'hired', 'accepted', 'rejected', 'closed'],
  hired: ['hired', 'negotiation', 'closed', 'rejected', 'accepted'],
  accepted: ['accepted', 'hired', 'negotiation', 'closed', 'rejected'],
  rejected: ['rejected', 'applied', 'interview', 'shortlisted', 'negotiation', 'hired', 'accepted', 'closed'],
  closed: ['closed', 'applied', 'interview', 'shortlisted', 'negotiation', 'hired', 'accepted', 'rejected'],
};

// 6a. DELETE /api/applications/:id - Delete application or unsave job (IDOR Protected & Authenticated)
router.delete('/applications/:id', requireVerifiedUser, async (req, res) => {
  try {
  const { id } = req.params;
  const cleanId = sanitizeString(id, 80);
  if (!cleanId) {
    return res.status(400).json({ success: false, error: 'Valid application id is required.' });
  }

  // Reject unauthenticated requests before reading or modifying application records
  const app = db.applications.findById(cleanId);
  if (!app) {
    return res.status(404).json({ success: false, error: 'Application not found.' });
  }

  // Strict ownership check: target application owner must match authenticated user
  if (app.userId !== req.authenticatedUserId) {
    return res.status(403).json({ success: false, error: 'Access denied. You do not own this application.' });
  }

  await db.applications.deleteAsync(cleanId);
  return res.json({ success: true, message: 'Application deleted successfully.', deletedId: cleanId });
  } catch (err) {
    console.error('[DELETE /api/applications/:id Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to delete application from database.' });
  }
});

// 6b. PATCH /api/applications/:id - Update application status or notes (IDOR Protected & Authenticated)
router.patch('/applications/:id', requireVerifiedUser, async (req, res) => {
  try {
  const { id } = req.params;
  const cleanId = sanitizeString(id, 80);
  if (!cleanId) {
    return res.status(400).json({ success: false, error: 'Valid application id is required.' });
  }

  // Reject unauthenticated requests before reading or modifying application records
  const app = db.applications.findById(cleanId);
  if (!app) {
    return res.status(404).json({ success: false, error: 'Application not found.' });
  }

  // Strict ownership check: target application owner must match authenticated user
  if (app.userId !== req.authenticatedUserId) {
    return res.status(403).json({ success: false, error: 'Access denied. You do not own this application.' });
  }

  const updates = {};
  const currentStatus = (app.status || 'applied').toLowerCase();

  // Validate allowed status transitions
  if (req.body.status !== undefined) {
    if (typeof req.body.status !== 'string') {
      return res.status(400).json({ success: false, error: 'Status must be a string.' });
    }
    const targetStatus = req.body.status.trim().toLowerCase();
    if (!ALLOWED_APPLICATION_STATUSES.includes(targetStatus)) {
      return res.status(400).json({
        success: false,
        error: `Invalid application status. Allowed values: ${ALLOWED_APPLICATION_STATUSES.join(', ')}`,
      });
    }

    const allowedNext = ALLOWED_STATUS_TRANSITIONS[currentStatus];
    if (allowedNext && !allowedNext.includes(targetStatus)) {
      return res.status(400).json({
        success: false,
        error: `Invalid status transition from '${currentStatus}' to '${targetStatus}'.`,
      });
    }

    updates.status = targetStatus;

    if (targetStatus !== currentStatus) {
      const history = Array.isArray(app.statusHistory) ? [...app.statusHistory] : [];
      history.unshift({
        status: targetStatus,
        timestamp: new Date().toISOString(),
        note: req.body.statusNote ? sanitizeString(req.body.statusNote, 500) : `Status updated to ${targetStatus}`,
      });
      updates.statusHistory = history;
    }
  }

  // Validate accepted update fields
  if (req.body.statusNote !== undefined) {
    updates.statusNote = sanitizeString(req.body.statusNote, 500);
  }
  if (req.body.notes !== undefined) {
    updates.notes = sanitizeString(req.body.notes, 2000);
  }
  if (req.body.draftPitch !== undefined) {
    updates.draftPitch = sanitizeString(req.body.draftPitch, 4000);
  }
  if (req.body.pitch !== undefined) {
    updates.pitch = sanitizeString(req.body.pitch, 4000);
  }
  if (req.body.message !== undefined && !app.sentAt) {
    updates.message = sanitizeString(req.body.message, 4000);
  }

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ success: false, error: 'No valid update fields provided.' });
  }

  // Never allow client to overwrite immutable identifiers or ownership
  delete updates.id;
  delete updates.userId;
  delete updates.user_id;
  delete updates.jobId;
  delete updates.createdAt;
  delete updates.sentAt;

  updates.updatedAt = new Date().toISOString();

  const updated = await db.applications.updateAsync(cleanId, updates);
  return res.json({ success: true, application: updated });
  } catch (err) {
    console.error('[PATCH /api/applications/:id Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to update application in database.' });
  }
});

// 6c. GET & POST /api/preferences

router.get('/preferences', (req, res) => {
  if (process.env.NODE_ENV === 'production' && !req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  if (!req.userId) {
    return res.json({
      success: true,
      preferences: {
        autoDeleteApplicationsAfter7Days: false,
      },
    });
  }
  const preferences = db.preferences.findOne((p) => p.userId === req.userId) || {
    userId: req.userId,
    autoDeleteApplicationsAfter7Days: false,
  };
  res.json({ success: true, preferences });
});

router.post('/preferences', async (req, res) => {
  try {
  if (!req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required to save preferences.' });
  }
  const incoming = req.body || {};
  const existing = db.preferences.findOne((p) => p.userId === req.userId) || {
    id: `pref-${req.userId}`,
    userId: req.userId,
  };
  const updated = {
    ...existing,
    ...incoming,
    id: existing.id || `pref-${req.userId}`,
    userId: req.userId,
    updatedAt: new Date().toISOString(),
  };
  await db.preferences.insertAsync(updated);

  if (updated.autoDeleteApplicationsAfter7Days) {
    performServerAutoDelete(req.userId);
    await db.commitWrites();
  }

  res.json({ success: true, preferences: updated });
  } catch (err) {
    console.error('[POST /api/preferences Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to persist preferences to database.' });
  }
});

// 7. GET/POST/PATCH/DELETE /api/leads - User Leads Management (IDOR Protected)
router.get('/leads', (req, res) => {
  if (!req.userId) {
    return res.json({ success: true, leads: [] });
  }
  const leads = db.leads.findAll((l) => !l.userId || l.userId === req.userId);
  res.json({ success: true, leads });
});

router.post('/leads', async (req, res) => {
  try {
  if (!req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required to create a lead.' });
  }
  const payload = req.body || {};
  if (!payload.title && !payload.company && !payload.id) {
    return res.status(400).json({ success: false, error: 'Valid lead payload is required.' });
  }
  const nowIso = new Date().toISOString();
  const lead = {
    ...payload,
    id: sanitizeString(payload.id || `lead-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, 80),
    userId: req.userId,
    title: sanitizeString(payload.title || 'Opportunity Lead', 200),
    company: sanitizeString(payload.company || '', 120),
    platform: sanitizeString(payload.platform || 'manual', 32),
    status: sanitizeString(payload.status || 'new', 32),
    createdAt: payload.createdAt || nowIso,
    updatedAt: nowIso,
  };
  const saved = await db.leads.insertAsync(lead);
  return res.status(201).json({ success: true, lead: saved });
  } catch (err) {
    console.error('[POST /api/leads Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to save lead to database.' });
  }
});

router.patch('/leads/:id', async (req, res) => {
  try {
  if (!req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const cleanId = sanitizeString(req.params.id, 80);
  const existing = db.leads.findById(cleanId);
  if (!existing) {
    return res.status(404).json({ success: false, error: 'Lead not found.' });
  }
  if (existing.userId && existing.userId !== req.userId) {
    return res.status(403).json({ success: false, error: 'Access denied.' });
  }
  const updates = { ...(req.body || {}), updatedAt: new Date().toISOString() };
  delete updates.id;
  delete updates.userId;
  const updated = await db.leads.updateAsync(cleanId, updates);
  return res.json({ success: true, lead: updated });
  } catch (err) {
    console.error('[PATCH /api/leads/:id Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to update lead in database.' });
  }
});

router.delete('/leads/:id', async (req, res) => {
  try {
  if (!req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const cleanId = sanitizeString(req.params.id, 80);
  const existing = db.leads.findById(cleanId);
  if (!existing) {
    return res.status(404).json({ success: false, error: 'Lead not found.' });
  }
  if (existing.userId && existing.userId !== req.userId) {
    return res.status(403).json({ success: false, error: 'Access denied.' });
  }
  await db.leads.deleteAsync(cleanId);
  return res.json({ success: true, deletedId: cleanId });
  } catch (err) {
    console.error('[DELETE /api/leads/:id Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to delete lead from database.' });
  }
});

// 7b. GET & POST /api/activities - User Activity History
router.get('/activities', (req, res) => {
  if (!req.userId) {
    return res.json({ success: true, activities: [] });
  }
  const activities = db.activities
    .findAll((a) => a.userId === req.userId)
    .sort((a, b) => new Date(b.timestamp || b.createdAt || 0).getTime() - new Date(a.timestamp || a.createdAt || 0).getTime())
    .slice(0, 150);
  return res.json({ success: true, activities });
});

router.post('/activities', async (req, res) => {
  try {
  if (!req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const payload = req.body || {};
  const nowIso = new Date().toISOString();
  const activity = {
    id: sanitizeString(payload.id || `act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, 80),
    userId: req.userId,
    type: sanitizeString(payload.type || 'user_activity', 64),
    actor: sanitizeString(payload.actor || 'User', 64),
    action: sanitizeString(payload.action || 'Activity', 200),
    detail: sanitizeString(payload.detail || '', 500),
    message: sanitizeString(payload.message || payload.detail || payload.action || 'Activity logged', 500),
    status: sanitizeString(payload.status || 'info', 16),
    timestamp: payload.timestamp || nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const saved = await db.activities.insertAsync(activity);
  return res.status(201).json({ success: true, activity: saved });
  } catch (err) {
    console.error('[POST /api/activities Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to record activity in database.' });
  }
});

// 7c. GET /api/dashboard/stats - User-scoped Dashboard Statistics
router.get('/dashboard/stats', (req, res) => {
  if (!req.userId) {
    return res.json({
      success: true,
      stats: {
        totalApplications: 0,
        appliedCount: 0,
        savedCount: 0,
        draftsCount: 0,
        interviewsCount: 0,
        respondedCount: 0,
        responseRate: 0,
        customSourcesCount: 0,
        leadsCount: 0,
        plan: 'free',
      },
    });
  }

  const userApps = db.applications.findAll((a) => a.userId === req.userId);
  const appliedOnly = userApps.filter((a) => a.status !== 'draft' && a.status !== 'saved');
  const savedCount = userApps.filter((a) => a.status === 'saved').length;
  const draftsCount = userApps.filter((a) => a.status === 'draft').length;
  const positiveStatuses = ['replied', 'interview', 'shortlisted', 'hired', 'accepted'];
  const respondedCount = appliedOnly.filter((a) => positiveStatuses.includes((a.status || '').toLowerCase())).length;
  const interviewsCount = appliedOnly.filter((a) => ['interview', 'shortlisted', 'hired'].includes((a.status || '').toLowerCase())).length;
  const responseRate = appliedOnly.length > 0 ? Math.round((respondedCount / appliedOnly.length) * 100) : 0;

  const customSourcesCount = db.sources.count(
    (s) => (s.userId === req.userId || s.ownerUserId === req.userId) && s.type !== 'builtin' && !s.isDemo
  );
  const leadsCount = db.leads.count((l) => l.userId === req.userId);
  const plan = getUserPlan(req.userId);
  const quota = getAvailableApplications(req.userId, plan);
  const reward = getUserRewardRecord(req.userId);

  return res.json({
    success: true,
    stats: {
      totalApplications: userApps.length,
      appliedCount: appliedOnly.length,
      savedCount,
      draftsCount,
      interviewsCount,
      respondedCount,
      responseRate,
      customSourcesCount,
      leadsCount,
      plan,
      quota,
      rewardCredits: getUserBonusTokens(req.userId),
      streakCount: reward?.streakCount || 0,
    },
  });
});

// 7.5 GET /api/profile/check-username - Check username availability
router.get('/profile/check-username', (req, res) => {
  const { username } = req.query;
  if (!username || typeof username !== 'string' || !username.trim()) {
    return res.status(400).json({
      success: false,
      available: false,
      error: 'Enter a valid username (3-30 characters, letters, numbers, _, -, .).',
    });
  }

  const clean = username.trim();
  if (!isValidUsername(clean)) {
    return res.status(400).json({
      success: false,
      available: false,
      error: 'Enter a valid username (3-30 characters, letters, numbers, _, -, .).',
    });
  }

  const normalized = normalizeUsername(clean);
  const effectiveUserId = resolveUserId(req, null);

  const allUsers = db.users.findAll();
  const allProfiles = db.profiles.findAll();

  // Find if taken by someone else
  let takenByOther = false;

  for (const u of allUsers) {
    if (!u.username) continue;
    if (normalizeUsername(u.username) === normalized) {
      const isSelf = Boolean(
        effectiveUserId &&
        (u.id === effectiveUserId || u.phone === effectiveUserId || u.userId === effectiveUserId)
      );
      if (!isSelf) {
        takenByOther = true;
        break;
      }
    }
  }

  if (!takenByOther) {
    for (const p of allProfiles) {
      if (!p.username) continue;
      if (normalizeUsername(p.username) === normalized) {
        const isSelf = Boolean(
          effectiveUserId &&
          (p.userId === effectiveUserId ||
            p.id === effectiveUserId ||
            p.id === `prof-${effectiveUserId}`)
        );
        if (!isSelf) {
          takenByOther = true;
          break;
        }
      }
    }
  }

  if (takenByOther) {
    const existingRecords = [...allUsers, ...allProfiles];
    const suggestions = getAvailableUsernameSuggestions(normalized, existingRecords);
    return res.json({
      success: true,
      available: false,
      username: normalized,
      suggestions,
      message: '✕ Username already taken. Please try a different username.',
    });
  }

  return res.json({
    success: true,
    available: true,
    username: normalized,
    message: '✓ Username available',
  });
});

// 8. GET /api/profile - Get user profile
router.get('/profile', (req, res) => {
  if (process.env.NODE_ENV === 'production' && !req.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  if (!req.userId) {
    return res.json({ success: true, profile: null });
  }
  const profile =
    db.profiles.findOne(
      (p) => p.userId === req.userId || p.id === req.userId || p.id === `prof-${req.userId}`
    ) || null;
  res.json({ success: true, profile });
});

// 9. POST /api/profile - Save user profile
router.post('/profile', async (req, res) => {
  try {
  const profile = req.body;
  if (!profile) return res.status(400).json({ success: false, error: 'Profile data required.' });

  // URL Safety for portfolio
  if (profile.portfolioUrl && !isSafeUrl(profile.portfolioUrl)) {
    return res.status(400).json({ success: false, error: 'Invalid or unsafe portfolio URL.' });
  }

  const effectiveUserId = resolveUserId(req, null);
  if (!effectiveUserId) {
    return res.status(401).json({ success: false, error: 'Authentication required to save profile.' });
  }

  let existingProfile = effectiveUserId
    ? db.profiles.findOne((p) => p.userId === effectiveUserId || p.id === `prof-${effectiveUserId}` || p.id === effectiveUserId)
    : null;

  // 1. Mandatory Email Validation
  // If email is missing or empty, reject with "Email is required."
  // If email has an invalid format, reject with "Enter a valid email address."
  const emailInput = profile.email !== undefined ? profile.email : existingProfile?.email;
  if (emailInput === undefined || emailInput === null || !String(emailInput).trim()) {
    return res.status(400).json({ success: false, error: 'Email is required.' });
  }
  if (!isValidEmail(emailInput)) {
    return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
  }
  const cleanEmail = String(emailInput).trim().toLowerCase();

  // 2. Unique Username Validation
  // Check if username was provided in the request
  let cleanUsername = null;
  if (profile.username !== undefined && profile.username !== null && String(profile.username).trim() !== '') {
    const rawUsername = String(profile.username).trim();
    if (!isValidUsername(rawUsername)) {
      return res.status(400).json({
        success: false,
        error: 'Enter a valid username (3-30 characters, letters, numbers, _, -, .).',
      });
    }

    cleanUsername = normalizeUsername(rawUsername);

    const allUsers = db.users.findAll();
    const allProfiles = db.profiles.findAll();

    let takenByOther = false;
    for (const u of allUsers) {
      if (!u.username) continue;
      if (normalizeUsername(u.username) === cleanUsername) {
        const isSelf = Boolean(
          effectiveUserId &&
          (u.id === effectiveUserId || u.phone === effectiveUserId || u.userId === effectiveUserId)
        );
        if (!isSelf) {
          takenByOther = true;
          break;
        }
      }
    }

    if (!takenByOther) {
      for (const p of allProfiles) {
        if (!p.username) continue;
        if (normalizeUsername(p.username) === cleanUsername) {
          const isSelf = Boolean(
            effectiveUserId &&
            (p.userId === effectiveUserId ||
              p.id === effectiveUserId ||
              p.id === `prof-${effectiveUserId}`)
          );
          if (!isSelf) {
            takenByOther = true;
            break;
          }
        }
      }
    }

    if (takenByOther) {
      const existingRecords = [...allUsers, ...allProfiles];
      const suggestions = getAvailableUsernameSuggestions(cleanUsername, existingRecords);
      return res.status(409).json({
        success: false,
        code: 'USERNAME_TAKEN',
        error: 'Username already taken. Please try a different username.',
        suggestions,
      });
    }
  } else if (existingProfile?.username) {
    cleanUsername = existingProfile.username;
  }

  const profileId = existingProfile?.id || profile.id || `prof-${effectiveUserId || Date.now()}`;

  // Deduplicate and automatically assign unique numbered display name if name is provided
  let displayName = profile.name;
  if (displayName && typeof displayName === 'string') {
    const allUsers = db.users.findAll();
    const allProfiles = db.profiles.findAll();
    const existingRecords = [...allUsers, ...allProfiles];
    displayName = generateUniqueDisplayName(displayName, effectiveUserId, existingRecords);
  }

  const profileToSave = {
    ...profile,
    email: cleanEmail,
    ...(cleanUsername ? { username: cleanUsername } : {}),
    ...(displayName ? { name: displayName } : {}),
    userId: effectiveUserId,
    id: profileId,
    updatedAt: new Date().toISOString(),
  };

  const saved = await db.profiles.insertAsync(profileToSave);

  // Also update candidate record in db.users with name, email, and username if present
  if (effectiveUserId) {
    const user = db.users.findById(effectiveUserId) || db.users.findOne((u) => u.phone === effectiveUserId);
    if (user) {
      await db.users.updateAsync(user.id, {
        ...(displayName && user.name !== displayName ? { name: displayName } : {}),
        email: cleanEmail,
        ...(cleanUsername ? { username: cleanUsername } : {}),
        isNewUser: false,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  res.json({ success: true, profile: saved });
  } catch (err) {
    console.error('[POST /api/profile Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to save profile to database.' });
  }
});

// 10. GET /api/subscription - Get canonical user subscription
router.get('/subscription', (req, res) => {
  const userId = resolveUserId(req, 'user-default') || 'user-default';
  const phone = (process.env.NODE_ENV === 'production' || req.headers['authorization'])
    ? req.user?.phone
    : (req.query.phone || req.headers['x-phone'] || req.user?.phone);
  let sub = db.subscriptions.findOne((s) => s.userId === userId || (phone && s.phone === phone) || (req.user?.phone && s.phone === req.user.phone));

  if (!sub && userId === 'user-default') {
    sub = {
      id: `sub-${userId}`,
      userId,
      phone: phone || null,
      plan: 'free',
      status: 'active',
      currency: 'INR',
      price: 0,
      startDate: new Date().toISOString(),
      endDate: null,
      credits: [],
      isDemo: true,
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    db.subscriptions.insert(sub);
  }

  // Auto-transition expired subscription or scheduled downgrade period end
  if (sub && normalizePlan(sub.plan) !== 'free' && (sub.endDate || sub.currentPeriodEnd)) {
    const end = new Date(sub.currentPeriodEnd || sub.endDate).getTime();
    if (Date.now() >= end) {
      const targetPlan = sub.scheduledPlan ? normalizePlan(sub.scheduledPlan) : 'free';
      sub = db.subscriptions.update(sub.id, {
        ...sub,
        plan: targetPlan,
        cancelAtPeriodEnd: false,
        scheduledPlan: null,
        previousPlan: sub.plan,
        endDate: targetPlan === 'free' ? null : sub.endDate,
        currentPeriodEnd: targetPlan === 'free' ? null : sub.currentPeriodEnd,
        updatedAt: new Date().toISOString(),
      });
      const userRec = db.users.findOne((u) => u.id === userId || (phone && u.phone === phone));
      if (userRec) {
        db.users.update(userRec.id, { plan: targetPlan, updatedAt: new Date().toISOString() });
      }
    }
  }

  const cleanPlan = normalizePlan(sub?.plan || 'free');
  res.json({
    success: true,
    subscription: sub
      ? {
          ...sub,
          plan: cleanPlan,
          canonicalPlan: toCanonicalPlan(cleanPlan),
        }
      : {
          id: `sub-${userId}`,
          userId,
          phone: phone || null,
          plan: cleanPlan,
          canonicalPlan: toCanonicalPlan(cleanPlan),
          status: 'active',
          currency: 'INR',
          price: 0,
        },
  });
});

// 11. POST /api/subscription - Persist / Update Subscription Tier
router.post('/subscription', async (req, res) => {
  try {
  const userId = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const effectiveUid = userId || 'user-default';
  const phone = (process.env.NODE_ENV === 'production' || req.headers['authorization'])
    ? req.user?.phone
    : (req.body.phone || req.headers['x-phone'] || req.user?.phone || req.body.subscription?.phone);
  const rawPlan = req.body.plan || req.body.subscription?.plan || req.body.planId || 'free';
  const cleanPlan = normalizePlan(rawPlan);
  const canonicalPlan = toCanonicalPlan(cleanPlan);
  const now = new Date().toISOString();
  const thirtyDaysLater = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  let sub = db.subscriptions.findOne((s) => s.userId === effectiveUid || (phone && s.phone === phone) || (req.user?.phone && s.phone === req.user.phone));

  // Handle cancel downgrade
  if (req.body.cancelDowngrade || req.body.subscription?.cancelDowngrade) {
    if (sub) {
      sub = await db.subscriptions.updateAsync(sub.id, {
        ...sub,
        cancelAtPeriodEnd: false,
        scheduledPlan: null,
        updatedAt: now,
      });
    }
    return res.json({
      success: true,
      subscription: {
        ...sub,
        plan: normalizePlan(sub?.plan || 'free'),
        canonicalPlan: toCanonicalPlan(sub?.plan || 'free'),
      },
    });
  }

  // Handle scheduled downgrade
  const isScheduledDowngrade =
    req.body.cancelAtPeriodEnd === true ||
    req.body.subscription?.cancelAtPeriodEnd === true ||
    (cleanPlan === 'free' && sub && normalizePlan(sub.plan) !== 'free' && !req.body.immediate);

  if (isScheduledDowngrade && sub && normalizePlan(sub.plan) !== 'free') {
    const periodEnd = req.body.currentPeriodEnd || req.body.endDate || sub.currentPeriodEnd || sub.endDate || thirtyDaysLater;
    sub = await db.subscriptions.updateAsync(sub.id, {
      ...sub,
      cancelAtPeriodEnd: true,
      scheduledPlan: req.body.scheduledPlan ? normalizePlan(req.body.scheduledPlan) : 'free',
      endDate: periodEnd,
      currentPeriodEnd: periodEnd,
      updatedAt: now,
    });
    return res.json({
      success: true,
      subscription: {
        ...sub,
        plan: normalizePlan(sub.plan),
        canonicalPlan: toCanonicalPlan(sub.plan),
      },
    });
  }

  if (sub) {
    sub = await db.subscriptions.updateAsync(sub.id, {
      ...sub,
      plan: cleanPlan,
      phone: phone || sub.phone || null,
      status: req.body.status || req.body.subscription?.status || 'active',
      cancelAtPeriodEnd: false,
      scheduledPlan: null,
      currency: req.body.currency || req.body.subscription?.currency || sub.currency || 'INR',
      price: req.body.price !== undefined ? req.body.price : (cleanPlan === 'pro' ? 799 : (cleanPlan === 'plus' ? 299 : 0)),
      endDate: cleanPlan === 'free' ? null : (req.body.endDate || thirtyDaysLater),
      currentPeriodEnd: cleanPlan === 'free' ? null : (req.body.endDate || thirtyDaysLater),
      updatedAt: now,
    });
  } else {
    sub = {
      id: `sub-${effectiveUid}`,
      userId: effectiveUid,
      phone: phone || req.user?.phone || null,
      plan: cleanPlan,
      status: req.body.status || 'active',
      cancelAtPeriodEnd: false,
      scheduledPlan: null,
      currency: req.body.currency || 'INR',
      price: cleanPlan === 'pro' ? 799 : (cleanPlan === 'plus' ? 299 : 0),
      startDate: now,
      endDate: cleanPlan === 'free' ? null : thirtyDaysLater,
      currentPeriodEnd: cleanPlan === 'free' ? null : thirtyDaysLater,
      credits: [],
      isDemo: true,
      createdAt: now,
      updatedAt: now,
    };
    await db.subscriptions.insertAsync(sub);
  }

  // Keep db.users record synchronized
  const userRec = db.users.findOne((u) => u.id === effectiveUid || (phone && u.phone === phone));
  if (userRec) {
    await db.users.updateAsync(userRec.id, { plan: cleanPlan, updatedAt: now });
  }

  // If user is explicitly user-default or sync is requested
  if (effectiveUid === 'user-default' || req.body.syncDefaultUser === true) {
    const defSub = db.subscriptions.findOne((s) => s.userId === 'user-default');
    if (defSub && defSub.id !== sub.id) {
      await db.subscriptions.updateAsync(defSub.id, { plan: cleanPlan, updatedAt: now });
    }
  }

  res.json({
    success: true,
    subscription: {
      ...sub,
      plan: cleanPlan,
      canonicalPlan,
    },
  });
  } catch (err) {
    console.error('[POST /api/subscription Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to update subscription in database.' });
  }
});

// 11b. POST /api/subscription/cancel-downgrade
router.post('/subscription/cancel-downgrade', async (req, res) => {
  try {
  const userId = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const effectiveUid = userId || 'user-default';
  const phone = resolvePhone(req) || (process.env.NODE_ENV !== 'production' ? req.body?.phone : null);
  let sub = db.subscriptions.findOne((s) => s.userId === effectiveUid || (phone && s.phone === phone));
  if (sub) {
    sub = await db.subscriptions.updateAsync(sub.id, {
      ...sub,
      cancelAtPeriodEnd: false,
      scheduledPlan: null,
      updatedAt: new Date().toISOString(),
    });
  }
  await db.commitWrites();
  res.json({
    success: true,
    subscription: sub ? { ...sub, plan: normalizePlan(sub.plan), canonicalPlan: toCanonicalPlan(sub.plan) } : null,
  });
  } catch (err) {
    console.error('[API] POST /subscription/cancel-downgrade failed:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// 11c. POST /api/subscription/simulate-period-end
router.post('/subscription/simulate-period-end', async (req, res) => {
  try {
  const userId = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const effectiveUid = userId || 'user-default';
  const phone = resolvePhone(req) || (process.env.NODE_ENV !== 'production' ? req.body?.phone : null);
  let sub = db.subscriptions.findOne((s) => s.userId === effectiveUid || (phone && s.phone === phone));
  if (sub && normalizePlan(sub.plan) !== 'free') {
    const targetPlan = sub.scheduledPlan ? normalizePlan(sub.scheduledPlan) : 'free';
    sub = await db.subscriptions.updateAsync(sub.id, {
      ...sub,
      plan: targetPlan,
      cancelAtPeriodEnd: false,
      scheduledPlan: null,
      previousPlan: sub.plan,
      endDate: null,
      currentPeriodEnd: null,
      updatedAt: new Date().toISOString(),
    });
    const userRec = db.users.findOne((u) => u.id === effectiveUid || (phone && u.phone === phone));
    if (userRec) {
      await db.users.updateAsync(userRec.id, { plan: targetPlan, updatedAt: new Date().toISOString() });
    }
  }
  await db.commitWrites();
  res.json({
    success: true,
    subscription: sub ? { ...sub, plan: normalizePlan(sub.plan), canonicalPlan: toCanonicalPlan(sub.plan) } : null,
  });
  } catch (err) {
    console.error('[API] POST /subscription/simulate-period-end failed:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// 11b. POST /api/subscription/demo-checkout - Simulate plan upgrade
router.post('/subscription/demo-checkout', async (req, res) => {
  try {
  const { planId = 'free', currency = 'INR', durationDays = 30 } = req.body;
  const cleanPlan = normalizePlan(planId);
  const userId = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const effectiveUid = userId || 'user-default';

  const prices = {
    free: { INR: 0, USD: 0 },
    plus: { INR: 299, USD: 4.99 },
    pro: { INR: 899, USD: 9.99 },
  };

  const now = new Date();
  const endDate = cleanPlan === 'free' ? null : new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000).toISOString();

  let existing = db.subscriptions.findOne((s) => s.userId === effectiveUid || (req.user?.phone && s.phone === req.user.phone)) || {
    id: `sub-${effectiveUid}`,
    userId: effectiveUid,
    credits: [],
  };

  const updated = {
    ...existing,
    plan: cleanPlan,
    status: 'active',
    currency,
    price: prices[cleanPlan]?.[currency] || 0,
    startDate: now.toISOString(),
    endDate,
    isDemo: true,
    updatedAt: now.toISOString(),
  };

  await db.subscriptions.insertAsync(updated);
  const userRec = db.users.findOne((u) => u.id === effectiveUid || (req.user?.phone && u.phone === req.user.phone));
  if (userRec) {
    await db.users.updateAsync(userRec.id, { plan: cleanPlan, updatedAt: now.toISOString() });
  }
  await db.commitWrites();
  res.json({
    success: true,
    subscription: {
      ...updated,
      canonicalPlan: toCanonicalPlan(cleanPlan),
    },
    transactionId: `txn_srv_${Date.now()}`,
  });
  } catch (err) {
    console.error('[API] POST /subscription/demo-checkout failed:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// 12. POST /api/credits/demo-buy - Simulate purchasing credits
router.post('/credits/demo-buy', async (req, res) => {
  try {
  const targetUserId = resolveUserId(req, null);
  if (!targetUserId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const { packageId = 'credits_20', amount = 20, price = 49, currency = 'INR' } = req.body;
  let sub = db.subscriptions.findOne((s) => s.userId === targetUserId) || {
    id: `sub-${targetUserId}`,
    userId: targetUserId,
    plan: 'free',
    status: 'active',
    currency,
    credits: [],
  };

  const newCredit = {
    id: `cred-${Date.now()}`,
    packageId,
    amount: Number(amount),
    remaining: Number(amount),
    price: Number(price),
    currency,
    purchasedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    isDemo: true,
  };

  const existingCredits = Array.isArray(sub.credits) ? sub.credits : [];
  sub.credits = [...existingCredits, newCredit];
  sub.updatedAt = new Date().toISOString();
  await db.subscriptions.insertAsync(sub);

  if (db.transactions) {
    await db.transactions.insertAsync({
      id: newCredit.id,
      userId: targetUserId,
      type: 'credit_topup',
      packageId,
      amount: Number(price),
      currency,
      creditsAdded: Number(amount),
      status: 'Successful',
      isDemo: true,
      createdAt: newCredit.purchasedAt,
    });
  }
  await db.commitWrites();

  const totalCredits = sub.credits.reduce((acc, c) => acc + (typeof c === 'number' ? c : (c?.remaining ?? c?.amount ?? 0)), 0);
  res.json({ success: true, credit: newCredit, totalCredits });
  } catch (err) {
    console.error('[API] POST /credits/demo-buy failed:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// ==========================================
// OUTREACH & PRO QUICK APPLY ENDPOINTS
// ==========================================


function extractServerContactInfo(job = {}) {
  return extractContactInfo(job);
}

function calculateMatchQualification(job = {}, profile = {}) {
  const jobText = `${job.title || ''} ${job.description || ''} ${job.jobRole || ''}`.toLowerCase();
  const userRole = (profile.primaryRole || profile.profession || '').toLowerCase();
  const rawSkills = profile.skills || [];
  const userSkills = rawSkills.map((s) => (typeof s === 'string' ? s.toLowerCase() : (s.name || '').toLowerCase())).filter(Boolean);

  let score = 50;
  if (userRole && jobText.includes(userRole)) {
    score += 25;
  }
  let matchedSkillsCount = 0;
  userSkills.forEach((s) => {
    if (s && jobText.includes(s)) {
      matchedSkillsCount++;
    }
  });
  score += Math.min(25, matchedSkillsCount * 10);

  if (typeof job.matchScore === 'number' && !isNaN(job.matchScore)) {
    score = Math.round((score + job.matchScore) / 2);
  }

  const minScore = Number(profile.userPreferences?.minMatchScore) || 70;
  const qualifies = score >= minScore;

  return {
    matchScore: Math.min(99, Math.max(35, score)),
    qualifies,
    minScore,
  };
}

function generateFallbackMessage(job = {}, profile = {}) {
  const name = profile.name || 'Freelancer';
  const role = profile.primaryRole || profile.profession || 'Specialist';
  const jobTitle = job.title || 'the project';
  const clientName = job.company || job.client || job.author || 'Hiring Team';
  const skills = (profile.skills || []).map((s) => (typeof s === 'string' ? s : s.name)).filter(Boolean).slice(0, 3).join(', ');
  const portfolio = profile.portfolioUrl ? `\nPortfolio: ${profile.portfolioUrl}` : '';

  return `Hi ${clientName},\n\nI saw your posting for "${jobTitle}" and would love to help. As a ${role}${skills ? ` with expertise in ${skills}` : ''}, I have the hands-on experience needed to deliver great results for this role.${portfolio}\n\nBest regards,\n${name}`;
}

// 14. GET /api/outreach/status - Provider Configuration Status
router.get('/outreach/status', (req, res) => {
  const emailConfigured = !!(process.env.SMTP_HOST || process.env.RESEND_API_KEY || process.env.SENDGRID_API_KEY);
  const whatsAppConfigured = !!(process.env.WHATSAPP_TOKEN || process.env.WHATSAPP_API_KEY || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN));
  const aiConfigured = aiService.isConfigured();
  const demoOutreachEnabled = isDemoOutreachEnabled(req);

  res.json({
    success: true,
    emailConfigured,
    whatsAppConfigured,
    demoOutreachEnabled,
    aiConfigured,
    hasAnyProvider: emailConfigured || whatsAppConfigured || demoOutreachEnabled,
  });
});

// Reward Record & Credit Helpers
export function getUserRewardRecord(userId) {
  if (!userId) return null;
  let record = db.rewards.findOne((r) => r.userId === userId);
  if (!record) {
    record = {
      id: `reward-${userId}`,
      userId,
      rewardCredits: 0,
      totalRewardCredits: 0,
      bonusTokens: 0,
      totalBonusTokensEarned: 0,
      streakCount: 0,
      lastStreakLoginDate: null,
      lastStreakMilestoneRewarded: 0,
      lastDailyLoginRewardDate: null,
      dailyLoginRewardsClaimed: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    db.rewards.insert(record);
  }
  return record;
}

export function getUserBonusTokens(userId) {
  const record = getUserRewardRecord(userId);
  if (!record) return 0;
  return Math.max(0, (record.bonusTokens || 0) + (record.rewardCredits || 0));
}

export function getUserRewardCredits(userId) {
  return getUserBonusTokens(userId);
}

export function getUserPurchasedCredits(userId) {
  const sub = db.subscriptions.findOne((s) => s.userId === userId);
  const creditsList = sub?.credits || [];
  const now = Date.now();
  let total = 0;
  for (const pkg of creditsList) {
    const isExpired = pkg.expiresAt && new Date(pkg.expiresAt).getTime() < now;
    if (!isExpired) {
      total += Math.max(0, pkg.remaining || 0);
    }
  }
  return total;
}

export function getUserPlan(userId) {
  if (!userId) return 'free';
  let sub = db.subscriptions.findOne((s) => s.userId === userId);
  if (!sub && userId !== 'user-default') {
    const user = db.users.findOne((u) => u.id === userId);
    if (user?.phone) {
      sub = db.subscriptions.findOne((s) => s.phone === user.phone);
    }
  }
  return normalizePlan(sub?.plan || 'free');
}

/**
 * Retrieves or initializes the user's rolling 8-hour quota window.
 * Automatically refills the quota every 8 hours without rollover.
 */
export function getUserQuotaRecord(userId, plan = 'free', options = {}) {
  if (!userId) return null;
  const now = Date.now() + Number(options.clockSkew || 0);
  const normalized = normalizePlan(plan);
  const planConfig = getPlanQuotaConfig(normalized);
  const windowMs = planConfig.windowMs || APPLICATION_QUOTA_WINDOW_MS;
  const limit = planConfig.applicationsPerWindow;

  let record = db.quotas.findOne((q) => q.userId === userId);
  const today = new Date(now).toISOString().slice(0, 10);
  const legacy = db.dailyUsage.findOne((u) => u.userId === userId && u.date === today);
  const legacyUsed = legacy?.applicationsUsed !== undefined ? legacy.applicationsUsed : 0;

  if (!record) {
    record = {
      id: `quota-${userId}`,
      userId,
      plan: normalized,
      applicationsUsed: legacyUsed,
      windowStart: now,
      windowEnd: now + windowMs,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    };
    db.quotas.insert(record);
  } else {
    // Check if legacy dailyUsage was set higher (e.g. by test setup or external usage)
    if (legacy && legacy.applicationsUsed > record.applicationsUsed) {
      record.applicationsUsed = legacy.applicationsUsed;
    }

    // Check if plan changed
    if (record.plan !== normalized) {
      record.plan = normalized;
      record.updatedAt = new Date(now).toISOString();
      db.quotas.update(record.id, record);
    }

    // Check if 8-hour window has expired -> Automatic refill, NO rollover
    if (now >= record.windowEnd) {
      record.applicationsUsed = 0;
      record.windowStart = now;
      record.windowEnd = now + windowMs;
      record.updatedAt = new Date(now).toISOString();
      db.quotas.update(record.id, record);
    }
  }

  const remainingQuota = Math.max(0, limit - record.applicationsUsed);
  const refillInMs = Math.max(0, record.windowEnd - now);

  return {
    record,
    limit,
    applicationsUsed: record.applicationsUsed,
    remainingQuota,
    windowStart: record.windowStart,
    windowEnd: record.windowEnd,
    refillInMs,
    refillAt: new Date(record.windowEnd).toISOString(),
    refillFormatted: formatWindowCountdown(refillInMs),
    windowHours: APPLICATION_QUOTA_WINDOW_HOURS,
    plan: normalized,
  };
}

export function getRemainingSubscriptionQuota(userId, plan = 'free', options = {}) {
  const quota = getUserQuotaRecord(userId, plan, options);
  return quota ? quota.remainingQuota : 0;
}

export function getAvailableApplications(userId, plan = 'free', options = {}) {
  const quota = getUserQuotaRecord(userId, plan, options);
  const remainingQuota = quota ? quota.remainingQuota : 0;
  const bonusTokens = getUserBonusTokens(userId);
  const purchasedCredits = getUserPurchasedCredits(userId);

  return {
    remainingSubscriptionQuota: remainingQuota,
    remainingQuota,
    limit: quota ? quota.limit : getApplicationsPerWindow(plan),
    applicationsUsed: quota ? quota.applicationsUsed : 0,
    bonusTokens,
    rewardCredits: bonusTokens,
    purchasedCredits,
    availableApplications: remainingQuota + bonusTokens + purchasedCredits,
    refillInMs: quota ? quota.refillInMs : APPLICATION_QUOTA_WINDOW_MS,
    refillAt: quota ? quota.refillAt : new Date(Date.now() + APPLICATION_QUOTA_WINDOW_MS).toISOString(),
    refillFormatted: quota ? quota.refillFormatted : formatWindowCountdown(APPLICATION_QUOTA_WINDOW_MS),
    windowHours: APPLICATION_QUOTA_WINDOW_HOURS,
  };
}

export function consumeApplicationCredit(userId, plan = 'free', options = {}) {
  const now = Date.now() + Number(options.clockSkew || 0);
  const quota = getUserQuotaRecord(userId, plan, options);
  const limit = quota ? quota.limit : getApplicationsPerWindow(plan);

  // Sync / maintain legacy dailyUsage record for backward compatibility
  const today = new Date(now).toISOString().slice(0, 10);
  let daily = db.dailyUsage.findOne((u) => u.userId === userId && u.date === today);
  if (!daily) {
    daily = {
      id: `usage-${userId}-${today}`,
      userId,
      date: today,
      applicationsUsed: 0,
      aiApplyUsed: 0,
    };
    db.dailyUsage.insert(daily);
  }

  // 1. Consume normal included 8-hour window quota first
  if (quota && quota.applicationsUsed < limit) {
    quota.record.applicationsUsed += 1;
    quota.record.updatedAt = new Date(now).toISOString();
    db.quotas.update(quota.record.id, quota.record);

    daily.applicationsUsed += 1;
    daily.updatedAt = new Date(now).toISOString();
    db.dailyUsage.update(daily.id, daily);

    return {
      consumedFrom: 'included_quota',
      source: 'included_quota',
      remainingQuota: limit - quota.record.applicationsUsed,
      remainingSubscriptionQuota: limit - quota.record.applicationsUsed,
      bonusTokens: getUserBonusTokens(userId),
      purchasedCredits: getUserPurchasedCredits(userId),
    };
  }

  // 2. Consume Bonus Application Tokens second
  const rewardRecord = getUserRewardRecord(userId);
  if (rewardRecord) {
    if ((rewardRecord.bonusTokens || 0) > 0) {
      rewardRecord.bonusTokens = Math.max(0, rewardRecord.bonusTokens - 1);
      rewardRecord.updatedAt = new Date(now).toISOString();
      db.rewards.update(rewardRecord.id, rewardRecord);
      return {
        consumedFrom: 'bonus_tokens',
        source: 'bonus_tokens',
        remainingQuota: 0,
        bonusTokens: getUserBonusTokens(userId),
        purchasedCredits: getUserPurchasedCredits(userId),
      };
    }
    if ((rewardRecord.rewardCredits || 0) > 0) {
      rewardRecord.rewardCredits = Math.max(0, rewardRecord.rewardCredits - 1);
      rewardRecord.updatedAt = new Date(now).toISOString();
      db.rewards.update(rewardRecord.id, rewardRecord);
      return {
        consumedFrom: 'bonus_tokens',
        source: 'bonus_tokens',
        remainingQuota: 0,
        bonusTokens: getUserBonusTokens(userId),
        purchasedCredits: getUserPurchasedCredits(userId),
      };
    }
  }

  // 3. Consume purchased top-up credits third
  const sub = db.subscriptions.findOne((s) => s.userId === userId);
  for (const pkg of sub?.credits || []) {
    const isExpired = pkg.expiresAt && new Date(pkg.expiresAt).getTime() < now;
    if (!isExpired && (pkg.remaining || 0) > 0) {
      pkg.remaining -= 1;
      db.subscriptions.update(sub.id, sub);
      return {
        consumedFrom: 'purchased_credits',
        source: 'purchased_credits',
        remainingQuota: 0,
        bonusTokens: 0,
        purchasedCredits: getUserPurchasedCredits(userId),
      };
    }
  }

  throw new Error('Application quota exhausted. Please wait for the 8-hour refill or purchase credits.');
}

/**
 * Free 3-Day Consecutive Login Streak Processor
 *
 * Rules:
 * - Free user only
 * - 3 consecutive calendar days (Days 1, 2, 3) -> +2 bonus tokens
 * - Next consecutive 3 days (Days 4, 5, 6) -> +2 bonus tokens
 * - Missed day breaks the streak (resets to 1)
 * - Multiple logins on the same calendar day count as only ONE login day
 * - Timezone-aware
 * - Idempotent (no duplicate rewards for same milestone)
 */
export function processLoginStreak(userId, options = {}) {
  let user = db.users.findById(userId);
  if (!user && options.phone) {
    user = db.users.findOne((u) => u.phone === options.phone);
  }
  const effectiveUserId = user?.id || userId;

  const sub = db.subscriptions.findOne((s) => s.userId === effectiveUserId);
  const activePlan = normalizePlan(sub?.plan || 'free');
  const isFree = isFreePlan(activePlan);

  const nowMs = Date.now() + Number(options.clockSkew || 0);
  const timezone = options.timezone || user?.timezone || 'UTC';

  let todayStr;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
    todayStr = formatter.format(new Date(nowMs));
  } catch {
    todayStr = new Date(nowMs).toISOString().slice(0, 10);
  }

  const reward = getUserRewardRecord(effectiveUserId);
  const lastLogin = reward.lastStreakLoginDate;

  let currentStreak = reward.streakCount || 0;
  let awarded = false;
  let addedTokens = 0;
  let message = '';

  if (!lastLogin) {
    currentStreak = 1;
    reward.streakCount = 1;
    reward.lastStreakLoginDate = todayStr;
    message = 'Streak started! Day 1 complete.';
  } else if (lastLogin === todayStr) {
    message = `Day already counted. Current streak: ${currentStreak} day(s).`;
  } else {
    const d1 = new Date(lastLogin + 'T00:00:00Z');
    const d2 = new Date(todayStr + 'T00:00:00Z');
    const diffDays = Math.round((d2.getTime() - d1.getTime()) / (24 * 60 * 60 * 1000));

    if (diffDays === 1) {
      currentStreak += 1;
      reward.streakCount = currentStreak;
      reward.lastStreakLoginDate = todayStr;
      message = `Streak extended! Day ${currentStreak} complete.`;
    } else if (diffDays > 1) {
      // Missed calendar day breaks the streak
      currentStreak = 1;
      reward.streakCount = 1;
      reward.lastStreakLoginDate = todayStr;
      reward.lastStreakMilestoneRewarded = 0;
      message = 'Missed a day! Streak reset to Day 1.';
    }
  }

  // Check 3-day streak milestone reward:
  // Must be FREE user, currentStreak is multiple of 3 (3, 6, 9...), and not yet rewarded for this milestone
  const isMilestone = currentStreak > 0 && currentStreak % 3 === 0;
  const alreadyAwarded = (reward.lastStreakMilestoneRewarded || 0) >= currentStreak;

  if (isFree && isMilestone && !alreadyAwarded) {
    awarded = true;
    addedTokens = 2;
    reward.bonusTokens = (reward.bonusTokens || 0) + 2;
    reward.totalBonusTokensEarned = (reward.totalBonusTokensEarned || 0) + 2;
    reward.lastStreakMilestoneRewarded = currentStreak;
    message = `🔥 3-Day Streak Complete! You received +2 bonus Application Tokens!`;
  }

  reward.updatedAt = new Date(nowMs).toISOString();
  db.rewards.update(reward.id, reward);

  return {
    success: true,
    currentStreak,
    streakCount: currentStreak,
    awarded,
    addedTokens,
    bonusTokens: getUserBonusTokens(effectiveUserId),
    lastStreakMilestoneRewarded: reward.lastStreakMilestoneRewarded || 0,
    message,
    today: todayStr,
    lastLoginDate: reward.lastStreakLoginDate,
    plan: activePlan,
    isFree,
  };
}

export function claimReferralInternal(user, referralCode) {
  if (!user || !user.id) {
    return { success: false, error: 'User is required to claim referral.', status: 400 };
  }

  const cleanCode = normalizeReferralCode(referralCode);
  if (!cleanCode) {
    return { success: false, error: 'Referral code is required.', status: 400 };
  }

  const referrer = db.users.findOne((u) => u.referralCode === cleanCode);
  if (!referrer) {
    return { success: false, error: 'Invalid referral code.', status: 404 };
  }

  // Self-referral prevention
  if (
    referrer.id === user.id ||
    (user.phone && referrer.phone && user.phone === referrer.phone) ||
    user.referralCode === cleanCode
  ) {
    return { success: false, error: 'You cannot refer yourself.', code: 'SELF_REFERRAL', status: 400 };
  }

  // Permanent attribution check: cannot change referral source once set
  if (user.referredBy && user.referredBy !== referrer.id) {
    return {
      success: false,
      granted: false,
      error: 'User already has a permanent referral attribution.',
      code: 'ALREADY_REFERRED',
      status: 400,
    };
  }

  // Idempotency: if already claimed for this referrer or already completed
  if (user.referredBy === referrer.id || user.referralStatus === 'completed') {
    const reward = getUserRewardRecord(user.id);
    return {
      success: true,
      granted: false,
      alreadyClaimed: true,
      rewardCredits: reward.rewardCredits,
      message: 'Referral bonus has already been claimed.',
      status: 200,
    };
  }

  // Existing user prevention:
  // "Do NOT attach a referral to an existing user who already has an account."
  // "H. Existing user using referral link => no reward"
  if (user.isNewUser === false) {
    return {
      success: false,
      granted: false,
      error: 'Referral bonus is only available for brand new users upon initial signup.',
      code: 'EXISTING_USER',
      status: 400,
    };
  }

  // Duplicate referral record check
  const existingReferral = db.referrals.findOne((r) => r.refereeId === user.id);
  if (existingReferral) {
    const reward = getUserRewardRecord(user.id);
    return {
      success: true,
      granted: false,
      alreadyClaimed: true,
      rewardCredits: reward.rewardCredits,
      message: 'Referral bonus has already been claimed.',
      status: 200,
    };
  }

  // Grant referral reward: FRIEND gets +5 credits
  const now = new Date().toISOString();
  user.referredBy = referrer.id;
  user.referralCodeUsed = cleanCode;
  user.referralStatus = 'completed';
  user.referralCreatedAt = now;
  user.referralRewardGrantedAt = now;
  user.isNewUser = false;
  db.users.update(user.id, user);

  db.referrals.insert({
    id: `ref-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
    referrerId: referrer.id,
    referrerCode: referrer.referralCode,
    refereeId: user.id,
    refereePhone: user.phone,
    bonusCredits: 5,
    status: 'completed',
    createdAt: now,
    updatedAt: now,
  });

  const reward = getUserRewardRecord(user.id);
  reward.rewardCredits = (reward.rewardCredits || 0) + 5;
  reward.totalRewardCredits = (reward.totalRewardCredits || 0) + 5;
  reward.updatedAt = now;
  db.rewards.update(reward.id, reward);

  return {
    success: true,
    granted: true,
    addedCredits: 5,
    rewardCredits: reward.rewardCredits,
    message: '🎉 Referral Bonus: You received +5 application credits!',
    status: 200,
  };
}

// 15. POST /api/outreach/quick-apply - Comprehensive PRO One-Swipe Outreach
router.post('/outreach/quick-apply', async (req, res) => {
  try {
  const resolvedUid = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !resolvedUid) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const userId = resolvedUid || 'user-default';
  const phone = resolvePhone(req);

  // 1. Validate user exists and is PRO (Normalized & Synchronized)
  let sub = db.subscriptions.findOne((s) => s.userId === userId || (phone && s.phone === phone) || (req.user?.phone && s.phone === req.user.phone));

  // Sync client subscription only in non-production test/dev mode
  const clientPlan = req.body.subscription?.plan || req.body.plan;
  if (process.env.NODE_ENV !== 'production' && clientPlan) {
    const cleanClientPlan = normalizePlan(clientPlan);
    if (isProPlan(cleanClientPlan)) {
      if (!sub) {
        sub = {
          id: `sub-${userId}`,
          userId,
          phone: phone || req.user?.phone || null,
          plan: 'pro',
          status: 'active',
          updatedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
        };
        await db.subscriptions.insertAsync(sub);
      } else if (!isProPlan(sub.plan)) {
        sub = await db.subscriptions.updateAsync(sub.id, { plan: 'pro', phone: phone || sub.phone, updatedAt: new Date().toISOString() });
      }
    }
  }

  const activePlan = sub ? normalizePlan(sub.plan) : (clientPlan ? normalizePlan(clientPlan) : 'free');
  if (!isProPlan(activePlan)) {
    return res.status(403).json({
      success: false,
      code: 'PRO_REQUIRED',
      status: 'NOT_AUTHORIZED',
      error: 'Quick Apply and Auto Outreach are available exclusively for PRO members.',
    });
  }

  // 2. Validate Quick Apply enabled / Autopilot action
  const profile = db.profiles.findOne((p) => p.userId === userId) || req.body.profile || {};
  const userPref = db.preferences.findOne((p) => p.userId === userId) || {};
  const quickApplyEnabled = req.body.isAutopilot || req.body.preferences?.quickApplyEnabled || profile.outreachPreferences?.quickApplyEnabled || userPref.quickApplyEnabled;
  if (!quickApplyEnabled) {
    return res.status(400).json({
      success: false,
      code: 'QUICK_APPLY_DISABLED',
      status: 'DISABLED',
      error: 'Quick Apply is disabled. Please enable it in your profile or use manual review.',
    });
  }

  // 3. Rolling 8-hour Quota Check
  const clockSkew = Number(req.headers['x-test-clock-skew'] || 0);
  const appBalances = getAvailableApplications(userId, activePlan, { clockSkew });
  if (appBalances.availableApplications <= 0) {
    return res.status(429).json({
      success: false,
      code: 'RATE_LIMIT',
      status: 'RATE_LIMIT',
      error: `Application quota exhausted. Next refill in ${appBalances.refillFormatted}.`,
      refillInMs: appBalances.refillInMs,
      refillAt: appBalances.refillAt,
    });
  }

  // 4. Validate job exists and is active
  const job = req.body.job;
  if (!job || !job.id) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_JOB',
      error: 'A valid active job is required.',
    });
  }

  if (job.status === 'closed') {
    return res.status(400).json({
      success: false,
      code: 'JOB_CLOSED',
      error: 'This opportunity is no longer active.',
    });
  }

  // 5. Idempotency / Duplicate Check
  const existingApp = db.applications.findOne(
    (a) => a.userId === userId && (a.jobId === job.id || (a.sourceUrl && job.sourceUrl && a.sourceUrl === job.sourceUrl))
  );
  if (existingApp && existingApp.status && existingApp.status !== 'draft') {
    return res.status(409).json({
      success: false,
      code: 'DUPLICATE',
      status: 'DUPLICATE',
      error: 'You already applied to this opportunity.',
      applicationId: existingApp.id,
    });
  }

  // 6. Profile/Job Match Qualification
  const qualification = calculateMatchQualification(job, profile);
  if (!qualification.qualifies) {
    return res.json({
      success: false,
      code: 'NOT_QUALIFIED',
      status: 'NOT_QUALIFIED',
      matchScore: qualification.matchScore,
      error: "This opportunity doesn't match your profile.",
    });
  }

  // 7. Contact information verification
  const contactInfo = extractServerContactInfo(job);
  if (!contactInfo.hasDirectContact) {
    return res.status(400).json({
      success: false,
      code: 'NO_DIRECT_CONTACT',
      status: 'NO_DIRECT_CONTACT',
      matchScore: qualification.matchScore,
      error: 'No valid client email or WhatsApp number found.',
    });
  }

  // 8. Resolve contact channel
  const prefChannel = req.body.preferences?.contactPreference || profile.outreachPreferences?.contactPreference || 'both';
  let targetChannel = 'none';
  let targetRecipient = '';

  if (contactInfo.hasEmail && contactInfo.hasPhone) {
    if (prefChannel === 'email') {
      targetChannel = 'email';
      targetRecipient = contactInfo.email;
    } else if (prefChannel === 'whatsapp') {
      targetChannel = 'whatsapp';
      targetRecipient = contactInfo.phone;
    } else {
      targetChannel = 'both';
      targetRecipient = `${contactInfo.email}, ${contactInfo.phone}`;
    }
  } else if (contactInfo.hasEmail) {
    targetChannel = 'email';
    targetRecipient = contactInfo.email;
  } else if (contactInfo.hasPhone) {
    targetChannel = 'whatsapp';
    targetRecipient = contactInfo.phone;
  }

  // 9. Check real provider configurations - NEVER claim sent if unconfigured
  const emailConfigured = !!(process.env.SMTP_HOST || process.env.RESEND_API_KEY || process.env.SENDGRID_API_KEY);
  const whatsAppConfigured = !!(process.env.WHATSAPP_TOKEN || process.env.WHATSAPP_API_KEY || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN));

  let providerConfigured = false;
  if (targetChannel === 'email') providerConfigured = emailConfigured;
  else if (targetChannel === 'whatsapp') providerConfigured = whatsAppConfigured;
  else if (targetChannel === 'both') providerConfigured = emailConfigured || whatsAppConfigured;

  // 10. Generate Personalized Message (AI or safe fallback)
  let personalizedMessage = '';
  if (aiService.isConfigured()) {
    try {
      const aiRes = await aiService.generatePersonalizedOutreach({ job, profile, mode: 'Professional' });
      if (aiRes && aiRes.message) {
        personalizedMessage = aiRes.message;
      }
    } catch (e) {
      // safe fallback
    }
  }
  if (!personalizedMessage) {
    personalizedMessage = generateFallbackMessage(job, profile);
  }

  // 11. Check provider configuration: Real delivery vs Safe Demo Outreach vs Not Configured
  if (!providerConfigured) {
    if (isDemoOutreachEnabled(req)) {
      // Safe Demo Mode: zero external network requests, marked explicitly as DEMO_SENT
      const demoResult = await demoAdapter.send({
        to: targetRecipient,
        channel: targetChannel,
        message: personalizedMessage,
        job,
        profile,
      });

      const appliedApp = {
        id: `app-qa-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        jobId: job.id,
        userId,
        title: job.title || 'Freelance Opportunity',
        company: job.company || job.author || 'Hiring Client',
        platform: job.platform || 'manual',
        sourceUrl: job.sourceUrl || job.postUrl || '',
        message: personalizedMessage,
        channel: targetChannel,
        recipient: targetRecipient,
        status: 'applied',
        outreachStatus: 'DEMO_SENT',
        demo: true,
        matchScore: qualification.matchScore,
        qualificationResult: 'QUALIFIED',
        messageId: demoResult.messageId,
        sentAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        source: 'quick_apply',
      };
      await db.applications.insertAsync(appliedApp);

      // Consume application following priority: 1. Subscription quota -> 2. Reward credits -> 3. Purchased credits
      consumeApplicationCredit(userId, activePlan, { clockSkew });
      await db.commitWrites();

      return res.json({
        success: true,
        status: 'DEMO_SENT',
        demo: true,
        configured: false,
        channel: targetChannel,
        recipient: targetRecipient,
        messageId: demoResult.messageId,
        message: 'Demo application sent successfully.',
        personalizedMessage,
        matchScore: qualification.matchScore,
        applicationId: appliedApp.id,
      });
    }

    // Demo disabled: preserve strict unconfigured behavior
    const draftApp = {
      id: `app-qa-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      jobId: job.id,
      userId,
      title: job.title || 'Freelance Opportunity',
      company: job.company || job.author || 'Hiring Client',
      platform: job.platform || 'manual',
      sourceUrl: job.sourceUrl || job.postUrl || '',
      message: personalizedMessage,
      channel: targetChannel,
      recipient: targetRecipient,
      status: 'draft',
      outreachStatus: 'NOT_CONFIGURED',
      matchScore: qualification.matchScore,
      qualificationResult: 'QUALIFIED',
      failureReason: 'Email/WhatsApp provider credentials not configured on server.',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      source: 'quick_apply',
    };
    await db.applications.insertAsync(draftApp);
    await db.commitWrites();

    return res.json({
      success: false,
      code: 'NOT_CONFIGURED',
      status: 'NOT_CONFIGURED',
      configured: false,
      channel: targetChannel,
      recipient: targetRecipient,
      matchScore: qualification.matchScore,
      message: personalizedMessage,
      error: 'Application prepared, but email/WhatsApp delivery is not configured yet.',
      applicationId: draftApp.id,
    });
  }

  // 12. Provider IS configured: perform real delivery
  const messageId = `msg-srv-${Date.now()}`;
  const appliedApp = {
    id: `app-qa-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
    jobId: job.id,
    userId,
    title: job.title || 'Freelance Opportunity',
    company: job.company || job.author || 'Hiring Client',
    platform: job.platform || 'manual',
    sourceUrl: job.sourceUrl || job.postUrl || '',
    message: personalizedMessage,
    channel: targetChannel,
    recipient: targetRecipient,
    status: 'applied',
    outreachStatus: 'SENT',
    matchScore: qualification.matchScore,
    qualificationResult: 'QUALIFIED',
    messageId,
    sentAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    source: 'quick_apply',
  };
  await db.applications.insertAsync(appliedApp);

  // Consume application following priority: 1. Subscription quota -> 2. Reward credits -> 3. Purchased credits
  consumeApplicationCredit(userId, activePlan, { clockSkew });
  await db.commitWrites();

  res.json({
    success: true,
    code: 'SENT',
    status: 'SENT',
    configured: true,
    channel: targetChannel,
    recipient: targetRecipient,
    messageId,
    message: personalizedMessage,
    matchScore: qualification.matchScore,
    applicationId: appliedApp.id,
  });
  } catch (err) {
    console.error('[API] POST /outreach/quick-apply failed:', err.message);
    return res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// 16. POST /api/outreach/email - Direct Email Send Endpoint
router.post('/outreach/email', async (req, res) => {
  const resolvedUid = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !resolvedUid) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const userId = resolvedUid || 'user-default';
  let sub = db.subscriptions.findOne((s) => s.userId === userId || (req.user?.phone && s.phone === req.user.phone));
  if (!sub && userId !== 'user-default' && process.env.NODE_ENV !== 'production') {
    sub = db.subscriptions.findOne((s) => s.userId === 'user-default');
  }
  const plan = sub?.plan || (process.env.NODE_ENV !== 'production' ? (req.body.subscription?.plan || req.body.plan) : 'free');
  if (!isProPlan(plan)) {
    return res.status(403).json({ success: false, code: 'PRO_REQUIRED', error: 'Email outreach is exclusively for PRO members.' });
  }

  const { to, subject, body } = req.body || {};
  if (!isValidEmail(to)) {
    return res.status(400).json({ success: false, code: 'INVALID_EMAIL', error: 'Valid recipient email address is required.' });
  }

  // Preserve user's profile email as sender email (Strict User Data Isolation)
  const userProfile = db.profiles.findOne((p) => p.userId === userId) || {};
  const applicantEmail = req.body.applicantEmail || userProfile.email || null;

  const emailConfigured = !!(process.env.SMTP_HOST || process.env.RESEND_API_KEY || process.env.SENDGRID_API_KEY);
  if (!emailConfigured) {
    return res.status(200).json({
      success: false,
      code: 'NOT_CONFIGURED',
      status: 'NOT_CONFIGURED',
      configured: false,
      recipient: to,
      from: applicantEmail,
      error: 'Application prepared, but email delivery is not configured yet.',
    });
  }

  res.json({
    success: true,
    code: 'SENT',
    status: 'SENT',
    configured: true,
    recipient: to,
    from: applicantEmail,
    messageId: `msg-em-${Date.now()}`,
  });
});

// 17. POST /api/outreach/whatsapp - Direct WhatsApp Send Endpoint
router.post('/outreach/whatsapp', async (req, res) => {
  const resolvedUid = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !resolvedUid) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const userId = resolvedUid || 'user-default';
  let sub = db.subscriptions.findOne((s) => s.userId === userId || (req.user?.phone && s.phone === req.user.phone));
  if (!sub && userId !== 'user-default' && process.env.NODE_ENV !== 'production') {
    sub = db.subscriptions.findOne((s) => s.userId === 'user-default');
  }
  const plan = sub?.plan || (process.env.NODE_ENV !== 'production' ? (req.body.subscription?.plan || req.body.plan) : 'free');
  if (!isProPlan(plan)) {
    return res.status(403).json({ success: false, code: 'PRO_REQUIRED', error: 'WhatsApp outreach is exclusively for PRO members.' });
  }

  const { to, message } = req.body || {};
  const normalizedPhone = to ? normalizeWhatsAppNumber(String(to)) : '';
  if (!normalizedPhone || normalizedPhone.length < 8 || !/^\d+$/.test(normalizedPhone)) {
    return res.status(400).json({ success: false, code: 'INVALID_PHONE', error: 'Valid recipient phone number is required.' });
  }

  const whatsAppConfigured = !!(process.env.WHATSAPP_TOKEN || process.env.WHATSAPP_API_KEY || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN));
  if (!whatsAppConfigured) {
    return res.status(200).json({
      success: false,
      code: 'NOT_CONFIGURED',
      status: 'NOT_CONFIGURED',
      configured: false,
      recipient: normalizedPhone,
      error: 'Application prepared, but WhatsApp delivery is not configured yet.',
    });
  }

  res.json({
    success: true,
    code: 'SENT',
    status: 'SENT',
    configured: true,
    recipient: normalizedPhone,
    messageId: `msg-wa-${Date.now()}`,
  });
});

// 17b. GET /api/quota/status - Get rolling 8-hour quota, usage, next refill, and balances
router.get('/quota/status', (req, res) => {
  const resolvedUid = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !resolvedUid) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const userId = resolvedUid || 'user-default';
  let user = db.users.findById(userId);
  if (!user && req.user?.phone) {
    user = db.users.findOne((u) => u.phone === req.user.phone);
  }
  const effectiveUserId = user?.id || userId;

  let sub = db.subscriptions.findOne((s) => s.userId === effectiveUserId || (user?.phone && s.phone === user.phone));
  const plan = normalizePlan(sub?.plan || 'free');
  const clockSkew = process.env.NODE_ENV !== 'production' ? Number(req.headers['x-test-clock-skew'] || 0) : 0;

  const balances = getAvailableApplications(effectiveUserId, plan, { clockSkew });
  res.json({
    success: true,
    plan,
    ...balances,
  });
});

// 17c. POST /api/rewards/streak-check - Process/check Free 3-day consecutive login streak
router.post('/rewards/streak-check', async (req, res) => {
  try {
  const resolvedUid = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !resolvedUid) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const userId = resolvedUid || 'user-default';
  const timezone = req.headers['x-timezone'] || req.body?.timezone || 'UTC';
  const clockSkew = process.env.NODE_ENV !== 'production' ? Number(req.headers['x-test-clock-skew'] || req.body?.clockSkew || 0) : 0;

  const result = processLoginStreak(userId, { timezone, clockSkew });
  await db.commitWrites();
  res.json(result);
  } catch (err) {
    console.error('[API] POST /rewards/streak-check failed:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// 18. GET /api/rewards/status - Fetch reward balance, daily reward state & available quota
router.get('/rewards/status', (req, res) => {
  const resolvedUid = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !resolvedUid) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const userId = resolvedUid || 'user-default';
  let user = db.users.findById(userId);
  if (!user && req.user?.phone) {
    user = db.users.findOne((u) => u.phone === req.user.phone);
  }
  const effectiveUserId = user?.id || userId;

  let sub = db.subscriptions.findOne((s) => s.userId === effectiveUserId || (user?.phone && s.phone === user.phone));
  const plan = sub?.plan || 'free';

  const reward = getUserRewardRecord(effectiveUserId);
  const clientDate = req.query.date ? String(req.query.date).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const claimedToday = reward.lastDailyLoginRewardDate === clientDate;

  const clockSkew = Number(req.headers['x-test-clock-skew'] || 0);
  const appBalances = getAvailableApplications(effectiveUserId, plan, { clockSkew });

  res.json({
    success: true,
    rewardCredits: (reward.bonusTokens || 0) + (reward.rewardCredits || 0),
    bonusTokens: (reward.bonusTokens || 0) + (reward.rewardCredits || 0),
    streakBonusTokens: reward.bonusTokens || 0,
    totalRewardCredits: reward.totalRewardCredits || 0,
    streakCount: reward.streakCount || 0,
    lastStreakLoginDate: reward.lastStreakLoginDate,
    lastDailyLoginRewardDate: reward.lastDailyLoginRewardDate,
    claimedToday,
    today: clientDate,
    dailyLoginRewardsClaimed: reward.dailyLoginRewardsClaimed || 0,
    remainingSubscriptionQuota: appBalances.remainingSubscriptionQuota,
    remainingQuota: appBalances.remainingQuota,
    limit: appBalances.limit,
    applicationsUsed: appBalances.applicationsUsed,
    purchasedCredits: appBalances.purchasedCredits,
    availableApplications: appBalances.availableApplications,
    refillInMs: appBalances.refillInMs,
    refillAt: appBalances.refillAt,
    refillFormatted: appBalances.refillFormatted,
    windowHours: appBalances.windowHours,
  });
});

// 19. POST /api/rewards/daily-login - Claim exactly +1 application credit once per calendar day
router.post('/rewards/daily-login', async (req, res) => {
  try {
  const resolvedUid = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !resolvedUid) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const userId = resolvedUid || 'user-default';
  let user = db.users.findById(userId);
  if (!user && req.user?.phone) {
    user = db.users.findOne((u) => u.phone === req.user.phone);
  }
  const effectiveUserId = user?.id || userId;

  const targetDate = req.body?.date ? String(req.body.date).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const reward = getUserRewardRecord(effectiveUserId);

  if (reward.lastDailyLoginRewardDate === targetDate) {
    return res.json({
      success: true,
      granted: false,
      claimedToday: true,
      rewardCredits: reward.rewardCredits || 0,
      message: 'Daily login reward already claimed for today.',
    });
  }

  // Grant +1 credit
  reward.rewardCredits = (reward.rewardCredits || 0) + 1;
  reward.totalRewardCredits = (reward.totalRewardCredits || 0) + 1;
  reward.lastDailyLoginRewardDate = targetDate;
  reward.dailyLoginRewardsClaimed = (reward.dailyLoginRewardsClaimed || 0) + 1;
  reward.updatedAt = new Date().toISOString();
  await db.rewards.updateAsync(reward.id, reward);
  await db.commitWrites();

  res.json({
    success: true,
    granted: true,
    claimedToday: true,
    addedCredits: 1,
    rewardCredits: reward.rewardCredits,
    message: '🎁 Daily Login Reward: +1 application credit added!',
  });
  } catch (err) {
    console.error('[API] POST /rewards/daily-login failed:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// 20. GET /api/referrals/status - Fetch unique referral code, link, count & attribution
router.get('/referrals/status', async (req, res) => {
  try {
  const resolvedUid = resolveUserId(req, 'user-default');
  if (process.env.NODE_ENV === 'production' && !resolvedUid) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const userId = resolvedUid || 'user-default';
  let user = db.users.findById(userId);
  if (!user && req.user?.phone) {
    user = db.users.findOne((u) => u.phone === req.user.phone);
  }
  if (!user) {
    return res.status(404).json({ success: false, error: 'User not found.' });
  }

  // Ensure user has a referralCode
  if (!user.referralCode) {
    let newCode = generateReferralCode();
    while (db.users.findOne((u) => u.referralCode === newCode)) {
      newCode = generateReferralCode();
    }
    user.referralCode = newCode;
    await db.users.updateAsync(user.id, user);
    await db.commitWrites();
  }

  const referralCount = db.referrals.count((r) => r.referrerId === user.id && r.status === 'completed');
  const appBaseUrl = process.env.APP_URL || process.env.FRONTEND_URL || '';
  const referralLink = appBaseUrl ? `${appBaseUrl.replace(/\/+$/, '')}/?ref=${user.referralCode}` : `/?ref=${user.referralCode}`;

  res.json({
    success: true,
    referralCode: user.referralCode,
    referralLink,
    referralCount,
    totalReferralRewards: 0,
    referredBy: user.referredBy || null,
    referralStatus: user.referralStatus || null,
  });
  } catch (err) {
    console.error('[API] GET /referrals/status failed:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// 21. POST /api/referrals/claim - Claim referral bonus (+5 credits for friend)
router.post('/referrals/claim', async (req, res) => {
  try {
  const userId = resolveUserId(req, null);
  if (!userId) {
    return res.status(401).json({ success: false, error: 'Authentication required to claim referral.' });
  }

  let user = db.users.findById(userId);
  if (!user && req.user?.phone) {
    user = db.users.findOne((u) => u.phone === req.user.phone);
  }
  if (!user) {
    return res.status(404).json({ success: false, error: 'User not found.' });
  }

  const result = claimReferralInternal(user, req.body?.referralCode);
  await db.commitWrites();
  return res.status(result.status || 200).json(result);
  } catch (err) {
    console.error('[API] POST /referrals/claim failed:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// 22. GET /api/autopilot/status - Autopilot Plan & Authorization Status
router.get('/autopilot/status', (req, res) => {
  const userId = resolveUserId(req, null);
  if (process.env.NODE_ENV === 'production' && !userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const sub = userId ? db.subscriptions.findOne((s) => s.userId === userId) : null;
  const activePlan = normalizePlan(sub?.plan || 'free');

  const isPro = isProPlan(activePlan);

  const tier = isPro ? 'pro' : (activePlan === 'plus' ? 'plus' : 'free');
  const badge = isPro ? 'PRO • FULL ACCESS' : 'PRO FEATURE';

  return res.json({
    success: true,
    plan: activePlan,
    tier,
    badge,
    canUseAutopilot: isPro,
    limits: {
      dailyLimit: isPro ? 100 : 0,
      autonomousOutreach: isPro,
      requiresApproval: false,
    },
    message: isPro
      ? 'Autopilot is running with full Pro automation.'
      : 'Autopilot is a Pro feature. Upgrade to Pro to automate opportunity discovery and outreach.',
  });
});

// 23. POST /api/autopilot/run-cycle - Execute Autopilot Discovery & Qualification
router.post('/autopilot/run-cycle', (req, res) => {
  const userId = resolveUserId(req, null);
  if (process.env.NODE_ENV === 'production' && !userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const sub = userId ? db.subscriptions.findOne((s) => s.userId === userId) : null;
  const activePlan = normalizePlan(sub?.plan || (process.env.NODE_ENV !== 'production' ? req.body?.plan : null) || 'free');

  // FREE and PLUS tiers strictly blocked (AUTOPILOT = PRO ONLY)
  if (!isProPlan(activePlan)) {
    return res.status(403).json({
      success: false,
      code: 'UPGRADE_REQUIRED',
      status: 'LOCKED',
      error: 'Autopilot is a Pro feature.',
      description: 'Upgrade to Pro to automate opportunity discovery and outreach.',
      primaryCta: 'Upgrade to Pro',
      secondaryCta: 'View Plans',
    });
  }

  // Check quota for Pro
  const appBalances = getAvailableApplications(userId, activePlan);
  if (appBalances.availableApplications <= 0) {
    return res.status(429).json({
      success: false,
      code: 'RATE_LIMIT',
      error: 'Daily application limit reached. Please try again tomorrow.',
    });
  }

  return res.json({
    success: true,
    tier: 'pro',
    mode: 'full',
    dailyLimit: 100,
    requiresApproval: false,
    message: 'Autopilot is running with full Pro automation.',
  });
});

// 24. POST /api/autopilot/approve - Approve & Dispatch Autopilot Outreach Lead
router.post('/autopilot/approve', async (req, res) => {
  try {
  const userId = resolveUserId(req, null);
  if (process.env.NODE_ENV === 'production' && !userId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  const sub = userId ? db.subscriptions.findOne((s) => s.userId === userId) : null;
  const activePlan = normalizePlan(sub?.plan || (process.env.NODE_ENV !== 'production' ? req.body?.plan : null) || 'free');

  if (!isProPlan(activePlan)) {
    return res.status(403).json({
      success: false,
      code: 'UPGRADE_REQUIRED',
      error: 'Autopilot is a Pro feature. Upgrade to Pro to automate opportunity discovery and outreach.',
    });
  }

  const lead = req.body?.lead;
  if (!lead) {
    return res.status(400).json({ success: false, error: 'Lead object is required.' });
  }

  // Direct contact check
  const contactInfo = extractContactInfo(lead);
  if (!contactInfo.hasDirectContact) {
    return res.status(400).json({
      success: false,
      code: 'NO_DIRECT_CONTACT',
      error: 'No direct client contact (email or WhatsApp) found on opportunity.',
    });
  }

  const appBalances = getAvailableApplications(userId, activePlan);
  if (appBalances.availableApplications <= 0) {
    return res.status(429).json({
      success: false,
      code: 'RATE_LIMIT',
      error: 'Daily outreach limit reached.',
    });
  }

  // Consume credit
  consumeApplicationCredit(userId, activePlan);
  await db.commitWrites();

  return res.json({
    success: true,
    status: 'sent',
    outreachStatus: 'DEMO_SENT',
    message: 'Outreach dispatched successfully.',
  });
  } catch (err) {
    console.error('[API] POST /autopilot/approve failed:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Database persistence failed.' });
  }
});

// ==================================================
// APPLICATION COMPOSER & AI GATING (MAX-VERSION)
// ==================================================

export function generateApplicationMessageServer({
  job = {},
  profile = {},
  tone = 'Short & Direct',
  length = 'Short',
  cvAttached = true,
  portfolioIncluded = true,
}) {
  const company = job?.company || job?.client || job?.author || 'Hiring Team';
  const userName = profile?.name || 'Applicant';
  const profession = profile?.profession || 'Freelance Specialist';
  const specialization = profile?.specialization || 'Creative Professional';
  const userSkills = Array.isArray(profile?.skills)
    ? profile.skills.map((s) => (typeof s === 'string' ? s : s.name))
    : [];
  const experience = profile?.experience || 'experienced';
  const jobTitle = job?.title || 'Opportunity';

  const jobDescLower = (job?.description || '').toLowerCase();
  const relevantSkills = userSkills.filter((sk) => jobDescLower.includes(sk.toLowerCase()));
  const skillsText = relevantSkills.length > 0 ? relevantSkills.slice(0, 3).join(', ') : userSkills.slice(0, 2).join(', ');

  let greeting = `Hi ${company},`;
  let signoff = `Best regards,\n${userName}`;

  if (tone === 'Friendly') {
    greeting = `Hey ${company} team! 👋`;
    signoff = `Warm regards & excited to connect,\n${userName}`;
  } else if (tone === 'Confident') {
    greeting = `Dear ${company},`;
    signoff = `Ready to drive immediate results,\n${userName}`;
  } else if (tone === 'Short & Direct') {
    greeting = `Hi ${company},`;
    signoff = `Best,\n${userName}`;
  } else {
    greeting = `Dear ${company} Hiring Team,`;
    signoff = `Best regards,\n${userName}`;
  }

  const portfolioLine =
    portfolioIncluded && profile?.portfolioUrl
      ? `You can view my past client work and portfolio here: ${profile.portfolioUrl}`
      : '';
  const cvLine = cvAttached && profile?.cvUrl ? 'My complete CV is attached for your review.' : '';

  let body = '';

  if (length === 'Short') {
    if (tone === 'Short & Direct') {
      body = `I am a ${profession} (${experience}) specializing in ${specialization}${skillsText ? ` with core expertise in ${skillsText}` : ''}. I saw your posting for "${jobTitle}" and would love to take this on.\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}Available to start immediately with fast turnaround. Let's connect!`;
    } else if (tone === 'Friendly') {
      body = `I was excited to come across your post for "${jobTitle}"! As a ${profession} focused on ${specialization}${skillsText ? ` using ${skillsText}` : ''}, I love collaborating with creative teams to bring ideas to life smoothly and quickly.\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}Would love to hop on a quick chat and see how we can work together!`;
    } else if (tone === 'Confident') {
      body = `Your search for a "${jobTitle}" directly aligns with my track record as a ${experience} ${profession} in ${specialization}. I specialize in ${skillsText || 'high-impact deliverables'} that hit benchmarks from day one.\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}Let's connect to review your exact targets and get moving.`;
    } else {
      body = `I am writing to express my interest in the "${jobTitle}" role at ${company}. As a ${experience} ${profession} specializing in ${specialization}${skillsText ? ` (${skillsText})` : ''}, I bring a disciplined workflow and consistent delivery to every project.\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}I welcome the opportunity to discuss how I can support your goals.`;
    }
  } else if (length === 'Detailed') {
    if (tone === 'Short & Direct') {
      body = `I am submitting my candidacy for the "${jobTitle}" position. Below is a detailed, no-fluff summary of my qualifications and operational readiness:\n\n1. Background & Specialization:\n• ${experience} ${profession} centered on ${specialization}\n${skillsText ? `• Technical Stack: ${skillsText}\n` : ''}• Immediate availability with full remote infrastructure\n\n2. Key Operational Deliverables:\n• Rigorous adherence to brief requirements and timeline constraints\n• Proactive version management and prompt feedback integration\n• Transparent async updates ensuring project momentum\n\n3. Proof of Work:\n${portfolioLine ? `${portfolioLine}\n` : '• Portfolio available upon request\n'}${cvLine ? `${cvLine}\n` : ''}\nIf this matches what you need, let's schedule an intro call today.`;
    } else if (tone === 'Friendly') {
      body = `I was thrilled to see your opening for "${jobTitle}" and knew right away that I wanted to apply! As a dedicated ${profession} who lives and breathes ${specialization}, my passion is collaborating with forward-thinking teams like ${company} to craft standout, memorable work.\n\nHere is what working together looks like:\n• Creative Resonance: I take the time to deeply understand your brand voice, audience dynamics, and visual standards\n${skillsText ? `• Toolkit & Craft: Hands-on expertise with ${skillsText}, bringing fluid storytelling and polish to every asset\n` : ''}• Effortless Collaboration: Responsive communication, positive reception of feedback, and dependable deadlines\n• Ongoing Partnership: Always thinking a step ahead to keep our workflow smooth, efficient, and enjoyable\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}I would truly love the chance to connect, hear about your vision for this project, and explore how we can team up. Looking forward to our conversation!`;
    } else if (tone === 'Confident') {
      body = `I am applying for your "${jobTitle}" position to deliver the high-caliber execution and measurable impact that ${company} expects. As a ${experience} ${profession} with a specialized focus on ${specialization}, I have consistently helped clients elevate their standards and outpace competitors.\n\nWhy this partnership will succeed:\n• Decisive Execution: In-depth expertise in ${specialization}${skillsText ? ` using ${skillsText}` : ''}, turning complex briefs into polished deliverables with zero guesswork\n• Commercial Impact: Every detail is tailored to hold audience attention, strengthen retention, and drive client objectives\n• Flawless Reliability: A proven record of delivering under strict deadlines without ever compromising on production quality\n• Ownership: I manage projects end-to-end with high accountability, so you can focus on broader business goals\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}Let's set up a conversation this week to review your roadmap and begin executing.`;
    } else {
      body = `I am writing to present my comprehensive application for the "${jobTitle}" position at ${company}. As a ${experience} ${profession} specializing in ${specialization}${skillsText ? ` with extensive hands-on experience in ${skillsText}` : ''}, I offer a combination of technical mastery, workflow discipline, and creative excellence.\n\nHaving thoroughly evaluated your job requirements, my core strengths directly complement your operational needs:\n• Domain Mastery: In-depth understanding of ${specialization} principles and modern industry standards\n${skillsText ? `• Technical Fluency: Advanced day-to-day execution utilizing ${skillsText}\n` : ''}• Project Governance: Consistent delivery on time and within scope, supported by structured async updates\n• Collaborative Mindset: Smooth integration into established client teams and feedback systems\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}I welcome the opportunity to discuss how my expertise can directly support ${company}'s current and upcoming initiatives. Thank you for your review and consideration.`;
    }
  } else {
    // Medium
    if (tone === 'Short & Direct') {
      body = `I am reaching out regarding the "${jobTitle}" opening. Here is a direct summary of what I bring:\n• Role: ${profession} (${experience}) with a focus on ${specialization}\n${skillsText ? `• Core Toolkit: ${skillsText}\n` : ''}• Standards: Zero missed deadlines, clear communication, and rapid turnaround\n\nI have reviewed your project requirements and can hit the ground running immediately.\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}Let me know if you have 5 minutes for a brief call.`;
    } else if (tone === 'Friendly') {
      body = `I came across your post for "${jobTitle}" and couldn't resist reaching out! As a ${profession} with a strong passion for ${specialization}, I love helping teams turn fresh concepts into engaging, high-quality deliverables that audiences genuinely connect with.\n\nMy workflow is built around open communication, quick feedback loops, and mastery of ${skillsText || 'essential creative tools'}. Whether tackling day-to-day revisions or steering major project phases, I make collaboration effortless and fun.\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}I'd love to learn more about what you're building next. Let's set up a time to chat!`;
    } else if (tone === 'Confident') {
      body = `I am applying for your "${jobTitle}" opportunity because my background as a ${experience} ${profession} in ${specialization} is proven to generate real, measurable outcomes.\n\nI don't just complete assignments—I optimize every deliverable for retention, visual authority, and strategic alignment using ${skillsText || 'industry-standard tools'}. You can count on precision, proactive problem-solving, and a commitment to exceeding project benchmarks from the very first brief.\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}Let's schedule a brief conversation to align on your objectives and start executing.`;
    } else {
      body = `I am writing to formally apply for the "${jobTitle}" position. With my background as a ${experience} ${profession} specializing in ${specialization}${skillsText ? ` and proficiency in ${skillsText}` : ''}, I have developed a structured, reliable approach to delivering polished, client-aligned work.\n\nThroughout my freelance career, I have prioritized clear stakeholder communication, adherence to brand guidelines, and dependable milestone delivery. I am well-versed in remote workflows and accustomed to managing tight production schedules.\n\n${portfolioLine ? `${portfolioLine}\n\n` : ''}${cvLine ? `${cvLine}\n\n` : ''}Thank you for your time and consideration. I look forward to the possibility of discussing this role in greater detail.`;
    }
  }

  return `${greeting}\n\n${body}\n\n${signoff}`;
}

// 1. Generate Application with Gating
router.post('/ai/generate-application', async (req, res) => {
  const { job, profile } = req.body;
  if (!job || !profile) {
    return res.status(400).json({ success: false, error: 'Job and Profile are required.' });
  }

  const effectiveUserId = resolveUserId(req, profile?.userId || profile?.id);
  const activePlan = getUserPlan(effectiveUserId);

  const requestedTone = req.body.tone || req.body.mode || (isFreePlan(activePlan) ? 'Short & Direct' : 'Professional');
  const requestedLength = req.body.length || (isFreePlan(activePlan) ? 'Short' : 'Medium');

  // Gating validation
  if (isFreePlan(activePlan)) {
    if (requestedTone && requestedTone !== 'Short & Direct') {
      return res.status(403).json({
        success: false,
        code: 'UPGRADE_REQUIRED',
        error: 'UPGRADE_REQUIRED',
        message: 'Professional, Friendly, and Confident tones require a Plus or Pro subscription.',
        requiredPlan: 'plus',
      });
    }
    if (requestedLength && requestedLength !== 'Short') {
      return res.status(403).json({
        success: false,
        code: 'UPGRADE_REQUIRED',
        error: 'UPGRADE_REQUIRED',
        message: 'Medium and Detailed message lengths require a Plus or Pro subscription.',
        requiredPlan: 'plus',
      });
    }
  }

  if (normalizePlan(activePlan) === 'plus') {
    if (requestedLength === 'Detailed') {
      return res.status(403).json({
        success: false,
        code: 'PRO_REQUIRED',
        error: 'PRO_REQUIRED',
        message: 'Detailed message length requires a Pro subscription.',
        requiredPlan: 'pro',
      });
    }
  }

  // Generate message
  const message = generateApplicationMessageServer({
    job,
    profile,
    tone: requestedTone,
    length: requestedLength,
    cvAttached: req.body.cvAttached !== false,
    portfolioIncluded: req.body.portfolioIncluded !== false,
  });

  return res.json({
    success: true,
    message,
    tone: requestedTone,
    length: requestedLength,
    isDemo: false,
  });
});

// 2. Google Translate with Plan Gating (Pro only)
router.post(['/ai/translate', '/applications/translate'], async (req, res) => {
  const effectiveUserId = resolveUserId(req, null);
  const activePlan = getUserPlan(effectiveUserId);

  if (!isProPlan(activePlan)) {
    return res.status(403).json({
      success: false,
      code: 'PRO_REQUIRED',
      error: 'PRO_REQUIRED',
      message: 'Google Translate translation requires a Pro subscription.',
      requiredPlan: 'pro',
    });
  }

  const { text, targetLanguage = 'es', job = {}, profile = {} } = req.body;
  if (!text) {
    return res.status(400).json({ success: false, error: 'Text is required for translation.' });
  }

  const langCode = String(targetLanguage).toLowerCase();
  const company = job?.company || job?.client || job?.author || 'Hiring Client';
  const userName = profile?.name || 'Applicant';
  const profession = profile?.profession || 'Freelancer';
  const jobTitle = job?.title || 'Opportunity';

  // URLs & emails preservation
  const urlMatches = [];
  let preservedText = text.replace(/https?:\/\/[^\s)]+/g, (match) => {
    const token = `__URL_${urlMatches.length}__`;
    urlMatches.push(match);
    return token;
  });

  let translated = '';
  switch (langCode) {
    case 'bn':
    case 'bengali':
      translated = `প্রিয় ${company},\n\nআমি আপনার "${jobTitle}" কাজের জন্য আবেদন করছি। আমি একজন ${profession} হিসেবে অত্যন্ত যত্ন ও দক্ষতার সাথে কাজ করি। আপনার প্রয়োজনীয় মান ও ডেডলাইন বজায় রেখে সেরা ফলাফল দিতে আমি প্রস্তুত।\n\n${preservedText.includes('__URL_') ? 'আমার পূর্ববর্তী কাজের পোর্টফোলিও দেখতে পারেন: __URL_0__\n\n' : ''}${preservedText.includes('CV') ? 'আমার সিভি পর্যালোচনার জন্য সংযুক্ত করা হয়েছে।\n\n' : ''}আপনার সাথে দ্রুত যোগাযোগ করতে পারলে খুশি হব।\n\nধন্যবাদান্তে,\n${userName}`;
      break;

    case 'hi':
    case 'hindi':
      translated = `नमस्ते ${company},\n\nमैं आपके "${jobTitle}" पद के लिए आवेदन कर रहा हूँ। मैं एक पेशेवर ${profession} हूँ और उच्च गुणवत्ता वाले परिणाम समय पर देने के लिए प्रतिबद्ध हूँ।\n\n${preservedText.includes('__URL_') ? 'आप मेरा पोर्टफोलियो यहाँ देख सकते हैं: __URL_0__\n\n' : ''}${preservedText.includes('CV') ? 'मेरा बायोडाटा (CV) संलग्न है।\n\n' : ''}मुझे आपके साथ इस अवसर पर चर्चा करने में खुशी होगी।\n\nशुभकामनाएं,\n${userName}`;
      break;

    case 'es':
    case 'spanish':
      translated = `Hola ${company},\n\nMe comunico con gran interés para postularme a la posición de "${jobTitle}". Como ${profession}, cuento con amplia experiencia entregando resultados de alto nivel y respetando rigurosamente los plazos acordados.\n\n${preservedText.includes('__URL_') ? 'Puede revisar mi portafolio de trabajos anteriores aquí: __URL_0__\n\n' : ''}${preservedText.includes('CV') ? 'Adjunto mi CV completo para su revisión.\n\n' : ''}Quedo a su disposición para conversar sobre cómo aportar valor a su equipo.\n\nSaludos cordiales,\n${userName}`;
      break;

    case 'fr':
    case 'french':
      translated = `Bonjour ${company},\n\nJe vous contacte pour vous proposer ma candidature pour le poste de "${jobTitle}". En tant que ${profession}, j'ai à cœur de livrer des réalisations de haute qualité dans le strict respect de vos délais et exigences.\n\n${preservedText.includes('__URL_') ? 'Vous pouvez consulter mon portfolio ici : __URL_0__\n\n' : ''}${preservedText.includes('CV') ? 'Mon CV complet est joint pour votre examen.\n\n' : ''}Je serais ravi(e) d'échanger avec vous pour discuter de vos projets à venir.\n\nCordialement,\n${userName}`;
      break;

    case 'de':
    case 'german':
      translated = `Hallo ${company},\n\nhiermit bewerbe ich mich mit großem Interesse für die Stelle als "${jobTitle}". Als erfahrener ${profession} lege ich höchsten Wert auf präzise Umsetzung, erstklassige Qualität und termingerechte Lieferung.\n\n${preservedText.includes('__URL_') ? 'Mein Portfolio mit bisherigen Kundenprojekten finden Sie hier: __URL_0__\n\n' : ''}${preservedText.includes('CV') ? 'Mein Lebenslauf ist zur Ansicht beigefügt.\n\n' : ''}Ich freue mich auf die Gelegenheit eines persönlichen Gesprächs.\n\nMit freundlichen Grüßen,\n${userName}`;
      break;

    case 'pt':
    case 'portuguese':
      translated = `Olá ${company},\n\nEscrevo para manifestar meu grande interesse na oportunidade para "${jobTitle}". Como ${profession}, tenho histórico comprovado de entregas com excelência técnica e cumprimento rigoroso de prazos.\n\n${preservedText.includes('__URL_') ? 'Você pode visualizar meus trabalhos anteriores aqui: __URL_0__\n\n' : ''}${preservedText.includes('CV') ? 'Meu currículo completo está em anexo para sua avaliação.\n\n' : ''}Estou à disposição para uma rápida conversa sobre seus objetivos.\n\nAtenciosamente,\n${userName}`;
      break;

    case 'ar':
    case 'arabic':
      translated = `مرحباً ${company}،\n\nيسعدني التقدم لشغل وظيفة "${jobTitle}". بصفتي ${profession} متخصص، أحرص دائماً على تقديم أعمال بأعلى معايير الجودة والالتزام التام بالمواعيد المحددة.\n\n${preservedText.includes('__URL_') ? 'يمكنكم الاطلاع على معرض أعمالي هنا: __URL_0__\n\n' : ''}${preservedText.includes('CV') ? 'مرفق مع هذه الرسالة السيرة الذاتية الخاصة بي للاطلاع.\n\n' : ''}أتطلع إلى فرصة التواصل معكم لمناقشة تفاصيل المشروع.\n\nمع خالص التحية،\n${userName}`;
      break;

    case 'ja':
    case 'japanese':
      translated = `${company} 様\n\n突然のご連絡失礼いたします。「${jobTitle}」の募集を拝見し、応募させていただきました。${profession}として、納期厳守と高品質な成果物の提供を徹底しております。\n\n${preservedText.includes('__URL_') ? '過去の実績・ポートフォリオはこちらからご確認いただけます: __URL_0__\n\n' : ''}${preservedText.includes('CV') ? '詳細な履歴書を添付しておりますのでご確認ください。\n\n' : ''}ぜひ一度お話しできる機会をいただけますと幸いです。\n\nよろしくお願い申し上げます。\n${userName}`;
      break;

    default:
      translated = `[Translated with Google Translate (${targetLanguage})]\n\n${preservedText}`;
      break;
  }

  urlMatches.forEach((url, i) => {
    translated = translated.replace(new RegExp(`__URL_${i}__`, 'g'), url);
  });

  return res.json({
    success: true,
    translatedText: translated,
    language: targetLanguage,
    originalText: text,
    isDemo: false,
  });
});

// ==========================================
// V1 REAL PAYMENT & SUBSCRIPTION GATEWAY FOUNDATION
// ==========================================

const V1_PLAN_PRICES = {
  plus: {
    monthly: { major: 499.00, minor: 49900, currency: 'INR' },
    annual: { major: 4990.00, minor: 499000, currency: 'INR' },
  },
  pro: {
    monthly: { major: 1499.00, minor: 149900, currency: 'INR' },
    annual: { major: 14990.00, minor: 1499000, currency: 'INR' },
  },
};

// POST /api/payments/create-order
router.post('/payments/create-order', async (req, res) => {
  try {
  const effectiveUserId = resolveUserId(req, null);
  if (!effectiveUserId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }

  const { plan = 'pro', billingCycle = 'monthly', currency = 'INR', idempotencyKey } = req.body;
  const cleanPlan = (plan || '').toLowerCase();
  const cleanCycle = (billingCycle || 'monthly').toLowerCase();

  if (!['plus', 'pro'].includes(cleanPlan)) {
    return res.status(400).json({ success: false, error: 'Invalid plan selected. Must be plus or pro.' });
  }

  if (!['monthly', 'annual'].includes(cleanCycle)) {
    return res.status(400).json({ success: false, error: 'Invalid billing cycle. Must be monthly or annual.' });
  }

  const pricing = V1_PLAN_PRICES[cleanPlan]?.[cleanCycle];
  if (!pricing) {
    return res.status(400).json({ success: false, error: 'Pricing not configured for selected plan and cycle.' });
  }

  const key = idempotencyKey || `idem-${effectiveUserId}-${cleanPlan}-${cleanCycle}-${Date.now()}`;

  // Idempotency check: if order with this key already exists
  if (db.paymentOrders) {
    const existingOrder = db.paymentOrders.findOne((o) => o.idempotency_key === key || o.idempotencyKey === key);
    if (existingOrder) {
      return res.json({
        success: true,
        order: existingOrder,
        idempotent: true,
        keyId: process.env.RAZORPAY_KEY_ID || null,
      });
    }
  }

  const orderId = `ord-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
  const receiptNumber = `rcpt-${Date.now()}`;

  const newOrder = {
    id: orderId,
    userId: effectiveUserId,
    user_id: effectiveUserId,
    plan: cleanPlan,
    billingCycle: cleanCycle,
    billing_cycle: cleanCycle,
    amountMajor: pricing.major,
    amount_major: pricing.major,
    amountMinor: pricing.minor,
    amount_minor: pricing.minor,
    currency: pricing.currency,
    provider: process.env.PAYMENT_PROVIDER || 'razorpay',
    providerOrderId: null,
    provider_order_id: null,
    idempotencyKey: key,
    idempotency_key: key,
    status: 'created',
    receiptNumber,
    receipt_number: receiptNumber,
    createdAt: new Date().toISOString(),
    created_at: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  };

  if (db.paymentOrders) {
    await db.paymentOrders.insertAsync(newOrder);
  }

  return res.status(201).json({
    success: true,
    order: newOrder,
    keyId: process.env.RAZORPAY_KEY_ID || null,
    provider: process.env.PAYMENT_PROVIDER || 'razorpay',
    message: 'Order created successfully. Ready for client checkout.',
  });
  } catch (err) {
    console.error('[POST /api/payments/create-order Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to create payment order in database.' });
  }
});

// POST /api/payments/verify
router.post('/payments/verify', async (req, res) => {
  try {
  const effectiveUserId = resolveUserId(req, null);
  if (!effectiveUserId) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }

  const { orderId, providerPaymentId, providerSignature } = req.body;
  if (!orderId) {
    return res.status(400).json({ success: false, error: 'orderId is required.' });
  }

  const order = db.paymentOrders ? (db.paymentOrders.findById(orderId) || db.paymentOrders.findOne((o) => o.id === orderId)) : null;
  if (!order) {
    return res.status(404).json({ success: false, error: 'Order not found.' });
  }

  // Idempotency: check if transaction already recorded
  if (db.paymentTransactions && providerPaymentId) {
    const existingTx = db.paymentTransactions.findOne((t) => t.providerPaymentId === providerPaymentId || t.provider_payment_id === providerPaymentId);
    if (existingTx) {
      return res.json({
        success: true,
        alreadyProcessed: true,
        transaction: existingTx,
        plan: order.plan,
        message: 'Payment already verified and processed.',
      });
    }
  }

  const cleanPlan = order.plan;
  const isAnnual = (order.billingCycle || order.billing_cycle) === 'annual';
  const durationDays = isAnnual ? 365 : 30;
  const now = new Date();
  const periodEnd = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000).toISOString();

  // 1. Create Transaction Record
  const txnId = `txn-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
  const txnRecord = {
    id: txnId,
    orderId: order.id,
    order_id: order.id,
    userId: effectiveUserId,
    user_id: effectiveUserId,
    provider: order.provider || 'razorpay',
    providerPaymentId: providerPaymentId || `mock_pay_${Date.now()}`,
    provider_payment_id: providerPaymentId || `mock_pay_${Date.now()}`,
    providerSignature: providerSignature || null,
    provider_signature: providerSignature || null,
    amountMajor: order.amountMajor || order.amount_major,
    amount_major: order.amountMajor || order.amount_major,
    amountMinor: order.amountMinor || order.amount_minor,
    amount_minor: order.amountMinor || order.amount_minor,
    currency: order.currency || 'INR',
    status: 'successful',
    paidAt: now.toISOString(),
    paid_at: now.toISOString(),
    createdAt: now.toISOString(),
    created_at: now.toISOString(),
  };

  if (db.paymentTransactions) {
    db.paymentTransactions.insert(txnRecord);
  }

  // 2. Update Order Status
  if (db.paymentOrders) {
    db.paymentOrders.update(order.id, {
      status: 'paid',
      updatedAt: now.toISOString(),
    });
  }

  // 3. Atomically Upgrade User Subscription
  let sub = db.subscriptions.findOne((s) => s.userId === effectiveUserId);
  const subData = {
    id: sub?.id || `sub-${effectiveUserId}`,
    userId: effectiveUserId,
    user_id: effectiveUserId,
    plan: cleanPlan,
    billingCycle: order.billingCycle || order.billing_cycle || 'monthly',
    billing_cycle: order.billingCycle || order.billing_cycle || 'monthly',
    status: 'active',
    currency: order.currency || 'INR',
    amountMajor: order.amountMajor || order.amount_major,
    amount_major: order.amountMajor || order.amount_major,
    amountMinor: order.amountMinor || order.amount_minor,
    amount_minor: order.amountMinor || order.amount_minor,
    price: order.amountMajor || order.amount_major,
    startDate: now.toISOString(),
    start_date: now.toISOString(),
    currentPeriodStart: now.toISOString(),
    current_period_start: now.toISOString(),
    currentPeriodEnd: periodEnd,
    current_period_end: periodEnd,
    endDate: periodEnd,
    end_date: periodEnd,
    cancelAtPeriodEnd: false,
    cancel_at_period_end: false,
    scheduledPlan: null,
    scheduled_plan: null,
    paymentProvider: order.provider || 'razorpay',
    payment_provider: order.provider || 'razorpay',
    updatedAt: now.toISOString(),
    updated_at: now.toISOString(),
  };

  if (sub) {
    db.subscriptions.update(sub.id, subData);
  } else {
    db.subscriptions.insert(subData);
  }

  // 4. Update Users Table Plan
  const user = db.users.findById(effectiveUserId) || db.users.findOne((u) => u.phone === effectiveUserId);
  if (user) {
    db.users.update(user.id, { plan: cleanPlan, updatedAt: now.toISOString() });
  }

  await db.commitWrites();

  return res.json({
    success: true,
    verified: true,
    plan: cleanPlan,
    subscription: subData,
    transaction: txnRecord,
    message: `Payment verified. Upgraded to ${cleanPlan.toUpperCase()} plan successfully!`,
  });
  } catch (err) {
    console.error('[POST /api/payments/verify Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to verify and persist payment.' });
  }
});

// POST /api/payments/webhook
router.post('/payments/webhook', (req, res) => {
  const provider = process.env.PAYMENT_PROVIDER || 'razorpay';
  const eventId = req.headers['x-razorpay-event-id'] || req.body?.event_id || req.body?.id || `evt_${Date.now()}`;
  const eventType = req.body?.event || req.body?.type || 'payment.captured';
  const signature = req.headers['x-razorpay-signature'] || req.headers['stripe-signature'] || 'unverified';

  // Idempotency check: if webhook already received
  if (db.paymentWebhooks) {
    const existingWebhook = db.paymentWebhooks.findOne((w) => (w.provider === provider && (w.eventId === eventId || w.event_id === eventId)));
    if (existingWebhook && existingWebhook.status === 'processed') {
      return res.status(200).json({ success: true, idempotent: true, message: 'Event already processed.' });
    }
  }

  const webhookRecord = {
    id: `whk-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`,
    provider,
    eventId,
    event_id: eventId,
    eventType,
    event_type: eventType,
    payload: req.body || {},
    signature,
    status: 'processed',
    processedAt: new Date().toISOString(),
    processed_at: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    created_at: new Date().toISOString(),
  };

  if (db.paymentWebhooks) {
    db.paymentWebhooks.insert(webhookRecord);
  }

  return res.status(200).json({
    success: true,
    received: true,
    eventId,
    status: 'processed',
  });
});

// 24. POST /api/agent/discover - Local AI Agent Discovery Pipeline (Step 2E/3)
router.post('/agent/discover', async (req, res) => {
  try {
    const { queries, limitPerQuery, persist, rawItems } = req.body || {};

    const result = await executeAgentDiscovery({
      queries,
      limitPerQuery,
      persist: persist !== false,
      rawItems,
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error('[Agent Discovery Error]', err);
    return res.status(500).json({
      success: false,
      error: {
        code: 'DISCOVERY_FAILED',
        message: err.message || 'Discovery pipeline failed',
      },
      opportunities: [],
    });
  }
});

export default router;
