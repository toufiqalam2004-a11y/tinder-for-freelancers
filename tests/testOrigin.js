const request = globalThis.fetch;
globalThis.fetch = (input, options) => {
  if (typeof input === 'string' && /^http:\/\/localhost:5000(\/|$)/.test(input)) {
    input = input.replace('http://localhost:5000', process.env.TEST_API_ORIGIN);
  }
  return request(input, options);
};
