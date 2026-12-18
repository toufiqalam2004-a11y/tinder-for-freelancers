import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const tests = process.argv.slice(2);
if (!tests.length) throw new Error('Specify test files');
const dir = mkdtempSync(join(tmpdir(), 'tf-tests-'));
const env = {
  ...process.env, RENDER: '', NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
  DATA_DIR: dir, DATABASE_URL: '', DATABASE_ENGINE: 'json',
  SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', ENABLE_DEMO_OTP: 'true',
  ADMIN_SECRET_KEY: 'tf-admin-secret-2026', DOTENV_CONFIG_PATH: join(dir, '.env'),
  SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', ENABLE_DEMO_OUTREACH: 'true',
};
const api = spawn(process.execPath, ['tests/testServer.js'], {env, stdio: ['ignore','inherit','inherit','ipc']});
try {
  const [port] = await Promise.race([
    once(api, 'message'),
    once(api, 'exit').then(() => { throw new Error('Test API exited before startup'); }),
  ]);
  env.TEST_API_ORIGIN = 'http://127.0.0.1:' + port;
  for (const file of tests) {
    if (file.endsWith('mainAppFinalPolish.test.js') || file.endsWith('threeWebsiteArchitecture.test.js')) {
      const jobs = Array.from({length: 10}, (_, i) => {
        const platform = ['reddit', 'youtube', 'x'][i % 3];
        return { id: 'job-builtin-' + i, title: 'Freelance editor ' + i, company: 'Studio ' + i,
          budget: 500, description: 'Edit short video clips', platform, sourceId: 'demo-src-' + platform };
      });
      writeFileSync(join(dir, 'jobs.json'), JSON.stringify(jobs));
    }
    console.log('Running', file);
    const child = spawn(process.execPath, ['--import', './tests/testOrigin.js', file], {env, stdio: 'inherit'});
    const [code] = await once(child, 'exit');
    if (code !== 0) {
      process.exitCode = 1;
      console.error('FAILED SUITE', file);
    }
  }
} finally {
  if (api.exitCode === null && api.signalCode === null) {
    api.kill();
    await once(api, 'exit');
  }
  rmSync(dir, { recursive: true, force: true });
}
