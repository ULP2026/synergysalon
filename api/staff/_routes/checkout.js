/**
 * GET  /api/staff/checkout?ref=: what the checkout screen shows for a visit.
 * POST /api/staff/checkout { ref, action, ... }:
 *   pay    { requestId, method, tipCents, totalCents } with { card, last4, authorized } or { keptBy }
 *   check  ask Stripe what became of a payment still going through
 *   refund { payment, amountCents, expectedRefundedCents } (the owner and admins)
 *
 * The rules are visit-pay.js's. Everyone reaches only the visits in their own
 * chair, as with the ticket itself (assertMyAppointment).
 */
import { assertSameOrigin, requireStaff } from '../../_lib/auth.js';
import { HttpError, handler, json, readJson, requireString } from '../../_lib/http.js';
import { tenantForUser } from '../../_lib/tenant.js';
import { checkPayment, checkoutFor, payVisit, refundVisit } from '../../_lib/visit-pay.js';
import { assertMyAppointment } from './appointment.js';

const ACTIONS = { pay: payVisit, check: checkPayment, refund: refundVisit };

export default handler({
  async GET(req, res) {
    const user = await requireStaff(req);
    const tenant = await tenantForUser(user);
    const ref = requireString(new URL(req.url, 'http://localhost').searchParams.get('ref'), 'Reference', { max: 16 }).toUpperCase();
    await assertMyAppointment(user, tenant, ref);
    return json(res, 200, await checkoutFor(tenant, user, ref));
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
