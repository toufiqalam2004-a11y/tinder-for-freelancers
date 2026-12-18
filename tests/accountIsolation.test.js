import test from 'node:test';
import assert from 'node:assert/strict';

test('different calling codes keep separate accounts, profiles and subscriptions', async () => {
  assert.ok(process.env.TEST_API_ORIGIN);
  const call = async (path, body, token) => {
    const response = await fetch(process.env.TEST_API_ORIGIN + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? {Authorization: 'Bearer ' + token} : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    assert.equal(response.ok, true, data.error);
    return data;
  };
  const signup = async phone => {
    const result = await call('auth/send-otp', {phone, mode:'signup', captchaToken:'test'});
    assert.equal(result.isDemo, true);
    return call('auth/verify-otp', {phone, code:result.demoCode});
  };
  const a = await signup('+919123456782');
  const b = await signup('+449123456782');
  assert.notEqual(a.user.id, b.user.id);
  const first = await call('profile', {name:'First',email:'first@example.com'},a.token);
  const second = await call('profile', {id:first.profile.id, userId:a.user.id, phone:a.user.phone, name:'Second', email:'second@example.com'}, b.token);
  assert.equal(second.profile.userId,b.user.id);
  assert.equal(second.profile.phone,b.user.phone);
  assert.equal((await call('profile',null,a.token)).profile.email,'first@example.com');
  const sub = await call('subscription?userId=' + a.user.id, null, b.token);
  assert.equal(sub.subscription.userId,b.user.id);
});
