'use strict';

/**
 * Mock / unit tests for the v2.1 payment gateways + currency system.
 *
 * Run after the gateway modules are integrated:
 *   node scripts/test-gateways.js
 *
 * No network, no real gateway and no real secret is used. This script
 * sets its own test-only dummy environment BEFORE requiring the modules
 * under test (so config that is read at require time sees the dummies),
 * uses an in-memory SQLite store, prints a plain PASS/FAIL summary and
 * exits non-zero if any test fails. Output is plain text: no colour,
 * no ANSI escape codes.
 *
 * Expected module interfaces (integration contract):
 *   currency.js       ensureCurrencies, listCurrencies,
 *                     getDefaultCurrency, setUserCurrency,
 *                     getUserCurrency, convertMinor, convertToInr,
 *                     formatCurrency
 *   gateways.js       enabledGateways, verifyWebhook
 *   payments.js       createPaymentRecord, creditPaymentOnce
 *   payment-panels.js buildPaymentPanel, buildGatewaySelectPanel
 *   store.js          initStore(':memory:'), createUser, getWallet
 *
 * The small adapters below tolerate the usual return-shape variations
 * (a currency code as a string or as { code }, a gateway list of
 * strings or of { id } objects, a panel payload or a bare component
 * array) so a shape difference does not hide a real behaviour failure.
 * If a module or export is missing, the failing test names it.
 *
 * Author: Its2Pawan
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const rootDir = path.join(__dirname, '..');

/* ------------------------------------------------------------------ */
/* Test-only dummy environment (set before any require of src/*)      */
/* ------------------------------------------------------------------ */

const DUMMY = {
  // Core bot config dummies, in case config is validated on require.
  DISCORD_TOKEN: 'test-only-dummy-discord-token',
  CLIENT_ID: '000000000000000000',
  PTERO_PANEL_URL: 'https://panel.example.com',
  PTERO_APPLICATION_KEY: 'test-only-dummy-application-key',
  PTERO_CLIENT_KEY: 'test-only-dummy-client-key',
  OWNER_IDS: '111111111111111111',

  DB_PATH: ':memory:',
  DEFAULT_CURRENCY: 'INR',
  CURRENCY: 'INR',
  UPI_ID: 'test-only@okhdfcbank',

  WEBHOOK_PORT: '8787',
  PAYMENT_RETURN_URL: 'https://example.com/payment/return',

  // Razorpay: webhook secret and key secret are the same dummy so the
  // signature test passes whichever one the verifier reads.
  RAZORPAY_KEY_ID: 'rzp_test_dummykeyid',
  RAZORPAY_KEY_SECRET: 'test-only-razorpay-secret',
  RAZORPAY_WEBHOOK_SECRET: 'test-only-razorpay-secret',

  STRIPE_SECRET_KEY: 'sk_test_dummysecretkey',
  STRIPE_WEBHOOK_SECRET: 'whsec_testdummywebhooksecret',
  STRIPE_SUCCESS_URL: 'https://example.com/payment/success',
  STRIPE_CANCEL_URL: 'https://example.com/payment/cancel',

  ADYEN_API_KEY: 'test-only-adyen-api-key',
  ADYEN_MERCHANT_ACCOUNT: 'TestMerchantAccount',
  ADYEN_HMAC_KEY: 'test-only-adyen-hmac-key',
  ADYEN_RETURN_URL: 'https://example.com/payment/return',
  ADYEN_ENV: 'test',

  FAMGATEWAY_API_KEY: 'test-only-famgateway-api-key',
  FAMGATEWAY_WEBHOOK_SECRET: 'test-only-famgateway-secret',
};

for (const [key, value] of Object.entries(DUMMY)) {
  process.env[key] = value;
}

/** Env names that switch an automatic gateway on. */
const GATEWAY_ENV_KEYS = Object.keys(DUMMY).filter((key) =>
  /^(RAZORPAY|STRIPE|ADYEN|FAMGATEWAY|FAM_GATEWAY|FAM)_/.test(key),
);

/* ------------------------------------------------------------------ */
/* Module loading                                                     */
/* ------------------------------------------------------------------ */

