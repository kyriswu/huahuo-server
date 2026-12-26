const {test} = require('node:test');
const assert = require('node:assert/strict');
const {isSiteUrl, webOrigin} = require('../dist/links');
const origin = 'https://example.org';

test('the website owns its routes, including new routes and query strings', () => {
  for (const path of ['/', '/services', '/workspace/42?view=list#today']) {
    assert.equal(isSiteUrl(origin + path, origin), true);
  }
});

test('navigation stays on the configured HTTP(S) origin', () => {
  for (const url of ['https://example.org.invalid/', 'https://example.org:8443/', 'http://example.org/',
    'https://user@example.org/', 'file:///tmp/test', 'javascript:void(0)', 'blob:https://example.org/id', 'bad']) {
    assert.equal(isSiteUrl(url, origin), false);
  }
});

test('packaging requires an explicit HTTPS origin, HTTP is for local development only', () => {
  assert.equal(webOrigin(origin + '/', true), origin);
  assert.equal(webOrigin('http://127.0.0.1:4175', false), 'http://127.0.0.1:4175');
  for (const url of [undefined, 'http://127.0.0.1:4175', origin + '/app', 'https://user@example.org']) {
    assert.throws(() => webOrigin(url, true));
  }
});
