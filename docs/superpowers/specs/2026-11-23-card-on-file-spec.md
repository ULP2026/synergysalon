# Card on file and no-show fees: spec

Collected from ClickUp card 1k58pwrdap0 (Luis's decisions of 2026-11-19 and
2026-11-20, relayed by Boss and Chief; Cindy's Stripe build spec). The
amounts below are the **example test values** Luis gave for the test cases,
not salon prices: every amount and percentage is a setting the owner types.

## Gate

Kim is not added, and her book is not opened, until this is built and passes
in Stripe **test mode**. Nothing goes live, no live keys, no activation
without Luis's own yes. Every Stripe API call waits until RJ has his own
restricted TEST key and webhook secret in his environment (Cindy invites him
to the SynergyApp test sandbox). Until then all Stripe code is written and
tested against the stand-in transport (`setStripeTransport`). ZZ data only.
Git log and diff to Boss before any push.

## Accounts (Cindy)

- Platform: the SynergyApp Stripe sandbox. Connect, Express accounts,
  platform-liable losses, **separate charges and transfers**. Platform fee 0.
- SynergyApp owns the Customer and the saved card (created on the platform).
- Stylists: Express connected accounts, created by API with
  `controller[stripe_dashboard][type]=express`, `controller[fees][payer]=application`,
  `controller[losses][payments]=application`,
  `controller[requirement_collection]=stripe`, onboarded with Account Links.
- Salon: in test, a test connected account stands in. The real salon account
  (Dina's) connects only at go-live.

## Card on file (no charge at booking)

- Online booking requires a saved card before the booking is confirmed.
  Card is saved, never charged at booking.
- SetupIntent (`usage=off_session`) or Checkout in setup mode; store the
  PaymentMethod.
- Consent text shown at booking: a fee for a no-show or a cancel inside 24h,
  the amount pulled from settings. Save the consent timestamp and the policy
  version with the booking.

## No-show / late cancel

- A cancel or no-show inside 24 hours incurs the fee. An on-time cancel does not.
- The stylist flags it; a manager reviews and approves in the app; only then
  an off-session PaymentIntent on the platform for the configured fee,
  `transfer_group=booking_<id>`, metadata booking/stylist/salon.
- Declines and `authentication_required`: notify the manager, no automatic
  retry. (Luis, Nov 13: a "Try again" on a failed charge.)

## Split (after `payment_intent.succeeded`; actual Stripe fee from the charge's balance_transaction)

- The owner sets each stylist as COMMISSION (stylist X%, salon the rest) or
  BOOTH RENTER (stylist 100%, salon 0). Switching applies to new payments only.
- The Stripe fee comes out of the stylist's share (settled for no-shows and
  for service charges).
- Two Transfers with `source_transaction=<charge>` and the same
  transfer_group (stylist, salon). Skip any zero transfer.
- Booth rent: per-stylist schedule (amount, period weekly or monthly) and a
  running rent_due accruing each period. At transfer time, if rent_due > 0,
  send min(stylist_cut, rent_due) to the salon with `metadata[type]=booth_rent`,
  the rest to the stylist, lower rent_due. Carry-forward of unpaid rent is
  built behind a setting. Do NOT use Account Debits.

## Refunds and disputes (platform liable)

- Refund on the platform, then proportional Transfer Reversals on both
  transfers; booth-rent holdbacks reverse and rent_due is restored.
- `charge.dispute.created`: freeze further transfers for that booking. If
  lost, reverse the shares; who absorbs the dispute fee is a setting.

## Webhook

One test endpoint on the platform, connected-account events included:
`setup_intent.succeeded`, `payment_intent.succeeded`, `payment_intent.payment_failed`,
`payment_intent.requires_action`, `charge.refunded`, `charge.dispute.created`,
`charge.dispute.closed`, `account.updated`, `transfer.created`, `transfer.reversed`.

## Settings (Luis decides later; never hard-coded)

Dispute-fee payer; who pays the Stripe fee on regular service charges;
unpaid-rent carry-forward; card reader vs online (build online only).

## Test cases (attach evidence for each)

1. Commission 60%, $100: stylist $60 minus the Stripe fee; salon $40.
2. Booth renter, $100, no rent due: stylist $100 minus the Stripe fee; salon $0, no zero transfer.
3. Booth renter, rent $200/week, one $100 payment in the week: $100 minus the Stripe fee to rent, nothing paid out, the rest of the rent carries forward.
4. Booth renter, carried-forward rent then more payments: rent cleared first, remainder to the stylist; statement shows rent withheld and still owed.
5. Monthly rent period: as 3 and 4 on a monthly schedule.
6. Owner switches a stylist between COMMISSION and BOOTH RENTER: new payments use the new arrangement only.
7. No-show: stylist flags, manager approves, card charged off-session, split follows the stylist's arrangement.
8. Refund after a split: both transfers reverse proportionally and any rent holdback is restored to rent_due.

Chief's acceptance (test mode): an online booking with a test card saved and
$0 charged; a cancel or no-show inside 24 hours charged the fee; an on-time
cancel charged nothing.

## Out of this plan (next plan)

Service charges at checkout (charging the saved card or an on-session
payment for the visit itself, same split). The split, the rent ledger and the
webhook built here are what it will reuse.

## Answers, 2026-11-23 (Boss's review; Cindy)

- Commission X% is what the stylist gets, minus the Stripe fee; the salon
  gets the rest. A booth renter gets 100% minus the Stripe fee minus any rent
  owed on the ledger, which goes to the salon first. Added as test case 9.
- The 24h cancel window is the default value in the setting.
- Salon account in test: a Standard test account connected through the
  existing Connect with Stripe button, not Express; at go-live the salon's
  real Standard account connects the same way. Stylists stay Express,
  created via the API with the controller settings and onboarded with
  Account Links.
- Stripe fee kept on refunds: a per-salon setting, (a) the stylist carries it
  as a debit on the same holdback ledger, taken from their next payout
  (default), or (b) the platform absorbs it.
- Order: the former stylist's removal first. Then data and settings, and the split and rent ledger
  tests, on the local branch with no Stripe calls and no push. The booking,
  desk and manager screens wait for Luis's answers. The sandbox invite waits
  for Luis.

## Luis's answers, 2026-11-23 (card comment 1800200000033558)

- Returning clients may reuse a saved card. It is tied to the client's own
  record, never found by an email lookup alone, and the client sees the last 4
  and confirms before it is used (design in card comment 1800200000034711: a
  one-time code to the email/phone on record, or a card link sent there).
- Desk and Karen-by-text bookings need a card on file before the booking is
  confirmed (send card link; confirmed by the signed webhook).
- If Stripe is unavailable, covered stylists show "call the salon".
- A late reschedule is not a late cancel.
- Each manager reviews fees for their own chair only.
- No-show is marked only after a grace period; the minutes are a salon setting.
- Refund fee: the stylist carries the Stripe fee kept on a refund, debited from
  their next payout (Nov 23, 10:56 AM ET). Add a refund test case.
- New due date: Fri Dec 4. Sandbox invite still held.