function findModule(label, candidates) {
  for (const candidate of candidates) {
    const full = path.join(rootDir, candidate);
    if (fs.existsSync(full)) return full;
  }
  throw new Error(
    `${label} module not found. Looked for: ${candidates.join(', ')}`,
  );
}

function loadModule(label, candidates, requiredExports) {
  const full = findModule(label, candidates);
  const mod = require(full);
  for (const name of requiredExports) {
    assert.equal(
      typeof mod[name],
      'function',
      `${label} (${path.relative(rootDir, full)}) must export ${name}()`,
    );
  }
  return { mod, file: full };
}

let store;
let currency;
let gateways;
let payments;
let paymentPanels;
let gatewaysFile;

function loadAllModules() {
  store = loadModule('store', ['src/billing/store.js'], [
    'initStore',
    'createUser',
    'getWallet',
  ]).mod;

  currency = loadModule(
    'currency',
    [
      'src/billing/currency.js',
      'src/billing/currencies.js',
      'src/currency.js',
    ],
    [
      'ensureCurrencies',
      'listCurrencies',
      'getDefaultCurrency',
      'setUserCurrency',
      'getUserCurrency',
      'convertMinor',
      'convertToInr',
      'formatCurrency',
    ],
  ).mod;

  const gatewaysLoaded = loadModule(
    'gateways',
    [
      'src/billing/gateways.js',
      'src/billing/gateway.js',
      'src/gateways.js',
    ],
    ['enabledGateways', 'verifyWebhook'],
  );
  gateways = gatewaysLoaded.mod;
  gatewaysFile = gatewaysLoaded.file;

  payments = loadModule(
    'payments',
    ['src/billing/payments.js', 'src/billing/payment.js', 'src/payments.js'],
    ['createPaymentRecord', 'creditPaymentOnce'],
  ).mod;

  paymentPanels = loadModule(
    'payment-panels',
    [
      'src/billing/payment-panels.js',
      'src/billing/paymentPanels.js',
      'src/components/payment-panels.js',
      'src/billing/panels.js',
    ],
    ['buildPaymentPanel', 'buildGatewaySelectPanel'],
  ).mod;
}

/* ------------------------------------------------------------------ */
/* Shape adapters                                                     */
/* ------------------------------------------------------------------ */

/** 'INR' | { code: 'INR' } | { currency: 'INR' } -> 'INR' (or null). */
function codeOf(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.trim().toUpperCase() || null;
  if (typeof value === 'object') {
    const raw = value.code || value.currency || value.id || value.name;
    return raw ? String(raw).trim().toUpperCase() : null;
  }
  return null;
}

/** Normalise a currency list to an array of row objects. */
function currencyRows(value) {
  const list = Array.isArray(value)
    ? value
    : value && Array.isArray(value.currencies)
      ? value.currencies
      : [];
  return list.map((row) =>
    typeof row === 'string' ? { code: row } : row || {},
  );
}

/** Normalise a gateway list to lowercase ids without - or _. */
function gatewayIds(value) {
  const list = Array.isArray(value)
    ? value
    : value && Array.isArray(value.gateways)
      ? value.gateways
      : [];
  return list
    .map((entry) => {
      const raw =
        typeof entry === 'string'
          ? entry
          : entry && (entry.id || entry.gateway || entry.name || entry.code);
      return raw
        ? String(raw).toLowerCase().replace(/[-_\s]/g, '')
        : null;
    })
    .filter(Boolean);
}

/** enabledGateways() may take no arg, the env, or a config object. */
async function readEnabledGateways(mod) {
  const attempts = [
    () => mod.enabledGateways(),
    () => mod.enabledGateways(process.env),
    () =>
      mod.enabledGateways({
        razorpay: {
          keyId: DUMMY.RAZORPAY_KEY_ID,
          keySecret: DUMMY.RAZORPAY_KEY_SECRET,
          webhookSecret: DUMMY.RAZORPAY_WEBHOOK_SECRET,
        },
        stripe: {
          secretKey: DUMMY.STRIPE_SECRET_KEY,
          webhookSecret: DUMMY.STRIPE_WEBHOOK_SECRET,
        },
        adyen: {
          apiKey: DUMMY.ADYEN_API_KEY,
          merchantAccount: DUMMY.ADYEN_MERCHANT_ACCOUNT,
          hmacKey: DUMMY.ADYEN_HMAC_KEY,
          env: 'test',
        },
        famgateway: {
          apiKey: DUMMY.FAMGATEWAY_API_KEY,
          secret: DUMMY.FAMGATEWAY_WEBHOOK_SECRET,
          webhookSecret: DUMMY.FAMGATEWAY_WEBHOOK_SECRET,
        },
        upiId: DUMMY.UPI_ID,
        manualUpi: { upiId: DUMMY.UPI_ID },
      }),
  ];
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const ids = gatewayIds(await attempt());
      if (ids.length > 0) return ids;
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) throw lastError;
  return [];
}

