import { randomInt } from 'node:crypto';

export async function sendSmsOtp(phone, env = process.env, request = fetch) {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_PHONE_NUMBER: from } = env;
  if (!sid || !token || !from) return null;

  const code = String(randomInt(1000, 10000));
  const response = await request(
    'https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(sid) + '/Messages.json',
    {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + token).toString('base64') },
      body: new URLSearchParams({
        From: from, To: phone,
        Body: 'Your verification code is ' + code + '. It expires in 10 minutes.',
      }),
      signal: AbortSignal.timeout(10000),
    }
  );
  const message = await response.json();
  if (!response.ok || !message.sid || ['failed', 'undelivered', 'canceled'].includes(message.status)) {
    throw new Error('SMS rejected (HTTP ' + response.status + ')');
  }
  return code;
}
