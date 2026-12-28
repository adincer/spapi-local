import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start, US } from './helpers.ts';

const PARTICIPATIONS = '/sellers/v1/marketplaceParticipations';
const SEARCH = '/orders/2026-01-01/orders?createdAfter=2020-01-01T00:00:00Z';

const login = async (url: string, form: Record<string, string>) => {
  const response = await fetch(`${url}/auth/o2/token`, { method: 'POST', body: new URLSearchParams(form) });
  return { status: response.status, body: (await response.json()) as any };
};
const CREDENTIALS = { grant_type: 'refresh_token', refresh_token: 'r', client_id: 'c', client_secret: 's' };

test('the published burst is allowed, then requests are throttled until the bucket refills', async (t) => {
  const { mock, call } = await start(t, { now: '2026-03-01T00:00:00Z' });
  for (let i = 0; i < 20; i++) assert.equal((await call('GET', SEARCH)).status, 200);
  const blocked = await call('GET', SEARCH);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.errors[0].code, 'QuotaExceeded');
  assert.equal(blocked.headers.get('x-amzn-ratelimit-limit'), null);
  // Other callers and other operations have their own buckets.
  assert.equal((await call('GET', SEARCH, undefined, { 'x-amz-access-token': 'someone-else' })).status, 200);
  assert.equal((await call('GET', PARTICIPATIONS)).status, 200);
  mock.clock.advance(178_000);
  assert.equal((await call('GET', SEARCH)).status, 429);
  mock.clock.advance(1_000);
  const allowed = await call('GET', SEARCH);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('x-amzn-ratelimit-limit'), '0.0056');
  assert.equal((await call('GET', SEARCH)).status, 429);
});

test('rate limits can be turned off or sped up', async (t) => {
  const off = await start(t, { rateLimits: false });
  for (let i = 0; i < 25; i++) assert.equal((await off.call('GET', SEARCH)).status, 200);
  const fast = await start(t, { rateLimits: 1000, now: '2026-03-01T00:00:00Z' });
  for (let i = 0; i < 20; i++) await fast.call('GET', SEARCH);
  assert.equal((await fast.call('GET', SEARCH)).status, 429);
  fast.mock.clock.advance(200);
  assert.equal((await fast.call('GET', SEARCH)).status, 200);
});

test('issued tokens expire after an hour and can be refreshed', async (t) => {
  const { mock, call } = await start(t, { strictAuth: true });
  const { body } = await login(mock.url, CREDENTIALS);
  assert.equal(body.expires_in, 3600);
  const use = (token: string) => call('GET', PARTICIPATIONS, undefined, { 'x-amz-access-token': token });
  assert.equal((await use(body.access_token)).status, 200);
  mock.clock.advance(3_600_000);
  const expired = await use(body.access_token);
  assert.equal(expired.status, 403);
  assert.match(expired.body.errors[0].details, /expired/);
  assert.equal((await use((await login(mock.url, CREDENTIALS)).body.access_token)).status, 200);
  assert.equal((await use('made-up')).status, 403);
});

test('a missing token is refused, and bad logins get an OAuth error', async (t) => {
  const { mock } = await start(t);
  assert.equal((await fetch(mock.url + PARTICIPATIONS)).status, 403);
  assert.equal((await login(mock.url, { ...CREDENTIALS, client_secret: '' })).body.error, 'invalid_request');
  assert.equal((await login(mock.url, { ...CREDENTIALS, grant_type: 'password' })).body.error, 'unsupported_grant_type');
});

test('faults apply to the chosen operation, the chosen number of times', async (t) => {
  const { call } = await start(t);
  const add = (fault: unknown) => call('POST', '/_local/faults', fault);
  assert.equal((await add({ type: 'server-error', operation: 'getMarketplaceParticipations', after: 1, times: 2 })).status, 201);
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await call('GET', PARTICIPATIONS)).status);
  assert.deepEqual(statuses, [200, 500, 500, 200]);
  for (const [type, status] of [['throttle', 429], ['unavailable', 503], ['expired-token', 403]] as const) {
    await add({ type, times: 1 });
    assert.equal((await call('GET', PARTICIPATIONS)).status, status);
  }
  assert.equal((await add({ type: 'explode' })).status, 400);
  assert.equal((await add({ type: 'throttle', operation: 'getOrdrs' })).status, 400);
});

test('a fault can delay or drop a response', async (t) => {
  const { mock, call } = await start(t);
  mock.addFault({ type: 'latency', delayMs: 80, times: 1 });
  const begin = performance.now();
  assert.equal((await call('GET', PARTICIPATIONS)).status, 200);
  assert.ok(performance.now() - begin >= 75);
  mock.addFault({ type: 'disconnect', times: 1 });
  await assert.rejects(call('GET', PARTICIPATIONS));
});

test('bad requests list every problem', async (t) => {
  const { call } = await start(t);
  const { status, body } = await call('GET', '/fba/inventory/v1/summaries?granularityType=Country');
  assert.equal(status, 400);
  assert.deepEqual(body.errors.map((e: any) => /'(\w+)'/.exec(e.message)![1]).sort(), ['granularityId', 'granularityType', 'marketplaceIds']);
  assert.equal((await call('POST', '/reports/2021-06-30/reports', { reportType: 'X' })).status, 400);
  assert.equal((await call('POST', '/reports/2021-06-30/reports')).status, 400);
  assert.equal((await call('GET', '/nothing/here')).status, 404);
});

test('typos and deprecated calls are pointed out in a header', async (t) => {
  const { call } = await start(t);
  const typo = await call('GET', `${SEARCH}&marketplaceId=${US}`);
  assert.equal(typo.status, 200);
  assert.match(typo.headers.get('x-spapi-local-warning')!, /unknown query parameter marketplaceId/);
  const old = await call('GET', `/orders/v0/orders?MarketplaceIds=${US}&CreatedAfter=2024-01-01`);
  assert.match(old.headers.get('x-spapi-local-warning')!, /deprecated/);
});

test("Amazon's own sandbox cases still answer for operations without behaviour", async (t) => {
  const { mock, call } = await start(t);
  const reply = await call('GET', PARTICIPATIONS);
  assert.equal(reply.headers.get('x-spapi-local-source'), 'model-example');
  assert.equal(mock.requests.at(-1)!.operation, 'sellers.getMarketplaceParticipations');
});

test('reset clears data, faults, limits and time', async (t) => {
  const { mock, call } = await start(t, { orders: 1, now: '2026-03-01T00:00:00Z' });
  mock.placeOrder();
  mock.addFault({ type: 'server-error' });
  await call('POST', '/_local/clock', { advance: '2h' });
  assert.equal((await call('GET', '/_local')).body.now, '2026-03-01T02:00:00.000Z');
  assert.equal((await call('POST', '/_local/reset')).status, 204);
  assert.equal((await call('GET', '/_local')).body.now, '2026-03-01T00:00:00.000Z');
  assert.equal((await call('GET', SEARCH)).body.orders.length, 1);
});
