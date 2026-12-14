/**
 * Stripe, for payroll (asked for 2026-11-05): a stylist's cash out is a
 * Stripe Connect transfer from the salon's Stripe balance to the stylist's
 * own Express account, and Stripe pays that account out to their bank.
 *
 * Plain HTTPS against Stripe's REST API rather than the SDK: four calls do
 * not justify another dependency in every function's bundle. The secret key
 * is `STRIPE_SECRET_KEY` in Vercel and never leaves the server; nothing here
 * returns it or logs it. Without it, `stripeReady()` is false and the
 * console says payouts are not switched on, instead of failing at the end.
 *
 * Tests swap the network for a stand-in with `setStripeTransport`, so they
 * check the guarantees (idempotency, verification, refusals) without
 * touching Stripe.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const API = 'https://api.stripe.com/v1';
// Stripe Connect's sign-in ("Connect with Stripe", as Centro does it): the
// salon's own, existing Stripe account is linked to the app's platform
// account (2026-11-13). It answers on its own host, not the API's.
const CONNECT = 'https://connect.stripe.com';

let transport = null;

/** For tests: replace the network with `fn(method, path, params, headers)`. */
export function setStripeTransport(fn) { transport = fn; }

export function stripeReady() {
  return Boolean(transport || process.env.STRIPE_SECRET_KEY);
}

/**
 * Payroll's payouts, kept off until Synergy App 2.0 (Luis, 2026-11-13).
 * STRIPE_SECRET_KEY is now the app's own platform key, there so salons can
 * connect their Stripe; without this switch, setting it would have turned
 * Cash Out on and paid stylists out of the platform's balance. It takes
 * STRIPE_PAYOUTS=on as well. Tests drive payroll through a stand-in.
 */
export function payoutsOn() {
  return Boolean(transport) || (Boolean(process.env.STRIPE_SECRET_KEY) && process.env.STRIPE_PAYOUTS === 'on');
}

/**
 * Whether a no-show fee may be split between stylist and salon: only with
 * STRIPE_PAYOUTS=on (the product owner, 2026-11-26). Unlike payoutsOn() it
 * ignores the test transport on purpose: the stand-in would otherwise turn
 * splitting on in every test and the gate could never be seen to hold.
 */
export function splitsOn() {
  return process.env.STRIPE_PAYOUTS === 'on';
}

/**
 * Card on file's own switch: holds for a card, the policy's on switch, the
 * desk's card step, the manage page's card step, approving a fee and the
 * webhook's card saves all ask this, never stripeReady. The key alone is not
 * enough: it is the platform's key, set so salons can connect their Stripe,
 * and card fees must not start just because it is there. They take
 * STRIPE_CARD_FEES=on, and a live key (sk_live_, rk_live_) also takes
 * STRIPE_CARD_FEES_LIVE=on, so a test setup cannot charge real cards by a
 * key being swapped. Tests drive it through the stand-in.
 */
export function cardFeesOn() {
  if (transport) return true;
  const key = process.env.STRIPE_SECRET_KEY || '';
  let why = null;
  if (!key) why = 'no STRIPE_SECRET_KEY';
  else if (process.env.STRIPE_CARD_FEES !== 'on') why = 'STRIPE_CARD_FEES is not on';
  else if (/^(sk|rk)_live_/.test(key) && process.env.STRIPE_CARD_FEES_LIVE !== 'on') {
    why = 'a live key without STRIPE_CARD_FEES_LIVE=on';
  }
  if (why && cardFeesOffSaid !== why) {
    // Once per reason per warm function, so the log says why without filling.
    cardFeesOffSaid = why;
    console.warn(`card fees are off: ${why}`);
  }
  return !why;
}
let cardFeesOffSaid = null;

/**
 * Whether STRIPE_SECRET_KEY is the salon's own Stripe account's key rather
 * than a Connect platform's: set with no Connect client (STRIPE_CLIENT_ID).
 * That is how Synergy runs since 2026-12-05 (Luis kept Connect off on
 * 2026-11-13): saved cards, no-show fees and ticket payments are made on
 * the key's own account, with no Stripe-Account header. Read from the
 * environment only, so the test stand-in does not turn it on.
 */
export function ownKey() {
  return Boolean(process.env.STRIPE_SECRET_KEY) && !process.env.STRIPE_CLIENT_ID;
}

/** A live key (sk_live_, rk_live_) is live mode; the key itself is never returned. */
export function keyIsLive() {
  return /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY || '');
}