/** Amount helpers may return a number or { amountMinor } / { minor }. */
function minorOf(value) {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object') {
    for (const key of [
      'amountMinor',
      'minor',
      'convertedMinor',
      'inrMinor',
      'value',
      'amount',
    ]) {
      if (typeof value[key] === 'number') return value[key];
    }
  }
  return NaN;
}

/** convertMinor(amountMinor, from, to), with an object-arg fallback. */
async function convertMinor(amountMinor, from, to) {
  try {
    const value = minorOf(
      await currency.convertMinor(amountMinor, from, to),
    );
    if (Number.isFinite(value)) return value;
  } catch {
    /* try the object form below */
  }
  return minorOf(
    await currency.convertMinor({
      amountMinor,
      from,
      to,
      fromCurrency: from,
      toCurrency: to,
    }),
  );
}

/** convertToInr(amountMinor, from), with an object-arg fallback. */
async function convertToInr(amountMinor, from) {
  try {
    const value = minorOf(await currency.convertToInr(amountMinor, from));
    if (Number.isFinite(value)) return value;
  } catch {
    /* try the object form below */
  }
  return minorOf(
    await currency.convertToInr({
      amountMinor,
      from,
      fromCurrency: from,
      currency: from,
    }),
  );
}

/** formatCurrency(amountMinor, code), with a swapped-arg fallback. */
async function formatCurrency(amountMinor, code) {
  const first = await currency.formatCurrency(amountMinor, code);
  if (typeof first === 'string' && /\d/.test(first)) return first;
  const second = await currency.formatCurrency(code, amountMinor);
  return typeof second === 'string' ? second : String(first);
}

/** Serialise a Components V2 payload (or bare components) to JSON. */
function serializePanel(payload) {
  assert.ok(payload, 'panel builder returned nothing');
  const components = Array.isArray(payload)
    ? payload
    : payload.components || [payload];
  assert.ok(
    Array.isArray(components) && components.length > 0,
    'panel has no components',
  );
  const plain = components.map((component) =>
    component && typeof component.toJSON === 'function'
      ? component.toJSON()
      : component,
  );
  return { payload, plain, json: JSON.stringify(plain) };
}

/** True when a verify result means "signature accepted". */
function accepted(result) {
  if (result === true) return true;
  if (result && typeof result === 'object') {
    if (result.valid === true || result.ok === true) return true;
    if (result.verified === true || result.success === true) return true;
  }
  return false;
}

/**
 * verifyWebhook(gateway, rawBody, headers) is the expected shape;
 * (gateway, headers, rawBody), (gateway, rawBody, signature) and a
 * single options object are tried as fallbacks. Returns true only if
 * some calling convention accepts the signature, so the wrong-
 * signature tests below require every convention to reject it.
 */
async function verifyWebhook(gateway, rawBody, headers, signature) {
  const attempts = [
    () => gateways.verifyWebhook(gateway, rawBody, headers),
    () =>
      gateways.verifyWebhook({
        gateway,
        rawBody,
        body: rawBody,
        headers,
        signature,
      }),
    () => gateways.verifyWebhook(gateway, headers, rawBody),
    () => gateways.verifyWebhook(gateway, rawBody, signature),
  ];
  for (const attempt of attempts) {
    try {
      if (accepted(await attempt())) return true;
    } catch {
      /* a rejecting/throwing convention is not an acceptance */
    }
  }
  return false;
}

function hmacHex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

/* ------------------------------------------------------------------ */
/* Test harness                                                       */
/* ------------------------------------------------------------------ */

