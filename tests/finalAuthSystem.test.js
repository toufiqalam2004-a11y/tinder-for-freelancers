import test from 'node:test';
import assert from 'node:assert';
import { db } from '../server/database.js';

const BASE_URL = 'http://localhost:5000';

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('FINAL AUTHENTICATION SYSTEM SPECIFICATION TESTS (1-17)', async (t) => {
  const randomSuffix = Math.floor(10000000 + Math.random() * 90000000);
  const rawNumberA = `98${randomSuffix}`;
  const phoneA = `+91${rawNumberA}`;
  const deviceA = `device-test-alpha-${Date.now()}`;
  const deviceB = `device-test-beta-${Date.now()}`;

  const randomSuffixB = Math.floor(10000000 + Math.random() * 90000000);
  const rawNumberB = `97${randomSuffixB}`;
  const phoneB = `+91${rawNumberB}`;

  let userAId = null;
  let userBId = null;
  let userAToken = null;
  let userBToken = null;

  // TEST 1: Phone Normalization & Validation
  await t.test('Test 1: Server strictly normalizes phone numbers into E.164 format', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/check-phone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ countryCode: '+91', localNumber: rawNumberA }),
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(res.data.phone, phoneA);
    assert.strictEqual(res.data.exists, false);
  });

  // TEST 2: CAPTCHA Requirement before OTP
  await t.test('Test 2: Requesting OTP without CAPTCHA token returns 400 CAPTCHA_REQUIRED', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        countryCode: '+91',
        localNumber: rawNumberA,
        mode: 'signup',
        // No captchaToken provided
      }),
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.code, 'CAPTCHA_REQUIRED');
    assert.strictEqual(res.data.error, 'Please complete the CAPTCHA.');
  });

  // TEST 3: CAPTCHA Failure handling
  await t.test('Test 3: Requesting OTP with invalid CAPTCHA token returns 400 CAPTCHA_FAILED', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        countryCode: '+91',
        localNumber: rawNumberA,
        mode: 'signup',
        captchaToken: 'invalid',
      }),
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.code, 'CAPTCHA_FAILED');
  });

  // TEST 4: Login Mode Existence Check (Account Not Found)
  await t.test('Test 4: Login with non-existent phone returns 404 ACCOUNT_NOT_FOUND without sending OTP', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        countryCode: '+91',
        localNumber: rawNumberA,
        mode: 'login',
        captchaToken: 'turnstile-local-verified-test',
      }),
    });
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.data.code, 'ACCOUNT_NOT_FOUND');
    assert.strictEqual(res.data.error, 'No account found with this number.');
    assert.strictEqual(res.data.phone, phoneA);
  });

  // TEST 5: Sign Up Mode with New Number Sends OTP
  await t.test('Test 5: Sign Up with non-existent phone succeeds and sends OTP', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        countryCode: '+91',
        localNumber: rawNumberA,
        mode: 'signup',
        captchaToken: 'turnstile-local-verified-test',
        deviceId: deviceA,
      }),
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(res.data.isDemo, true);
  });

  // TEST 6: Verify Demo OTP & Create User A with Device Binding
  await t.test('Test 6: Verify OTP creates User A and binds device A', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phoneA,
        code: '1234',
        deviceId: deviceA,
      }),
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.ok(res.data.user);
    assert.strictEqual(res.data.user.phone, phoneA);
    assert.strictEqual(res.data.user.isNewUser, true);
    userAId = res.data.user.id;
    userAToken = res.data.token;
    assert.ok(userAToken, 'userAToken must be returned');

    // Check device binding in DB
    const binding = db.deviceBindings.findOne((b) => b.deviceId === deviceA || b.id === deviceA);
    assert.ok(binding);
    assert.strictEqual(binding.boundPhone, phoneA);
    assert.strictEqual(binding.boundAccountId, userAId);
  });

  // TEST 7: OTP Replay Prevention (OTP invalidated after use)
  await t.test('Test 7: OTP cannot be reused after verification', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phoneA,
        code: '1234',
        deviceId: deviceA,
      }),
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
  });

  // TEST 8: Sign Up with Existing User Denied (ACCOUNT_ALREADY_EXISTS)
  await t.test('Test 8: Sign Up with existing phone returns 409 ACCOUNT_ALREADY_EXISTS', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        countryCode: '+91',
        localNumber: rawNumberA,
        mode: 'signup',
        captchaToken: 'turnstile-local-verified-test',
      }),
    });
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.data.code, 'ACCOUNT_ALREADY_EXISTS');
    assert.strictEqual(res.data.error, 'An account already exists with this number.');
    assert.strictEqual(res.data.phone, phoneA);
  });

  // TEST 9: Login Mode with Existing User Sends OTP
  await t.test('Test 9: Login mode with existing user succeeds and sends OTP', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '61000', // advance past 60s cooldown
      },
      body: JSON.stringify({
        countryCode: '+91',
        localNumber: rawNumberA,
        mode: 'login',
        captchaToken: 'turnstile-local-verified-test',
        deviceId: deviceA,
      }),
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
  });

  // TEST 10: Single Account Identity: Login Reconnects to Exact Same User A (No Duplication)
  await t.test('Test 10: User A logs in again -> exact same user ID is resolved, no duplicates created', async () => {
    const res = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phoneA,
        code: '1234',
        deviceId: deviceA,
      }),
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(res.data.user.id, userAId);
    assert.strictEqual(res.data.user.isNewUser, false);

    // Verify exactly one user record exists in db for this phone
    const usersWithPhone = db.users.findAll((u) => u.phone === phoneA);
    assert.strictEqual(usersWithPhone.length, 1);
  });

  // TEST 11: Same Device, Same Account: Authenticates immediately without restriction
  await t.test('Test 11: Same account on same device is always permitted immediately', async () => {
    // Re-verify immediately on deviceA
    const sendRes = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '125000',
      },
      body: JSON.stringify({
        phone: phoneA,
        mode: 'login',
        captchaToken: 'turnstile-local-verified-test',
      }),
    });
    assert.strictEqual(sendRes.status, 200);

    const verifyRes = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '125000',
      },
      body: JSON.stringify({
        phone: phoneA,
        code: '1234',
        deviceId: deviceA,
      }),
    });
    assert.strictEqual(verifyRes.status, 200);
    assert.strictEqual(verifyRes.data.user.id, userAId);
  });

  // TEST 12: Create User B on separate Device B
  await t.test('Test 12: Create User B on Device B', async () => {
    const sendRes = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phoneB,
        mode: 'signup',
        captchaToken: 'turnstile-local-verified-test',
        deviceId: deviceB,
      }),
    });
    assert.strictEqual(sendRes.status, 200);

    const verifyRes = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phoneB,
        code: '1234',
        deviceId: deviceB,
      }),
    });
    assert.strictEqual(verifyRes.status, 200);
    assert.ok(verifyRes.data.user);
    userBId = verifyRes.data.user.id;
    assert.notStrictEqual(userBId, userAId);
  });

  // TEST 13: Device Account Switching: User B logs in immediately on Device A without 72h lock
  await t.test('Test 13: User B logs into Device A immediately with valid OTP without 72h cooldown', async () => {
    // Send OTP for User B
    const sendRes = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '190000',
      },
      body: JSON.stringify({
        phone: phoneB,
        mode: 'login',
        captchaToken: 'turnstile-local-verified-test',
      }),
    });
    assert.strictEqual(sendRes.status, 200);

    // Verify OTP on Device A (which was previously bound to User A!)
    // Must succeed immediately with 200 (NO 72-hour wait or DEVICE_COOLDOWN_ACTIVE)
    const verifyRes = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '190000', // only a few minutes elapsed since User A login
      },
      body: JSON.stringify({
        phone: phoneB,
        code: '1234',
        deviceId: deviceA,
      }),
    });
    assert.strictEqual(verifyRes.status, 200);
    assert.strictEqual(verifyRes.data.success, true);
    assert.ok(verifyRes.data.token);
    assert.strictEqual(verifyRes.data.user.id, userBId);
    assert.strictEqual(verifyRes.data.user.phone, phoneB);
    assert.notStrictEqual(verifyRes.data.code, 'DEVICE_COOLDOWN_ACTIVE');
    userBToken = verifyRes.data.token;

    // Verify Device A is immediately rebound to User B
    const binding = db.deviceBindings.findOne((b) => b.deviceId === deviceA || b.id === deviceA);
    assert.ok(binding);
    assert.strictEqual(binding.boundAccountId, userBId);
    assert.strictEqual(binding.boundPhone, phoneB);
  });

  // TEST 14: Account Isolation and Bidirectional Switching on Same Device
  await t.test('Test 14: Account isolation on same device & seamless switch back to User A', async () => {
    // 1. Verify User B session isolation: User B creates an application
    const appBRes = await fetchJson(`${BASE_URL}/api/applications`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${userBToken}`,
      },
      body: JSON.stringify({
        id: `app-test-user-b-${Date.now()}`,
        jobId: 'job-builtin-reddit-1',
        status: 'applied',
        appliedAt: new Date().toISOString(),
      }),
    });
    assert.strictEqual(appBRes.status, 200);

    // 2. User A fetches applications: User A must NOT see User B's application
    const userAApps = await fetchJson(`${BASE_URL}/api/applications`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${userAToken}`,
      },
    });
    assert.strictEqual(userAApps.status, 200);
    const leakedToA = (userAApps.data.applications || []).some((a) => a.userId === userBId);
    assert.strictEqual(leakedToA, false, 'User A must not see User B applications');

    // 3. User B fetches applications: User B must see only their own application
    const userBApps = await fetchJson(`${BASE_URL}/api/applications`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${userBToken}`,
      },
    });
    assert.strictEqual(userBApps.status, 200);
    const hasBApp = (userBApps.data.applications || []).some((a) => a.userId === userBId);
    assert.strictEqual(hasBApp, true, 'User B must see their own application');

    // 4. Seamlessly switch Device A BACK to User A immediately (no 72h wait)
    const sendOtpBack = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '260000',
      },
      body: JSON.stringify({
        phone: phoneA,
        mode: 'login',
        captchaToken: 'turnstile-local-verified-test',
      }),
    });
    assert.strictEqual(sendOtpBack.status, 200);

    const verifyBack = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '260000',
      },
      body: JSON.stringify({
        phone: phoneA,
        code: '1234',
        deviceId: deviceA,
      }),
    });
    assert.strictEqual(verifyBack.status, 200);
    assert.strictEqual(verifyBack.data.user.id, userAId);
    assert.notStrictEqual(verifyBack.data.code, 'DEVICE_COOLDOWN_ACTIVE');

    // Device A binding is rebound to User A
    const bindingBack = db.deviceBindings.findOne((b) => b.deviceId === deviceA || b.id === deviceA);
    assert.strictEqual(bindingBack.boundAccountId, userAId);
    assert.strictEqual(bindingBack.boundPhone, phoneA);
  });

  // TEST 15: Brute Force Protection (5 Failed Attempts Invalidates OTP)
  await t.test('Test 15: Max 5 failed OTP attempts invalidates OTP record', async () => {
    const randomSuffixC = Math.floor(10000000 + Math.random() * 90000000);
    const phoneC = `+9196${randomSuffixC}`;

    const sendRes = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phoneC,
        mode: 'signup',
        captchaToken: 'turnstile-local-verified-test',
      }),
    });
    assert.strictEqual(sendRes.status, 200);

    // Attempt 1-4 with wrong code
    for (let i = 1; i <= 4; i++) {
      const failRes = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneC, code: '9999' }),
      });
      assert.strictEqual(failRes.status, 400);
      assert.strictEqual(failRes.data.remainingAttempts, 5 - i);
    }

    // Attempt 5 with wrong code -> Invalidates OTP
    const fifthRes = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phoneC, code: '9999' }),
    });
    assert.strictEqual(fifthRes.status, 429);
    assert.ok(fifthRes.data.error.includes('Too many failed attempts'));

    // Even with the correct code now, it is invalidated
    const lockedRes = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phoneC, code: '1234' }),
    });
    assert.strictEqual(lockedRes.status, 400);
  });

  // TEST 16: Rate Limiting: 60-Second Cooldown on OTP Requests
  await t.test('Test 16: OTP requests enforce 60s cooldown for the same phone number', async () => {
    const randomSuffixD = Math.floor(10000000 + Math.random() * 90000000);
    const phoneD = `+9195${randomSuffixD}`;

    const firstRes = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phoneD,
        mode: 'signup',
        captchaToken: 'turnstile-local-verified-test',
      }),
    });
    assert.strictEqual(firstRes.status, 200);

    // Immediate second request without clock advancement
    const secondRes = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phoneD,
        mode: 'signup',
        captchaToken: 'turnstile-local-verified-test',
      }),
    });
    assert.strictEqual(secondRes.status, 429);
    assert.strictEqual(secondRes.data.cooldownActive, true);
    assert.ok(secondRes.data.remainingSeconds > 0);
  });

  // TEST 17: OTP Expiration after 10 Minutes
  await t.test('Test 17: OTP code expires after 10 minutes', async () => {
    const randomSuffixE = Math.floor(10000000 + Math.random() * 90000000);
    const phoneE = `+9194${randomSuffixE}`;

    const sendRes = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phoneE,
        mode: 'signup',
        captchaToken: 'turnstile-local-verified-test',
      }),
    });
    assert.strictEqual(sendRes.status, 200);

    // Verify after 11 minutes (660,000 ms)
    const verifyRes = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '660000',
      },
      body: JSON.stringify({
        phone: phoneE,
        code: '1234',
      }),
    });
    assert.strictEqual(verifyRes.status, 400);
    assert.ok(verifyRes.data.error.includes('expired'));
  });

  // TEST 18: Bidirectional Account Switching on Same Device Without Delay
  await t.test('Test 18: Account X and Account Y can switch back and forth on the same device without 72h cooldown', async () => {
    const sharedDeviceId = `dev-shared-${Date.now()}`;
    const phoneX = `+9193${Math.floor(10000000 + Math.random() * 90000000)}`;
    const phoneY = `+9192${Math.floor(10000000 + Math.random() * 90000000)}`;

    // 1. User X registers on shared device
    await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phoneX, mode: 'signup', captchaToken: 'turnstile-local-verified-test' }),
    });
    const verifyX = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phoneX, code: '1234', deviceId: sharedDeviceId }),
    });
    assert.strictEqual(verifyX.status, 200);
    const userXId = verifyX.data.user.id;

    // 2. User Y immediately logs in / registers on the same shared device (ZERO wait time)
    await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phoneY, mode: 'signup', captchaToken: 'turnstile-local-verified-test' }),
    });
    const verifyY = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phoneY, code: '1234', deviceId: sharedDeviceId }),
    });
    assert.strictEqual(verifyY.status, 200, 'User Y must be able to authenticate on same device without 72h delay');
    assert.notStrictEqual(verifyY.data.code, 'DEVICE_COOLDOWN_ACTIVE');
    const userYId = verifyY.data.user.id;
    assert.notStrictEqual(userXId, userYId);

    // 3. User X switches back to the same shared device (advance past phone-level 60s cooldown)
    const sendOtpXAgain = await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '65000',
      },
      body: JSON.stringify({ phone: phoneX, mode: 'login', captchaToken: 'turnstile-local-verified-test' }),
    });
    assert.strictEqual(sendOtpXAgain.status, 200);

    const verifyXAgain = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-clock-skew': '65000',
      },
      body: JSON.stringify({ phone: phoneX, code: '1234', deviceId: sharedDeviceId }),
    });
    assert.strictEqual(verifyXAgain.status, 200, 'User X must be able to switch back on same device without 72h delay');
    assert.strictEqual(verifyXAgain.data.user.id, userXId);
    assert.notStrictEqual(verifyXAgain.data.code, 'DEVICE_COOLDOWN_ACTIVE');
  });

  // TEST 19: Invalid OTP Rejected with HTTP 400 and NEVER Returns DEVICE_COOLDOWN_ACTIVE
  await t.test('Test 19: Invalid OTP is rejected with 400 and never returns DEVICE_COOLDOWN_ACTIVE', async () => {
    const phoneZ = `+9191${Math.floor(10000000 + Math.random() * 90000000)}`;
    const devZ = `dev-test-${Date.now()}`;

    await fetchJson(`${BASE_URL}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phoneZ, mode: 'signup', captchaToken: 'turnstile-local-verified-test' }),
    });

    const badVerify = await fetchJson(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phoneZ, code: '0000', deviceId: devZ }),
    });
    assert.strictEqual(badVerify.status, 400);
    assert.notStrictEqual(badVerify.data.code, 'DEVICE_COOLDOWN_ACTIVE');
    assert.ok(badVerify.data.error.includes('Invalid verification code'));
  });

  // TEST 20: Device ID Alone Cannot Authenticate or Bypass OTP
  await t.test('Test 20: Device ID alone cannot bypass authentication or access protected routes', async () => {
    const fakeDevId = `dev-rogue-${Date.now()}`;

    // Attempt to access protected endpoint using only x-device-id header without Authorization Bearer token
    const res = await fetchJson(`${BASE_URL}/api/sources`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-device-id': fakeDevId,
      },
      body: JSON.stringify({ platform: 'reddit', url: 'https://reddit.com/r/freelance' }),
    });
    assert.strictEqual(res.status, 401, 'Request with only x-device-id must be rejected with 401 Unauthorized');
    assert.strictEqual(res.data.success, false);
    assert.ok(res.data.error.includes('Authentication required'));
  });

  // TEST 21: Unauthenticated DELETE and PATCH requests are strictly rejected with 401
  await t.test('Test 21: Unauthenticated DELETE and PATCH requests are rejected with 401 Unauthorized', async () => {
    const testAppId = `app-unauth-test-${Date.now()}`;
    db.applications.insert({
      id: testAppId,
      jobId: `job-unauth-${Date.now()}`,
      userId: userAId,
      title: 'Senior Frontend Architect',
      company: 'Secured Corp',
      status: 'applied',
      notes: 'Initial unauth test notes',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    try {
      // 1. DELETE without token
      const deleteRes = await fetchJson(`${BASE_URL}/api/applications/${testAppId}`, {
        method: 'DELETE',
      });
      assert.strictEqual(deleteRes.status, 401, 'Unauthenticated DELETE must return 401');
      assert.strictEqual(deleteRes.data.success, false);
      assert.ok(deleteRes.data.error.includes('Authentication required'));
      assert.ok(db.applications.findById(testAppId), 'Application must not be deleted by unauthenticated request');

      // 2. PATCH without token
      const patchRes = await fetchJson(`${BASE_URL}/api/applications/${testAppId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'interview', notes: 'Should not apply' }),
      });
      assert.strictEqual(patchRes.status, 401, 'Unauthenticated PATCH must return 401');
      assert.strictEqual(patchRes.data.success, false);
      assert.ok(patchRes.data.error.includes('Authentication required'));
      assert.strictEqual(db.applications.findById(testAppId).status, 'applied', 'Status must remain unchanged');
    } finally {
      db.applications.delete(testAppId);
    }
  });

  // TEST 22: Supplying another user's ID in headers, query, or body cannot bypass authentication
  await t.test('Test 22: Untrusted x-user-id, ?userId=, or body.userId cannot bypass authentication', async () => {
    const testAppId = `app-spoof-test-${Date.now()}`;
    db.applications.insert({
      id: testAppId,
      jobId: `job-spoof-${Date.now()}`,
      userId: userAId,
      title: 'Full Stack Engineer',
      company: 'Fintech Corp',
      status: 'applied',
      notes: 'Original note',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    try {
      // 1. DELETE with x-user-id header but no Bearer token
      const delWithHeader = await fetchJson(`${BASE_URL}/api/applications/${testAppId}`, {
        method: 'DELETE',
        headers: { 'x-user-id': userAId },
      });
      assert.strictEqual(delWithHeader.status, 401, 'DELETE with spoofed x-user-id must return 401');
      assert.ok(db.applications.findById(testAppId), 'App must not be deleted');

      // 2. DELETE with query parameter ?userId= but no Bearer token
      const delWithQuery = await fetchJson(`${BASE_URL}/api/applications/${testAppId}?userId=${userAId}`, {
        method: 'DELETE',
      });
      assert.strictEqual(delWithQuery.status, 401, 'DELETE with spoofed ?userId= must return 401');
      assert.ok(db.applications.findById(testAppId), 'App must not be deleted');

      // 3. PATCH with body.userId and x-user-id but no Bearer token
      const patchWithSpoof = await fetchJson(`${BASE_URL}/api/applications/${testAppId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': userAId,
        },
        body: JSON.stringify({ userId: userAId, status: 'interview', notes: 'Spoofed update' }),
      });
      assert.strictEqual(patchWithSpoof.status, 401, 'PATCH with spoofed body/header must return 401');
      assert.strictEqual(db.applications.findById(testAppId).status, 'applied');
    } finally {
      db.applications.delete(testAppId);
    }
  });

  // TEST 23: User A cannot modify User B's application (IDOR on PATCH returns 403 without data leakage)
  await t.test('Test 23: User A cannot modify User B application via PATCH (403 Forbidden without data leakage)', async () => {
    const appBId = `app-user-b-${Date.now()}`;
    db.applications.insert({
      id: appBId,
      jobId: `job-b-${Date.now()}`,
      userId: userBId,
      title: 'Secret Lead Developer at Confidential Inc',
      company: 'Confidential Inc',
      status: 'applied',
      notes: 'Private notes belonging exclusively to User B',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    try {
      const patchRes = await fetchJson(`${BASE_URL}/api/applications/${appBId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userAToken}`,
          'x-user-id': userBId, // Attempt header spoofing alongside User A token
        },
        body: JSON.stringify({
          status: 'interview',
          notes: 'Malicious modification by User A',
          userId: userBId,
        }),
      });

      assert.strictEqual(patchRes.status, 403, 'Cross-user modification must return 403 Forbidden');
      assert.strictEqual(patchRes.data.success, false);
      assert.strictEqual(patchRes.data.error, 'Access denied. You do not own this application.');

      // Verify no private data from User B is returned in the error response
      assert.strictEqual(patchRes.data.application, undefined, 'Must not return application data');
      assert.strictEqual(patchRes.data.title, undefined);
      assert.strictEqual(patchRes.data.notes, undefined);

      // Verify DB record remained intact
      const appInDb = db.applications.findById(appBId);
      assert.strictEqual(appInDb.status, 'applied', 'Status must remain applied');
      assert.strictEqual(appInDb.notes, 'Private notes belonging exclusively to User B');
    } finally {
      db.applications.delete(appBId);
    }
  });

  // TEST 24: User A cannot delete User B's application (IDOR on DELETE returns 403)
  await t.test('Test 24: User A cannot delete User B application via DELETE (403 Forbidden)', async () => {
    const appBId = `app-user-b-del-${Date.now()}`;
    db.applications.insert({
      id: appBId,
      jobId: `job-b-del-${Date.now()}`,
      userId: userBId,
      title: 'Protected Opportunity',
      company: 'Fortress Systems',
      status: 'applied',
      notes: 'Should never be deleted by User A',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    try {
      const delRes = await fetchJson(`${BASE_URL}/api/applications/${appBId}?userId=${userBId}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${userAToken}`,
          'x-user-id': userBId,
        },
      });

      assert.strictEqual(delRes.status, 403, 'Cross-user delete must return 403 Forbidden');
      assert.strictEqual(delRes.data.success, false);
      assert.strictEqual(delRes.data.error, 'Access denied. You do not own this application.');

      // Verify record still exists in DB
      assert.ok(db.applications.findById(appBId), 'User B application must still exist in DB');
    } finally {
      db.applications.delete(appBId);
    }
  });

  // TEST 25: Authenticated owner can perform allowed updates via PATCH
  await t.test('Test 25: Authenticated owner can update allowed fields (status, notes, statusNote)', async () => {
    const appAId = `app-user-a-valid-${Date.now()}`;
    db.applications.insert({
      id: appAId,
      jobId: `job-a-valid-${Date.now()}`,
      userId: userAId,
      title: 'Full Stack React Engineer',
      company: 'Growth Labs',
      status: 'applied',
      notes: 'Initial note',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    try {
      const patchRes = await fetchJson(`${BASE_URL}/api/applications/${appAId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userAToken}`,
        },
        body: JSON.stringify({
          status: 'interview',
          statusNote: 'First round interview with CTO scheduled',
          notes: 'Review system design and state management patterns',
        }),
      });

      assert.strictEqual(patchRes.status, 200, 'Owner PATCH must succeed with 200 OK');
      assert.strictEqual(patchRes.data.success, true);
      assert.ok(patchRes.data.application);
      assert.strictEqual(patchRes.data.application.status, 'interview');
      assert.strictEqual(patchRes.data.application.statusNote, 'First round interview with CTO scheduled');
      assert.strictEqual(patchRes.data.application.notes, 'Review system design and state management patterns');

      // Verify persistence in DB
      const inDb = db.applications.findById(appAId);
      assert.strictEqual(inDb.status, 'interview');
      assert.strictEqual(inDb.statusNote, 'First round interview with CTO scheduled');
      assert.ok(Array.isArray(inDb.statusHistory));
      assert.strictEqual(inDb.statusHistory[0].status, 'interview');
    } finally {
      db.applications.delete(appAId);
    }
  });

  // TEST 26: PATCH strictly validates status whitelist and disallowed status transitions
  await t.test('Test 26: PATCH rejects invalid status and disallowed status transitions with 400', async () => {
    const appAId = `app-user-a-trans-${Date.now()}`;
    db.applications.insert({
      id: appAId,
      jobId: `job-a-trans-${Date.now()}`,
      userId: userAId,
      title: 'Staff Engineer',
      company: 'Enterprise Corp',
      status: 'interview',
      notes: 'Currently in interview stage',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    try {
      // 1. Invalid status value
      const badStatusRes = await fetchJson(`${BASE_URL}/api/applications/${appAId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userAToken}`,
        },
        body: JSON.stringify({ status: 'invalid_nonexistent_status' }),
      });
      assert.strictEqual(badStatusRes.status, 400, 'Unknown status must return 400 Bad Request');
      assert.ok(badStatusRes.data.error.includes('Invalid application status'));

      // 2. Disallowed transition: interview -> draft
      const badTransRes = await fetchJson(`${BASE_URL}/api/applications/${appAId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userAToken}`,
        },
        body: JSON.stringify({ status: 'draft' }),
      });
      assert.strictEqual(badTransRes.status, 400, 'Invalid transition must return 400 Bad Request');
      assert.ok(badTransRes.data.error.includes('Invalid status transition'));

      // 3. Status remains unchanged in DB
      const inDb = db.applications.findById(appAId);
      assert.strictEqual(inDb.status, 'interview');
    } finally {
      db.applications.delete(appAId);
    }
  });

  // TEST 27: PATCH protects immutable fields (id, userId, jobId cannot be overwritten)
  await t.test('Test 27: PATCH ignores immutable fields and protects record ownership', async () => {
    const appAId = `app-user-a-immut-${Date.now()}`;
    const origJobId = `job-a-immut-${Date.now()}`;
    db.applications.insert({
      id: appAId,
      jobId: origJobId,
      userId: userAId,
      title: 'DevOps Lead',
      company: 'Cloud Corp',
      status: 'applied',
      notes: 'Initial DevOps note',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    try {
      const patchRes = await fetchJson(`${BASE_URL}/api/applications/${appAId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userAToken}`,
        },
        body: JSON.stringify({
          notes: 'Updated DevOps note safely',
          id: 'tampered-id-1234',
          userId: userBId, // Attempt to reassign ownership
          jobId: 'tampered-job-5678',
        }),
      });

      assert.strictEqual(patchRes.status, 200);
      assert.strictEqual(patchRes.data.application.notes, 'Updated DevOps note safely');

      // Verify immutable fields in DB remained unaltered
      const inDb = db.applications.findById(appAId);
      assert.ok(inDb);
      assert.strictEqual(inDb.id, appAId, 'Application ID must not change');
      assert.strictEqual(inDb.userId, userAId, 'Application owner userId must remain User A');
      assert.strictEqual(inDb.jobId, origJobId, 'Job ID must not change');
      assert.strictEqual(db.applications.findById('tampered-id-1234'), undefined);
    } finally {
      db.applications.delete(appAId);
    }
  });

  // TEST 28: Authenticated owner can delete their own application
  await t.test('Test 28: Authenticated owner can delete/unsave their application', async () => {
    const appAId = `app-user-a-del-${Date.now()}`;
    db.applications.insert({
      id: appAId,
      jobId: `job-a-del-${Date.now()}`,
      userId: userAId,
      title: 'Contract Rust Developer',
      company: 'Web3 Systems',
      status: 'saved',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const delRes = await fetchJson(`${BASE_URL}/api/applications/${appAId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${userAToken}`,
      },
    });

    assert.strictEqual(delRes.status, 200, 'Owner DELETE must return 200 OK');
    assert.strictEqual(delRes.data.success, true);
    assert.strictEqual(delRes.data.deletedId, appAId);
    assert.strictEqual(db.applications.findById(appAId), undefined, 'Application must be removed from DB');
  });

  // TEST 29: Authenticated request for non-existent application returns 404 Not Found
  await t.test('Test 29: Non-existent application returns 404 Not Found on DELETE and PATCH', async () => {
    const nonExistentId = `app-ghost-${Date.now()}`;

    const delRes = await fetchJson(`${BASE_URL}/api/applications/${nonExistentId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${userAToken}`,
      },
    });
    assert.strictEqual(delRes.status, 404);
    assert.strictEqual(delRes.data.success, false);
    assert.strictEqual(delRes.data.error, 'Application not found.');

    const patchRes = await fetchJson(`${BASE_URL}/api/applications/${nonExistentId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`,
      },
      body: JSON.stringify({ status: 'interview' }),
    });
    assert.strictEqual(patchRes.status, 404);
    assert.strictEqual(patchRes.data.success, false);
    assert.strictEqual(patchRes.data.error, 'Application not found.');
  });
});

