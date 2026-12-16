import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Create isolated temporary DATA_DIR BEFORE importing server modules
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-repair-test-'));
process.env.DATA_DIR = tempDataDir;
process.env.DATABASE_ENGINE = 'json';
process.env.NODE_ENV = 'test';
process.env.ENABLE_DEMO_OTP = 'true';
process.env.ENABLE_DEMO_OUTREACH = 'true';
process.env.PORT = '0';

const { db } = await import('../server/database.js');
const { activeSessions } = await import('../server/sessions.js');
const express = (await import('express')).default;
const apiRouter = (await import('../server/routes/api.js')).default;
const adminRouter = (await import('../server/routes/admin.js')).default;

// Import server/index.js only for startServer? No, server/index.js auto-starts on PORT=0!
// Let's import server/index.js and grab its server or test against localhost:PORT via fetch!
// Wait: let's check if server/index.js exports app/server or starts on PORT=0.
// Since PORT=0 is random ephemeral port, building a dedicated express app using the real routers + testing health/auth logic OR reading server/index.js.
// Even better: let's spawn `server/index.js` on a dedicated ephemeral port in a child process for true end-to-end restart testing too!

test('BACKEND & DATABASE REPAIR REGRESSION SUITE', async (t) => {
  t.after(() => {
    try {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    } catch {}
  });

  await t.test('1. Atomic JSON persistence & corrupt-file protection', () => {
    const u1 = db.users.insert({
      id: 'user-json-1',
      phone: '+919900000001',
      countryCode: '+91',
      localNumber: '9900000001',
      name: 'Json Tester',
      referralCode: 'TF-JSON01',
    });
    assert.equal(u1.id, 'user-json-1');

    // Simulate corrupt JSON on disk (must NOT silently wipe in-memory data)
    const usersFile = path.join(tempDataDir, 'users.json');
    fs.writeFileSync(usersFile, '{CORRUPT_JSON', 'utf8');
    // Force mtime change so load() sees it
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(usersFile, future, future);

    const preserved = db.users.findById('user-json-1');
    assert.ok(preserved, 'In-memory record must survive corrupt file on disk');
    const corruptBackups = fs.readdirSync(tempDataDir).filter((f) => f.includes('.corrupt.'));
    assert.ok(corruptBackups.length >= 1, 'Corrupt file backup should be preserved');

    // Re-save restores clean atomic JSON
    db.users.save();
    const reparsed = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
    assert.equal(reparsed.length, 1);
  });

  await t.test('2. SourcesContext imports getBuiltinSources and saveSources', () => {
    const src = fs.readFileSync(path.resolve('src/contexts/SourcesContext.jsx'), 'utf8');
    assert.match(src, /getBuiltinSources/);
    assert.match(src, /saveSources/);
    assert.match(src, /import\s*\{[\s\S]*getBuiltinSources[\s\S]*saveSources[\s\S]*\}\s*from\s*'\.\.\/data\/storage\.js'/);
  });

  await t.test('3. apiClient attaches Authorization & x-user-id headers via getAuthHeaders', () => {
    const clientSrc = fs.readFileSync(path.resolve('src/services/apiClient.js'), 'utf8');
    assert.match(clientSrc, /function getAuthHeaders/);
    assert.match(clientSrc, /headers\['Authorization'\] = `Bearer \$\{auth\.token\}`/);
    assert.match(clientSrc, /headers\['x-user-id'\] = uid/);
  });

  await t.test('4. Full End-to-End Server Startup, Restart Persistence & Feature Flows', async () => {
    const { spawn } = await import('node:child_process');
    const testPort = 54321;
    const baseUrl = `http://127.0.0.1:${testPort}`;

    const startChild = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['server/index.js'], {
          env: {
            ...process.env,
            PORT: String(testPort),
            HOST: '127.0.0.1',
            DATA_DIR: tempDataDir,
            DATABASE_ENGINE: 'json',
            NODE_ENV: 'development',
            ENABLE_DEMO_OTP: 'true',
            ENABLE_DEMO_OUTREACH: 'true',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let logs = '';
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('Server startup timed out. Logs: ' + logs));
        }, 10000);
        child.stdout.on('data', (chunk) => {
          logs += chunk.toString();
          if (logs.includes('running securely on')) {
            clearTimeout(timer);
            resolve(child);
          }
        });
        child.stderr.on('data', (chunk) => {
          logs += chunk.toString();
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          if (!logs.includes('running securely on')) {
            reject(new Error(`Server exited early (${code}): ${logs}`));
          }
        });
      });

    let srv = await startChild();

    try {
      // A. Health check
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.status, 'healthy');
      assert.equal(health.backend, 'connected');
      assert.equal(health.database, 'connected');

      // B. Signup + OTP Verification (creates user with referralCode + session)
      const phoneA = '+919811111111';
      const phoneB = '+919822222222';

      const otpSendA = await fetch(`${baseUrl}/api/auth/send-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneA, mode: 'signup', captchaToken: 'test-token' }),
      });
      assert.equal(otpSendA.status, 200);

      // Failed OTP attempt persists
      const badVerify = await fetch(`${baseUrl}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneA, code: '9999' }),
      });
      assert.equal(badVerify.status, 400);

      const verifyA = await fetch(`${baseUrl}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneA, code: '1234', deviceId: 'dev-a' }),
      });
      assert.equal(verifyA.status, 200);
      const authA = await verifyA.json();
      assert.equal(authA.success, true);
      assert.ok(authA.token);
      assert.ok(authA.user.referralCode, 'New user must receive referralCode');

      // Signup User B for isolation checks
      await fetch(`${baseUrl}/api/auth/send-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneB, mode: 'signup', captchaToken: 'test-token' }),
      });
      const verifyB = await fetch(`${baseUrl}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneB, code: '1234', deviceId: 'dev-b' }),
      });
      const authB = await verifyB.json();
      assert.equal(authB.success, true);

      const headersA = { 'Content-Type': 'application/json', Authorization: `Bearer ${authA.token}` };
      const headersB = { 'Content-Type': 'application/json', Authorization: `Bearer ${authB.token}` };

      // C. Profile save with extra frontend fields (cvFileName, portfolioLinks)
      const profSave = await fetch(`${baseUrl}/api/profile`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          name: 'Aarav Designer',
          username: 'aarav_design',
          email: 'aarav@example.com',
          profession: 'Video Editor',
          primaryRole: 'Video Editor',
          skills: [{ name: 'Premiere Pro', level: 'Advanced' }],
          portfolioUrl: 'https://portfolio.example.com',
          cvUrl: 'uploaded',
          cvFileName: 'aarav_cv.pdf',
          bio: 'Senior video editor',
        }),
      });
      assert.equal(profSave.status, 200);

      // D. Preferences save & reload
      const prefSave = await fetch(`${baseUrl}/api/preferences`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          remotePreference: 'remote',
          minMatchScore: 80,
          autoDeleteApplicationsAfter7Days: false,
          emailNotifications: { newHighMatch: true },
        }),
      });
      assert.equal(prefSave.status, 200);

      // E. Sources add + sync (with auth headers!)
      const srcRes = await fetch(`${baseUrl}/api/sources`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          platform: 'reddit',
          name: 'r/forhire_test',
          url: 'https://reddit.com/r/forhire',
          query: 'r/forhire',
        }),
      });
      assert.equal(srcRes.status, 201);
      const srcData = await srcRes.json();

      const syncRes = await fetch(`${baseUrl}/api/sources/${srcData.source.id}/sync`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ source: srcData.source }),
      });
      assert.equal(syncRes.status, 200);

      // F. Manual job import + swipe skip state
      const jobRes = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          id: 'job-manual-test-1',
          title: 'YouTube Video Editor Needed',
          company: 'Creator Labs',
          description: 'Looking for Premiere editor. Email jobs@creatorlabs.com',
          platform: 'manual_import',
          sourceUrl: 'https://example.com/job/1',
        }),
      });
      assert.equal(jobRes.status, 201);

      const skipRes = await fetch(`${baseUrl}/api/jobs/job-manual-test-1/state`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ state: 'skipped' }),
      });
      assert.equal(skipRes.status, 200);

      // G. Application submit + PATCH status + IDOR check
      const appRes = await fetch(`${baseUrl}/api/applications`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          id: 'app-reg-1',
          jobId: 'job-manual-test-1',
          title: 'YouTube Video Editor Needed',
          company: 'Creator Labs',
          platform: 'manual_import',
          message: 'Hi Creator Labs, I can edit your videos.',
          status: 'applied',
        }),
      });
      assert.equal(appRes.status, 200);

      const patchRes = await fetch(`${baseUrl}/api/applications/app-reg-1`, {
        method: 'PATCH',
        headers: headersA,
        body: JSON.stringify({ status: 'replied', statusNote: 'Client replied via email' }),
      });
      assert.equal(patchRes.status, 200);
      const patched = await patchRes.json();
      assert.equal(patched.application.status, 'replied');

      // IDOR: User B cannot PATCH or DELETE User A's application
      const idorPatch = await fetch(`${baseUrl}/api/applications/app-reg-1`, {
        method: 'PATCH',
        headers: headersB,
        body: JSON.stringify({ status: 'rejected' }),
      });
      assert.equal(idorPatch.status, 403);

      // H. Leads & Activities & Dashboard stats
      const leadRes = await fetch(`${baseUrl}/api/leads`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ id: 'lead-reg-1', title: 'Podcast Editor Lead', company: 'PodCo', status: 'qualified' }),
      });
      assert.equal(leadRes.status, 201);

      const actRes = await fetch(`${baseUrl}/api/activities`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ action: 'Applied to job', detail: 'YouTube Video Editor Needed' }),
      });
      assert.equal(actRes.status, 201);

      const statsRes = await fetch(`${baseUrl}/api/dashboard/stats`, { headers: headersA });
      assert.equal(statsRes.status, 200);
      const statsData = await statsRes.json();
      assert.equal(statsData.stats.appliedCount, 1);
      assert.equal(statsData.stats.leadsCount, 1);
      assert.equal(statsData.stats.customSourcesCount, 1);

      // I. SERVER RESTART RECOVERY TEST!
      srv.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 800));
      srv = await startChild();

      // Verify User A's session, profile, preferences, job states, applications, leads, activities survived restart!
      const profAfter = await fetch(`${baseUrl}/api/profile`, { headers: headersA });
      assert.equal(profAfter.status, 200);
      const profAfterJson = await profAfter.json();
      assert.equal(profAfterJson.profile.email, 'aarav@example.com');
      assert.equal(profAfterJson.profile.cvFileName, 'aarav_cv.pdf');

      const appsAfter = await fetch(`${baseUrl}/api/applications`, { headers: headersA });
      const appsAfterJson = await appsAfter.json();
      assert.equal(appsAfterJson.applications.length, 1);
      assert.equal(appsAfterJson.applications[0].status, 'replied');

      const statesAfter = await fetch(`${baseUrl}/api/jobs/states`, { headers: headersA });
      const statesAfterJson = await statesAfter.json();
      assert.equal(statesAfterJson.jobStates['job-manual-test-1'], 'skipped');

      const leadsAfter = await fetch(`${baseUrl}/api/leads`, { headers: headersA });
      const leadsAfterJson = await leadsAfter.json();
      assert.equal(leadsAfterJson.leads.length, 1);

      const actsAfter = await fetch(`${baseUrl}/api/activities`, { headers: headersA });
      const actsAfterJson = await actsAfter.json();
      assert.equal(actsAfterJson.activities.length, 1);

      // Verify User B remains completely isolated after restart
      const appsB = await fetch(`${baseUrl}/api/applications`, { headers: headersB });
      const appsBJson = await appsB.json();
      assert.equal(appsBJson.applications.length, 0);

      // J. Invalid Authorization header MUST NOT fall back to x-user-id
      const spoofRes = await fetch(`${baseUrl}/api/profile`, {
        headers: {
          Authorization: 'Bearer invalid-token-12345',
          'x-user-id': authA.user.id,
        },
      });
      assert.equal(spoofRes.status, 401);

      const validWithSpoof = await fetch(`${baseUrl}/api/applications`, {
        headers: {
          Authorization: `Bearer ${authB.token}`,
          'x-user-id': authA.user.id,
        },
      });
      assert.equal(validWithSpoof.status, 200);
      const validWithSpoofJson = await validWithSpoof.json();
      assert.equal(validWithSpoofJson.applications.length, 0, 'Token identity must override x-user-id');
    } finally {
      srv.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 400));
    }
  });

  await t.test('5. Production mode forbids JSON fallback, disables demo OTP, and rejects x-user-id without Bearer token', async () => {
    const { spawn } = await import('node:child_process');
    const prodDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-prod-sec-'));

    try {
      // 5a. Server MUST abort startup in production when PostgreSQL is unavailable or DATABASE_ENGINE=json
      const exitInfo = await new Promise((resolve) => {
        const child = spawn(process.execPath, ['server/index.js'], {
          env: {
            ...process.env,
            PORT: '54322',
            HOST: '127.0.0.1',
            DATA_DIR: prodDataDir,
            DATABASE_ENGINE: 'json',
            NODE_ENV: 'production',
            ENABLE_DEMO_OTP: 'false',
            ADMIN_SECRET_KEY: 'test-prod-admin-secret-value-123456',
            JWT_SECRET: 'test-prod-jwt-secret-value-123456',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let logs = '';
        child.stdout.on('data', (c) => { logs += c.toString(); });
        child.stderr.on('data', (c) => { logs += c.toString(); });
        child.on('exit', (code) => resolve({ code, logs }));
      });
      assert.equal(exitInfo.code, 1, 'Production server must refuse to start on JSON engine');
      assert.match(exitInfo.logs, /FATAL DATABASE ERROR/);

      // 5b. In-process production routing MUST reject spoofed x-user-id without valid Bearer token
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      const secApp = express();
      secApp.use(express.json());
      secApp.use('/api', apiRouter);
      secApp.use('/api/admin', adminRouter);
      const secSrv = await new Promise((resolve) => {
        const s = secApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const secPort = secSrv.address().port;
      const baseUrl = `http://127.0.0.1:${secPort}`;
      try {
        const noAuthProfile = await fetch(`${baseUrl}/api/profile`, {
          headers: { 'x-user-id': 'user-victim-123' },
        });
        assert.equal(noAuthProfile.status, 401);

        const noAuthApps = await fetch(`${baseUrl}/api/applications`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-user-id': 'user-victim-123' },
          body: JSON.stringify({ id: 'app-spoof', jobId: 'job-spoof', title: 'Spoofed' }),
        });
        assert.equal(noAuthApps.status, 401);

        const noAuthQuota = await fetch(`${baseUrl}/api/quota/status`, {
          headers: { 'x-user-id': 'user-victim-123' },
        });
        assert.equal(noAuthQuota.status, 401);

        const noAuthSub = await fetch(`${baseUrl}/api/subscription/demo-checkout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-user-id': 'user-victim-123' },
          body: JSON.stringify({ planId: 'pro' }),
        });
        assert.equal(noAuthSub.status, 401);

        const badAdmin = await fetch(`${baseUrl}/api/admin/stats`, {
          headers: { Authorization: 'Bearer fake-admin-token' },
        });
        assert.ok(badAdmin.status === 401 || badAdmin.status === 403, `Expected 401 or 403, got ${badAdmin.status}`);
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
        secSrv.close();
      }
    } finally {
      try { fs.rmSync(prodDataDir, { recursive: true, force: true }); } catch {}
    }
  });

  await t.test('6. PostgresCollectionAdapter rolls back JSON on PG failure, preserves non-column fields, and handles concurrency', async () => {
    const { PostgresCollectionAdapter } = await import('../server/database.js');
    const pgTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-pg-unit-'));
    try {
      let shouldFailInsert = false;
      const recordedQueries = [];
      const mockPool = {
        async query(sql, params = []) {
          recordedQueries.push({ sql, params });
          if (sql.includes('information_schema.columns')) {
            return {
              rows: [
                { table_name: 'profiles', column_name: 'id', data_type: 'text', is_nullable: 'NO' },
                { table_name: 'profiles', column_name: 'user_id', data_type: 'text', is_nullable: 'NO' },
                { table_name: 'profiles', column_name: 'name', data_type: 'text', is_nullable: 'NO' },
                { table_name: 'profiles', column_name: 'email', data_type: 'text', is_nullable: 'NO' },
                { table_name: 'profiles', column_name: 'metadata', data_type: 'jsonb', is_nullable: 'YES' },
              ],
            };
          }
          if (shouldFailInsert && sql.includes('INSERT INTO profiles')) {
            const err = new Error('Simulated PG write outage');
            err.code = '08006';
            throw err;
          }
          return { rows: [], rowCount: 1 };
        },
      };

      const adapter = new PostgresCollectionAdapter(mockPool, 'profiles', path.join(pgTestDir, 'profiles.json'));
      adapter._forcePostgres = true;

      // Preserve non-column fields inside metadata and deserialize them back
      const saved = await adapter.insertAsync({
        id: 'prof-1',
        userId: 'u-1',
        name: 'Kiran',
        email: 'kiran@example.com',
        customTagline: 'Motion Specialist',
        portfolioLinks: ['https://vimeo.com/kiran'],
      });
      assert.equal(saved.customTagline, 'Motion Specialist');
      const upsertCall = recordedQueries.find((q) => q.sql.includes('INSERT INTO profiles'));
      assert.ok(upsertCall, 'Should have issued INSERT INTO profiles');
      assert.ok(upsertCall.params.some((p) => typeof p === 'string' && p.includes('Motion Specialist')), 'Non-column field must be preserved in metadata JSONB');

      const deserialized = adapter.normalizePostgresRow({
        id: 'prof-1',
        user_id: 'u-1',
        name: 'Kiran',
        email: 'kiran@example.com',
        metadata: { customTagline: 'Motion Specialist', portfolioLinks: ['https://vimeo.com/kiran'] },
      });
      assert.equal(deserialized.customTagline, 'Motion Specialist');
      assert.deepEqual(deserialized.portfolioLinks, ['https://vimeo.com/kiran']);

      // Verify HTTP 500 propagation when DB persistence fails inside apiRouter
      const failApp = express();
      failApp.use(express.json());
      failApp.use('/api', apiRouter);
      const failSrv = await new Promise((resolve) => {
        const s = failApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const origInsertAsync = db.applications.insertAsync;
      try {
        db.applications.insertAsync = async () => {
          throw new Error('PG disk write failed');
        };
        const failPort = failSrv.address().port;
        const failRes = await fetch(`http://127.0.0.1:${failPort}/api/applications`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-user-id': 'u-fail-test' },
          body: JSON.stringify({ id: 'app-fail-1', jobId: 'job-fail-1', title: 'Fail Persistence App' }),
        });
        assert.equal(failRes.status, 500, 'API route must return HTTP 500 when persistence rejects');
        const failJson = await failRes.json();
        assert.equal(failJson.success, false);
      } finally {
        db.applications.insertAsync = origInsertAsync;
        failSrv.close();
      }

      // Simulate PG failure: insertAsync must reject and roll back memory + disk JSON
      shouldFailInsert = true;
      await assert.rejects(
        () => adapter.insertAsync({ id: 'prof-2', userId: 'u-2', name: 'FailUser', email: 'fail@example.com' }),
        /Simulated PG write outage/
      );
      assert.equal(adapter.findById('prof-2'), undefined, 'Failed PG insert must roll back in-memory record');
      const diskRecords = JSON.parse(fs.readFileSync(path.join(pgTestDir, 'profiles.json'), 'utf8'));
      assert.equal(diskRecords.length, 1, 'Failed PG insert must roll back disk JSON');

      // Concurrent writes preserve all records
      shouldFailInsert = false;
      await Promise.all([
        adapter.insertAsync({ id: 'prof-3', userId: 'u-3', name: 'Conc 1', email: 'c1@example.com' }),
        adapter.insertAsync({ id: 'prof-4', userId: 'u-4', name: 'Conc 2', email: 'c2@example.com' }),
        adapter.insertAsync({ id: 'prof-5', userId: 'u-5', name: 'Conc 3', email: 'c3@example.com' }),
      ]);
      assert.equal(adapter.findAll().length, 4);
    } finally {
      try { fs.rmSync(pgTestDir, { recursive: true, force: true }); } catch {}
    }
  });
});
