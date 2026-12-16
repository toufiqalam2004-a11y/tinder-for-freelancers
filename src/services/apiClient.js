/**
 * Backend API Client & Bridge
 * Provides secure interaction with the backend API layer.
 * Automatically falls back to Demo Mode if backend is unreachable.
 */

import { getApiBaseUrl } from '../config/apiConfig.js';

// Dynamically configurable production/development API base
const API_BASE = getApiBaseUrl();

function getAuthHeaders(extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
      const raw = localStorage.getItem('tf_auth');
      if (raw) {
        const auth = JSON.parse(raw);
        if (auth.token && !headers['Authorization']) {
          headers['Authorization'] = `Bearer ${auth.token}`;
        }
        const uid = auth.userId || auth.phone;
        if (uid && !headers['x-user-id']) {
          headers['x-user-id'] = uid;
        }
      }
      const fallbackUid = localStorage.getItem('tf_current_user_id');
      if (fallbackUid && !headers['x-user-id']) {
        headers['x-user-id'] = fallbackUid;
      }
    }
  } catch {
    // Ignore storage access errors in non-browser contexts
  }
  return headers;
}

async function requestJson(path, options = {}) {
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: getAuthHeaders(options.headers || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && data.success === undefined) {
      return { success: false, status: res.status, error: data.error || `Request failed (${res.status})`, ...data };
    }
    return data;
  } catch (err) {
    return { success: false, error: err.message };
  }
}

