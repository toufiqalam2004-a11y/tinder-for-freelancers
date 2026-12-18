import test from 'node:test';
import assert from 'node:assert/strict';
import { sendSmsOtp } from '../server/services/smsOtp.js';

const config = { TWILIO_ACCOUNT_SID: 'test', TWILIO_AUTH_TOKEN: 'test', TWILIO_PHONE_NUMBER: '+12025550100' };
const phone = '+12025550101';

test('missing credentials never submit an SMS', async () => {
  assert.equal(await sendSmsOtp(phone, {}, assert.fail), null);
});

test('only return the code submitted to the provider', async () => {
  let body;
  const code = await sendSmsOtp(phone, config, async (_, options) => {
    body = options.body;
    return Response.json({ sid: 'SMtest', status: 'queued' });
  });
  assert.match(code, /^[0-9]{4}$/);
  assert.equal(body.get('To'), phone);
  assert.ok(body.get('Body').includes(code));
});

test('reject failed messages, invalid responses and transport errors', async () => {
  for (const request of [
    async () => Response.json({}, { status: 403 }),
    async () => Response.json({ sid: 'SMtest', status: 'failed' }),
    async () => Response.json({}),
    async () => { throw new Error('offline'); },
  ]) await assert.rejects(sendSmsOtp(phone, config, request));
});
