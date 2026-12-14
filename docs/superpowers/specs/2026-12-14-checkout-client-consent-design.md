# Checkout with a saved card: the client's own consent (item 3)

ClickUp 1k58pwrfa1g, item 3 of Sydaria's list. Due Wed Dec 16.

## Why

A card saved in the app was saved under the no-show fee wording. Checkout
already lets the client tap "Pay $X with Visa ending NNNN" on the desk's
screen, but the server records only the staff member who opened Checkout
(`authorized_by`), not that the client agreed, to what words, when, or for
how much. If a client disputes the charge, the salon has no proof, and the
card was never agreed for paying for a service.

Chief's ruling (task comment 1800200000133534): the client agrees
themselves, by signing on the device or tapping a link; the time and the
amount are logged; a desk tick alone is not enough; plan for 3-D Secure;
keep it off on live until it works; test in Stripe test mode including a
decline; post the results on the card. Luis (Dec 12): after the results are
posted, go-live is RJ's call.

## Goals

- Every saved-card charge at Checkout carries the client's own signature,
  the exact words they were shown, the amount, the card's last 4 and the
  time, stored on that payment.
- The server refuses a saved-card charge without a signature.
- A separate switch keeps saved-card Checkout off until RJ turns it on.
- When the bank asks the client to confirm (3-D Secure), the desk can send
  the client a link to approve on their own phone.
- Checkout also offers the card saved on the client's next booked visit,
  the one the profile shows.

## Non-goals

- Cash and outside-card payments: unchanged, no signature.
- No-show fees: unchanged (they keep their own consent at booking).
- The website's optional card (item 4) and the Envision import (item 2).
- Anything sent to clients beyond the 3-D Secure link.

## Anti-goals

- A charge with no stored consent. A consent stored for a different amount
  or card than was charged.
- Card numbers or signatures leaving the app (the signature is stored, never
  emailed or shown outside the ticket).

## Approaches considered

1. **Sign on the device, link only when the bank asks** (chosen by RJ).
   Quick at the desk; the link covers the rare 3-D Secure case on the
   client's own phone.
2. Link only: every payment approved on the client's phone. Handles 3-D
   Secure always, but slow at the desk and needs a phone or email.
3. Both as equal choices: more screens for the desk to choose between.

## Design

**Switch.** `SAVED_CARD_CHECKOUT=on` (`savedCardCheckoutOn()` in
visit-money.js). Off: Checkout's card choice is disabled with "Paying with a
saved card is not switched on yet." (code `SAVED_CARD_OFF`), on the screen
and on the server. Unset in every environment, so deploying this turns
saved-card payments at Checkout off on live until RJ sets it.

**Consent words.** Built by the server, never sent by the browser:
"I agree to pay $72.00 to Synergy Salon today with my Visa ending 4242 for
this visit." `consentLine({ salon, totalCents, brand, last4 })`. Checkout's
answer carries it per card so the client's screen shows exactly what is
stored.

**Signing.** The client's screen, after the tip, shows the words and a
signature box (canvas, finger or mouse, Clear). Pay stays disabled until
there is a signature. The request sends `consent: { signature }`, a PNG
data URL. The server checks it is a PNG data URL of at most 200 KB, builds
the words again from what it is about to charge, and stores on the
payment row (migration 077, also in ensure-schema):
`consent_via` ('signature' | 'link'), `consent_text`, `consent_signature`,
`consent_at`, `consent_cents`. A card row without consent is refused
(400 `NO_CONSENT`). `authorized: true` is still required and still means
the desk showed the screen.

**The ticket** shows, for a paid card payment, "Signed by the client ·
Dec 14, 10:42 AM" with the signature, to anyone who can open the ticket.

**Upcoming-visit card.** `visitFor` adds a third card, `upcoming`: the
soonest booked visit still to come for this client, in this salon, that
carries a card, when the client has no card of their own; charged under
that visit's `card_customer_id`, as the profile's rule.

**3-D Secure.** Today a charge the bank wants confirmed ends
`requires_action` and the PaymentIntent is cancelled. New: the payment
screen then offers "Send the client a link to approve". That makes a new
payment try with `consent_via = 'link'`, status `awaiting_client` (live: it
blocks other payments on the visit; at most 30 minutes, then it fails and
its PaymentIntent is cancelled), and emails (and texts, where texts are
allowed) a link to `/appointment?ref=&t=&approve=<payment id>`. The page
shows the total, the card's last 4 and the same words with an Approve
button. Approve creates the PaymentIntent on the client's side of the
session (no `error_on_requires_action`), Stripe.js runs the bank's check,
and the server settles it as any card payment. The consent row is the tap:
time, words and amount, no signature. Checkout shows "Waiting for the
client to approve" with Check again and Cancel.

**Order.** Part 1 (switch, signature, consent storage, ticket view,
upcoming-visit card) is built and tested first; part 2 (the 3-D Secure
link) follows on the same branch. Both before the results are posted.

## Testing

- Unit and integration tests on a local Postgres with the Stripe stand-in:
  refused without signature, refused with the switch off, the consent row
  matches what was charged, a declined card stores consent on the failed
  try, the upcoming-visit card charges its own customer, the link expires.
- One end-to-end run in Stripe test mode on a local server with test keys:
  4242 (approved), 4000 0000 0000 0002 (declined), 4000 0027 6000 3184
  (bank asks, then approve through the link). Screenshots for the card.

## Left to the builder

Exact screen layout of the signature box (it follows the client screen's
existing style); the link's email and text wording (plain, no price beyond
the total being approved).