export const apiClient = {
  /**
   * Health Check
   */
  async getHealth() {
    try {
      const res = await fetch(`${API_BASE}/health`);
      if (!res.ok) throw new Error(`Health check failed (${res.status})`);
      return await res.json();
    } catch (err) {
      return {
        status: 'demo_fallback',
        backend: 'disconnected',
        database: 'localStorage_fallback',
        services: {
          reddit: 'not_configured',
          youtube: 'not_configured',
          x: 'not_configured',
          ai: 'not_configured',
        },
        demoFallback: true,
      };
    }
  },

  /**
   * Check if phone account exists
   */
  async checkPhone(phone, details = {}) {
    try {
      const res = await fetch(`${API_BASE}/auth/check-phone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone,
          countryCode: details.countryCode,
          localNumber: details.localNumber,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          success: false,
          error: data.error || 'Failed to check phone number.',
          exists: false,
        };
      }
      return data;
    } catch (err) {
      return { success: false, error: 'Network error checking phone', exists: false };
    }
  },

  /**
   * Request OTP with CAPTCHA and Mode Validation
   */
  async sendOtp(phone, details = {}) {
    try {
      const res = await fetch(`${API_BASE}/auth/send-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone,
          countryCode: details.countryCode,
          localNumber: details.localNumber,
          mode: details.mode,
          captchaToken: details.captchaToken,
          deviceId: details.deviceId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          success: false,
          code: data.code,
          error: data.error || (res.status === 429 ? 'Too many OTP requests. Please wait a moment.' : 'Unable to send OTP. Please try again.'),
          remainingSeconds: data.remainingSeconds,
          status: res.status,
        };
      }
      return data;
    } catch (err) {
      return { success: false, error: 'Unable to send OTP. Please try again.' };
    }
  },

  /**
   * Verify OTP with Device Binding
   */
  async verifyOtp(phone, code, details = {}) {
    try {
      const res = await fetch(`${API_BASE}/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone,
          code,
          otp: code,
          countryCode: details.countryCode,
          localNumber: details.localNumber,
          referralCode: details.referralCode,
          deviceId: details.deviceId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          success: false,
          code: data.code,
          error: data.error || (res.status === 429 ? 'Too many attempts. Please wait.' : 'Unable to verify OTP. Please try again.'),
          remainingAttempts: data.remainingAttempts,
          status: res.status,
        };
      }
      return data;
    } catch (err) {
      return { success: false, error: 'Unable to verify OTP. Please try again.' };
    }
  },

  /**
   * Invalidate session token on server
   */
  async logout(token) {
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const res = await fetch(`${API_BASE}/auth/logout`, {
        method: 'POST',
        headers,
      });
      return await res.json().catch(() => ({ success: true }));
    } catch {
      return { success: true };
    }
  },

  /**
   * Sync a Source through the backend pipeline
   */
  async syncSource(source) {
    try {
      const res = await fetch(`${API_BASE}/sources/${source.id}/sync`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ source }),
      });
      if (!res.ok) throw new Error(`Sync failed: ${res.status}`);
      return await res.json();
    } catch (err) {
      return {
        success: false,
        isDemo: true,
        error: err.message,
        addedJobs: [],
      };
    }
  },

  /**
   * Jobs & Job States APIs
   */
  createJob(job) {
    return requestJson('/jobs', { method: 'POST', body: JSON.stringify(job) });
  },

  getJobStates() {
    return requestJson('/jobs/states');
  },

  setJobState(jobId, state) {
    return requestJson(`/jobs/${encodeURIComponent(jobId)}/state`, {
      method: 'POST',
      body: JSON.stringify({ state }),
    });
  },

  /**
   * Applications APIs
   */
  getApplications() {
    return requestJson('/applications');
  },

  updateApplication(id, updates) {
    return requestJson(`/applications/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  deleteApplication(id) {
    return requestJson(`/applications/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  /**
   * Preferences APIs
   */
  getPreferences() {
    return requestJson('/preferences');
  },

  savePreferences(prefs) {
    return requestJson('/preferences', {
      method: 'POST',
      body: JSON.stringify(prefs),
    });
  },

  /**
   * Leads, Activities & Dashboard Stats APIs
   */
  getDashboardStats() {
    return requestJson('/dashboard/stats');
  },

  getLeads() {
    return requestJson('/leads');
  },

  createLead(lead) {
    return requestJson('/leads', { method: 'POST', body: JSON.stringify(lead) });
  },

  updateLead(id, updates) {
    return requestJson(`/leads/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(updates) });
  },

  deleteLead(id) {
    return requestJson(`/leads/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  getActivities() {
    return requestJson('/activities');
  },

  logActivity(activity) {
    return requestJson('/activities', { method: 'POST', body: JSON.stringify(activity) });
  },

  /**
   * Request AI application generation via server
   */
  async generateApplication({ job, profile, mode, tone, length, userId }) {
    try {
      const currentUid = userId || profile?.userId || profile?.id || localStorage.getItem('tf_current_user_id');
      const headers = { 'Content-Type': 'application/json' };
      if (currentUid) headers['x-user-id'] = currentUid;

      const res = await fetch(`${API_BASE}/ai/generate-application`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ job, profile, mode: tone || mode, tone: tone || mode, length, userId: currentUid }),
      });
      if (res.status === 403) {
        const errorData = await res.json().catch(() => ({}));
        const err = new Error(errorData.message || 'Upgrade required for this tone or length.');
        err.status = 403;
        err.code = errorData.code || errorData.error || 'UPGRADE_REQUIRED';
        throw err;
      }
      if (!res.ok) throw new Error(`AI request failed: ${res.status}`);
      return await res.json();
    } catch (err) {
      if (err.status === 403 || err.code === 'UPGRADE_REQUIRED' || err.code === 'PRO_REQUIRED') {
        throw err;
      }
      return { isDemo: true, message: null };
    }
  },

  /**
   * Google Translate Application Message Endpoint
   */
  async translateApplication({ text, targetLanguage = 'es', job, profile, userId }) {
    const currentUid = userId || profile?.userId || profile?.id || localStorage.getItem('tf_current_user_id');
    const headers = { 'Content-Type': 'application/json' };
    if (currentUid) headers['x-user-id'] = currentUid;

    const res = await fetch(`${API_BASE}/ai/translate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text, targetLanguage, job, profile, userId: currentUid }),
    });

    const data = await res.json().catch(() => ({}));
    if (res.status === 403) {
      const err = new Error(data.message || 'Google Translate is available on the Pro plan.');
      err.status = 403;
      err.code = data.code || data.error || 'PRO_REQUIRED';
      throw err;
    }
    if (!res.ok) {
      throw new Error(data.error || `Translation request failed with status ${res.status}`);
    }
    return data;
  },

  /**
   * Safe Data Migration: Sync local data into backend database
   */
  migrateData(payload) {
    return requestJson('/data/migrate', { method: 'POST', body: JSON.stringify(payload) });
  },

  /**
   * Fetch user reward status & credits
   */
  getRewardsStatus(date) {
    const q = date ? `?date=${encodeURIComponent(date)}` : '';
    return requestJson(`/rewards/status${q}`);
  },

  /**
   * Claim daily login reward (+1 application credit)
   */
  claimDailyLogin(date) {
    return requestJson('/rewards/daily-login', { method: 'POST', body: JSON.stringify({ date }) });
  },

  /**
   * Fetch referral status & unique code
   */
  getReferralsStatus() {
    return requestJson('/referrals/status');
  },

  /**
   * Claim referral code (+5 credits for new user)
   */
  claimReferral(referralCode) {
    return requestJson('/referrals/claim', { method: 'POST', body: JSON.stringify({ referralCode }) });
  },

  /**
   * Fetch rolling 8-hour quota status & balances
   */
  getQuotaStatus(userId = null) {
    const q = userId ? `?userId=${encodeURIComponent(userId)}` : '';
    return requestJson(`/quota/status${q}`);
  },

  /**
   * Process & check Free 3-day consecutive login streak
   */
  checkLoginStreak(timezone = null) {
    return requestJson('/rewards/streak-check', { method: 'POST', body: JSON.stringify({ timezone }) });
  },
};
