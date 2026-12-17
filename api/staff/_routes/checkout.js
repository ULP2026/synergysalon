/**
 * GET  /api/staff/checkout?ref=: what the checkout screen shows for a visit.
 * POST /api/staff/checkout { ref, action, ... }:
 *   pay    { requestId, method, tipCents, totalCents } with { card, last4, authorized } or { keptBy }
 *   check  ask Stripe what became of a payment still going through
 *   refund { payment, amountCents, expectedRefundedCents, reason }: asks for it. Nothing moves until the
 *          owner or an admin approves it in Money, Fees to review (refund-requests.js)
 *   link   { card, last4, tipCents, totalCents, authorized }: the client approves on their phone (pay-link.js)
 *   link-cancel { link }
 *
 * The rules are visit-pay.js's. Everyone reaches only the visits in their own
 * chair, as with the ticket itself (assertMyAppointment).
 */
import { assertSameOrigin, requireStaff } from '../../_lib/auth.js';
import { HttpError, handler, json, readJson, requireString } from '../../_lib/http.js';
import { cancelPayLink, openLinkFor, sendPayLink } from '../../_lib/pay-link.js';
import { askVisitRefund, refundsForVisit } from '../../_lib/refund-requests.js';
import { tenantForUser } from '../../_lib/tenant.js';
import { checkPayment, checkoutFor, payVisit } from '../../_lib/visit-pay.js';
import { assertMyAppointment } from './appointment.js';

const ACTIONS = {
  pay: payVisit, check: checkPayment, refund: askVisitRefund, link: sendPayLink, 'link-cancel': cancelPayLink,
};

export default handler({
  async GET(req, res) {
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    const ref = requireString(new URL(req.url, 'http://localhost').searchParams.get('ref'), 'Reference', { max: 16 }).toUpperCase();
    await assertMyAppointment(user, tenant, ref);
    // The link still waiting is added here: pay-link.js builds on visit-pay.js,
    // so visit-pay.js does not reach back into it.
    const co = await checkoutFor(tenant, user, ref);
    return json(res, 200, co.on === false && !co.payments ? co : {
      ...co, link: await openLinkFor(tenant, ref), refunds: await refundsForVisit(tenant, ref),
    });
  },

  async POST(req, res) {
    assertSameOrigin(req);
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    const body = await readJson(req);
    const ref = requireString(body.ref, 'Reference', { max: 16 }).toUpperCase();
    await assertMyAppointment(user, tenant, ref);
    if (!Object.hasOwn(ACTIONS, String(body.action))) throw new HttpError(400, 'That is not something checkout can do.');
    return json(res, 200, await ACTIONS[body.action](tenant, user, ref, body));
  },
});