const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`[PASS] ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`[FAIL] ${name}`);
    console.log(`       ${err && err.message ? err.message : err}`);
  }
}

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

async function main() {
  console.log('Payment gateway + currency mock tests (no network)');
  console.log('--------------------------------------------------');

  await test('modules load with the expected exports', async () => {
    loadAllModules();
  });
  if (!store || !currency || !gateways || !payments || !paymentPanels) {
    return finish();
  }

  let user = null;

  await test('store initStore(":memory:") + createUser + getWallet', async () => {
    store.initStore(':memory:');
    user = await store.createUser({
      discordId: '999999999999999999',
      username: 'gateway-test-user',
      email: 'gateway-test@example.com',
      passwordHash: 'test-only-not-a-real-hash',
      currency: 'INR',
    });
    assert.ok(user && user.id, 'createUser returned no id');
    const wallet = await store.getWallet(user.id);
    assert.ok(wallet, 'getWallet returned nothing');
    assert.equal(Number(wallet.balanceMinor), 0);
  });

  await test('currency seed: ensureCurrencies is idempotent, INR/USD/JPY present', async () => {
    try {
      await currency.ensureCurrencies();
    } catch {
      await currency.ensureCurrencies(store.getDb ? store.getDb() : undefined);
    }
    const first = currencyRows(await currency.listCurrencies());
    await currency.ensureCurrencies();
    const second = currencyRows(await currency.listCurrencies());
    assert.ok(first.length >= 3, `only ${first.length} currencies seeded`);
    assert.equal(
      second.length,
      first.length,
      'ensureCurrencies() seeded duplicates on the second call',
    );
    const codes = first.map((row) => codeOf(row));
    for (const code of ['INR', 'USD', 'JPY']) {
      assert.ok(codes.includes(code), `${code} missing from seeded currencies`);
    }
    const inr = first.find((row) => codeOf(row) === 'INR');
    if (inr && inr.symbol) {
      assert.equal(inr.symbol, '₹', 'INR symbol must be ₹');
    }
  });

  await test('default currency is INR (₹)', async () => {
    const fallback = codeOf(await currency.getDefaultCurrency());
    assert.equal(fallback, 'INR');
    const formatted = await formatCurrency(10000, fallback);
    assert.ok(formatted.includes('₹'), `INR format lacks ₹: ${formatted}`);
    assert.ok(formatted.includes('100'), `INR format lacks amount: ${formatted}`);
  });

  await test('convertMinor: INR->INR identity, INR->USD sane, round-trip', async () => {
    assert.equal(await convertMinor(10000, 'INR', 'INR'), 10000);
    const usdMinor = await convertMinor(10000, 'INR', 'USD'); // ₹100.00
    assert.ok(
      Number.isInteger(usdMinor) && usdMinor > 0 && usdMinor < 10000,
      `₹100 should convert to a positive USD cent amount below 10000, got ${usdMinor}`,
    );
    const back = await convertMinor(usdMinor, 'USD', 'INR');
    assert.ok(
      Math.abs(back - 10000) <= 500,
      `INR->USD->INR round-trip drifted too far: 10000 -> ${usdMinor} -> ${back}`,
    );
  });

  await test('convertToInr: INR identity, USD converts up to paise', async () => {
    assert.equal(await convertToInr(10000, 'INR'), 10000);
    const inrMinor = await convertToInr(100, 'USD'); // $1.00
    assert.ok(
      Number.isInteger(inrMinor) && inrMinor > 100,
      `$1.00 should be worth more than 100 paise, got ${inrMinor}`,
    );
  });

  await test('JPY is zero-decimal: format has no .00, conversion is whole yen', async () => {
    const formatted = await formatCurrency(1000, 'JPY');
    assert.ok(
      formatted.includes('¥') || formatted.includes('JPY'),
      `JPY format lacks ¥/JPY: ${formatted}`,
    );
    assert.ok(
      !/\.\d/.test(formatted),
      `JPY is zero-decimal but formatted with decimals: ${formatted}`,
    );
    assert.ok(formatted.includes('1'), `JPY format lacks amount: ${formatted}`);
    const yen = await convertMinor(10000, 'INR', 'JPY');
    assert.ok(
      Number.isInteger(yen) && yen > 0,
      `INR->JPY must yield whole yen, got ${yen}`,
    );
    const inrMinor = await convertToInr(1000, 'JPY');
    assert.ok(
      Number.isInteger(inrMinor) && inrMinor > 0,
      `JPY->INR must yield whole paise, got ${inrMinor}`,
    );
  });

  await test('formatCurrency: USD shows $ with two decimals', async () => {
    const formatted = await formatCurrency(2599, 'USD');
    assert.ok(formatted.includes('$') || formatted.includes('USD'), formatted);
    assert.ok(formatted.includes('25.99'), formatted);
  });

  await test('user display currency: setUserCurrency + getUserCurrency', async () => {
    assert.ok(user && user.id, 'test user was not created');
    await currency.setUserCurrency(user.id, 'USD');
    assert.equal(codeOf(await currency.getUserCurrency(user.id)), 'USD');
    await currency.setUserCurrency(user.id, 'INR');
    assert.equal(codeOf(await currency.getUserCurrency(user.id)), 'INR');
  });

  await test('enabledGateways lists configured gateways', async () => {
    const ids = await readEnabledGateways(gateways);
    for (const id of ['razorpay', 'stripe', 'adyen', 'famgateway']) {
      assert.ok(
        ids.includes(id),
        `${id} missing from enabledGateways(): ${ids.join(', ') || '(empty)'}`,
      );
    }
    assert.ok(
      ids.some((id) => id.includes('manual') || id.includes('upi')),
      `manual UPI missing from enabledGateways(): ${ids.join(', ')}`,
    );
  });

  await test('disabled gateways: env cleared -> automatic gateways absent', async () => {
    // Fresh child process so require-time config caching cannot hide
    // the cleared environment.
    const childEnv = { ...process.env };
    for (const key of GATEWAY_ENV_KEYS) delete childEnv[key];
    delete childEnv.UPI_ID;
    childEnv.DB_PATH = ':memory:';
    childEnv.DEFAULT_CURRENCY = 'INR';
    childEnv.CURRENCY = 'INR';

    const childCode = [
      "'use strict';",
      `const gateways = require(${JSON.stringify(gatewaysFile)});`,
      '(async () => {',
      '  let value;',
      '  try { value = await gateways.enabledGateways(); }',
      '  catch { value = await gateways.enabledGateways(process.env); }',
      '  process.stdout.write(JSON.stringify(value));',
      '})().catch((err) => { console.error(err.message); process.exit(2); });',
    ].join('\n');

    const child = spawnSync(process.execPath, ['-e', childCode], {
      env: childEnv,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(
      child.status,
      0,
      `disabled-gateway child failed: ${(child.stderr || '').trim()}`,
    );
    const ids = gatewayIds(JSON.parse(child.stdout || '[]'));
    for (const id of ['razorpay', 'stripe', 'adyen', 'famgateway']) {
      assert.ok(
        !ids.includes(id),
        `${id} still enabled with its env cleared: ${ids.join(', ')}`,
      );
    }
  });

  await test('razorpay webhook signature: valid accepted, invalid rejected', async () => {
    const rawBody = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_test123', amount: 10000 } } },
    });
    const signature = hmacHex(DUMMY.RAZORPAY_WEBHOOK_SECRET, rawBody);
    const headers = {
      'x-razorpay-signature': signature,
      'x-signature': signature,
      signature,
    };
    assert.equal(
      await verifyWebhook('razorpay', rawBody, headers, signature),
      true,
      'valid Razorpay signature was rejected',
    );
    const bad = hmacHex('wrong-secret', rawBody);
    assert.equal(
      await verifyWebhook(
        'razorpay',
        rawBody,
        { 'x-razorpay-signature': bad, 'x-signature': bad, signature: bad },
        bad,
      ),
      false,
      'invalid Razorpay signature was accepted',
    );
  });

  await test('stripe webhook signature: valid accepted, invalid rejected', async () => {
    const rawBody = JSON.stringify({
      id: 'evt_test123',
      type: 'checkout.session.completed',
      data: {
        object: { id: 'cs_test123', amount_total: 10000, payment_status: 'paid' },
      },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = hmacHex(
      DUMMY.STRIPE_WEBHOOK_SECRET,
      `${timestamp}.${rawBody}`,
    );
    const header = `t=${timestamp},v1=${signature}`;
    assert.equal(
      await verifyWebhook(
        'stripe',
        rawBody,
        { 'stripe-signature': header, 'x-signature': header, signature: header },
        header,
      ),
      true,
      'valid Stripe signature was rejected',
    );
    const badHeader = `t=${timestamp},v1=${hmacHex('wrong-secret', `${timestamp}.${rawBody}`)}`;
    assert.equal(
      await verifyWebhook(
        'stripe',
        rawBody,
        {
          'stripe-signature': badHeader,
          'x-signature': badHeader,
          signature: badHeader,
        },
        badHeader,
      ),
      false,
      'invalid Stripe signature was accepted',
    );
  });

  await test('famgateway webhook signature: valid accepted, invalid rejected', async () => {
    const rawBody = JSON.stringify({
      event: 'payment.success',
      payment_id: 'fam_test123',
      amount: 10000,
      currency: 'INR',
    });
    const signature = hmacHex(DUMMY.FAMGATEWAY_WEBHOOK_SECRET, rawBody);
    const headers = {
      'x-famgateway-signature': signature,
      'x-fam-signature': signature,
      'x-signature': signature,
      signature,
    };
    assert.equal(
      await verifyWebhook('famgateway', rawBody, headers, signature),
      true,
      'valid FamGateway signature was rejected',
    );
    const bad = hmacHex('wrong-secret', rawBody);
    assert.equal(
      await verifyWebhook(
        'famgateway',
        rawBody,
        {
          'x-famgateway-signature': bad,
          'x-fam-signature': bad,
          'x-signature': bad,
          signature: bad,
        },
        bad,
      ),
      false,
      'invalid FamGateway signature was accepted',
    );
  });

  let payment = null;
  let paymentId = null;

  await test('createPaymentRecord creates a pending INR payment', async () => {
    assert.ok(user && user.id, 'test user was not created');
    const data = {
      userId: user.id,
      discordId: user.discordId,
      gateway: 'razorpay',
      gatewayOrderId: 'order_test123',
      amountMinor: 10000,
      currency: 'INR',
      creditMinor: 10000,
      paymentUrl: 'https://example.com/pay/test123',
    };
    const created = await payments.createPaymentRecord(data);
    // createPaymentRecord returns { payment, created }.
    payment = (created && created.payment) || created;
    assert.ok(payment, 'createPaymentRecord returned nothing');
    paymentId =
      typeof payment === 'number' || typeof payment === 'string'
        ? payment
        : payment.id ||
          payment.paymentId ||
          (payment.payment && payment.payment.id);
    assert.ok(paymentId, 'payment record has no id');
    const wallet = await store.getWallet(user.id);
    assert.equal(
      Number(wallet.balanceMinor),
      0,
      'creating a pending payment must not credit the wallet',
    );
  });

  await test('creditPaymentOnce credits once; duplicate credit is a no-op', async () => {
    assert.ok(paymentId, 'payment record was not created');
    const creditAttempts = [
      () => payments.creditPaymentOnce(paymentId),
      () =>
        payments.creditPaymentOnce({
          paymentId,
          id: paymentId,
          providerPaymentId: 'pay_test123',
        }),
      () => payments.creditPaymentOnce(paymentId, 'pay_test123'),
      () => payments.creditPaymentOnce(payment),
    ];

    let firstResult;
    let credited = false;
    for (const attempt of creditAttempts) {
      try {
        firstResult = await attempt();
      } catch {
        continue;
      }
      const wallet = await store.getWallet(user.id);
      if (Number(wallet.balanceMinor) === 10000) {
        credited = true;
        break;
      }
    }
    assert.ok(
      credited,
      `wallet was not credited 10000 paise exactly (balance: ${
        (await store.getWallet(user.id)).balanceMinor
      })`,
    );
    assert.notEqual(
      firstResult && firstResult.credited,
      false,
      'first credit reported credited=false',
    );

    // Duplicate delivery (webhook retry + polling both firing) must
    // not credit a second time, whichever calling convention is used.
    for (const attempt of creditAttempts) {
      try {
        await attempt();
      } catch {
        /* a duplicate may legitimately throw; balance is the check */
      }
    }
    const wallet = await store.getWallet(user.id);
    assert.equal(
      Number(wallet.balanceMinor),
      10000,
      'duplicate creditPaymentOnce credited the wallet again',
    );
  });

  await test('payment panel serialises as Components V2 with no accent', async () => {
    const attempts = [
      () =>
        paymentPanels.buildPaymentPanel({
          payment,
          paymentId,
          userId: user && user.id,
          gateway: 'razorpay',
          amountMinor: 10000,
          currency: 'INR',
          status: 'pending',
          paymentUrl: 'https://example.com/pay/test123',
          checkoutUrl: 'https://example.com/pay/test123',
          url: 'https://example.com/pay/test123',
        }),
      () => paymentPanels.buildPaymentPanel(payment),
      () =>
        paymentPanels.buildPaymentPanel(10000, 'INR', 'razorpay', paymentId),
    ];
    let serialized = null;
    let lastError = null;
    for (const attempt of attempts) {
      try {
        serialized = serializePanel(await attempt());
        break;
      } catch (err) {
        lastError = err;
      }
    }
    assert.ok(serialized, `buildPaymentPanel failed: ${lastError && lastError.message}`);
    assert.ok(
      !/accent/i.test(serialized.json),
      'payment panel container must not set an accent colour',
    );
    assert.ok(
      /100|razorpay|payment|pay/i.test(serialized.json),
      'payment panel shows no amount/gateway/payment text',
    );
    if (serialized.payload && serialized.payload.flags !== undefined) {
      assert.ok(
        Number(serialized.payload.flags) & 32768,
        'panel payload is missing the IsComponentsV2 flag (32768)',
      );
    }
  });

  await test('gateway select panel serialises as Components V2 with no accent', async () => {
    const gatewaysList = [
      { id: 'razorpay', name: 'Razorpay' },
      { id: 'stripe', name: 'Stripe' },
      { id: 'adyen', name: 'Adyen' },
      { id: 'famgateway', name: 'FamGateway' },
      { id: 'manual', name: 'Manual UPI' },
    ];
    const attempts = [
      () =>
        paymentPanels.buildGatewaySelectPanel({
          amountMinor: 10000,
          currency: 'INR',
          gateways: gatewaysList,
          userId: user && user.id,
        }),
      () => paymentPanels.buildGatewaySelectPanel(gatewaysList, 10000, 'INR'),
      () => paymentPanels.buildGatewaySelectPanel(10000, 'INR'),
      () => paymentPanels.buildGatewaySelectPanel(),
    ];
    let serialized = null;
    let lastError = null;
    for (const attempt of attempts) {
      try {
        serialized = serializePanel(await attempt());
        if (/razorpay|stripe|adyen|famgateway|upi/i.test(serialized.json)) break;
        serialized = null;
      } catch (err) {
        lastError = err;
      }
    }
    assert.ok(
      serialized,
      `buildGatewaySelectPanel failed or listed no gateway: ${
        lastError ? lastError.message : 'no gateway text in panel'
      }`,
    );
    assert.ok(
      !/accent/i.test(serialized.json),
      'gateway select panel container must not set an accent colour',
    );
    if (serialized.payload && serialized.payload.flags !== undefined) {
      assert.ok(
        Number(serialized.payload.flags) & 32768,
        'panel payload is missing the IsComponentsV2 flag (32768)',
      );
    }
  });

  return finish();
}

function finish() {
  const passed = results.filter((result) => result.ok).length;
  const failed = results.length - passed;
  console.log('--------------------------------------------------');
  console.log(`Summary: ${passed} passed, ${failed} failed, ${results.length} total`);
  if (failed > 0) {
    console.log('Failed tests:');
    for (const result of results.filter((entry) => !entry.ok)) {
      console.log(`  - ${result.name}`);
    }
  }
  process.exitCode = failed > 0 ? 1 : 0;
  return process.exitCode;
}

main().catch((err) => {
  console.error(`[FAIL] test runner crashed: ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
});
