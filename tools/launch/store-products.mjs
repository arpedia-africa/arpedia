#!/usr/bin/env node
// Creates Arpedia's store products (12 subscriptions + 4 consumables) on Google Play, App Store Connect
// and RevenueCat, from tools/launch/store-products.json.
//
//   node tools/launch/store-products.mjs --store play|apple|revenuecat|all [--dry-run | --apply]
//
// Dry run is the default: it prints every request it would make (GETs included) and touches no network.
// With --apply it first lists what exists and only creates what is missing. It never updates or deletes.
// Credentials (files written by the workflow, never printed):
//   PLAY_JSON_KEY_PATH                 Play service account JSON
//   APP_STORE_CONNECT_API_KEY_PATH     fastlane-style JSON {key_id, issuer_id, key}
//   REVENUECAT_API_V2_KEY              RevenueCat v2 secret key (sk_...); REVENUECAT_PROJECT_ID optional
import { createSign, createPrivateKey, sign as cryptoSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const loadCatalogue = (path = `${HERE}store-products.json`) => JSON.parse(readFileSync(path, 'utf8'));

const b64url = (b) => Buffer.from(b).toString('base64url');
const money = (ngn) => ({ currencyCode: 'NGN', units: String(Math.trunc(ngn)), nanos: 0 });
const qs = (o) => new URLSearchParams(o).toString();

// ---------- HTTP client (real or dry-run) ----------
export function makeClient({ apply, fetchImpl = globalThis.fetch, log = console.log, headers = {} }) {
  return {
    dry: !apply,
    async request(method, url, body, extra = {}) {
      if (!apply) {
        log(`  ${method} ${url}`);
        if (body !== undefined) log(`    ${JSON.stringify(body)}`);
        return null; // callers use placeholders when null
      }
      const res = await fetchImpl(url, {
        method,
        headers: { 'content-type': 'application/json', ...headers, ...extra.headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        /* leave null */
      }
      if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 500)}`);
      return json ?? {};
    },
  };
}

// ---------- Google Play ----------
const PLAY = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

export function googleJwt(sa, now = Math.floor(Date.now() / 1000)) {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3300,
    }),
  );
  const sig = createSign('RSA-SHA256').update(`${head}.${claim}`).sign(sa.private_key);
  return `${head}.${claim}.${b64url(sig)}`;
}

async function googleToken(sa, fetchImpl) {
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: qs({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: googleJwt(sa) }),
  });
  if (!res.ok) throw new Error(`Google token request failed: ${res.status}`);
  return (await res.json()).access_token;
}

// Regions: a base plan must say what happens in every billing region. We list NG in NGN and put every
// other region under otherRegionsConfig with newSubscriberAvailability=false, so the product sells in
// Nigeria only. otherRegionsConfig insists on a USD and EUR price even when unavailable, so a nominal
// 1.00 is sent; it is never shown because the region is unavailable. (Avoids convertRegionPrices.)
const OTHER_REGIONS = {
  usdPrice: { currencyCode: 'USD', units: '1', nanos: 0 },
  eurPrice: { currencyCode: 'EUR', units: '1', nanos: 0 },
  newSubscriberAvailability: false,
};

export function playSubscriptionBody(cfg, s) {
  return {
    packageName: cfg.play.packageName,
    productId: s.productId,
    listings: [{ languageCode: 'en-US', title: s.title, description: s.description }],
    basePlans: [
      {
        basePlanId: s.basePlanId,
        autoRenewingBasePlanType: {
          billingPeriodDuration: s.billingPeriod,
          gracePeriodDuration: 'P7D',
          resubscribeState: 'RESUBSCRIBE_STATE_ACTIVE',
          prorationMode: 'SUBSCRIPTION_PRORATION_MODE_CHARGE_ON_NEXT_BILLING_DATE',
          legacyCompatible: false,
        },
        regionalConfigs: [{ regionCode: 'NG', newSubscriberAvailability: true, price: money(s.priceNgn) }],
        otherRegionsConfig: OTHER_REGIONS,
      },
    ],
  };
}

export function playOneTimeBody(cfg, c) {
  return {
    packageName: cfg.play.packageName,
    productId: c.productId,
    listings: [{ languageCode: 'en-US', title: c.title, description: c.description }],
    purchaseOptions: [
      {
        purchaseOptionId: 'buy',
        buyOption: { legacyCompatible: true, multiQuantityEnabled: true },
        regionalPricingAndAvailabilityConfigs: [
          { regionCode: 'NG', availability: 'AVAILABLE', price: money(c.priceNgn) },
        ],
        newRegionsConfig: {
          usdPrice: OTHER_REGIONS.usdPrice,
          eurPrice: OTHER_REGIONS.eurPrice,
          availability: 'NO_LONGER_AVAILABLE',
        },
      },
    ],
  };
}

async function listAll(client, url, key, pageParam = 'pageToken') {
  const out = [];
  let token;
  do {
    const sep = url.includes('?') ? '&' : '?';
    const r = await client.request('GET', token ? `${url}${sep}${pageParam}=${token}` : url);
    if (!r) return out; // dry run
    out.push(...(r[key] ?? []));
    token = r.nextPageToken;
  } while (token);
  return out;
}

export async function runPlay(cfg, client, { say = console.log } = {}) {
  const pkg = cfg.play.packageName;
  const rv = encodeURIComponent(cfg.play.regionsVersion);
  say(`Google Play (${pkg})`);
  const subs = await listAll(client, `${PLAY}/${pkg}/subscriptions?pageSize=100`, 'subscriptions');
  const have = new Set(subs.map((s) => s.productId));
  const ones = await listAll(client, `${PLAY}/${pkg}/oneTimeProducts?pageSize=100`, 'oneTimeProducts');
  const haveOne = new Set(ones.map((s) => s.productId));
  const result = { created: [], existing: [] };
  for (const s of cfg.subscriptions) {
    if (have.has(s.productId)) {
      result.existing.push(s.productId);
      say(`  exists: ${s.productId}`);
      continue;
    }
    await client.request(
      'POST',
      `${PLAY}/${pkg}/subscriptions?productId=${s.productId}&regionsVersion.version=${rv}`,
      playSubscriptionBody(cfg, s),
    );
    await client.request(
      'POST',
      `${PLAY}/${pkg}/subscriptions/${s.productId}/basePlans/${s.basePlanId}:activate`,
      {},
    );
    result.created.push(s.productId);
  }
  for (const c of cfg.consumables) {
    if (haveOne.has(c.productId)) {
      result.existing.push(c.productId);
      say(`  exists: ${c.productId}`);
      continue;
    }
    // PATCH with allowMissing=true (path is lowercase "onetimeproducts" for patch only, per the discovery doc) is the documented way to create a one-time product. We only get here
    // when the list above showed it missing, so nothing existing is overwritten.
    await client.request(
      'PATCH',
      `${PLAY}/${pkg}/onetimeproducts/${c.productId}?allowMissing=true&updateMask=listings,purchaseOptions&regionsVersion.version=${rv}`,
      playOneTimeBody(cfg, c),
    );
    await client.request(
      'POST',
      `${PLAY}/${pkg}/oneTimeProducts/${c.productId}/purchaseOptions:batchUpdateStates`,
      {
        requests: [
          {
            activatePurchaseOptionRequest: {
              packageName: pkg,
              productId: c.productId,
              purchaseOptionId: 'buy',
            },
          },
        ],
      },
    );
    result.created.push(c.productId);
  }
  return result;
}

// ---------- App Store Connect ----------
const ASC = 'https://api.appstoreconnect.apple.com';

export function ascJwt({ keyId, issuerId, pem }, now = Math.floor(Date.now() / 1000)) {
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const claim = b64url(
    JSON.stringify({ iss: issuerId, iat: now, exp: now + 1100, aud: 'appstoreconnect-v1' }),
  );
  const sig = cryptoSign('sha256', Buffer.from(`${head}.${claim}`), {
    key: createPrivateKey(pem),
    dsaEncoding: 'ieee-p1363',
  });
  return `${head}.${claim}.${b64url(sig)}`;
}

/** Price point whose customerPrice is closest to the target; ties pick the cheaper. */
export function closestPoint(points, target) {
  let best = null;
  for (const p of points) {
    const price = Number(p.attributes?.customerPrice);
    if (!Number.isFinite(price)) continue;
    const diff = Math.abs(price - target);
    if (!best || diff < best.diff || (diff === best.diff && price < best.price))
      best = { point: p, price, diff };
  }
  return best;
}

async function ascList(client, url) {
  const out = [];
  let next = url;
  while (next) {
    const r = await client.request('GET', next);
    if (!r) return out;
    out.push(...(r.data ?? []));
    next = r.links?.next ?? null;
  }
  return out;
}

const ref = (type, id) => ({ data: { type, id } });

async function pick(client, url, target, label, notes) {
  const points = await ascList(client, url);
  if (client.dry) return { id: `<closest price point to NGN ${target}>` };
  const best = closestPoint(points, target);
  if (!best) throw new Error(`No NGA price points for ${label}`);
  if (best.diff !== 0) notes.push(`${label}: wanted NGN ${target}, Apple's closest is NGN ${best.price}`);
  return best.point;
}

export async function runApple(cfg, client, { say = console.log } = {}) {
  const a = cfg.apple;
  say(`App Store Connect (${a.bundleId})`);
  const result = { created: [], existing: [], notes: [] };
  const apps = await client.request('GET', `${ASC}/v1/apps?${qs({ 'filter[bundleId]': a.bundleId })}`);
  let appId = '<app-id>';
  if (apps) {
    appId = apps.data?.[0]?.id;
    if (!appId) throw new Error(`No App Store Connect app with bundle id ${a.bundleId}`);
  }
  const groups = await ascList(client, `${ASC}/v1/apps/${appId}/subscriptionGroups?limit=200`);
  const norm = (v) =>
    String(v ?? '')
      .trim()
      .toLowerCase();
  let group = groups.find((g) => norm(g.attributes?.referenceName) === norm(a.groupName));
  if (!group && groups.length)
    say(`  groups on the app: ${groups.map((g) => `"${g.attributes?.referenceName}"`).join(', ')}`);
  let groupId = group?.id ?? '<group-id>';
  if (!group) {
    const r = await client.request('POST', `${ASC}/v1/subscriptionGroups`, {
      data: {
        type: 'subscriptionGroups',
        attributes: { referenceName: a.groupName },
        relationships: { app: ref('apps', appId) },
      },
    });
    groupId = r?.data?.id ?? groupId;
    await client.request('POST', `${ASC}/v1/subscriptionGroupLocalizations`, {
      data: {
        type: 'subscriptionGroupLocalizations',
        attributes: { name: a.groupName, locale: a.locale },
        relationships: { subscriptionGroup: ref('subscriptionGroups', groupId) },
      },
    });
  } else say(`  exists: group "${a.groupName}"`);

  const subs = group
    ? await ascList(client, `${ASC}/v1/subscriptionGroups/${groupId}/subscriptions?limit=200`)
    : [];
  const haveSub = new Map(subs.map((s) => [s.attributes?.productId, s.id]));
  for (const s of cfg.subscriptions) {
    if (haveSub.has(s.productId)) {
      result.existing.push(s.productId);
      say(`  exists: ${s.productId}`);
      continue;
    }
    const r = await client.request('POST', `${ASC}/v1/subscriptions`, {
      data: {
        type: 'subscriptions',
        attributes: {
          name: s.title,
          productId: s.productId,
          subscriptionPeriod: s.applePeriod,
          groupLevel: s.groupLevel,
          familySharable: false,
        },
        relationships: { group: ref('subscriptionGroups', groupId) },
      },
    });
    const id = r?.data?.id ?? `<${s.productId}-id>`;
    await client.request('POST', `${ASC}/v1/subscriptionLocalizations`, {
      data: {
        type: 'subscriptionLocalizations',
        attributes: { name: s.title, description: s.description, locale: a.locale },
        relationships: { subscription: ref('subscriptions', id) },
      },
    });
    await client.request('POST', `${ASC}/v1/subscriptionAvailabilities`, {
      data: {
        type: 'subscriptionAvailabilities',
        attributes: { availableInNewTerritories: false },
        relationships: {
          subscription: ref('subscriptions', id),
          availableTerritories: { data: [{ type: 'territories', id: a.territory }] },
        },
      },
    });
    const point = await pick(
      client,
      `${ASC}/v1/subscriptions/${id}/pricePoints?${qs({ 'filter[territory]': a.territory, limit: '200' })}`,
      s.priceNgn,
      s.productId,
      result.notes,
    );
    await client.request('POST', `${ASC}/v1/subscriptionPrices`, {
      data: {
        type: 'subscriptionPrices',
        attributes: { preserveCurrentPrice: false },
        relationships: {
          subscription: ref('subscriptions', id),
          subscriptionPricePoint: ref('subscriptionPricePoints', point.id),
        },
      },
    });
    result.created.push(s.productId);
  }

  const iaps = await ascList(client, `${ASC}/v1/apps/${appId}/inAppPurchasesV2?limit=200`);
  const haveIap = new Set(iaps.map((i) => i.attributes?.productId));
  for (const c of cfg.consumables) {
    if (haveIap.has(c.productId)) {
      result.existing.push(c.productId);
      say(`  exists: ${c.productId}`);
      continue;
    }
    const r = await client.request('POST', `${ASC}/v2/inAppPurchases`, {
      data: {
        type: 'inAppPurchases',
        attributes: { name: c.title, productId: c.productId, inAppPurchaseType: 'CONSUMABLE' },
        relationships: { app: ref('apps', appId) },
      },
    });
    const id = r?.data?.id ?? `<${c.productId}-id>`;
    await client.request('POST', `${ASC}/v1/inAppPurchaseLocalizations`, {
      data: {
        type: 'inAppPurchaseLocalizations',
        attributes: { name: c.title, description: c.description, locale: a.locale },
        relationships: { inAppPurchaseV2: ref('inAppPurchases', id) },
      },
    });
    await client.request('POST', `${ASC}/v1/inAppPurchaseAvailabilities`, {
      data: {
        type: 'inAppPurchaseAvailabilities',
        attributes: { availableInNewTerritories: false },
        relationships: {
          inAppPurchase: ref('inAppPurchases', id),
          availableTerritories: { data: [{ type: 'territories', id: a.territory }] },
        },
      },
    });
    const point = await pick(
      client,
      `${ASC}/v2/inAppPurchases/${id}/pricePoints?${qs({ 'filter[territory]': a.territory, limit: '200' })}`,
      c.priceNgn,
      c.productId,
      result.notes,
    );
    await client.request('POST', `${ASC}/v1/inAppPurchasePriceSchedules`, {
      data: {
        type: 'inAppPurchasePriceSchedules',
        relationships: {
          inAppPurchase: ref('inAppPurchases', id),
          baseTerritory: ref('territories', a.territory),
          manualPrices: { data: [{ type: 'inAppPurchasePrices', id: '${price1}' }] },
        },
      },
      included: [
        {
          type: 'inAppPurchasePrices',
          id: '${price1}',
          attributes: { startDate: null },
          relationships: { inAppPurchasePricePoint: ref('inAppPurchasePricePoints', point.id) },
        },
      ],
    });
    result.created.push(c.productId);
  }
  say(
    '  note: Apple needs a review screenshot on each new product before App Review; add them in App Store Connect.',
  );
  for (const n of result.notes) say(`  price mismatch: ${n}`);
  return result;
}

// ---------- RevenueCat v2 ----------
const RC = 'https://api.revenuecat.com/v2';

async function rcList(client, url) {
  const out = [];
  let next = url;
  while (next) {
    const r = await client.request('GET', next);
    if (!r) return out;
    out.push(...(r.items ?? []));
    next = r.next_page
      ? r.next_page.startsWith('http')
        ? r.next_page
        : `https://api.revenuecat.com${r.next_page}`
      : null;
  }
  return out;
}

export async function runRevenueCat(cfg, client, { say = console.log, projectId } = {}) {
  const r = cfg.revenuecat;
  say('RevenueCat');
  const result = { created: [], existing: [] };
  let pid = projectId;
  if (!pid) {
    const projects = await rcList(client, `${RC}/projects?limit=20`);
    if (client.dry) pid = '<project-id>';
    else if (projects.length === 1) pid = projects[0].id;
    else throw new Error(`Set REVENUECAT_PROJECT_ID (found ${projects.length} projects)`);
  }
  const P = `${RC}/projects/${pid}`;
  const apps = await rcList(client, `${P}/apps?limit=100`);
  const playApp = apps.find((a) => a.type === 'play_store' && a.play_store?.package_name === r.playPackage);
  const iosApp = apps.find((a) => a.type === 'app_store' && a.app_store?.bundle_id === r.appleBundle);
  if (!client.dry && !playApp) say(`  no Play app ${r.playPackage} in RevenueCat: Play products skipped`);
  if (!client.dry && !iosApp)
    say(`  no App Store app ${r.appleBundle} in RevenueCat: App Store products skipped`);
  const targets = [
    { app: playApp?.id ?? '<play-app-id>', on: client.dry || !!playApp, play: true },
    { app: iosApp?.id ?? '<ios-app-id>', on: client.dry || !!iosApp, play: false },
  ].filter((t) => t.on);

  const products = await rcList(client, `${P}/products?limit=100`);
  const ids = new Map(products.map((p) => [`${p.app_id}|${p.store_identifier}`, p.id]));
  const wanted = []; // {entry, kind:'subscription'|'consumable', productIds: []}
  const ensure = async (t, storeId, type, name) => {
    const key = `${t.app}|${storeId}`;
    if (ids.has(key)) {
      result.existing.push(storeId);
      say(`  exists: ${storeId}`);
      return ids.get(key);
    }
    const res = await client.request('POST', `${P}/products`, {
      store_identifier: storeId,
      app_id: t.app,
      type,
      display_name: name,
    });
    result.created.push(storeId);
    return res?.id ?? `<${storeId}-id>`;
  };
  for (const s of cfg.subscriptions) {
    const productIds = [];
    for (const t of targets)
      productIds.push(
        await ensure(t, t.play ? `${s.productId}:${s.basePlanId}` : s.productId, 'subscription', s.title),
      );
    wanted.push({ s, productIds });
  }
  for (const c of cfg.consumables)
    for (const t of targets) await ensure(t, c.productId, 'consumable', c.title);

  // Entitlement: reuse the app's (`reader`); create only if absent. Attach only the subscriptions.
  const ents = await rcList(client, `${P}/entitlements?limit=100`);
  let ent = ents.find((e) => e.lookup_key === r.entitlement);
  let entId = ent?.id ?? '<entitlement-id>';
  if (!ent) {
    const res = await client.request('POST', `${P}/entitlements`, {
      lookup_key: r.entitlement,
      display_name: 'Reader',
    });
    entId = res?.id ?? entId;
  }
  const subIds = wanted.flatMap((w) => w.productIds);
  await client.request('POST', `${P}/entitlements/${entId}/actions/attach_products`, { product_ids: subIds });

  // Offering with one package per subscription. A separate offering from v25's so v25 stays untouched.
  const offerings = await rcList(client, `${P}/offerings?limit=100`);
  let off = offerings.find((o) => o.lookup_key === r.offering);
  let offId = off?.id ?? '<offering-id>';
  if (!off) {
    const res = await client.request('POST', `${P}/offerings`, {
      lookup_key: r.offering,
      display_name: 'Arpedia plans',
    });
    offId = res?.id ?? offId;
  }
  const pkgs = off ? await rcList(client, `${P}/offerings/${offId}/packages?limit=100`) : [];
  const havePkg = new Set(pkgs.map((p) => p.lookup_key));
  for (const w of wanted) {
    const key = `${w.s.tier}_${w.s.period}`;
    if (havePkg.has(key)) {
      say(`  exists: package ${key}`);
      continue;
    }
    const res = await client.request('POST', `${P}/offerings/${offId}/packages`, {
      lookup_key: key,
      display_name: w.s.title,
    });
    const pkgId = res?.id ?? `<${key}-package-id>`;
    await client.request('POST', `${P}/packages/${pkgId}/actions/attach_products`, {
      products: w.productIds.map((product_id) => ({ product_id, eligibility_criteria: 'all' })),
    });
  }
  say(`  note: offering "${r.offering}" is not set as current; do that in the dashboard when ready.`);
  return result;
}

// ---------- main ----------
export function parseArgs(argv) {
  const o = { store: 'all', apply: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--store') o.store = argv[++i];
    else if (argv[i] === '--apply') o.apply = true;
    else if (argv[i] === '--dry-run') o.apply = false;
    else throw new Error(`Unknown flag ${argv[i]}`);
  }
  if (!['play', 'apple', 'revenuecat', 'all'].includes(o.store))
    throw new Error('--store must be play|apple|revenuecat|all');
  return o;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { store, apply } = parseArgs(argv);
  const cfg = loadCatalogue();
  const stores = store === 'all' ? ['play', 'apple', 'revenuecat'] : [store];
  console.log(
    apply
      ? 'APPLY: creating missing products'
      : 'DRY RUN: no network, requests below are what --apply would send',
  );
  let failed = false;
  for (const st of stores) {
    try {
      if (st === 'play') {
        let client = makeClient({ apply: false });
        if (apply) {
          if (!env.PLAY_JSON_KEY_PATH)
            throw new Error('PLAY_JSON_KEY_PATH not set (secret PLAY_SERVICE_ACCOUNT_JSON)');
          const token = await googleToken(JSON.parse(readFileSync(env.PLAY_JSON_KEY_PATH, 'utf8')), fetch);
          client = makeClient({ apply, headers: { authorization: `Bearer ${token}` } });
        } else console.log('  (would exchange a service-account JWT for an OAuth token)');
        report(await runPlay(cfg, client));
      } else if (st === 'apple') {
        let client = makeClient({ apply: false });
        if (apply) {
          if (!env.APP_STORE_CONNECT_API_KEY_PATH)
            throw new Error('APP_STORE_CONNECT_API_KEY_PATH not set (secret APP_STORE_CONNECT_API_KEY_P8)');
          const k = JSON.parse(readFileSync(env.APP_STORE_CONNECT_API_KEY_PATH, 'utf8'));
          client = makeClient({
            apply,
            headers: {
              authorization: `Bearer ${ascJwt({ keyId: k.key_id, issuerId: k.issuer_id, pem: k.key })}`,
            },
          });
        } else console.log('  (would sign an ES256 JWT with the App Store Connect key)');
        report(await runApple(cfg, client));
      } else {
        if (apply && !env.REVENUECAT_API_V2_KEY) {
          console.log(
            'RevenueCat: SKIPPED. Add the GitHub secret REVENUECAT_SECRET_KEY (a v2 secret key, sk_...) or REVENUECAT_API_V2_KEY, and optionally REVENUECAT_PROJECT_ID.',
          );
          continue;
        }
        const client = makeClient({
          apply,
          headers: apply ? { authorization: `Bearer ${env.REVENUECAT_API_V2_KEY}` } : {},
        });
        report(await runRevenueCat(cfg, client, { projectId: env.REVENUECAT_PROJECT_ID }));
      }
    } catch (e) {
      failed = true;
      console.error(`${st}: FAILED: ${e.message}`);
    }
  }
  if (failed) process.exitCode = 1;
}

function report(r) {
  console.log(
    `  created: ${r.created.length}${r.created.length ? ` (${r.created.join(', ')})` : ''}; already there: ${r.existing.length}`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
