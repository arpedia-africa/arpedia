import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { test } from 'node:test';
import {
  ascJwt,
  closestPoint,
  loadCatalogue,
  makeClient,
  parseArgs,
  playOneTimeBody,
  playSubscriptionBody,
  runApple,
  runPlay,
  runRevenueCat,
} from './store-products.mjs';

const cfg = loadCatalogue();
const quiet = { say: () => {} };

test('catalogue has 12 subscriptions and 4 consumables with the agreed prices', () => {
  assert.equal(cfg.subscriptions.length, 12);
  assert.equal(cfg.consumables.length, 4);
  const by = Object.fromEntries(cfg.subscriptions.map((s) => [s.productId, s]));
  assert.equal(by.arpedia_standard_quarterly.priceNgn, 8550);
  assert.equal(by.arpedia_avid_yearly.priceNgn, 64800);
  assert.equal(by.arpedia_mini_monthly.basePlanId, 'p1m');
  assert.equal(by.arpedia_starter_yearly.applePeriod, 'ONE_YEAR');
  assert.equal(by.arpedia_avid_monthly.groupLevel, 1);
  assert.equal(by.arpedia_mini_monthly.description, '25 reading credits every month');
  assert.deepEqual(
    cfg.consumables.map((c) => c.priceNgn),
    [500, 1000, 3000, 6000],
  );
  assert.equal(new Set([...cfg.subscriptions, ...cfg.consumables].map((p) => p.productId)).size, 16);
});

test('play bodies', () => {
  const s = playSubscriptionBody(
    cfg,
    cfg.subscriptions.find((x) => x.productId === 'arpedia_standard_yearly'),
  );
  assert.equal(s.basePlans[0].basePlanId, 'p1y');
  assert.equal(s.basePlans[0].autoRenewingBasePlanType.billingPeriodDuration, 'P1Y');
  assert.deepEqual(s.basePlans[0].regionalConfigs[0].price, {
    currencyCode: 'NGN',
    units: '32400',
    nanos: 0,
  });
  assert.equal(s.basePlans[0].otherRegionsConfig.newSubscriberAvailability, false);
  const o = playOneTimeBody(cfg, cfg.consumables[0]);
  assert.equal(o.purchaseOptions[0].regionalPricingAndAvailabilityConfigs[0].price.units, '500');
});

test('closestPoint picks the nearest price, cheaper on a tie, null when empty', () => {
  const pts = [
    { id: 'a', attributes: { customerPrice: '500.00' } },
    { id: 'b', attributes: { customerPrice: '600' } },
    { id: 'c', attributes: { customerPrice: '550' } },
  ];
  assert.equal(closestPoint(pts, 590).point.id, 'b');
  assert.equal(closestPoint(pts, 550).diff, 0);
  assert.equal(closestPoint(pts, 525).point.id, 'a'); // 525 is 25 from both 500 and 550
  assert.equal(closestPoint([], 5), null);
});

test('dry run prints requests and makes no network call', async () => {
  const lines = [];
  const fetchImpl = () => {
    throw new Error('network used');
  };
  const client = makeClient({ apply: false, fetchImpl, log: (l) => lines.push(l) });
  await runPlay(cfg, client, quiet);
  await runApple(cfg, client, quiet);
  await runRevenueCat(cfg, client, quiet);
  const text = lines.join('\n');
  assert.match(text, /POST .*subscriptions\?productId=arpedia_mini_monthly&regionsVersion/);
  assert.match(text, /basePlans\/p3m:activate/);
  assert.match(text, /POST https:\/\/api\.appstoreconnect\.apple\.com\/v1\/subscriptionGroups/);
  assert.match(text, /inAppPurchasePriceSchedules/);
  assert.match(text, /arpedia_standard_monthly:p1m/);
  assert.match(text, /attach_products/);
});

test('apply skips what exists and creates only the missing', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    const body = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
    if (init.method === 'GET' && url.includes('/subscriptions?pageSize'))
      return body({ subscriptions: [{ productId: 'arpedia_mini_monthly' }] });
    if (init.method === 'GET') return body({});
    return body({});
  };
  const client = makeClient({ apply: true, fetchImpl, log: () => {} });
  const r = await runPlay(cfg, client, quiet);
  assert.deepEqual(r.existing, ['arpedia_mini_monthly']);
  assert.equal(r.created.length, 15);
  assert.ok(!calls.some((c) => c.includes('productId=arpedia_mini_monthly')));
  assert.ok(!calls.some((c) => c.startsWith('DELETE')));
});

test('apple reports a price mismatch and picks the closest point', async () => {
  const fetchImpl = async (url, init) => {
    const body = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
    if (url.includes('/v1/apps?')) return body({ data: [{ id: 'APP' }] });
    if (url.includes('pricePoints'))
      return body({
        data: [
          { id: 'pp1', attributes: { customerPrice: '499' } },
          { id: 'pp2', attributes: { customerPrice: '1500' } },
        ],
      });
    if (init.method === 'POST') return body({ data: { id: 'NEW' } });
    return body({ data: [] });
  };
  const sent = [];
  const wrapped = async (u, i) => {
    if (i.body) sent.push(i.body);
    return fetchImpl(u, i);
  };
  const one = { ...cfg, subscriptions: cfg.subscriptions.slice(0, 1), consumables: [] };
  const r = await runApple(one, makeClient({ apply: true, fetchImpl: wrapped }), quiet);
  assert.equal(r.created.length, 1);
  assert.match(r.notes[0], /wanted NGN 525, Apple's closest is NGN 499/);
  assert.ok(sent.some((b) => b.includes('"id":"pp1"')));
});

test('ascJwt is a valid ES256 token', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const jwt = ascJwt({ keyId: 'K1', issuerId: 'ISS', pem }, 1000);
  const [h, c, s] = jwt.split('.');
  assert.equal(JSON.parse(Buffer.from(h, 'base64url')).kid, 'K1');
  assert.equal(JSON.parse(Buffer.from(c, 'base64url')).aud, 'appstoreconnect-v1');
  assert.ok(
    createVerify('sha256')
      .update(`${h}.${c}`)
      .verify({ key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')),
  );
});

test('parseArgs defaults to dry run', () => {
  assert.deepEqual(parseArgs([]), { store: 'all', apply: false });
  assert.equal(parseArgs(['--store', 'play', '--apply']).apply, true);
  assert.throws(() => parseArgs(['--store', 'x']));
});