/**
 * The publishable key the website's card form loads Stripe with (the card
 * form inside the booking popup, 2026-12-11). Public by design, but only
 * handed out when it is a publishable key of the same mode as the secret
 * key: a live form against a test session (or the reverse) cannot finish.
 * Null means the popup sends the guest to the manage page instead.
 */
export function publishableKey() {
  const pk = String(process.env.STRIPE_PUBLISHABLE_KEY || '').trim();
  if (!/^pk_(live|test)_[A-Za-z0-9]+$/.test(pk)) return null;
  return (pk.startsWith('pk_live_') === keyIsLive()) ? pk : null;
}

/** The account the key belongs to: the salon's own, with ownKey(). */
export function getOwnAccount() {
  return call('GET', '/account');
}

/** "Connect with Stripe" needs the platform's key and its Connect client id (ca_...). */
export function connectReady() {
  return Boolean(transport) || Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_CLIENT_ID);
}

/** Stripe's form encoding, nested keys included (capabilities[transfers][requested]). */
function encode(params, prefix = '', out = []) {
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') encode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.join('&');
}

/** A Stripe error, with Stripe's own message for the person and its code for the log. */
export class StripeError extends Error {
  constructor(message, { status = 0, code = null, type = null, paymentIntentId = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.type = type;
    // A declined off-session charge still leaves a PaymentIntent, and its id
    // is how the webhook's later event for it finds the fee.
    this.paymentIntentId = paymentIntentId;
  }
}

/**
 * One request. `connect` sends it to Stripe Connect's host (the stand-in
 * sees the path as `connect:/oauth/token`); `account` makes it on a
 * connected account's behalf (the Stripe-Account header), which is how the
 * salon's own cards and charges will live in the salon's own Stripe.
 */
async function call(method, path, params = null, { idempotencyKey = null, connect = false, account = null } = {}) {
  const headers = {};
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  if (account) headers['Stripe-Account'] = account;
  if (transport) return transport(method, connect ? `connect:${path}` : path, params, headers);
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new StripeError('Stripe is not set up on this site yet.', { code: 'not_configured' });
  const base = connect ? CONNECT : API;
  const body = params && method !== 'GET' ? encode(params) : null;
  const url = params && method === 'GET' ? `${base}${path}?${encode(params)}` : `${base}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2024-06-20',
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data.error || {};
    // Connect's sign-in answers errors as { error: 'invalid_grant', error_description }.
    if (typeof data.error === 'string') {
      throw new StripeError(data.error_description || `Stripe answered ${res.status}.`, { status: res.status, code: data.error });
    }
    throw new StripeError(e.message || `Stripe answered ${res.status}.`, {
      status: res.status, code: e.code || null, type: e.type || null, paymentIntentId: e.payment_intent?.id || null,
    });
  }
  return data;
}

/** A new Express account for a stylist, able to receive transfers. */
export function createAccount({ email, name, staffUserId, tenantId }) {
  const [first, ...rest] = String(name || '').trim().split(/\s+/);
  return call('POST', '/accounts', {
    // Controller keys in place of `type=express`: the platform carries fees
    // and losses (so a no-show fee can be split), Stripe collects what the
    // stylist owes it, and the stylist still gets the Express dashboard.
    controller: {
      stripe_dashboard: { type: 'express' },
      fees: { payer: 'application' },
      losses: { payments: 'application' },
      requirement_collection: 'stripe',
    },
    country: 'US',
    email: email || undefined,
    business_type: 'individual',
    individual: first ? { first_name: first, last_name: rest.join(' ') || undefined, email: email || undefined } : undefined,
    capabilities: { transfers: { requested: true } },
    metadata: { staff_user_id: staffUserId, tenant_id: tenantId },
  }, { idempotencyKey: `acct-${staffUserId}` });
}

export function getAccount(id) {
  return call('GET', `/accounts/${encodeURIComponent(id)}`);
}

/** Stripe's own onboarding page for the account (bank, identity), one use, minutes long. */
export function accountLink(id, { refreshUrl, returnUrl }) {
  return call('POST', '/account_links', {
    account: id, refresh_url: refreshUrl, return_url: returnUrl, type: 'account_onboarding',
    // Everything Stripe will ever need, up front, so a stylist is not sent
    // back later when a threshold is crossed.
    collect: 'eventually_due',
  });
}

/** A one-time link into the stylist's Express dashboard (payout history, bank). */
export function loginLink(id) {
  return call('POST', `/accounts/${encodeURIComponent(id)}/login_links`, {});
}

/**
 * Money from the salon's balance to the stylist's account. The key is the
 * cash out's own id: sent twice (a retry, a timeout), Stripe returns the
 * same transfer instead of paying twice.
 */
export function createTransfer({ amountCents, destination, idempotencyKey, group, description, metadata, sourceTransaction }) {
  return call('POST', '/transfers', {
    amount: amountCents, currency: 'usd', destination, transfer_group: group, description, metadata,
    // Ties a split to the charge it came from, so it waits for those funds.
    source_transaction: sourceTransaction,
  }, { idempotencyKey });
}

/**
 * The transfer made for a cash out, found by its group, or null. Used to
 * settle one whose answer was lost: looking it up can never pay, where
 * sending it again could once Stripe's idempotency key has expired (24h).
 */
export async function findTransfer(group) {
  const list = await call('GET', '/transfers', { transfer_group: group, limit: 3 });
  return (list?.data || [])[0] || null;
}

/**
 * Every transfer in a transfer group, page by page: how a fee's share whose
 * answer was lost is found again (each carries {fee, share} in metadata).
 */
export async function listTransfers({ transferGroup }) {
  const out = [];
  let startingAfter;
  // A visit's group holds a few transfers; the cap only stops a runaway loop.
  for (let page = 0; page < 100; page += 1) {
    const res = await call('GET', '/transfers', { transfer_group: transferGroup, limit: 100, starting_after: startingAfter });
    const data = Array.isArray(res?.data) ? res.data : [];
    out.push(...data);
    if (!res?.has_more || !data.length) return out;
    startingAfter = data[data.length - 1].id;
  }
  throw new StripeError('Too many transfers to list.', { code: 'too_many' });
}

export function getTransfer(id) {
  return call('GET', `/transfers/${encodeURIComponent(id)}`);
}

/** What the console needs to know about an account, and nothing about the person's bank. */
export function accountState(acct) {
  if (!acct) return { connected: false, ready: false, needsInfo: false };
  const transfers = acct.capabilities?.transfers;
  const ready = Boolean(acct.payouts_enabled && transfers === 'active');
  const bank = (acct.external_accounts?.data || [])[0];
  return {
    connected: Boolean(acct.details_submitted),
    ready,
    needsInfo: !ready,
    // "Chase ••••6789": enough to know where the money goes, nothing more.
    bank: bank ? `${bank.bank_name || (bank.object === 'card' ? bank.brand : 'Bank')} ••••${bank.last4}` : null,
  };
}

// ── The salon's own Stripe, linked by "Connect with Stripe" ──────────────

/**
 * Stripe's own sign-in page, where the owner signs in to the salon's
 * existing Stripe account (or makes one) and approves the link. `state` is
 * signed by the caller and comes back unchanged; `redirectUri` must be one
 * listed in the platform's Connect settings, or Stripe refuses it.
 */
export function connectUrl({ state, redirectUri, email }) {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.STRIPE_CLIENT_ID || 'ca_test',
    scope: 'read_write',
    state,
    redirect_uri: redirectUri,
  });
  if (email) q.set('stripe_user[email]', email);
  return `${CONNECT}/oauth/authorize?${q}`;
}

/**
 * The code Stripe sent back, swapped for the linked account's id. Stripe
 * also returns keys for that account; they are not kept: the platform's own
 * key with the account's id (Stripe-Account) does everything the app needs.
 */
export async function exchangeConnectCode(code) {
  const t = await call('POST', '/oauth/token', { grant_type: 'authorization_code', code }, { connect: true });
  if (!t?.stripe_user_id) throw new StripeError('Stripe did not say which account was connected.', { code: 'no_account' });
  return { account: t.stripe_user_id, livemode: Boolean(t.livemode) };
}

/** Unlinks the salon's account from the platform (Disconnect). */
export function deauthorizeAccount(account) {
  return call('POST', '/oauth/deauthorize', {
    client_id: process.env.STRIPE_CLIENT_ID || 'ca_test', stripe_user_id: account,
  }, { connect: true });
}

/** What Settings shows about the salon's account: its name, and whether it can take payments. */
export function salonAccountState(acct) {
  if (!acct) return null;
  const bp = acct.business_profile || {};
  return {
    name: acct.settings?.dashboard?.display_name || bp.name || acct.email || null,
    email: acct.email || null,
    chargesEnabled: Boolean(acct.charges_enabled),
    detailsSubmitted: Boolean(acct.details_submitted),
  };
}

// ── Card on file ─────────────────────────────────────────────────────────

/**
 * The guest as a Stripe customer; one per contact (or, for a booking that
 * does not own its contact, one per appointment: `key`), however often it is asked.
 */
export function createCustomer({ name, email, phone, tenantId, contactId, appointmentId = null, key = null }) {
  const metadata = appointmentId ? { tenant_id: tenantId, appointment_id: appointmentId } : { tenant_id: tenantId, contact_id: contactId };
  return call('POST', '/customers', { name, email, phone, metadata }, { idempotencyKey: key || `cus-${contactId}` });
}

// Stripe refuses custom_text longer than this, which would fail the whole
// checkout and so leave the guest unable to book.
export const CONSENT_MAX = 1200;
// Counted in UTF-16 units, which is never fewer than characters, so the limit
// holds however Stripe counts. A cut never leaves half a surrogate pair.
const capConsent = (text) => {
  const t = String(text ?? '');
  if (t.length <= CONSENT_MAX) return t;
  let cut = t.slice(0, CONSENT_MAX - 1);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
};

/**
 * Stripe's hosted page that saves a card without charging it. The key makes a
 * retry of the same request the same session; a request with different
 * parameters must carry a different key (Stripe refuses a reused one).
 */
export function createSetupCheckout({
  customer, successUrl, cancelUrl, expiresAt, consentText, metadata, idempotencyKey = null, embedded = false,
}) {
  return call('POST', '/checkout/sessions', {
    mode: 'setup',
    customer,
    currency: 'usd',
    payment_method_types: ['card'],
    // Stripe's own wallet adds a bank choice ('$5 back') to a card-only page;
    // the guest is asked for a card, and a card is what the fee is charged to.
    wallet_options: { link: { display: 'never' } },
    // Embedded: the form opens inside the website's booking popup and never
    // redirects (a card needs no redirect; 3-D Secure runs in the form), so
    // it has no success or cancel page, and Stripe answers a client secret.
    ...(embedded
      ? { ui_mode: 'embedded', redirect_on_completion: 'never' }
      : { success_url: successUrl, cancel_url: cancelUrl }),
    expires_at: expiresAt,
    // The guest sees the fee policy beside the button they press.
    custom_text: { submit: { message: capConsent(consentText) } },
    setup_intent_data: { metadata },
    metadata,
  }, { idempotencyKey });
}

/** The finished session with the saved card, which is how the webhook learns its id. */
export function getCheckoutSession(id) {
  return call('GET', `/checkout/sessions/${encodeURIComponent(id)}`, { expand: ['setup_intent.payment_method'] });
}

/**
 * A SetupIntent with its card, for the webhook's fallback event, which names
 * the card only by id: brand, last 4 and expiry come from Stripe, never the event.
 */
export function getSetupIntent(id) {
  return call('GET', `/setup_intents/${encodeURIComponent(id)}`, { expand: ['payment_method'] });
}

/** A saved card as Stripe holds it: the client profile reads the name on it. */
export function getPaymentMethod(id) {
  return call('GET', `/payment_methods/${encodeURIComponent(id)}`);
}

/**
 * Takes a saved card off its customer, so it can never be charged again
 * (the client profile's Remove card, 2026-12-05).
 */
export function detachPaymentMethod(id) {
  return call('POST', `/payment_methods/${encodeURIComponent(id)}/detach`);
}

/**
 * An event as Stripe holds it, for a webhook whose raw body the platform did
 * not keep: its signature cannot be checked then, so the event is read from
 * Stripe by its id and only Stripe's copy is acted on.
 */
export function getEvent(id) {
  return call('GET', `/events/${encodeURIComponent(id)}`);
}

/** A charge with the guest absent (a no-show fee). The key makes a retry the same charge. */
export function chargeOffSession({ customer, paymentMethod, amountCents, group, metadata, idempotencyKey }) {
  return call('POST', '/payment_intents', {
    amount: amountCents,
    currency: 'usd',
    customer,
    payment_method: paymentMethod,
    confirm: true,
    off_session: true,
    transfer_group: group,
    metadata,
  }, { idempotencyKey });
}

/**
 * A charge to a saved card with the client there and agreeing to it (a visit
 * at checkout). Their bank asking them to approve it would need a page this
 * has not got, so that is a refusal, not a payment left half made.
 */
export function chargePresent({ customer, paymentMethod, amountCents, group, metadata, idempotencyKey }) {
  return call('POST', '/payment_intents', {
    amount: amountCents,
    currency: 'usd',
    customer,
    payment_method: paymentMethod,
    payment_method_types: ['card'],
    confirm: true,
    error_on_requires_action: true,
    transfer_group: group,
    metadata,
  }, { idempotencyKey });
}

/**
 * A saved card charged while the client is on their own phone, approving it
 * (pay-link.js). Unlike chargePresent, a bank that wants the cardholder to
 * confirm (3-D Secure) leaves the PaymentIntent waiting, `requires_action`
 * with its client_secret, for Stripe.js on the client's page to finish.
 */
export function chargeWithClient({ customer, paymentMethod, amountCents, group, metadata, idempotencyKey }) {
  return call('POST', '/payment_intents', {
    amount: amountCents,
    currency: 'usd',
    customer,
    payment_method: paymentMethod,
    payment_method_types: ['card'],
    confirm: true,
    use_stripe_sdk: true,
    transfer_group: group,
    metadata,
  }, { idempotencyKey });
}

/**
 * The PaymentIntent made for a visit payment, found by the payment's id in
 * its metadata, or null: how a charge whose answer was lost is found again.
 * A listing, not Stripe's search, which runs a minute or more behind.
 */
export async function findPaymentIntent({ customer, since, payment }) {
  let startingAfter;
  for (let page = 0; page < 10; page += 1) {
    const res = await call('GET', '/payment_intents', {
      customer, limit: 100, starting_after: startingAfter,
      created: { gte: Math.floor(since.getTime() / 1000) - 300 },   // Stripe's clock is not this one
    });
    const data = Array.isArray(res?.data) ? res.data : [];
    const hit = data.find((pi) => pi?.metadata?.payment === payment);
    if (hit || !res?.has_more || !data.length) return hit || null;
    startingAfter = data[data.length - 1].id;
  }
  throw new StripeError('Too many payments to look through.', { code: 'too_many' });
}

/** A charge with its balance transaction, for the fee Stripe took. */
export function getCharge(id) {
  return call('GET', `/charges/${encodeURIComponent(id)}`, { expand: ['balance_transaction'] });
}

export function getPaymentIntent(id) {
  return call('GET', `/payment_intents/${encodeURIComponent(id)}`);
}

/**
 * Cancels a PaymentIntent that is waiting on the guest (requires_action or
 * requires_payment_method), so a fee tried again or waived cannot also be
 * paid on its old attempt.
 */
export function cancelPaymentIntent(id) {
  return call('POST', `/payment_intents/${encodeURIComponent(id)}/cancel`, {});
}

export function refundCharge({ charge, amountCents, idempotencyKey }) {
  return call('POST', '/refunds', { charge, amount: amountCents }, { idempotencyKey });
}

/**
 * A dispute as Stripe holds it, with its balance transactions, whose fees are
 * what a lost dispute cost: read for an event that arrived without them.
 */
export function getDispute(id) {
  return call('GET', `/disputes/${encodeURIComponent(id)}`);
}

/** Takes back part or all of a split sent to a stylist. */
export function reverseTransfer({ transfer, amountCents, idempotencyKey }) {
  return call('POST', `/transfers/${encodeURIComponent(transfer)}/reversals`, { amount: amountCents }, { idempotencyKey });
}

/**
 * Proves a webhook came from Stripe: HMAC-SHA256 of `${t}.${raw body}` with
 * the endpoint's secret, against any v1 in the header, within a few minutes
 * (a captured request cannot be replayed later). Throws `bad_signature`.
 * `raw` must be the bytes as received; a re-serialised body never matches.
 */
export function verifyWebhook(raw, sigHeader, secret, nowSec, toleranceSec = 300) {
  const fail = (why) => new StripeError(`Webhook signature not accepted (${why}).`, { code: 'bad_signature' });
  if (!secret) throw fail('no secret');
  let t = null;
  const sigs = [];
  for (const part of String(sigHeader || '').split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') sigs.push(v);
  }
  if (!t || !/^\d+$/.test(t)) throw fail('no timestamp');
  if (!sigs.length) throw fail('no v1 signature');
  // A missing or broken clock would make the age below NaN, and NaN is never
  // greater than the tolerance, so the replay check would quietly pass.
  if (typeof nowSec !== 'number' || !Number.isFinite(nowSec)) throw fail('no clock');
  if (Math.abs(nowSec - Number(t)) > toleranceSec) throw fail('too old');
  // The bytes themselves: decoding to text and back would change any byte
  // that is not valid UTF-8, and then a genuine signature would not match.
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
  const want = createHmac('sha256', secret).update(`${t}.`).update(bytes).digest();
  // timingSafeEqual throws on unequal lengths, so a short one is a plain miss.
  const ok = sigs.some((s) => {
    const got = Buffer.from(s, 'hex');
    return got.length === want.length && timingSafeEqual(got, want);
  });
  if (!ok) throw fail('mismatch');
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw fail('not json'); }
}
