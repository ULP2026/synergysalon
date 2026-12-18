# Synergy Salon: working notes

Read `README.md` first: it is the PMC, the client's brand and business record,
and it governs what may be said on the site. This file covers the code.

## What this repo is

The public site for a hair salon in Valrico, Florida, plus a booking system
and a staff console.

```
synergysalon.com          the public site (static HTML)
app.synergysalon.com      the staff console (same project, host-based routing)
join.synergysalon.com     Rent a Chair landing (separate Vercel project, root: join/)
```

Hosted on Vercel from one repo, two projects. `vercel.json` does host-based
redirects; `.vercelignore` must not exist, because it applies to every project
built from the repo and once emptied the join deployment.

## The homepage is "Coming Soon" (from 2026-12-18, asked for)

`synergysalon.com/` redirects (307, not permanent) to `/coming-soon`
(`coming-soon.html`: white, the navy logo, and since the same day "For
appointments Call 813.654.2055" in place of "Coming Soon", the number a
plain tel: link); the first entry
for `/` in `vercel.json`'s redirects. `index.html` is untouched and every
other page, `app.`, `join.` and the API are as before. A rewrite cannot do
it (a file wins over a rewrite) and middleware cannot either: it counts as a
function and the Hobby plan's 12 are all used, so that deploy was refused.
To bring the homepage back, delete that redirect.

## join.synergysalon.com

`join/index.html` is a bundle like the main pages, served by its own Vercel
project (root `join/`), so anything it loads must be under `join/assets/`.
Its header is the main site's (util strip, bar with in-page links, burger and
drawer, same CSS values), and it runs the main site's Lenis on the GSAP
ticker (the same three files, copied). Behaviour lives in the page's own
`text/x-dc` component, `joinMount()`, as plain DOM: the page never
re-renders, and a setState would redraw the template and drop the
transforms. The hero sits in a 150vh `.hero-pin`; the panel is sticky and
scales by `1 - k * p(2 - p)` (k .42 from 1180px, .10 from 768px, off below
768 and for reduced motion), and `#tour` has no sheet of its own: it is the
page, pulled up by exactly what the shrunk hero gives back (74k vh), so it
follows the hero with no band and no overlap. The fold is the main site's
hero (badge and title centred, chair centred and rising into the title's
last line, placed by `placeChair` as on the main site; details along the
foot). Images below the fold open from an inset frame as they scroll in
(GSAP ScrollTrigger, scrubbed, off for reduced motion). From 1180px, with motion allowed, two salon photos per side
(`.fold-gal`, a sticky layer behind the panel) slide out from behind the card
as it shrinks, laid out as the Legacy home page's: two equal portrait cards a
side, 18px apart, a little lower than the card. The tour section has no side
photos (removed on request). The black footer is
the only footer; the old gray one was removed on request. Book a Salon Tour
lands the whole form in view, counting the phone's bottom bar. It opens with
the main site's loader, copied beat for beat (SYNERGY, the three-picture
window, the card growing into the fold, then chair, header, headline, foot):
`html.js-anim` is armed in the template head, `playIntro()` runs it, and it
is skipped for reduced motion or when the page opens part way down. While
it runs the hero is `position:relative` (`.rc.intro`), because sticky
always makes a stacking context and would keep the card under the loader.
Type follows the main site's measured scale: labels 14px/500 untracked, the
fold headline as its h1, the fold paragraph as its hero lede, paragraphs
16px/1.5, small titles and FAQ questions 20px/500. The GoHighLevel iframe,
its embed script and the thank-you message listener are untouched.
**The round of 2026-11-23** (asked for): the fold badge reads "All your
Marketing, done-for-you"; the form section "Book a salon tour" over "Come
see the salon & pick a chair"; the Why Synergy section (Commission salon,
Solo suite, A chair at Synergy) is gone, and What You Get sits right under
the form with the badge "Why Synergy" ("Why you get" for a day, then changed on request), "Here's
everything that comes with it.", the old Why lede, and a **Learn more
about Karen** button (`.kcta`, the app's Call Karen layout: her round
picture with the green dot, the name over "Synergy Salon's Assistant", the
arrow; `join/assets/karen-still-v2.webp`, to https://app.synergysalon.com/)
inside The Big One card under its text (`.g-big-cta`; moved there on
request the same day from beside Book a Salon Tour). The big card's icon is
a star. The menus lost Why Synergy and list What You Get first. The final
band's Call button is Learn more about Karen, the same `.kcta` (her picture, name and role) on the band's glass style. The fold's top strip
(`.util-bar.util-powered`) reads "This Salon is powered by TheSynergyApp™ |
Learn more about Karen >" in place of the phone, today's hours and "Se
habla español" (moved there on request from a banner at the foot), and
shows on phones too (it was hidden under 992px). The scroll-in image
frames skip `.kc-pic`.

## The pages are design-tool exports

`index.html` and the four service pages are single-file bundles from a design
tool. A bundle holds:

- `<script type="__bundler/manifest">`: base64 assets, some gzipped
- `<script type="__bundler/template">`: the whole page as a JSON string
- a loader that mints blob URLs and calls `documentElement.replaceWith()`

Two consequences that have each cost a day:

**A script inside the template never executes.** The parser only runs scripts
it parsed itself, and `replaceWith()` does not count. Anything that must run
(tracking, the booking adapter) goes in the *static* `<head>`, binds to
`document` or `window` (both survive the replacement), and delegates its
handlers. This is not obvious locally, where it can appear to work.

**Every export drops what is not in the design source.** GA4, canonical,
description, Open Graph, favicons, real reviews, and every link fix. When a new
export arrives, re-apply them.

**And it restores what was deleted from the design.** On 2026-10-15 the CENTRO
booking iframe was removed from `index.html` and `hair-salon-riverview.html`,
but it sat *inside* the template -- inside the design itself, not beside it in
the static head. Unless it is also deleted in Claude Design, the next export
brings it back, and silently: the template is one escaped line nobody diffs by
eye, so the first sign would be guests booking into a calendar this app cannot
see. After any new export, check with `grep -c leadconnectorhq *.html` and
expect zero. There are scripts for this pattern in the
scratchpad of whichever session wrote them; the shape is: unpack → re-apply →
externalise assets → re-fix links.

**Brandon, FishHawk and the AI Scalp Analysis page are copies of Riverview**
(built 2026-11-02 on request, after the salon's hold on the town pages ended
on 2026-10-20). Each is the Riverview bundle with its own head, schema,
static text, hero and the block inside `.svp-riverview`; the internal page key
stays `riverview`, because the shared CSS and the map are keyed on it, so
those class names are not a mistake. They have no design source of their own:
a new Riverview export does not update them, and changing them means editing
the copy, not Claude Design. Drive times are OpenStreetMap routes without
traffic (Brandon Blvd and Kings Ave 9 min, Westfield Brandon 13, FishHawk
Ranch 12; the same tool gives Riverview 14 against the page's 15). Every page's
footer links all three, and the Services menu's "AI Scalp Analysis" opens the
scalp page rather than the treatments page's anchor.

**The Schedule section's photo** was a 4032x3024, 2.4 MB phone JPEG
(`2b1e0a12…jpg` on the home and Riverview pages, a byte-identical
`82e0ffb4…jpg` on the service pages) loaded on every page before any
scrolling. It is now `ff5219db…webp`, 2400 px and 279 KB, with
`loading="lazy"`; two stylists' portraits (Kim's among them) moved to WebP the same day. An
export brings the JPEGs back: after one, `grep -l "2b1e0a12\|82e0ffb4" *.html`
should find nothing. The old files stay in `assets/` because
`api/_lib/stylist-photos.js` serves the portraits to the console.

**Safari and the structured data** (2026-12-09, seen live on a call: a red
"[bundle] TypeError ... r["@context"].toLowerCase" bar at the foot of the
home page in Safari, extensions off). Safari reads every
`application/ld+json` block itself and fails on one holding an array
(WebKit bug 255764); the bundle's error sink then printed that on the page
for every visitor. Each block on the nine pages is now one object with its
own `@context` (static head and template; Riverview and its copies already
used `@graph` in their heads), and the sink shows its bar only on a local
or `*.vercel.app` address (a visitor's console still gets a warning). An
export brings both back: `node --test tests/jsonld-safari.test.js`.

**The home page's opening photos** (2026-12-10, Sydaria's Mac: the site
stuck on a photo of foils in Safari and Chrome). The loader's three
photos (`.hero-flash`) cover the hero, and only the end of the opening
animation hid them, so whenever it did not run they stayed for good: with
Reduce motion on, or when the animation library was not ready within 1.8
seconds (the arming script then drops `js-anim`, which a slow connection
does). They are now `display:none` unless `.js-anim` is on. Only the home
page had it (the other pages and join hide them already). An export
brings it back: `node --test tests/hero-flash-reduced-motion.test.js`.

Exports also reference files by their name in the design tool
(`uploads/images/x-team-dina.webp`, `Color Services.html`). None of those are
published. Repoint them at `/assets/<uuid>` or the real routes, and check every
`#anchor` still exists on the page it now lands on.

**The home page's four service cards** ("Four Things, All Done At Master
Level", asked for 2026-11-17) open their pages: Color `/hair-color-valrico`,
Treatments `/hair-treatments-valrico`, Cuts `/haircuts-valrico`, Styling
`/hair-styling-valrico`. Each card is one `<a class="svc">` holding its arrow,
so the whole card and the arrow both go there; the desktop marquee repeats
the four twice more (`.group.clone`), so there are twelve hrefs to set. They
all said `#properties` (the section itself). "See all services" under them
opens the site's own Services menu, since /services does not exist (Luis's
choice, 2026-11-17): from 992px it scrolls to the top and gives the menu
bar's Services link focus, which opens the dropdown (a click elsewhere
closes it); below, where the menu bar is hidden, it opens the drawer at
Services. A capture-phase listener in `boot()` (after the in-page anchor
scroll, which it stops for that button); its href stays `#properties`. An
export brings `#properties` back on the cards and drops the listener.

**Every logo opens the homepage** (asked for 2026-11-20). The header,
drawer and footer logos on the home, Riverview, Brandon, FishHawk and
scalp pages said `#top` (scroll to the top of the same page); they are
`/` now, as on the four service pages. join.synergysalon.com is its own
domain, so its header, drawer and footer logos (the footer one was a bare
image) and join's thank-you logo say `https://synergysalon.com/` in full.
**The home page's testimonials are FishHawk's** (same day): the one GSAP
marquee of `.rcard`s (`.tmq`) is replaced, in place right under the fold,
by FishHawk's `rv-rq-sec` block (two `.rq-row`s running in opposite
directions, the five reviews as FishHawk words them) with its CSS copied
in. Later the same day, on request, it lost FishHawk's heading
("Testimonials", "Clients Who Keep Coming Back") and the "Read all our
reviews on Google" link: the home shows the two rows of cards only. The section keeps `id="testimonials"` for the Reviews links; the
`reviews` array and the marquee script stay, unused (the script finds no
`.tmq-track`). An export undoes both: re-apply.

**Our Story shows a photo, not the video** (asked for 2026-11-24). The
home page's `#about` frame held a YouTube embed (`EOUPcv5vH80`); it is now
the team photo `assets/1a8c816c-6eca-49d9-bc35-abe8028253fa.webp` (2000x1342)
in the same `.frame.about-frame`, so the 16:9 box and `.frame img`'s cover
fit are unchanged (the `about-video` class went with the iframe; its CSS is
left, unused). An export brings the video back: after one, `grep -c youtube
index.html` should be 0.

**A former stylist is off the website** (asked for 2026-11-23), and since
2026-12-01 she is not named anywhere in this repository (the salon's
instruction, through Luis). `tests/former-stylist.test.js` checks every
tracked file for the word it reads from `FORMER_STYLIST_WORD` or the
git-ignored `.superpowers/sdd/former-stylist-word`, and skips without
either; the word is never in the repository, not even as a hash (a hash of
a short first name is reversed at once). Her Team
card is gone (heading "Three Master-Level Stylists"), and the three cards
sit centred at their old width: from 992px `repeat(3, calc((100% - 3rem)
/ 4))` with `justify-content:center`, and from 560 to 991px the third
spans both columns at half width so it sits centred under the two. Also
removed from every page: the two reviews that name her (Shelley L.,
Janette C.) in the JSON-LD, the static copy, the `reviews` array and the
`.rq-row` cards; her `bkTeam` fallback entry and `STYLIST_SLUG` map
entry; and Riverview's "same stylist, for years" quote, now in the salon's
own words. Her portrait `8f1a355d…webp` is deleted. An export brings all
of it back: after one, `node --test tests/former-stylist.test.js` should pass.
**And off the app** (same day, asked for): a block in ensure-schema and
migration 065 did
what "Remove from team" does, once per database (the comment on
`stylists.removed_at` is the marker, so a later re-add is not undone): her
chair off and `removed_at`, its photo cleared, a login of hers (linked, or
with her name, never an owner or admin) deleted with her own services
switched off. Visits still to come stay on her removed chair, which Appt.
Book shows as "Removed from team" with Move appointments for the owner.
It has run on every database she was in (the live one, which previews
share; the seed never creates her chair), so since 2026-12-02 the block is
gone and `065-former-stylist-removed.sql` is a no-op: keeping it would have
had a branch and the deployed code rewrite each other's marker on the
shared database forever. Her removed chair row, older migration records,
notes and Google copies in the live database still carry her name;
clearing those is a deploy-time decision, not code.
She is out of `GOOGLE_OPTIONAL_STYLISTS`, `stylist-photos.js`, the seed and
Karen's guide; her two other portrait files are deleted. A client's
stylist (`STYLIST_OF`, `contactDetail`) is now whoever they last booked
with **who is still on the team**, for anyone removed: past visits still
name who did them. The tests that used her chair use Tami's and Kim's.

**The testimonial marquee has no gap** (2026-11-23, asked for: "not cut
off"). With three reviews left, each `.rq-set` was narrower than a wide
screen and the old `.rq-set{min-width:100vw}` showed as a hole in the
loop. On all five pages with `rv-rq-sec`, each set now holds its reviews
three times (the copies `aria-hidden`, hidden for reduced motion), so a
set is ~3,300px; the min-width rule is gone; the edges fade over 6% (5% on
phones, which had a hard cut); each row has 4px above and below; and the
track runs 110s (90s on phones) to keep the old ~30px/s. An export undoes
it: re-apply.

**The Services menu's categories open their pages** (asked for 2026-11-18,
all nine pages with the menu, Riverview and its three copies included).
Color, Treatments, Cuts and Styling were buttons that only switched the
panel (`.mm-tab`) and, in the phone drawer, plain headings (`.dsub-head`),
so clicking one did nothing. A capture-phase listener at the very top of
`boot()` (marked `mm-cat-links`; before boot() waits on GSAP or returns
early on the service pages, so it runs everywhere) sends a click on either
to the page of that category's own "Visit the ... Service Page" link
(`.mm-cta`, `.dsub-cta`), so no address is written twice. Hover and focus
still preview a category's services; on a touch screen wide enough for the
menu bar, the first tap goes straight to the page (accepted). Tab does not
reach the dropdown at all, on the live site before this as well; that was
left alone. The item names (Highlights & Foils, Special Event & Updos,
Extensions) predate the 2026-11-05 menu and were left as they are on
request. An export drops the listener: re-apply it, or add it in Claude
Design.

## Booking

Postgres owns the diary. **Nothing is sent to CENTRO (GoHighLevel) any more**
(asked for 2026-10-21): no client records, and so no bookings, moves,
cancellations or status changes either, since CENTRO only takes an
appointment attached to a contact. `api/_lib/ghl.js` can only read (a
stylist's free time, the calendar's slot length, whether the link works);
every function that wrote was removed rather than switched off, and
`tests/ghl.test.js` fails if one comes back or if anything in `api/` queues a
`sync_outbox` job again. The table stays as the record of what was sent
before the switch-off: the client timeline still shows "Synced to the CRM"
for those, and nothing reads its pending rows. Bookings made before then
that are in CENTRO stay there unchanged; a move or cancellation here no
longer reaches them. If anyone books in CENTRO's own calendar, the two
diaries do not know about each other and double-booking returns.

The booth-rental page (`join/index.html`) is separate and still embeds a
GoHighLevel form, so stylists applying for a chair go into CENTRO directly
from the browser. Those are applicants, not salon clients, and the switch-off
did not touch it.

**Double-booking is prevented by the database, not by code:**

```sql
EXCLUDE USING gist (stylist_id WITH =,
  appointment_blocks(starts_at, upper(during), breaks) WITH &&)
WHERE (status <> 'cancelled')
```

(Until 2026-10-17 it compared `during` whole; it now leaves out a color's
processing breaks, below.)

Checking availability before inserting cannot work on its own: two requests
both read "free" before either writes. `tests/booking.integration.test.js`
proves the constraint by running the race.

The homepage wizard is a design-tool component with **no backend of its own**.
As shipped it collected seven steps and discarded them, and its calendar was
invented: a hash of the date and stylist name kept 42% of slots. The adapter in
the static head reads the rendered DOM, posts to `/api/enquiry`, and replaces
the fake availability with the real diary.

The survey (same code in all nine pages, Riverview and its three copies included) is: 1 the kinds of service (Color,
Cuts, Treatments, Styling, AI Scalp Analysis, "Select all that apply" as a
pill), 2 stylist, 3 who it is for, 4 service details (one question per kind
picked; the scalp analysis is a details card), 5 availability, 6 name, email,
phone and optional notes with "Book Me Now!" (the confirmation, redesigned
2026-10-16: "You're booked, <first name>!" over "Your appointment is set for
**<day>** at **<time>**", then the details on the left (`bkSummary`: service,
For, which reads as the guest's own name for "Myself", date and time, phone,
location) beside a card for the stylist on the right (`bkWho*`: their portrait
from `bkTeam`, else initials; the service row is set larger, `bk-svc`), the one the server actually booked
(`stylist` in `/api/enquiry`'s reply, passed through `ss-bk-result` as
`bookedWith`) so "First available" shows a real person. It fits without
scrolling down to 375x667: short screens drop the date row, which repeats the
line under the title (`bk-dup`), and phones keep the "How did you hear" chips
on one sideways-scrolling row; stylist moved to step 2 on
request, 2026-10-15, by remapping `bkS2`..`bkS4` and `bkCan` in the
template's logic; the design source still has the old order, so a new export
undoes it until it is changed in Claude Design too), then a confirmation with
confetti, a six-second "Appointment booked!" toast, and an optional "How did you hear about us?". The popup publishes its
answers on `window.__ssBk`; the adapter reads them there (not from headings),
answers `ss-bk-confirm` with `ss-bk-result`, and the popup says "booked" and
throws confetti and the toast only when the reply has a ref. There is no redirect to
`/thank-you` any more. The confirmation's first button is **Add to my
Calendar** (2026-11-07, all nine pages with the popup): `/api/enquiry`
replies with `calendar`, the confirmation email's own Google Calendar link
(`calendarUrl` in `email.js`), passed through `ss-bk-result` as `calUrl`
and shown only for a booking (`bkHasCal`); its class is `bk-addcal`, since
`bk-cal` is the availability calendar's. Details save as they are typed, so
the booking is usually made just before "Book Me Now!", whose own request
finds it already there: the reply looks that booking up (`bookingByRef`) so
the stylist and the link still come back. Returning guests are filled in only from what this
browser saved at their last booking (`ss-guest` in `localStorage`, matched on
the typed name): looking a profile up by name on a public page would expose
any client's email and phone. Color's "Other" has no service, so it saves a
lead for the salon to call, as "Not sure yet" did.

**Phone polish for the popup** (2026-10-22) lives in the booking script of
all nine pages' static heads, as a `<style id="ss-bk-polish">` put back into
the page whenever it is missing (a static `<style>` is thrown away when the
bundle swaps its document in): on touch screens a card looks picked only
when it is (`@media (hover: none)`, the tap that opens the popup used to
leave a sticky hover on the card under it), the day's label has room above
its times (space under the calendar), and "Get directions" and "Done" share the row on one line each.
The "coming soon" notice's panel counts its padding in its width
(`box-sizing:border-box`, 2026-10-22): before, it was 414px wide on a 390px
phone and ran off the right edge, the only thing a guest saw on tapping Book.
While the popup is open the test-mode bar sits at the top of the screen;
at the bottom it covered Continue and a tester could not leave step 1.

**Test mode on the Vercel addresses.** `?booking-demo=1` on a `*.vercel.app`
(or local) address opens the real popup despite the pause, with a yellow
"Test booking mode: bookings are real and show in the app" bar. Since
2026-10-16 it **saves for real**: it used to answer "Book Me Now!" with a
made-up booking, and the salon tested a booking and then could not find it in
the app. The server lets it through because `previewAllowed` (preview.js) also
accepts any request whose Host is `*.vercel.app`: those addresses are behind
Vercel's login, and only this project's deployments receive them. If
deployment protection is ever switched off they are as open as a live site.
Preview deployments share the live `DATABASE_URL`, so a test there is a real
appointment too: name test guests ZZ and delete them. The flag is ignored on
the salon's own domain. The survey offers dates from tomorrow; the adapter now
leaves closed any date the survey marks "unavailable" (today, the past, past
six weeks) even when the server has times on it, because it showed today as
live and then could never list a time.
**The test link to send** is the production deployment's own address
(`synergysalon-<hash>-support-2531s-projects.vercel.app/?booking-demo=1`,
with a Vercel share token since the project's `*.vercel.app` addresses are
behind Vercel login), not a preview: only Production has `TOKEN_KEY` and
the Google client, so on a preview every stylist who signed in with Google
is offered no times (fail closed), which read as "this stylist has no open
times this month". `DEFAULT_TENANT=synergy` was added for Production on
2026-10-15 so that address finds the salon.
Previews also need `DEFAULT_TENANT=synergy` (set for Preview on 2026-10-14):
a `*.vercel.app` host matches no salon, so before it every `/api/` call there
answered "No salon is configured for this address" and the popup listed nobody.
`TOKEN_KEY` and the Google client are Production only, so a preview cannot read
anyone's Google Calendar: a connected stylist is listed there but offered no
times (fail closed). Add those three to Preview to test Google end to end.

`/api/enquiry` saves the contact *before* attempting the appointment, and books
whenever it has a service and a time rather than waiting for the wizard to say
it finished; that signal failed four separate ways. Because it is called on
every keystroke, it also refuses to create a second appointment for a guest who
already has one.

**Identity comes from the session id, not from the email box.** The wizard
mints an id when it opens and sends it with every call; the server resolves the
contact from that first and falls back to email or phone. Keying on the email
alone meant every prefix of an address looked like a new person: one guest
booking once produced five contacts and four appointments, and every prefix
was then rejected by CENTRO with a permanent 422, which killed the appointment
push attached to it. A detail is only stored or sent once it is whole: a
half-typed address is not a worse email, it is not an email yet.

**Only the same session changes anything** (2026-11-25). A match by email or
phone alone is not proof it is the same person, since anybody can type a
client's address. A contact counts as the session's own only if its
`session_id` matches and `contacts.session_at` (066) is under a day old:
the survey once wrote the typed session id onto any contact whose email or
phone matched, so an id with no `session_at` proves nothing and finds no
contact by itself (the email or phone may still match). An owned
contact is updated as typed (and `session_at` renewed); any other match is
linked to the booking and left exactly as it is (name, details, notes,
source, session). "One person, one appointment" is one per session:
`appointments.booked_session_id` (066) records which survey session booked,
the session's appointment is found by it alone (whichever contact it is
on, so a guest whose details change mid-flow still moves it; once the
session owns a contact, a booking it made on somebody else's record moves
onto its own, guest details included), and only
that appointment is kept, moved or described in the reply (ref, stylist,
time, calendar). The contact's other appointments (another session's, the
desk's, Karen's, or from before 066) are never moved from the survey.
Only an owned contact already booked at exactly the time asked is refused
there, with the ordinary taken-slot words (`SLOT_UNAVAILABLE`); any other
request goes through `createBooking` like any guest, so neither the answer
nor its timing says whether a client has a visit then. The reply carries
`saved` but no `contactId`. `/api/enquiry` checks the two 066 columns with
`hasColumn` (a yes is kept per process) and runs `ensureSchema()` only when
one is missing, since it takes table locks even with nothing to add. If
they still cannot be had, the lead is saved (no session id, a matched
contact untouched), nothing is booked or moved, and the reply is
`saved: true, bookingError: 'call_salon'`, never a 500. With no session id, nothing is moved
or overwritten. `tests/enquiry-session-guard.integration.test.js`.

**An email must be able to receive mail** (2026-11-12, after a Nov 2 test
booking to "...@gmail.conm" showed Sent). `emailProblem` in
`api/_lib/email-check.js` is the one check: the shape as before, an ending
on IANA's list (`api/_lib/tlds.js`, 1,436 endings; refresh it from
data.iana.org a few times a year) with the likely one offered (".conm":
"Did you mean …@gmail.com?"), and the big providers' slips by name
(gmail.co, gmial.com, hotmial.com, …; a list, because "close to gmail.com"
would refuse mail.com). `requireEmail` (public booking, sign-in, team,
reply-to), `settledEmail` (the survey) and the desk's `/api/staff/book`
(optional there, but checked when typed; it had no check) all use it,
code `BAD_EMAIL`. The survey **holds the booking while the email box
holds anything that is not an address yet** (`emailWaiting` in
enquiry.js), or a guest with a slip would be booked with no email and
never hear a word; Book Me Now then answers 400 with the reason, which
the adapter passes through `ss-bk-result` as `error` and the popup shows
on step 6 instead of "We couldn't reach the salon" (all nine pages).
`tests/email-check.test.js`, `tests/email-check.integration.test.js`.
**Karen's bookings too** (2026-11-12, karen-sms.js): a team member's typed
client email is checked in `clientFor` (the model is told the slip and asks
again) and again in `deskBook`; a client's own booking (`bookIt`) goes to
the email on file, else the one they wrote from, whichever passes, and
with neither Karen says why and sends them to the salon, since an online
booking must carry an email (`appointments_check1`). Before, "gmail.conm"
on file was booked to, and a client with no email at all hit a bare
database error. `tests/karen-email-check.integration.test.js`.
The provider slips include gmail, yahoo, hotmail, outlook, icloud and aol
on .co, .cm and .om, generated, since those endings are real.
Still owed: Sent History showing Failed when the provider bounces an
address after sending (needs Resend's bounce webhook).

The console says nothing about syncing: the "Not synced yet" and "Sync
failed" chips, the Home note about today's bookings and the "here and in the
CRM" wording on deletes all went with the push. `/api/cron/sync` keeps its
path and schedule and now only catches up stylists' Google copies.

**The Synergy Calendar is this database.** Availability is built from
`stylist_hours`, `time_off` and `appointments` here (`api/_lib/availability.js`),
for guests and staff alike. **Online, only stylists who have connected a
Google Calendar are offered at all** (the salon's rule, 2026-10-14): one
added to the app without it is left out of `/api/services` (the survey's
stylist step and the shop page), refused by `/api/availability` with "not
taking online bookings yet", and so refused by online `createBooking` too.
Their services and prices are untouched and they reappear the moment they
connect. `GOOGLE_CONNECTED_SQL` in `google-busy.js` is the one test, signed
in or pasted address. The exception is the salon's four current stylists
(Dina, Tami, Kim: `GOOGLE_OPTIONAL_STYLISTS` in `config.js`, by
slug), kept on request: they are offered from their Synergy Calendar hours
alone until they connect, then Google takes its busy time out as for anyone.
Empty that list once all four have connected. The opposite list,
`ONLINE_HIDDEN_STYLISTS` (asked for 2026-12-10, Sydaria: she tests the
app's booking and a real guest booked her from the website), keeps a
stylist on the team but never offers them online, Google or not: not in
the survey's list (`/api/services`), no guest times or online booking
(`availableSlots` with `google: true`, so the guest's reschedule and Karen
for clients too), no starting price. The desk, Appt. Book and Karen for
the team book them as before. Sydaria was put back online on 2026-12-11
(asked for by RJ) and hidden again later that day (asked for by RJ), so the
list is `['sydaria-davila']`; the test also hides a ZZ slug of its own. `tests/online-hidden.integration.test.js`.
A hidden stylist is left out of `/api/services`' `salon.cardPolicy` too
(`cardPolicyOf`), so they never decide the website's card wording
(`tests/card-policy-hidden.test.js`).
The desk still books anyone. Google only ever takes
time away: for guests (`google: true`
on the public paths: `/api/availability`, `/api/enquiry`, `/api/book`
through `createBooking` with `channel: 'online'`, and the guest's own
reschedule) a connected stylist's Google busy times are subtracted
(`api/_lib/google-busy.js`, cached a minute), and a stylist whose calendar
cannot be read is offered nothing online (fail closed, chosen by the salon).
The desk is not limited by Google. Bookings are copied into the stylist's
Google Calendar for stylists who signed in with Google (`google-mirror.js`,
run after every booking or change and again by the daily cron; a pasted address is
read-only), and their copy is removed before an appointment is deleted.
The copies go into **the person's main Google calendar** (since 2026-11-06,
asked for: "merge the app and website calendar so Dina sees only one
calendar in Google"). From 2026-10-14 until then they went into a calendar
the app made, named after the salon, which in hair@synergysalon.com (an
account itself named Synergy Salon) showed as a second "Synergy Salon".
`salonCalendarFor` now always answers `'primary'` and makes nothing;
`staff_users.google_calendar_id` is `'primary'`. Anyone still holding a
calendar the app made is moved by `mergeIntoMain` (google.js), which the
daily `/api/cron/sync` runs first: it deletes that calendar in one call
(allowed by `calendar.app.created`, which reaches only calendars the app
made; event by event if that fails), drops those `google_events` and
`google_blocks` rows, remakes the copies of future lunches and blocks, and
the mirror then copies every booking afresh into the main calendar. Each
copy still records its calendar (`google_events.calendar_id`, 020).
Busy time is read from the main calendar, and the app's own copies there,
bookings (`google_events`) and lunches and blocks (`google_blocks`), are
skipped by id: read back as busy, they stopped a guest moving their own
appointment. `calendar.app.created` is still requested on connect, only so
an old calendar can be removed; it can go once nobody has one.
The guest's own reschedule and cancel update the Google copy at once
(`api/appointment.js`) instead of waiting for the cron.
A move updates Google at once from every path (asked for 2026-11-09):
`mirrorToGoogle({ appointmentId })` does the appointment just changed
first, and both of its lists run newest change first; oldest first, copies
that kept failing filled its twenty and a fresh move waited for the
nightly run. A copy whose owner is no longer the appointment's stylist
(moved to somebody else) is cancelled in their calendar and its
`google_events` row deleted; before, the old stylist kept the visit at its
old time. Deleting a client now sets `updated_at` on the appointments it
cancels, or their Google copies never heard of it.
`tests/synergy-calendar.integration.test.js` ("a move reaches Google")
runs the desk's move from Dina to Tami.

**Several services are one appointment.** The survey's other services go to
the server (`body.services` on `/api/enquiry`, `&with=` on
`/api/availability`) and are booked as one appointment with one stylist who
offers every one: the guest's time is all of them end to end with the
clean-downs between, the last clean-down after (`combineServices`), priced
only when every part has a price. Moving it keeps its own length and breaks
(`length` on `availableSlots`). Every clean-down is 0 since 2026-11-16
(below), so in practice a visit is exactly its services back to back.

**Back to back: no clean-down** (customer report, 2026-11-16, ClickUp
1k58pwrcvmy: "I can't book the next appointment at the time the previous
one ends"). The gap was each service's clean-down, `services.buffer_min`,
seeded with the menu (5 to 15 minutes; Perm 15, so a Perm ending at 12:00
held Dina until 12:15) and never shown or set anywhere in the app. It held
the stylist after every visit (`cleanDown` in availability.js), was stored
in each appointment's `during` and so enforced by the no-overlap
constraint too; inside another visit's processing break it was skipped on
purpose (the stylist goes back to a client who never left), which is why
the salon saw no gap there. Migration 064 (also ensure-schema,
`DROP_CLEAN_DOWNS_ONCE` in `api/_lib/clean-down.js`) sets every one to 0,
the column default to 0, and takes it off visits not yet over (past ones
keep theirs; `updated_at` is untouched so Google copies are not re-sent).
It runs once per database: the column comment is the marker, so a
clean-down given to a service on purpose later is kept; it waits at most 3
seconds for the services table on a busy cold start and tries again on the
next. The code that honours a clean-down is unchanged. What blocks is still
the whole service time (breaks aside), and the no-overlap constraint still
refuses any overlap. `tests/booking-gap.integration.test.js` runs the
report's case with ZZ data (12:00 refused before, booked after; 11:45
still refused by the app and by the database; processing as before).
The two older tests that expected a clean-down inside a multi-service visit
(processing-breaks, synergy-calendar) now expect none.

**A booking is as long as the stylist says the work takes** (asked for
2026-10-17). Each stylist's own figures in their team window (Duration per
kind; for Color, Start, Break and Finish, once for Color and once for
Highlights) decide the length of what is booked with them
(`api/_lib/timing.js`, `timedService`); the services table's
`duration_min` (industry estimates, still owed by Dina) is used only where
the stylist typed nothing. One figure covers the whole kind, so a stylist's
Cuts time is also their bang trim's. Highlights times every color service
whose slug or name says highlight, balayage or foil. Color & Cut is the
cut first, then the Color parts (asked for 2026-10-20: cut 45, apply 45,
process at least 45 with the stylist free, finish 45, `COLOR_AND_CUT` in
`timing.js`); those 45s stand in for any figure the stylist has not typed,
and the break is never shorter than 45. Single Process Color is the same
without the cut (45/45/45, 135 minutes in place of the table's 90). A cut booked alongside a color as
separate services also goes first (`combineServices`). Lengths differ per stylist, so
`availableSlots` returns `visits` (stylist id to visit) and `createBooking`
books each stylist tried at their own length.

**Processing breaks free the stylist** (2026-10-17). A color's Break is
stored on the appointment as `breaks` (`[[minutes from start, minutes
long]]`, relative, so every `UPDATE ... starts_at` carries it along), and
the no-overlap rule is now `appointments_no_overlap_blocks`:

```sql
EXCLUDE USING gist (stylist_id WITH =,
  appointment_blocks(starts_at, upper(during), breaks) WITH &&)
WHERE (status <> 'cancelled')
```

`appointment_blocks()` is the appointment's range with its breaks cut out
(migration 025, also in ensure-schema, which adds the new constraint before
dropping the old so there is never a moment without one; needs Postgres 14+
for multiranges). Availability subtracts only the working parts of existing
bookings (`workSpans`), a salon closure still stops the whole visit, and
Google busy time must miss only the parts the stylist works. Appt. Book
draws such an appointment as its Start card, a dashed "Processing · free"
band the pointer passes through (click it to book into the break), and a
Finish card; the appointment window lists the processing times.
`tests/processing-breaks.integration.test.js` proves both the offer and the
constraint.

**The website survey reads the Synergy Calendar, for real now.** Three bugs
meant it never had: the adapter's MutationObserver watched
`document.documentElement`, which the page replaces as it loads, so it never
fired; its first early return never released its busy flag; and when the
server had nothing to offer it left the survey's invented calendar showing.
It now observes `document`, always hands back, and fails closed (every day
shut, with the server's reason under the calendar). The survey offers a wide
grid (every day, 8 to 9, its 42% random "taken" hash turned off) and the
adapter hides every time the calendar cannot honour. The stylists come from
`/api/services` (only those with a service on and a Google Calendar
connected, with their portraits) as the page mounts and again when the popup
opens (`bkLoadTeam`, published on `window.__ssBkTeam`); the adapter maps a
name to a slug through that, the old fixed map only as a fallback. Since
2026-11-03 the popup's stylists are exactly the app's (names, titles and
pictures from `/api/services`); `bkCore`, the old fixed four, is only what
shows until that answer arrives, or if it never does. A stylist picked from
a team card who is not in the list is dropped when it arrives. The
confirmation writes the guest's phone as the salon writes its own
(813.555.0199) and the address in full (3212 Lithia Pinecrest Rd, Suite
101, Valrico, FL 33594), as the PMC has them.

**The guest's manage page** is `/appointment?ref=…&t=…` (`appointment.html`),
linked from every email: details, "Choose a new time" (the next four weeks
from `GET /api/appointment?…&from=&to=`, same stylist, same length, same
rules as booking) and "Cancel appointment". It did not exist before; the
email links led nowhere. Only a visit still `booked` can be moved or
cancelled there (2026-12-16, Boss's review): one marked No Show or done
before its time reads "Closed", with the salon's number, and the API
answers 409 `NOT_BOOKED`. Check in and its undo refuse the same way on the
server, though the ticket never offers them there.

It used to be asked of CENTRO, which meant a stylist with no CENTRO user
linked was offered nothing at all. All four were in exactly that state, which
is why online booking was switched off: there was nobody left to offer. A
salon that has never heard of CENTRO can now take bookings, which is the whole
point of selling this to a second customer.

`api/_lib/centro-hours.js`, `freeSlots` in `ghl.js` and the `centro` flag on
`availableSlots` are dead as of `c8ed305`. Every caller passes `false`.
Removing them is a tidy-up, not a behaviour change. Linking a stylist to a
CENTRO user is no longer needed for anything.

**The team is the only list.** Anyone with one of the four service switches on
is bookable: saving them creates or revives a `stylists` row linked by
`staff_user_id`, maps the switches to `services` by `category` (the four
switches and the four categories are the same four things), and writes their
weekly hours (`api/_lib/roster.js`). Turning every switch off deactivates the
row rather than deleting it, because appointments point at it and past work
has to keep its name. Reviving keeps the original slug, so old booking links
still work.

The console used to show a team while the booking engine read a separate
`stylists` table maintained by hand in SQL. Nobody was told the second list
existed, which is how every stylist ended up deactivated.

**Testing while online booking is paused.** The console button was removed on
request; `POST /api/staff/centro {action:"preview"}` still mints a signed 12-hour pass (`api/_lib/preview.js`) and opens the public
site with `?booking-preview=`. The notice script keeps it for that tab, shows
the real popup with a "test mode" badge, and adds `x-booking-preview` to its
`/api/` calls, which the server accepts in place of `ONLINE_BOOKING`. Bookings
made that way are real: name them ZZ and remove them.

**Ticket payments** (branch `ticket-payments`, built 2026-12-03 to 12-04,
on top of card on file, not live). Payment for a visit is taken on its
ticket: Checkout, the client's tip, the saved card or a record of cash or
an outside card, a receipt, refunds, and a balance from paid visits only.
**Off until `TICKET_CHECKOUT=on`** (`ticketCheckoutOn()`, visit-money.js);
off, every screen and answer is as before, and a payment already taken
still shows. Charging a card also needs `cardFeesOn()`.
- `visit-pay.js` takes, checks and refunds a payment (`/api/staff/checkout`).
  The row is written as `charging` before Stripe is called; the same
  `requestId` is the same payment; one live payment a visit (a partial
  unique index). The browser sends the total it showed and the server
  refuses a different one. A lost answer is looked up, never charged
  again. A paid visit is held as it is by a trigger (`ticket-schema.js`):
  no cancel, move, reprice or delete until refunded, and a visit that ever
  had a payment is never deleted.
- `visit-share.js` is the money rules, pure and in whole cents: commission
  or booth rent, a refund off the service first. **Luis's rules of
  2026-12-05** (Chief, 80140072596417): Stripe's fee is split, each side
  paying it on its own part (`feePart` in split.js, a half cent to the
  stylist): the salon on its commission, the stylist on their share and
  tip; a renter's part is the whole payment, so the whole fee is theirs.
  The no-show fee's `splitCharge` follows the same rule. A booth renter's
  rent comes from the service share first, then the tip; commission never
  comes from a tip. A departing renter's unpaid rent is forgiven (no change).
  `recordShare` (visit-money.js) writes only the difference from what is
  written, so running it twice writes nothing. Check figures, $100 + $20
  tip with a $3.78 fee: 50% commission leaves the stylist $67.80 ($2.20 of
  the fee) and the salon $48.42 ($1.58); a renter owing $60, $56.22. Cash
  Out's list shows the stylist's own part of the fee and the salon's
  commission, so each line adds up to what they got.
- A card payment counts once Stripe states its fee (`charge.updated`);
  until then Payroll says it is settling. Opening the ticket or Payroll
  asks Stripe itself, in case that notice was missed.
- Nobody without a login can be paid for, nor anyone with no pay chosen
  (Stylist pay, or while adding them; there is no default).
  No-show fees are not in this balance: each is already split by its own
  Stripe transfers.
- Console: `#payDlg` (checkout; while it is the client's screen Escape
  does nothing), `paintPaySection` on the ticket, Save a card on the
  profile (`client-card.js`), Staff pay in Payroll. The names there start
  `vp` or `pay-mid`, because `payBusy`, `payNote` and `.pay-c` were already
  Stylist pay's, and a second `let` stops the whole console loading
  (`tests/ticket-pay-ui.test.js` parses the script for that).
- Cash Out uses Stripe Connect transfers, so it has been run only against
  the stand-in, not Stripe's test mode. Only Stripe's plain refusal to make
  the transfer gives the money back; a 5xx, a failed or odd read-back stays
  `processing` until `settleStuck` finds it, because the next Cash Out has a
  new key and would pay again.
- Removing somebody who has not cashed out is refused (`HAS_BALANCE`) until
  the owner says to leave it: nobody else can cash it out.
- **To settle before it is switched on:** the key must be the salon's own
  Stripe account (the salon's share of a card payment stays in the account
  that charged it; nothing here sends it on). Rent is withheld from the
  start date on, and rent paid by hand cannot be recorded, so a renter's
  start date is go-live day or later. A stylist can record "the salon kept
  the cash" on their own ticket and it counts in their balance at once;
  decide who may say so before Cash Out goes live.

**Card on file** (branch `card-on-file`, built 2026-11-23 to 11-25, not
live). A salon's no-show policy (`tenants.noshow_policy`, migration 065)
covers some or all of its stylists; a booking with a covered stylist is
held (`appointments.hold_until`) until a card is on it, and a client who
misses the visit or cancels inside the window can be charged the fee they
agreed to. **Charging stays off until it is switched on**: everything that
depends on card fees (holds, the policy's on switch, the desk's and the
ticket's card step, the manage page's card step, Approve, and the webhook's
card saves) asks `cardFeesOn()` in stripe.js, never `stripeReady()`. It is
true only with `STRIPE_SECRET_KEY` **and** `STRIPE_CARD_FEES=on`, and for
a live key (`sk_live_`, `rk_live_`) also `STRIPE_CARD_FEES_LIVE=on`; it
logs once why it is off. The key alone is the platform's, set for Connect,
and must not start card fees. Payroll keeps its own `payoutsOn()`. Even
switched on, a fee is never charged on its own, only when a person
approves it. There is no default fee, rent or
percentage anywhere: a salon starts with the policy off and no amount
(the cancel window's 24 hours is the one default). Money is whole cents.
While card charges are off, `createBooking` skips every covered stylist,
so the policy cannot be switched ON then (PATCH is 409 `CHARGES_OFF`,
and the console's switch is disabled with that line); one already on
stays editable, and the desk says "Card charges are off, so this stylist
can't be booked until they're back on." (also the desk's 503; guests keep
"Please call the salon to book."). `/documentation` says nothing of card
on file yet: it gets its Money and card section at go-live, written
without anybody's name.
Where it lives in the console (Task 12):
- **Settings, Money** has three cards, all from `/api/staff/money`
  (`renderMoneyCards`). Who may change what is the server's answer
  (`canEdit`: owner and admins; `canReview`: those plus a manager on their
  own chair), never a role check in the console. **The No-show policy is
  each stylist's own** since 2026-12-11 (below, "Each stylist's own no-show
  policy"); the salon-wide card (`#nsCard`) is gone. **There is no salon fee** (Luis via Chief, 2026-12-02):
  each stylist types their own No-show & late-cancel fee beside their
  prices (`services.noShowFee`, copied to `stylists.noshow_fee_cents`), and
  (from 2026-12-09 to 12-11 the owner and admins also set it from the
  policy card; `PATCH /api/staff/money {noShowFee: {stylist, fee}}` still
  writes the same `services.noShowFee` and the chair, one rule,
  `noshow-fee.js`), and $0 or empty is no fee, so no card is asked for with them. A stylist is
  covered only with a login and a fee of $0.50 or more (`policyFor`); a
  booking keeps the fee it agreed to (`agreedFrom`). The website's first
  available names no amount (`firstAvailableText`) and the desk and Karen
  ask for the stylist before using a card on file. **No service prices
  without a login either**: a chair with none is booked at the menu's own
  price, never one typed for it (`withoutOwnPrices`, `chairHasLoginSql`),
  its prices are not kept when saved, Team hides its price boxes, and
  Karen will not set one. **Fees to review** (`#feeCard`): Waiting and Decided;
  Approve, Waive, Try again, Refund (asks for one; below, "Every refund is
  reviewed first") and, for the owner and admins, Resend payout (with `notSent`'s reasons). Every action locks its row
  until the answer (`feeBusy`). Error codes are said in plain words
  (`FEE_WHY`). **Stylist pay** (`#payCard`, owner and admins): commission %
  (two decimals) or booth rent (amount, week or month, start), the rent
  owed and what is owed to the platform, Stripe Connected or Not connected
  (never an account id), and who pays a dispute fee and rent carry-forward.
- **New appointment's client step** has a Card on file box for a covered
  stylist (`paintBookCof`, coverage from the policy, or the server's 400
  `CARD_NEEDED`): "Card on file: Visa •••• 4242" with "Client confirmed
  the last 4" (`card: 'saved', cardConfirmed: true`), or Send card link
  (`card: 'link'`). The card comes from `GET /api/staff/money?card=<id>`:
  brand and last 4 only, within the person's book, and only when
  `reusableCard` would reuse it; with no destination it is not offered and
  the box says why. Karen in the app asks the same before she books
  (`kAskCard`), and a held booking is not called booked.
- **The ticket's Payment line** (`ticketPayment`) reads the server's
  `payment`: "Awaiting card · until 3:45 PM" (`holdUntil` on the ticket,
  only while the visit is booked and the hold has not run out) with Send
  card link and Use saved card, "Card saved · Visa •••• 4242",
  "No-show fee awaiting review", "Charging…", "Fee paid", "Disputed",
  "Fee failed: <reason>", "Waived", "Fee refunded"; a visit with no policy
  and no card still reads "Not recorded". **Appt. Book** marks a held visit
  "Awaiting card" (`awaitingCard` from diary.js, the same live-hold rule).
  Send card link re-holds the time at most until the visit starts, once
  every ten minutes per visit (`card_link_sent_at`; 409 `LINK_RECENT` or
  `VISIT_STARTED` otherwise).
- **The desk's consent** (New appointment, the ticket's Use saved card,
  Karen in the app): the tick reads "Client confirmed the card ending 4242
  and agreed to the $25.00 no-show fee (24-hour cancellation window)",
  built from the policy that will be stored (`cofConsentLine`), and the
  booking sends that policy's `policyVersion`. `attachSavedCard` refuses a
  desk card without it (400 `POLICY_NOT_SHOWN`) or when the stored policy
  has moved since (409 `POLICY_CHANGED`, the console reloads the policy).
- **Whose card it is.** A fee is charged with the Stripe customer the card
  was saved under, kept on the visit (`appointments.card_customer_id`:
  Stripe's `session.customer` in `confirmCard`, the contact's customer at
  the time in `attachSavedCard`), never the contact's current one; without
  it Approve is a 409 `NO_CARD_CUSTOMER`. A card saved online is written
  onto the contact only when the booking owns it (`ownsContact` in
  card-hold.js: the desk or Karen, or the contact's `session_id` equal to
  the hold's session with `session_at` within a day); otherwise it stays on
  the visit alone, under a customer made for that appointment
  (`cus-appt-<id>`), and the client's record is untouched. `session_at`
  comes from main's session guard (066): until that is merged here, every
  website card stays on its visit only.
  The client's profile says so (2026-12-11, RJ: "When I added the card
  why it not save?"): with no card of their own, Payments shows the
  soonest booked visit still to come that carries one ("Mastercard ••••
  5389 · Tomorrow, Dec 12", "Card saved on their upcoming visit"), from
  `contactDetail`'s `visitCard`, in the viewer's chair (`pxVisitCardHtml`).
  It is only shown, never copied onto the client.
  Since 2026-12-15 (RJ: "when the client put their card, show it") a card
  on a visit already past, a no-show or a cancelled one shows too: the
  soonest booked visit to come first, else the newest visit carrying a card
  ("Card saved at a visit", with its day), with the name on the card read
  from Stripe once per warm function (`fillVisitCardName`; none shown when
  the client typed none, or when Stripe is slow).
  `tests/profile-visit-card.integration.test.js`.
  It has its own **Remove card** (Boss, 2026-12-15; `removeVisitCard`,
  `PATCH {op: 'removeVisitCard', last4}`): out of Stripe first, then off
  every visit of theirs carrying it, past ones too; the visit keeps the
  brand and last 4 as a record, and the booking is untouched. Refused while
  a fee on that card still waits (409 `FEE_WAITING`) or when the card shown
  is no longer the one there (409 `CARD_CHANGED`). It leaves `updated_at` alone:
  the profile dates a No Show and a done visit by it.
  `tests/visit-card-remove.integration.test.js`.
- **A saved card pays at Checkout only with the client's signature**
  (item 3, built 2026-12-14; Chief's ruling, task comment 1800200000133534:
  the cards were saved under the no-show wording, so a desk's yes is not
  the client's). Its own switch, `SAVED_CARD_CHECKOUT=on`
  (`savedCardCheckoutOn()`, visit-money.js), unset everywhere, so a deploy
  turns saved-card payments at Checkout off on live until RJ sets it after
  the Stripe test-mode run; cash and outside-card do not ask it (409
  `SAVED_CARD_OFF`). On the client's screen the words (`consentWords`, the
  console; `consentLine`, visit-pay.js, the one stored: "I agree to pay
  $72.00 to Synergy Salon today with my Visa ending 1234 for this
  visit.") sit over a signature box (`wirePaySig`); Pay waits for a
  signature, and a new tip clears it. The server refuses a card without a
  PNG data URL of at most 200 KB (400 `NO_CONSENT`). The signature carries
  the total it was signed for (`consent.cents`, read as the stroke ends):
  none is 400 `NO_CONSENT`, and a total other than the one charged is 409
  `TOTAL_CHANGED`, so the client signs again (Boss's review, 2026-12-15).
  It keeps, on the try
  itself, `consent_via`, `consent_text`, `consent_signature`,
  `consent_cents`, `consent_at` (migration 077, also in ensure-schema,
  `checkout-consent-schema.js`); a declined try keeps them too. The
  ticket's payment row shows "Signed by the client" with the picture.
  With no card of their own, Checkout also offers the card saved on the
  client's next booked visit in the same chair (`upcoming`), charged under
  that visit's customer and never copied.
  `tests/checkout-consent.integration.test.js`, `tests/checkout-consent-ui.test.js`.
  **When the bank asks** (3-D Secure, part 2, same day): the try ends
  `requires_action`, nothing taken, and Checkout offers **Send the client
  a link to approve** (`payLink` in the console). `pay-link.js`: a
  `pay_links` row (077) with the card, tip and total the client agreed
  to, thirty minutes (`LINK_MINUTES`), sent by email or a consented text
  to where the card was saved, else the booking's own address
  (`cardDestination`, `bookingAddress`), never shown to the desk (it is
  the manage link plus `&approve=<id>`); a new one cancels the last, and
  `link-cancel` takes it back. Sending charges nothing and is refused for
  everything a card payment is (`checkTry`, shared with `payVisit`), and
  409 `NO_WAY_TO_REACH`. On `appointment.html?approve=` the client sees the
  same words and presses Approve and pay (`approve-pay`): one payment, its
  request id the link's id, `consent_via = 'link'`, the words, the amount
  and the time kept, `authorized_by` the sender; charged with the client
  present (`chargeWithClient`, no `error_on_requires_action`), so a bank
  check returns its client secret and Stripe.js (loaded only then) runs
  `handleNextAction`, then `approve-check`. `settleIntent` keeps such a
  try `charging` for the link's thirty minutes instead of letting it go.
  The ticket shows "Waiting for the client to approve ... link until";
  the payment row "Approved by the client on their phone". Needs
  `STRIPE_PUBLISHABLE_KEY`. `tests/checkout-pay-link.integration.test.js`,
  `tests/checkout-pay-link-ui.test.js`.
- **The ticket: no Delete Ticket, History, New client or Returning**
  (Sydaria's list, items 5 and 6, asked for by RJ on 2026-12-12). Delete
  Ticket is gone from the ticket for everyone, owners included: Cancel
  Appt. keeps a record. The server's `delete` action is kept (tests and
  cleanups use it), but nothing in the console sends it. The ticket's foot
  has History, the newest ten rows of the profile's History
  (`paintTicketHistory`, from `/api/staff/contacts?id=`, so a stylist sees
  only their chair's, as on the profile). The ticket has a New client or
  Returning chip and Appt. Book's day card a line (`clientTag`), from
  `firstVisit` on the ticket (`ticketFor`) and the diary, by
  `firstVisitSql` in visit.js, Home's rule moved there: no earlier visit
  with any stylist that was not cancelled; null with no client.
  `tests/first-visit.integration.test.js`, `tests/ticket-history-ui.test.js`.
- **History on the client's profile** (RJ, 2026-12-11, from Envision's
  History tab): under Appt. Book, every service the client has had, newest
  first, one row a service (Date, Service, Stylist, Price), ten then Show
  all, each row opening its ticket (`pxHistoryHtml`). `serviceHistory` in
  visit.js builds it from `contactDetail`'s visits (the viewer's chair, the
  newest 100): started, not cancelled or a no-show; an itemized visit a row
  per line at its price, an older one a row at its total, never split; no
  price is a dash. No retail (the app sells none) and nothing from Envision
  until its history is imported. `tests/service-history.test.js`.
- **Taking a payout back** (refunds, lost disputes) is booked first
  (`applyRefund`, the lost-dispute branch: `reversed_cents`, ledger rows)
  and settled with Stripe after the commit (`settleReversals` in
  settlement.js), one share at a time, each result committed: the transfer
  is read from Stripe (`getTransfer`, `amount_reversed`) and only the
  difference still owed is reversed, so a crash or an expired key never
  reverses twice (`reverse_settled_cents`). A share Stripe refuses to give
  back (`definiteRefusal`) never undoes the guest's refund: it is kept on
  the share (`reverse_refused_cents`, `reverse_error`), a stylist's share
  becomes an `adjustment` owed to the platform (withheld from their next
  payout), booth rent the salon kept offsets the rent restore (an
  `adjustment` of minus that amount owed to the salon), the salon's own
  share is only on the row and in the alert (the ledger has no salon
  party), and the salon is emailed once (`sendReversalRefusedAlert`,
  `reverse_alerted_at`). Anything unclear is left for the next run: the
  webhook answers 500, the console's refund 502 saying the refund went.
- **A fee refunded in full pays nothing out** (Boss, 2026-12-15): every
  share is owed back, `applyRefund` relabels the fee (`labelFee`), Resend is
  a 409, and the console shows no Resend payout and no "waiting" line.
- **Every refund is reviewed first** (RJ, 2026-12-17: "when stylist or who
  ever click refund it needs to go 1st or review to Fees to review").
  `refund-requests.js`, table `refund_requests` (migration 080, also in
  ensure-schema). **Refund** on a ticket's payment or on a paid fee only
  asks: an amount and a reason, by anyone who can open the ticket or sees
  the fee, the owner and the salon device included. No money moves; the
  ticket says "Refund waiting for review" and it waits in Settings, Money,
  Fees to review (`refunds` beside `fees` on `GET money?fees=`; a stylist
  sees their own chair's, no buttons). Only the owner or an admin decides
  (`PATCH money {refund: id, action: 'approve'|'decline'}`), and Approve is
  the only caller of `refundVisit` and `refundFee`: no endpoint refunds at
  once any more, and an old tab's Refund is a 400 (`NO_REASON`). One waiting
  request a payment (`REFUND_WAITING`). Approving twice refunds once: the
  refund is made against the refunded total written on the request, and one
  Approve at a time holds it (`busy_until`). Stripe's answer lost, it stays
  waiting as `tried` and cannot be declined (`REFUND_CHECKING`) until
  Approve again, or the webhook, says what happened. Another refund made
  meanwhile makes it `stale`: it can only be declined. Cash and an outside
  card are given back by hand; approving records it.
  `tests/refund-review.integration.test.js`, `tests/refund-review-ui.test.js`.
- **A refund is made once per press.** `refundFee` (and `refundVisit`)
  needs `expectedRefundedCents`, the refunded total the console showed;
  under the lock a different total is 409 `REFUND_CHANGED` with the
  current total, so a double submit never refunds twice.
- **Webhook events survive a killed run.** `stripe_events.processed_at` is
  set only after dispatch; a row without it five minutes old is claimed
  again by the next resend of that event and run again (every handler is
  idempotent), a younger one is a duplicate. The staff router has
  `maxDuration: 60` in vercel.json (JSON holds no comment; the reason is in
  `api/staff/[action].js`). With card fees off, the card-save events answer
  503 and are not recorded, so Stripe sends them again later.
- **Approve's refusals**: a 401, 403 or 429 from Stripe charged nothing, so
  the fee becomes `failed` with plain words (`approveRefusal`) and the one
  alert goes, as for a declined card. The policy's fee is at least $0.50
  (`MIN_FEE_CENTS`, Stripe's smallest charge). A dispute's created event
  that arrives after it closed is checked against Stripe's copy and does
  not freeze the fee again.

## Staff console

- Home (`/staff`) is a grid of widgets the admin arranged. The Customize
  button (top right, only for `canManageTeam`) was removed on request on
  2026-10-26, so Home shows the saved layout and nobody can change it from
  the console; the editor code is still there, unreachable. Customize
  turned each card into an editor (move earlier or later, Bars/Line/Table
  where the widget has them, Half or Full width, remove), with Add widget,
  Reset (to the default, not saved until Save), Cancel and Save. The layout
  is one per salon, `tenants.home_layout` (019, also in ensure-schema), saved
  by `PATCH /api/staff/home` and cleaned by `layoutFrom` in
  `api/_lib/home-layout.js`, which also holds the widget catalog and
  `DEFAULT_LAYOUT` (the two figures and Coming up as before, with Booked
  ahead and Services between them). Every chart's numbers are counted in
  `home.js` (`charts()`): booked ahead 14 days, visits and booked value per
  week for 12 weeks, services, stylists and new-client sources over 30 days
  (New clients by source has a Last week / Last month / Last 3 months
  switch since 2026-11-10: `charts.sourcesBy` carries all three, rolling 7,
  30 and 90 days, from one query; the choice is per browser,
  `ss-src-range`), busiest weekdays over 90; "kept" is not cancelled and not a no-show, and
  **New bookings** (asked for 2026-11-11: "exactly how many new clients
  booked"): bookings *made* today, this week (from Monday) or this month on
  the salon's clock, whatever day they are for, with a Today / This week /
  This month switch (per browser, `ss-nb-range`). It shows the total, the
  split by who booked (Website, Karen, Front desk, as the appointment window
  says it: `booked_via = 'karen'`, else `channel = 'staff'`, else website),
  how many are a first visit (as Coming up counts it), and the bookings
  themselves, newest first, opening on Appt. Book like Coming up's rows.
  Cancelled bookings are left out of the total and said under it. Counted
  in `newBookings()` in `home.js`. Because Customize is unreachable, a
  saved layout could never gain it, so `withNewBookings()` in
  `home-layout.js` puts it after the figures on every Home that lacks it,
  an appointment with no price is left out of value and said, never
  guessed. Charts are plain HTML/SVG in the console's periwinkle (`--viz`,
  `#7d88d6` in dark mode, both run through the dataviz palette check), one
  hover/focus tooltip, the peak or last value labelled. Home greets the person (asked for 2026-10-15): the heading is "Good
  morning/afternoon/evening, <first name>" on the salon's clock
  (`homeHello()`), beside the person's own headshot (2026-10-31, `paintPageFace`,
  ringed in periwinkle), and the subtitle a word for the day ("Happy Friday!",
  "Enjoy your Saturday!", "Have a great morning today!") then the date
  (`greeting()`). Since 2026-11-03 the greeting is revealed left to right as
  Home opens (`paintHello`, `.hello-in`: a 0.9s clip-path wipe of the whole
  line, so the Spanish layer still swaps it as one phrase; the subtitle
  fades in under it; none for reduced motion; the quiet reloads replay it
  only if the words changed). No primary button. Two tiles from `GET /api/staff/home`
  (`_routes/home.js`, counted in SQL), two equal columns as wide as Coming
  up, each a figure on the left and a periwinkle icon on the right: "N Salon
  Appts. Today" over "M Salon Appts. in the last 30 days" (started in the
  window, cancelled left out, `appts30`), opening Appt. Book; then "N
  Clients Served" (people with a kept appointment that started in the last
  30 days, each once; a contact with no visit is not served) over "N new
  clients in the last 30 days" (of those, the ones whose first kept visit
  was in the window, `newClients30`), opening Clients. Today's value is
  still counted (`today.value`) but no longer shown.
  Coming up lists the next six booked appointments in the reference's rows
  (tag, guest, service with stylist, when on the salon's clock, Open);
  clicking one opens that appointment's window on Appt. Book's Day view
  (`diaryOpenRef`, opened once its day loads), with
  "Past appointments (n)" underneath. Right of the nav is "Call Karen"
  (since 2026-10-30); the person chip that stood there became Settings'
  My settings tab, without its picture, and the count of people waiting
  for approval rides on the Settings gear. Since 2026-12-10 (asked for) the
  gear is not in the menu: a plain grey gear right of Ask Karen
  (`.grn-gear`, no ring), with the date and time on the salon's clock under
  the logo (`#navClock`, `paintNavClock`) and "Logged in as <first name>"
  under Ask Karen (`#navWho`, the agency's whole name); both hidden on a
  phone. Later that day (asked for) the logo's line became one small glass
  card (`#navMe`, `.grn-cap.me`) lined up with the logo's left edge: your
  headshot (`personPhoto`), your name over the day in bold and the time
  after a hairline. "Logged in as" stays a plain line (`.grn-cap.plain`).
  `.main` is 142px down (136 under 1100px) to clear the card. The same round, a booth renter's Stylist pay row
  fits on one line (fields 120px, Pay and Starting 150, Every 96); at 140
  its Save button wrapped onto a line of its own. `.main` starts 142px down (136 and 100 on
  smaller screens) so titles clear the fixed nav.
- **No /staff in the app's addresses** on app.synergysalon.com (asked for
  2026-10-22): Home is `/`, then `/appointments`, `/clients`,
  `/marketing/automation`, `/settings`, `/calendars/<slug>`, `/invite`.
  vercel.json, for that host only, rewrites those names to the console and
  redirects every old `/staff/...` address to its new one (bookmarks and
  old invite emails keep working), except `/staff/vendor/` (the console's
  own scripts). `/` itself is redirected to `/home`: a rewrite cannot serve
  it, because `/` is the public site's index.html and a file beats a
  rewrite, so the console puts the address back to `/` once it is up. In
  the console `BASE` is `''` on that host and `/staff` elsewhere (a
  `*.vercel.app` or local address, where those names belong to the public
  site), `HOME_PATH` is `/` or `/staff`, and the menu's links are rewritten
  to match. Invite links from `team.js` follow the same rule.
- Nav: Home, Appt. Book (renamed Appointments for an hour on 2026-10-30 and put back on request, everywhere: the menu, the page title, the client profile's heading, Karen, the Google messages and the welcome email; only the profile's Activity filter says Appointments, on request), Clients, Settings (addresses above; Marketing, now named Automation, is a Settings tab since 2026-10-24). Clients has "Choose your stylist"
  (2026-10-22): All, then every stylist record from `contacts?stylists=1`
  (`stylistChoices`), with or without a login, calendar or payroll, so long
  as they are active or have ever been booked. One who has left has no
  button since 2026-10-31 (removed on request; it used to stay, marked
  "left"): their clients are under All and found by search, and the list
  still carries them for their face on those clients' rows.
  Each client is shown with their stylist, whoever they last booked with
  (`STYLIST_OF`), not their source, and as a face rather than a name tag
  (on request, 2026-10-30 and 31): the list's Book button wears it, and on
  the profile it is a headshot on the corner of the client's circle
  (`paintPxStylist`, `#pxSty`) and a Stylist row in Contact details (face
  and name, "When they book" until they have one). Neither the header nor
  Tags and status carries a stylist tag any more. The source tags ("Front
  desk") are gone from the list and the profile chips, and the source is
  still on the profile. The lead-stage filters were removed on request; each row still
  shows its stage. The stylist row stays on one line (scrolls sideways).
  Each stylist button shows their face (2026-10-30), ringed in periwinkle
  (one colour for everyone since 2026-10-31, no red; each stylist had a
  colour of their own from a list of eight before; `stylistPic`): the photo uploaded to their login
  (`staff_users.avatar`, a `data:` URI), else the website's portrait
  (`stylistPhoto` before `stylists.photo`, whose 012 path for Tami is a
  deleted file), else the avatar they chose, else a default (`personPhoto`).
  A client row has no ⋯ menu any more (removed on request 2026-10-30): Book
  is its one button (wearing their stylist's face, ringed in periwinkle,
  and booking with that stylist preset, `bookButton`; the calendar icon for
  a client with no stylist yet), and Edit details and Delete client are on the profile
  the row opens. So the Add client window (`#contactDlg`) only ever adds;
  its "Where did they hear about us?" is a list (2026-10-30), the website
  survey's answers plus Walk-in and Phone call, so sources are spelled one
  way. Left on "Choose one", the server stores "Staff console" as before.
- Tickets (2026-10-22): the appointment is the diary's reservation, the
  ticket the visit. `GET /api/staff/appointment?ref=` (`ticketFor`) is the
  one source for both the Appt. Book card and a client's history (their
  appointment rows and every timeline event with a ref open it, except a
  "Reminder email sent" with a row in `message_sends`: since 2026-10-31
  that opens the email itself, `sentId` from `contactDetail`, in Email
  History's window, `openSentEmail`; one sent before the log existed still
  opens the ticket): client,
  stylist, when, each service with its time and price, the total, payment.
  Lines come from `appointments.services` (migration 031), written at
  booking from `combineServices().lines`; a visit booked before that shows
  its first service and the total, marked not itemized, never a guessed
  split. Payment is "Not recorded" and there are no transactions: nothing
  records payments until Stripe. Check in, no-show, cancel, done, reopen
  and delete stay on it. Staff move a visit by dragging it (below).
- **Talking to Karen** (asked for 2026-12-09, RJ). A microphone button sits
  between Ask Karen's message box and Send (`#karenMic`), shown only where
  the browser has speech recognition (`KAREN_REC`: Chrome, Edge, Safari;
  Firefox has none, so no button). `kListen` writes what is heard into the
  box as it is said, in the page's language (`LOCALE`), and on a pause or a
  second press sends it through the form (`kVoiceSend`), so speech takes the
  typed road: the same rules, proposals and Confirm, and nothing new on the
  server. Silence sends nothing; closing Karen cancels what was half said;
  a refused or missing microphone is said in her own words. The browser
  sends the sound to its maker (Google for Chrome and Edge, Apple for
  Safari) to be written down, as every site's voice typing does.
  `tests/karen-voice.test.js`.
- **Karen gets things done, and reads typos** (asked for 2026-11-14, from
  screenshots of Dina's chat: "Thatsall" got "I'm not sure what you mean",
  and "block off my book on November 26th, 27th and 28th" got "I can't add
  blocks myself" and directions to a button that did not exist).
  - **Block time** is back on Appt. Book: a button beside the Day/Week/Month
    dropdown (`#blockBtn`) opens `#blockDlg` with stylist, date, From/To or
    "Their whole working day", Block or Lunch, reason. The window had had no
    way in since 2026-10-22, when a click on the grid started going straight
    to New appointment. `addBlock` in diary.js (also POST
    `/api/staff/diary`, which now takes `{date, from, to}` or `{date,
    allDay}` beside the old `{start, minutes}`) works out a whole day from
    the stylist's own hours that weekday and refuses a day they do not work;
    `removeBlock` is the DELETE. Both keep the own-chair rule.
  - **Karen's new proposals** (`api/_lib/karen-changes.js`, wired through
    karen-actions.js `propose`/`confirm`, same card, same one-reply and
    15-minute life): `move` (checked with the Move window's `moveTimes`;
    a busy time returns that day's free times as runs; `moveAppointment`
    on Confirm, `notify` as asked), `price` (`setVisitPrice`, owner, admin
    and manager), `note` (a dated, signed line on the appointment's
    notes), `block` (many days at once, `addBlock` with `dry` for the card,
    a count of visits already in the time), `unblock`, `hours` (only the
    weekdays named are replaced, through `readHours`), `service` (a
    stylist's own price, minutes or offering per service, through
    `servicesFrom`, then `syncStylist` or `syncStandalone`; color minutes
    stay in Start/Break/Finish). Each `check` saves nothing; each `run`
    goes through the app's own function, which checks again. karen-desk.js
    has the tools (`propose_move`, `propose_visit_price`,
    `propose_appointment_note`, `propose_block`, `propose_remove_blocks`,
    `propose_hours`, `propose_service_changes`) and two read-only look-ups
    (`blocks`, `stylist_services`); it still holds no SQL that writes.
    Still not hers: salon settings, the team, a client's own details or
    profile notes, the salon's menu, deleting. Cards say "$65, now $80":
    the local test database is WIN1252 and refuses "→".
  - **Typos.** The prompt tells her to read through slips and shorthand. In
    the console, `kClean` fixes the common ones before the steps' rules
    read a reply (`KAREN_FIXES`: "thatsall", "nevermind", "tmrw",
    misspelt weekdays, "yea", "cancle", "appt", "womens"), and `kNear`/
    `kClose` let a one-letter slip in a service or first name match when
    it points at one thing.
    A reply that keeps the visit as it is ("just cut", "only the men's cut")
    ends "anything else?" before any service or kind is read (`kJustThis`,
    2026-12-09: "just cut" had been taken as another Cuts service). A reply the step still cannot place, while her
    AI is on, goes to `kInterpret`: POST `/api/staff/karen {interpret}`
    (`interpretReply`, Haiku) answers which of the step's chips it means,
    and that chip runs as if tapped; "other" goes to her as a message.
  - With her AI unavailable (503), the message that found out used to get
    "Sorry, I'm not sure I followed"; it now goes through her rules
    (`kRules`). `tests/karen-changes.integration.test.js`.
- **The price on the ticket is typed by the desk** (asked for 2026-11-14,
  from a screenshot of a Perm at $77). A pencil beside Services
  (`#adPriceEd`, `priceEdit`) turns each line's price into a box, the total
  adding up as it is typed, then Save price: `POST /api/staff/appointment
  {action: 'price', prices: [cents...]}` (`setVisitPrice`), one per line of
  an itemized visit, written into `appointments.services` and `price_cents`
  as their sum. As at booking, a visit is priced only when every line is:
  some typed and some empty is refused, all empty clears it. A visit from
  before itemizing takes `{total}` only (its one line's box, else the Total
  row), never an invented split. Owners, admins, managers and the agency
  login only (the price is what Home, Finance and Payroll count), on the
  server and by hiding the pencil. Each change is a `visit_price` row in
  `contact_changes`, "Appointment price changed" on the client's Admin
  activity ("Kids' Cut $35, Gloss $30 → ..."). Nothing is sent: clients
  are not shown prices. A done visit or a No Show keeps its `updated_at`
  when its price or note changes, Karen's notes too, or the client's name is
  corrected (`CHANGED_AT` in visit.js, 2026-12-16): the Activity dates both
  by it. `tests/ticket-price.integration.test.js`.
- **Changing a ticket's services, and several of one kind** (2026-11-16,
  ClickUp 1k58pwrcvmy items 2 and 3, from Sydaria's report). **Edit
  services** beside Services on a booked ticket (`svcEdit`, `svcDraft`,
  `ticketSvcEditor`): each service with an X, "Add a service" (what the
  visit's stylist does, by kind), Save services: `POST
  /api/staff/appointment {action: 'services', services: [slug...]}`
  (`setVisitServices`). The visit is worked out again as a booking with
  those services would be (`availableSlots`, the stylist's own timing, end
  to end), same stylist and start, and must fit there by the desk's rules,
  so the added time is really held on the book; else 409 and nothing
  changes. A visit already under way (start passed) is checked by hand
  instead, since availableSlots offers nothing before now: only the added
  time, inside the shift and clear of `time_off`; the no-overlap
  constraint covers other bookings. A price on a service that stays is
  kept (the desk may have typed it); a new one takes the stylist's; priced
  only when every line is. `visit_services` on the client's Admin
  activity ("Appointment services changed"), the Google copy follows,
  nothing is sent to the client. Anyone who can open the ticket (their
  chair, or all for the owner), like Move. The ticket now carries
  `serviceSlugs`. **New appointment takes several services of any kind**:
  the 2026-11-13 rule (`BOOK_SINGLE`, commit 4ff1cc0) that a second Color
  or Cut replaced the first was the reported "adding a service cancels the
  first one", and is gone; tapping a chosen service takes it off. The
  website survey is unchanged (item 5). `tests/ticket-services.integration.test.js`.
- **Dragging an appointment's edge** (Luis, 2026-11-20, ClickUp
  1k58pwrdfee, built 2026-12-02): on Appt. Book's Day view a booked card
  has a handle on its top and bottom edge (`dgEdges`, `.dg-rz`, a grip on
  hover, always shown on a touch screen; a color's on its Start's top and
  its Finish's bottom only). The top edge moves the start and keeps the
  end, the bottom edge moves the end, in quarter hours, following the
  pointer from where it was picked up (`edgeGrab`: the column's top is not
  the grid's first minute, so measuring from it landed a quarter short).
  The ghost turns red where the grid can tell (`dgRzWhyNot`: passed, a
  visit already started, outside the salon's or the stylist's hours,
  another visit's working time, a block); a drop is confirmed in the move
  window in its own words (`confirmResize`, "Change appointment time"; the
  notification choice only when the start moved, `mvcQuietB` reading "Just
  Change the Time"), then `POST /api/staff/appointment {action: 'resize',
  start, end, notify}` (`resizeAppointment`): same day and stylist, 5 to
  720 minutes, fitted by `moveSlots`' question with the new length (desk
  rules), the constraint last; a visit under way keeps its start and only
  the time it gains is checked (`addedTimeIsFree`, shared with Edit
  services); a color's breaks keep their place in the day (their offsets
  follow the start) and neither edge may come within 5 minutes of one. A
  one-service visit's line takes the new length. The client is told only
  when the start moved and Send was chosen; the Google copy always
  follows. `tests/resize.integration.test.js`, `tests/drag-edges-ui.test.js`.
  Week's time grid has no edges yet.
- **Moving an appointment** (asked for 2026-11-02, and again the same day
  when a drag did not work for the salon): two ways, both for any booking
  still `booked` (`canMove`), one from earlier today included, to any time
  from now. **Move** on the appointment window opens `#moveDlg`: day,
  stylist, then the free times for the whole visit from `GET
  /api/staff/appointment?ref=&times=&stylist=` (`moveTimes`, the same
  `moveSlots` question the move asks). And **drag and drop** on the day: a
  booked card can be dragged to another time, or into
  another stylist's column; a ghost the length of the visit snaps to
  quarter hours and turns red where the grid can already tell it will not
  fit (passed, outside the salon's or the stylist's hours). A touch drag
  starts after a 350ms hold so a swipe still scrolls. On drop it confirms,
  then `POST /api/staff/appointment {action: 'move', start, stylist?}`
  (`moveAppointment`): the desk's rules (`minLeadMin: 0`, not limited by
  Google) through `availableSlots`, the visit's own length and breaks, the
  no-overlap constraint as the last word, then the reschedule email and
  text and the Google copy, as the guest's own reschedule does. The quiet
  two-minute reload waits while a card is held. A mouse drag holds pointer
  capture so the drop is never lost. **The Month view drags too**
  (2026-11-02): a booked chip (`.cal-mv`) dropped on another date opens the
  Move window on that date with the same stylist and the same time picked
  when it is free there (`openMove(a, {date, prefer})`), since the month has
  no times to drop on; one press keeps the time, or another is chosen.
  Passed days and days nobody on the team works (`salonWeek` from diary.js,
  shaded `.cal-cell.shut`) refuse the drop.
  **Every move is confirmed in one window** (`#mvcDlg`, `confirmMove`,
  2026-11-02), whether dragged on the day or saved from the Move window
  (where a month drag lands): "Are you sure you want to move this
  appointment?", the client and service, Original and New date, time and
  stylist, then **Send a Client Rescheduled Appointment Notification** (renamed
  on request, with a bell icon; Just Move has the calendar icon; the default;
  the reschedule email, and a text only with consent on record) or **Just
  Move Appointment**, and Cancel or Confirm. The choice goes as `notify` on
  the move (`notify: false` skips `sendReschedule`; the stylist's Google
  copy follows either way) and the reply's `notified` says which happened.
  With no email or phone on file only Just Move can be chosen.
- The client profile edits in place: a pencil on Contact details (name,
  phone, email); the status and tags in the header (below), Add note (a dated line
  on top, `PATCH {op: 'note'}`, one statement so two people's notes both
  stay; notes hold 8,000 characters), and Contact preferences: Email and
  Text messages, separate switches (`contacts.email_ok`, `sms_ok`, 031,
  `PATCH {op: 'prefs'}`). Email off cancels queued follow-ups in
  `cron/followups.js` ("client opted out of email"); confirmations,
  reminders and cancellations still go. Texts are stored only: nothing
  sends SMS. Timeline events carry a `tone` (booked, checkin, done, noshow,
  cancel, email) that colours them.
- On a phone (720px and narrower) "Call Karen" floats in the bottom-right
  corner and stays there while the page scrolls (2026-10-22): 52px tall,
  clear of the safe-area insets, with room left at the page's foot and the
  toast lifted above it. On wider screens it sits at the top, right of the
  menu (2026-10-30; it was in the page head), with Karen's number under
  "Call Karen" (`me.salon.karenPhone` from `/api/staff/me`, painted by
  paintKarenNumber(); hidden until a number is connected, and updated at
  once when Settings, Karen AI saves a new one). The bar is centred by
  margins, not `translateX`: a transform would make it the frame for the
  phone's fixed button.
- **New appointment is one window, Book Appointment** (RJ, 2026-12-11,
  from Envision's Book Appointment; it replaced the five steps below).
  The Appointment tab: Date, Time (free times only, for the whole visit),
  Stylist, Client (found from the third letter), Phone and Email, Service
  (each pick joins the visit, X takes it off), **Initial, Process and
  Complete**, Appt note, Service price (TBD unless every service is
  priced), the card on file box; on the right Book Appointment, Book &
  Continue (books, keeps the client, day and stylist for their next one)
  and Close, with Booked by. Enter in a box books nothing. The minutes
  start as the stylist does the visit (`breaks` from
  `/api/staff/availability`); typed, they go as `initial/process/complete`
  to availability and as `timing` to `/api/staff/book`, read by
  `deskTiming` (timing.js: Complete at least 5 after processing, 12 hours
  at most) into availableSlots' `timing`: that length and break, the
  stylist's own lines and price. A new stylist or service puts the
  stylist's times back. Appointments, History and Notes are the picked
  client's (`contactDetail`), disabled until one is picked. The step
  machinery (`BOOK_STEPS`, `bookGo`) is gone; the client search, card on
  file and Karen's Help me book are as they were.
  The card on file box's consent tick clears whenever the stylist or the
  client changes (`bookCofUnconfirm`; Chief, 2026-12-11: it carried over and
  could be saved against a fee that client never heard).
  `tests/book-appointment-ui.test.js`, `tests/desk-timing.integration.test.js`,
  `tests/desk-book-timing.integration.test.js` (through `/api/staff/book`).
- **New appointment is five steps again** (asked for 2026-10-23, after a
  day as one page): stylist, kind of service, service, day and time, client
  (`BOOK_STEPS`, `bookGo`). It keeps what the one-page form added: "Add
  another service" goes round kind and service again, and the visit
  (`bookLines`) is booked as one appointment with one stylist end to end;
  the times are always for the whole visit, and a time picked before the
  stylist or services changed is re-checked on the times step and cleared
  with a note if it no longer fits. The client step finds existing clients
  from the third letter (`bookContact`). A click on Appt. Book's grid opens
  on step 2 with that stylist, and the clicked time is chosen once the
  services are in, if it fits; Book from a client opens on step 1 with the
  client already filled in. The values sit in hidden `bookStylist`,
  `bookDate` and `bookTime`, which is all Karen and the booking read.
  Picking a stylist who does not do a service already on the visit takes
  it off and says so.
- Karen on the ticket (2026-10-22): "Help me book" in New appointment's
  header opens Karen's chat holding what the survey has
  (`openKarenFromTicket`), so she asks only the rest; she books for the
  linked client (`karen.contact`) and closes the ticket. A "Karen · Step n
  of 4" strip that sat on the ticket was removed on request the same day.
  Karen's picture is the first frame of the salon's own clip of her waving
  (2026-10-30, from karen.mp4: `assets/karen/karen-still-v2.webp` since 2026-11-05, `KAREN_PIC`,
  and `karen-wave.mp4`, `KAREN_WAVE`, 256px, 11.5s, played forward then
  backward so the loop never jumps, 180 KB), not a stylist's avatar. The
  header button is still and waves only while a mouse is on it or it has
  keyboard focus (`#karenBtnVid` over the picture; leaving puts her back on
  the first frame; touch never starts it), and so does the picture in her chat window's header while the mouse is over the card (`karenWave`; measured against the card's edges, since an open dialog's backdrop counts as the dialog). Settings, Karen AI shows her at
  88px (64 on a phone), waving on a loop. Neither moves for reduced motion.
  On a phone, Karen's suggestion chips, a profile's Activity filters and its
  pencils are 36 to 38px (they were 30), and her chat fills the screen with
  the ring as its frame; checked at 390 and 360px wide, nothing overflows.
- **Writing to a client from their profile** (2026-10-31): a box at the foot
  of Activity, Text or Email, as in the CRM's conversations
  (`composeHtml`, `PATCH /api/staff/contacts {op:'message'}`,
  `client-message.js`). A text goes from Karen's number signed "<first
  name> at Synergy Salon:", in plain characters, only to a client who agreed
  to texts and whose Text messages switch is on (the same rule as the
  appointment texts; the box says why when they cannot be texted); their
  reply comes to Karen's number and Karen answers it. An email goes from the
  salon's sender, replies to its inbox, signed by the writer
  (`sendStaffEmail`), kept with its words in `message_sends.body` so it
  opens again (kind `direct`, `sentMessage`). Every text with a client,
  either way, is in `client_texts` (039, also in ensure-schema): these, the
  appointment texts and their conversation with Karen, all under SMS on
  their Activity. `tests/client-message.integration.test.js` sends both
  through stand-ins.
- **Appointment texts** (sms-notify.js, live since 2026-10-28, from Karen's
  number): the confirmation, reminder, reschedule and cancellation, beside
  the email of the same kind. Since 2026-10-31 each opens "Hey! This is
  Karen from Synergy Salon." (the salon's words; it was "Synergy Salon:") and
  still ends "Reply STOP to opt out.". One segment is the default (asked
  for 2026-10-31): each kind has wordings from fullest to shortest and
  `fitText` (sms-length.js) sends the fullest within 160 plain characters,
  dropping the salon's phone, the client's name, the long date, the reply
  line and the stylist in that order; two segments only when even the
  shortest is longer (a long visit), and a service name is never cut. Every
  text, Karen's replies included, is put into GSM-7 first (`toGsm`, in
  `sendText` and `karenReply`): one curly apostrophe or accent outside it
  sends the whole text at 70 characters a segment. Only to a client whose consent is on record (`sms_consent_at`,
  from synergysalon.com/sms-opt-in or START), as the A2P registration
  promises, and never to one whose Text messages switch is off on their
  profile (`sms_ok`, now honoured). The profile says whether they have
  agreed and how to.
- **Karen's personality** (2026-10-31, the salon's own words):
  `KAREN_PERSONALITY` in `karen-ai.js`, warm, quirky and funny "like Phoebe
  Buffay", leading with the help, one fun line at most, no em dashes, jokes
  dialled down for anyone stressed, never a made-up fact, price or promise.
  One text shared by Karen by text and Karen in the app (karen-desk.js), each
  prompt keeping its own practical rules after it;
  `tests/karen-personality.test.js` pins that both use it. Her rule-based
  replies (the hellos, the booking steps) are fixed lines in the console and
  are not written by it.
- **Karen's Chat History and Call History** (2026-11-02): two sections
  on Settings, Karen AI that open and close from their headers like Email
  History (`.kx`, `setKx`, remembered as `ss-kh-open`/`ss-kc-open`, closed
  by default), each headed with its own icon (a speech bubble, a phone;
  `.kx-ic`). Chat History is what was Message History (below), drawn as a
  messaging app draws a conversation: Karen on the right in blue, the team
  member on the left in gray (the salon's choice, 2026-11-02, reversing the
  first arrangement; the tokens keep their first names, `--bub-user` blue
  and `--bub-karen` gray),
  each with their picture on the last bubble of a run and no name inside
  the bubble (taken out on request, 2026-11-02; it is the bubble's
  aria-label).
  Call History is every call to Karen's number (`karen_calls`, migration
  040, also in ensure-schema; `api/_lib/karen-calls.js`): kept when the
  voice webhook greets the caller (who, by their number), and the salon
  line's answer added when the `<Dial>` ends, through its action, the same
  webhook with `?after=1` (Twilio's `DialCallStatus`, `DialCallDuration`).
  `GET /api/staff/karen?calls=1`, the admin only. A client's row opens
  their profile. `tests/karen-calls.integration.test.js`.
- **Karen's Message History** (2026-10-31, now Chat History, above):
  Settings, Karen AI, Message History is Karen's inbox for the owner: everyone on the team who has
  talked to her, newest first, and each one's whole conversation, by day,
  marked "by text" where it was texted. The admin only (`canManageTeam`,
  the app's one rule: role Owner or Admin, or the support login): `GET
  /api/staff/karen?history=people|<id>` is `requireTeamAdmin`, and the
  section is hidden for anyone else. Kept in `karen_messages` (038, also in
  ensure-schema; `karen-log.js`), one row a message, from when it went
  live: nothing earlier existed to keep (`karen_threads` is only where a
  texted conversation has got to, overwritten and dropped after half an
  hour). The app's chat is read off the chat window itself (a
  MutationObserver on `#karenLog`), so whatever she says, by rules or AI,
  is kept as shown, posted as `{log}` and always as the person signed in;
  nothing is kept until the person has typed something, so opening and
  closing her is not a conversation. A team member's texts are kept in
  `karenReply` (karen-sms.js); a client's are not. The chat says under its
  message box that chats are saved for the salon owner to review.
- **The team by text with Karen** (2026-10-31; since 2026-11-03 a team
  member who is not the owner sees, books into and changes only their own
  chair, below): every team member, whatever
  their role (stylist, front desk, owner, admin), may book new appointments
  for clients and move or cancel any appointment in the salon by texting
  Karen, as anyone can on Appt. Book. It used to be their own chair only (the
  admin the whole salon), and no new bookings by text. `chairAhead` lists the
  whole salon's next two weeks; a team member's booking is a desk booking
  (`deskBook`: channel staff, booked by them, via Karen, the desk's rules:
  any free time from now, not limited by Google, open while online booking
  is paused), for a client found by `clientFor`: by the phone or email they
  give (matched, or a new client from it), else one client on file by that
  exact name; otherwise Karen asks for a phone or email, so nobody is booked
  without a client (Appt. Book shows only appointments with one). Still
  propose, then their YES. Changing a visit's services stays in the app.
- **Karen by text** (2026-10-22): Settings, Karen AI, Phone Number Settings
  shows the number clients call or text (`tenants.karen_phone`, migration
  033, also in ensure-schema; `GET/PATCH /api/staff/karen`, the admin
  sets it) and, for the admin, how to connect it. The phone provider is
  Twilio: its webhooks are `/api/staff/karen-sms` and `/karen-voice`
  (through the staff router because of the 12-function limit; no session,
  the caller is proved by Twilio's signature with `TWILIO_AUTH_TOKEN`, and
  without that variable every request is refused). `api/_lib/karen-sms.js`
  recognises the sender by the last ten digits of their number (team
  member first, then client), greets them by name once a conversation,
  tells a stylist what is on their schedule ("today", "tomorrow", "Friday",
  "this week"; somebody with no chair gets the salon's day), and lets a
  client see, cancel (after YES) or move (numbered openings, same stylist
  and length, same rules as the manage page) their appointment, with the
  usual emails and Google copies. New bookings by text follow
  `ONLINE_BOOKING`: while paused she gives the salon's number. Where each
  conversation is lives in `karen_threads`, forgotten after 30 minutes. A
  call is greeted by name and put through to the salon's phone.
  `tests/karen-sms.integration.test.js` runs the conversations. As of
  2026-10-22 no number is bought and `TWILIO_AUTH_TOKEN` is not set, so the
  page says "No number connected yet". Since 2026-10-30 (on request) the page only shows
  the number: the form to change it and the Twilio setup steps were
  removed, and `PATCH /api/staff/karen` still sets it.
- Karen's chat window (2026-10-30) is about 20% larger (552px by up to
  816px), with a live edge (2026-10-30: a 3px ring of periwinkle, pink and
  teal travelling round the card every 6 seconds, the border itself as a
  conic gradient turned by the `--kd-a` @property, and a glow outside it
  shifting through the same colours) and a drifting header gradient (all
  off for reduced motion), a compact ask area (smaller chips, summary
  card and message box, a send icon), and a varied hello (`kHello`: by
  the salon's time of day and weekday, with the first name, never the
  same line twice running). The line under her name is "<number> · Booking Assistant ·
  Online" (`karenStatus`, painted by `paintKarenNumber`), and her menu no
  longer offers "What services do you offer?" (typing it still works).
  She answers questions about what is already booked from the calendar
  (2026-10-31; "are there any appointments booked right now?" used to
  start a new booking, because her menu read any "book" as a request to
  make one): `kIsLookup` catches a question word plus appointments,
  bookings, schedule, calendar or busy, ahead of every other answer, and
  `kLookup` reads that day from `/api/staff/diary` on the salon's clock
  ("right now": who is in the chair and what is still to come; a day or
  "tomorrow"; a stylist by name; "next": Home's upcoming list). Asking
  for open times ("is anything free tomorrow?") is still a booking.
  **Karen in the app reads the records with Claude** (2026-10-31, after
  "when did Luiz Test get created?" and "have any emails been sent?" got
  "not sure"). A typed question (a question word, or a "?") that is not a
  request to book, for free times or for a price (`kIsQuestion`,
  `kWantsBooking`) goes to `POST /api/staff/karen` (`kAskAi`), as does
  anything the rules cannot place; mid-booking, only a real question
  does. `api/_lib/karen-desk.js` (`deskReply`) answers on the same model
  and key as Karen by text, with four tools that only read:
  `find_clients` (name, email, phone digits, or added between two days),
  `client_history` (`contactDetail` plus every email sent them),
  `appointments` (a range up to 92 days, cancelled ones marked) and
  `emails_sent` (the `message_sends` log). Nothing it does can book or
  write (`tests/karen-desk.integration.test.js` reads its source for SQL
  that writes and runs every tool against ZZ data with a stand-in model).
  It sees what the person asking may see (2026-11-03, `scope.js`): the
  whole salon for the owner, their own chair and its clients for anyone
  else. The last
  12 messages travel with each question for follow-ups. Without
  `ANTHROPIC_API_KEY` the endpoint answers 503 and the chat keeps to its
  rules for the session.
  **Karen in the app is an assistant now, not a menu** (2026-10-31, after
  "can you send an email reminder to Marian for her appointment today"
  started a booking: the rules matched "scheduled"). Whenever no booking
  step is waiting on an answer, a typed message goes to her AI first
  (`kAskAi`), with the conversation for context. She knows the app from
  `api/_lib/karen-knowledge.js` (`APP_GUIDE`: every page, setting, booking
  rule, email and common problem, in the words on screen, with the live
  `ONLINE_BOOKING` and `CLIENT_PRICES`; **change it when the app changes**,
  or she explains the old app with confidence) and looks the rest up:
  clients, history, appointments, emails, `team` (roles, services, hours,
  lunch, Google), `salon_settings` (automations off, reply-to, her number),
  services, and `free_times` (`availableSlots`). She acts through two
  proposal tools, `propose_send_emails` (reminder or confirmation) and
  `propose_appointment_action` (check in, done, no-show, cancel; never
  delete), and hands bookings to the steps (`start_booking`, a `handoff`
  the console feeds to `kBookFrom`). **She only proposes**, as by text:
  `api/_lib/karen-actions.js` checks the appointments (this salon's, in a
  state the action fits; what is left out is returned with why), keeps the
  proposal for that person in `karen_threads` under `desk:<user id>`, and
  the console shows a card with Confirm and Cancel (or a typed yes/no).
  `POST /api/staff/karen {confirm: id}` carries it out only if it is that
  person's latest, under 15 minutes old, re-checking each appointment,
  through the app's own `sendReminder`/`sendConfirmation` (logged, a sent
  reminder stamps `reminder_sent_at` so the daily run skips it) and
  `applyAppointmentAction` (lifted out of the appointment route, the same
  code as the buttons); the reply is written by code from the results.
  Anything else said drops the proposal. karen-desk.js stays read-only
  (its test greps it). Effort is medium. `tests/karen-actions.integration.test.js`.
  A sent email's window no longer carries the rebuilt-from-the-booking
  note (`note` is null unless the booking was deleted): the Email History
  header's info button says it once.
- **Booked by Karen** (2026-10-31): `appointments.booked_via` (migration
  036, also in ensure-schema) is `'karen'` for her bookings, in the app
  (`via: 'karen'` to `/api/staff/book`) and by text (`createBooking`'s
  `via`; earlier text bookings marked from her note). Every booking says
  who made it, the same everywhere (2026-10-31; `bookedLabel` in
  contacts.js, `bookedByLabel` in the console): "Booked by Karen", else
  "Booked by <team member>" for a desk booking (`booked_by`'s name;
  "staff" only when that login is gone), else "Booked by Client
  (Website)". On the client's Activity, Appt. Book's card and the
  appointment window ("Booked by: Karen, for <who asked>" when she booked
  in the app). `tests/booked-by.integration.test.js`. Phones are shown as (813) 555-0170 wherever a
  stored number is printed (`showPhone`: a whole US number formatted,
  anything else as it is).
- **Every email is on the client's Activity** (asked for 2026-10-31).
  `message_sends` keeps the subject as sent, `status` ('sent', or
  'failed' with the provider's `error`) and `contact_id` (migration 037,
  also in ensure-schema, which links older rows to their client through
  their appointment). `sendMessage` logs a refused email as failed before
  throwing as it always did. `contactDetail` lists every row that is the
  client's (by client, by one of their appointments, or by their address
  for a row with neither) under Email: the subject (`EMAIL_KIND`'s name
  for a row logged before subjects were kept), the visit, when, and a Sent
  or Failed chip, each opening the email. An appointment's
  `reminder_sent_at` adds a line only for a reminder from before the log,
  so nothing is listed twice. Email History and the email's window show
  the same status and subject; the automations' counts are of sent ones
  only; Karen's `client_history` reads the Activity's own list.
  `tests/client-email-activity.integration.test.js`.
- Clients, Activity: each kind of event has its own colour (asked for
  2026-10-22): booked green, emails (and texts, when there are any) yellow,
  checked in blue, done teal, no-show orange, cancelled red, the website
  form pink, added grey, Admin violet (2026-11-03). Contact details no longer repeats the phone, which
  is at the top of the profile; it is still edited with the pencil there.
- Payroll (2026-10-22): processed every Friday, staff and stylists paid by
  the end of that day. Since 2026-10-30 the Payroll tab shows only "Coming
  soon" (asked for); the schedule and next payday were taken off it. Nothing
  is paid from the app yet.
- Card on file (2026-10-22): a green "Card on file" chip under the client's
  name in Clients and on their profile, for the salon's preferred clients
  (a no-show can be charged the fee; a visit is paid through the stylist).
  It is a flag the team sets with the Payment switch on the profile
  (`contacts.card_on_file`, migration 032, also in ensure-schema since it is
  additive and defaults to no; `PATCH {op: 'card'}`, `setCard`). Nothing in
  the app takes or stores a card; when Stripe lands it can set the flag.
- Migration 031 was held out of ensure-schema until the salon approved it
  on 2026-10-31; it is in ensure-schema since, so the live database gets
  `appointments.services` and the client's email and text preferences on
  the next `/api/staff/me`. Reads still go through to_jsonb and writes
  through `hasColumn` (db.js), so nothing breaks on a database without it.
- **A visit is shown whole everywhere** (asked for 2026-10-31: a booking of
  several services showed only its first). `api/_lib/visit.js` is the one
  rule: `visitNameSql()` names a visit by its itemized services joined
  with " + " (031), else the website's "Services:" line in its notes, else
  its first service; `visitLinesSql()` and `visitLines()` give the lines.
  Every query that names a visit's service uses it: the ticket, the
  client's activity and appointment list, Appt. Book, Home's Coming up, the
  reminder and follow-up crons, Email History's window, the guest's manage
  page, Karen (app and text), the Google copy and the calendar feed. The
  booking returns its own lines, so the confirmation lists every service
  even on a database without 031. Emails show "Services", one per line
  (`detailRows`); one service reads "Service" as before. While
  `CLIENT_PRICES` is off no price is in them; on, each line carries its
  price and "Total" follows (one service: "Price"). The ticket has Service, Qty, Time and Price, and
  "Total · n services"; a visit of several services booked before the
  lines existed shows its services and only the total, never a split. A
  website guest who changes services mid-survey moves their booking with
  its new services (`service_id`, notes and lines), not only its length.
  `tests/visit.test.js` and `tests/visit-services.integration.test.js`.
- Team Settings has "Where do you want people to reply to": `tenants.reply_to`
  (017, also in ensure-schema), the reply-to on every guest email
  (`shopFrom().replyTo`), falling back to the salon profile email when empty.
  Once confirmed it shows locked (the address, a green "Saved" badge, a
  Change button and a "Client replies now go to" line), because an open field
  after Confirm read as nothing having happened. Salon Profile and calendar
  settings leave a "Saved" mark by their button (`markSaved()`) until edited. Stylist is a role (016,
  also in ensure-schema) with front desk's access. A Leads page
  held the stages for a while; `/staff/leads` now lands on Clients. Settings is as
  wide as the nav cluster (`--nav-w`, measured by `fitSettings()`), so its
  edges line up with the menu. There is no Calendars item, and since 2026-10-15 the shop's calendar
  chips are gone from Appt. Book too (on request: "Synergy Salon Calendar ·
  30 min" read as the length of every booking); `/staff/calendars` still
  lists them. A booking calendar's own length (`duration_min`, 30 unless
  set) is never used to book: every appointment is as long as its service
  (`combineServices`), online and at the desk, which
  `tests/synergy-calendar.integration.test.js` pins. So the calendar screens
  show and ask for a length only for a class or an event (`calSeats`). Settings is
  for everyone: a My Settings tab first (capital S since 2026-10-30) (your picture, ringed in periwinkle like Home's (`#myFace`, painted by `paintMe` from `personPhoto`, so a new one shows at once; it opens your profile window, 2026-11-03), your name and role with Edit my profile, Appearance, Sign out; key `me`, where Settings opens, 2026-10-30, in place of the person chip), a Salon tab (Salon Profile, then Where do you want people to reply to; key `salon`; Salon Profile first since 2026-10-30, and without its Salon email field since the same day: the stored address is kept, still the reply-to fallback, and the save leaves it out) and a Team tab (Team Members; key `team`, where `/account` opens), split on request on 2026-10-23 after a week as one "Salon & Team" page, and a Money tab for owners, admins and managers (key `payment`; "Money" since 2026-11-02, with Finance first since 2026-11-03 and then a **Subscription** card: the plan, its price from `SUBSCRIPTION` in the console, which is `null` until the salon sets it and so reads "Pricing coming soon", and an Activate subscription button disabled and marked Coming soon until payments are connected (both chosen by the salon, 2026-11-02); "Payments" from 2026-10-31, as is the client profile's Card on file section, while an appointment's own window keeps "Payment";
  it was the Payroll tab until 2026-10-30): a Billing card and a Payroll card, both "Coming soon".
  Billing was a tab of its own, then a card on Salon (2026-10-26), and moved to Payment on request
  on 2026-10-30; old `payroll` and `billing` tab names land on Payment. It has no Calendars tab:
  calendars are made from Appt. Book's "Create a calendar" note (shown only
  while there are none) or `/staff/calendars`, without choosing members for now
  (stylists are not on the app yet; calendar settings saves members back
  unchanged and no longer shows a picker), and the New calendar form offers the
  calendar apps (Google by sign-in, and any other app by subscribing
  to the person's private feed, links from `GET /api/staff/calendars`), Outlook is left out of the form on request (`calAppRows()`). `/staff/account`
  opens Settings on Team. The calendar settings page has a Back button to Appt. Book, on the Day or Month view last open (`ss-cal-view` in `localStorage`). Sign out is in your own
  profile window. `/staff/dashboard` and `/staff/contacts` still land on Home and
  Clients. The UI says "CRM"; the API keeps its `centro`
  names, which nobody sees.
- **The team member window** asks for each fact once. The header is the
  person: their picture (the circle, or Change picture, opens its own small
  window: Upload a photo or Choose an avatar), their name as the heading,
  edited in place (it is the Name field), and @username under it, each
  with a pencil that puts the cursor in the field (hidden where it cannot be
  edited). Then
  Personal information (Email, Role; phone is `staff_users.phone`, edited under the name,
  007, now read and written by `team.js` as well as `profile.js`), Connect
  your tools, Services & pricing, Working hours. A stylist without a sign-in shows only
  services and hours (name and picture read-only). Working hours are set
  by the admin only (`hoursOpen()`: the admin on somebody else's window or
  adding somebody); a stylist sees their own grey and disabled, and
  `/profile` ignores hours sent to it, so the stored ones are kept; the steps card
  that used to say what opens it was removed on request. The admin
  (`canManageTeam`, the app's one admin rule: role owner, role **admin**
  (`TEAM_ADMIN_ROLES` in `auth.js`, migration 021, also in ensure-schema,
  added 2026-10-16 so the person running the app need not be titled Owner),
  or a `TEAM_ADMIN_EMAILS` login; managers are not admins; Luis Lara is the
  admin, so his account needs the Owner or Admin role). An Admin also gets
  everything a manager has (billing, deleting clients and appointments) gets neither Services & pricing nor Working hours (`#memberWork`
  hidden, `admin` flag from `/profile` and `/team`, and the server ignores
  services sent for an admin), and admin rows on the Team list show no
  service chips. Dina Lara is the owner AND a stylist: if she is given a
  login as Owner her services disappear with it, so give her the Stylist
  role. Classes are `wh-` prefixed: the console already has a
  generic `.locked`, which once made this section inline-flex. Open, each
  day shows the coming week from that calendar (busy times and what is left
  of the shift) via `GET /api/staff/calendars?busy=week`
  (`&member=` for the owner and the support login). Your own window now gets your hours
  and Google status from `GET /api/staff/profile`, and `PATCH` saves hours
  and syncs the stylist row as `team.js` does; before, your own hours opened
  empty and were thrown away on save.
- **The team member window's header** is the picture, the name (edited in
  place) and the phone under it (`#memberPhoneRow`, asked for 2026-10-16).
  The phone is edited there in place, and since 2026-10-30 one pencil
  beside the name ("Edit name and phone") serves both, and
  Personal information no longer has a Phone field (Email and Role only).
  The phone is written as a US number while it is typed, (813) 555-0170
  (`usPhone`, 2026-10-30): a leading 1 or +1 is dropped, another country's
  + or more than ten digits is left as typed, and it is saved and shown on
  the Team list in that form. Karen and the server match phones by digits. The username is
  no longer shown there: its row is hidden but stays in the form, so saving
  keeps it, and the Clients filters still label people by it. Connect your
  tools has a Stripe card under Google's reading "Coming Soon" (since 2026-10-30 the two cards read "Google" over "Calendar" and
  "Stripe" over "Payroll", and Google's has a green Connected or red Not
  connected badge on the right beside its button; the old explanation line
  is the card's hover text)
  (`.gcard.soon`, nothing to press). Services & pricing has Price and
  Duration (minutes, 5 to 720) on each service, and inside each service's
  card, directly under its description, a "Notes / Special Instructions for
  Clients" field (labelled "Special Instructions When Booking Clients" since
  2026-11-03; the section under it is "Available Hours", was Working hours). Since 2026-10-17 (on request) that is **one shared box
  under all the services** (the last card), always shown, instead of one
  per card; notes saved per service are carried into it, labelled. Color
  has no single Duration: it has Start, Break (processing) and Finish, once
  for Color and once for Highlights, with the total beside each. All of it
  lives in the same `services` object (`{cuts: {on, price, duration},
  color: {on, price, duration, start, break, finish, highlights: {...}},
  ..., notes, items}`, cleaned by `servicesFrom` in `profile.js`):
  **each kind opens to its services** (asked for 2026-11-02; since
  2026-11-03 a kind switched on opens by itself and one switched off folds
  back to its one line, its chevron hidden, animated by grid rows, nothing
  typed inside lost because the folded fields are still read on save): the
  kind's name is a button with a chevron, and open it lists every service of that
  kind from the menu (`me.services`), ticked if offered, with its own
  minutes (`items: {<slug>: {on, duration}}`). A service with no entry is
  offered whenever its kind is on, as before; an unticked one is left out
  of `stylist_services` (`serviceIdsFor` in roster.js), and its own minutes
  beat the kind's figure, which beats the menu's (`ownTiming` in timing.js;
  a kind's processing break is kept where it still ends before the
  service). The placeholder in each minutes box is what it would be booked
  for if left empty. `tests/service-items.test.js` and roster's integration
  test.
  `staff_users.services` for a team member, `stylists.service_details`
  (023, also in ensure-schema) for a stylist without a sign-in. These
  lengths **do** set how long a guest is booked with that stylist (see
  Booking); the notes are not shown to guests yet.
- **Connect your tools** is one "Connect Google Calendar" button in the team
  member window (yours, or anyone's for the owner and the support login). It opens an
  account chooser laid out like Google's (`#gDlg`), listing the accounts the
  console already knows for that person (their login email, the connected
  account, and ones connected for them from this browser, `ss-gaccts-<id>`
  in `localStorage`) plus "Use another account". With the OAuth client set,
  the button skips that window and opens Google's own account chooser
  directly (`prompt=select_account`), which is what the team asked for: no
  address to find. The console's chooser and the pasted address are only the
  fallback while the client is missing (as of this writing only
  `DATABASE_URL` is set in Vercel). Google Calendar only, for now,
  two ways in. Pasting the calendar's "Secret address in iCal format" works
  with no Google setup (`google-ics.js`: `readIcsLink` fixes quotes, spaces,
  webcal:// and a missing https://, and names each common wrong paste
  (calendar ID, the browser link, a cut-short address); `checkIcsLink`
  fetches it and reads today before it is kept, and says what Google
  answered (404 private: reset; 404 public: calendar not public; 403: a
  Workspace admin turned secret addresses off). The reason shows under the
  field and is logged as `google-link refused`, never with the address.
  calendar.google.com only, verified against live Google from a Vercel
  sandbox, `staff_users.google_ics` (018),
  encrypted when `TOKEN_KEY` is set, plain until then; parsed with ical.js,
  repeats and moved occurrences included, times only). Signing in with
  Google needs the OAuth client below and is offered as a second link once
  it exists; when both are set the sign-in is read. Connecting for somebody
  else (`/api/oauth/google?start=1&for=<id>`) is for an owner adding a
  stylist who signs in to their own Google beside them. Each connected
  person is a column on Appt. Book's day view: their Google busy times read
  live by `busyBetween` in `google.js` (and `icsBusyBetween` for a pasted
  address), their own salon bookings and blocks, and the salon-wide
  ones. Clicking an empty time books with them. Since 2026-10-31 each
  Google event shows its own name, as in their calendar, to the person
  and the admin (`titles` in `diary.js`; the fields mask asks for
  `summary` only then); colleagues, and any event marked Private in Google
  (`visibility`, or `CLASS` in a feed), still see "Busy". Online
  availability and the team window never ask for names. The bands outside
  a stylist's working hours (`offHours`, `.dg-offhrs`, below) are headed
  "Block · Not bookable" with the reason under it ("Starts 9 AM", "Done at
  3 PM", "Not working today"), on request. They cannot be clicked: the
  desk's booking form offers only times inside working hours anyway, so a
  click-through would have opened a form with nothing to pick (an option
  offered to the salon on 2026-10-31 on that mistaken premise, then
  withdrawn). Google busy time blocks
  online availability (google-busy.js). Sign-in needs `GOOGLE_CLIENT_ID`,
  `GOOGLE_CLIENT_SECRET` and `TOKEN_KEY` in Vercel; the pasted address needs
  nothing. `pushEvent` writes bookings into the Google Calendar of stylists
  who signed in (google-mirror.js).
  All three are set as of 2026-10-13 and one account has connected end to
  end. **The OAuth app is still in Testing**, which has two consequences
  nobody is warned about: anyone not on the test-user list is refused with
  `403: access_denied`, and Google expires refresh tokens after 7 days, so
  a stylist who connects silently drops off each week. The account that
  worked first (`support@unclelouieproductions.com`) only worked because it
  has access to the Cloud project itself, which bypasses the test-user
  check -- so a successful connection proves nothing about anyone else.
  Fix both at `console.cloud.google.com/auth/audience` -> Publish app.
  Publishing does **not** remove Google's "hasn't verified this app"
  warning: `calendar.events` is a sensitive scope, so every stylist sees
  that screen and has to click Continue, and only Google's verification
  review (privacy policy, homepage, demo video) clears it. Tell them to
  expect it, or they press "Back to safety" and report a broken link.
  `TOKEN_KEY` must be at least 16 characters or `secrets.js` throws, and
  `canStoreSecrets()` turns that into a polite refusal instead of a crash.
  Working hours (2026-10-31) is only the hours and the Lunch break switch:
  its description sits under the title, and the connected calendar's week
  that was written under each day (`?busy=week`) is no longer shown or
  fetched.
  The tools card shows which Google account is connected under its
  "Connected" badge (2026-10-31; it was only the hover text), for you and
  for the admin; a colleague sees just the badge.
  Connected means connected either way (`googleStatus`), everywhere: the
  tools card, the New calendar form's Google row (`calAppRows`, which used to
  read only the sign-in and offered Google again to anyone connected by the
  address) and the calendar dialog. `GET /api/staff/profile` carries the
  status, so your own window opens right instead of offering Connect until a
  second request answered; it says "Checking…" if the status is missing.
- **Appt. Book's day is the salon's working day, from its team's hours**
  (asked for 2026-11-02, twice). It was first cut to the PMC's hours, held
  as a per-salon constant; the salon then asked for it to follow the hours
  the team actually sets, so that is gone. `salonWeek` in
  `api/_lib/salon-hours.js` reads `stylist_hours` of the active team: each
  day runs from the earliest anyone starts to the latest anyone finishes
  (Monday 9 to 6 shows 9 to 6; Tuesday 9 to 3 shows 9 to 3), and a day
  nobody works is closed. diary.js sends it as `salonHours`/`salonClosed`
  for the day and `salonWeek` for the month (closed days shaded, refusing
  a dropped appointment); with no hours set at all it is left out and the
  grid falls back to 9 to 6. The grid widens only for an appointment or
  block actually outside the day, never for a Google event; a closed day
  with nothing on it says so instead of a grid. Nothing cuts bookings to
  it: each stylist's own hours already do that in `availableSlots`.
- Appt. Book's day is the team, one column per person: (since 2026-10-30 the page
  widens with the columns, 320px each past the standard 960px, up to the
  window's width, then scrolls sideways; `--diary-w` from renderDiary(),
  `.main.diary`; Month and the other pages keep 960px) the shared
  "<salon> Calendar" lanes that used to sit on the left were removed on
  request (2026-10-15). Nobody is put in it: whoever has connected their
  Google Calendar (signed in or by the pasted address) is in it, one column
  each ("Team member" with the Google mark), because `diary.js` lists the
  connected people with every day it sends, so connecting makes a stylist a
  booking option on the grid at the next load; the day reloads quietly when
  the tab regains focus and every two minutes while it is open (no dialog
  over it). A person's column holds their Google busy times, their own
  bookings and their own blocks, and clicking an empty time books with them.
  So a booked client never vanishes, a stylist who has not connected gets a
  column ("Not connected") on any day they have a booking or block, and
  bookings with no stylist share an "Unassigned" column, a lane per overlap.
  Salon-wide blocks are drawn in every column. While there is nothing to
  show, one empty column says how to get in. The shop's extra booking
  calendars no longer gate the page: the diary and New appointment always
  work, because every appointment is in the Synergy Calendar. It has no
  "+ New calendar" chip (removed on request). LUNCH and BLOCK are rows in
  `time_off`, the table availability already subtracts, so a block on the
  grid really stops the time being sold.
  **Working hours on the grid** (asked for 2026-10-31): diary.js sends
  `hours` with each day, every active stylist's shifts for that weekday as
  minutes (`[[540, 960]]`; `[]` is a day off; somebody with no chair is not
  listed), read from the same `stylist_hours` availability.js offers from.
  The grid hatches the time outside them (`.dg-offhrs`, "Starts 9:00 AM",
  "Done at 4:00 PM", "Not working today") and a click there says why
  instead of opening New appointment. Every path that books or moves a
  visit (online, desk, Karen, the guest's manage page) already goes through
  `availableSlots`, so none of them can land outside the hours either;
  `tests/hours.integration.test.js` pins the day off, the desk and the grid.
  **Blocks reach Google too**: a lunch or block put on a stylist who signed
  in with Google is copied into their salon calendar there (`pushBlock`,
  "Blocked · <reason>", after the answer through `waitUntil`) and taken out
  when the block is removed (`dropBlock`); `google_blocks` (migration 035,
  also in ensure-schema) records each copy. Working hours themselves are
  not written to Google: its API has no working-hours setting to write, and
  a week of "not working" events would bury the stylist's own calendar.
  **The flexible lunch** (asked for 2026-10-31): half an hour somewhere
  between 11:00 and 1:00 for every stylist (`LUNCH`, `lunchGap` and
  `flexLunchOn` in timing.js), with no fixed place. `availableSlots` offers
  a time only if 30 minutes of that window are still free after it (where
  bookings already leave none, as a desk booking can, it stops nothing
  else), so a booking may take the lunch's current time and the lunch
  moves. Off for a day with a lunch put on the grid by hand. The switch is
  `lunch` in the stylist's own settings object (`staff_users.services`, or
  `stylists.service_details` for the four without a sign-in; `servicesFrom`
  keeps it, on unless switched off), shown as "Lunch break" under Working
  hours and set by the admin like the hours (a stylist saving their own
  prices keeps theirs). diary.js sends `lunch` (where it falls now) and the
  grid draws it as a dashed "Lunch · flexible" band clicks pass through.
  Test fixtures switch it off (`makeBookable`, availability.test.js's stub)
  so each tests its own rule; `tests/hours.integration.test.js` tests it.
  **Passed time** is greyed out on the grid (`.dg-past`, a day before
  today whole, today up to now) and a click there says so; New
  appointment's calendar strikes out past days (`.bw-day.past`) and its
  time list shows every time in the working day (`open` from
  `/api/staff/availability`, each date's earliest start and latest finish),
  the free ones to pick and the rest struck through, "Passed" or "Taken".
  Each column's header shows the person's role (`ROLE_LABEL`), not "Team
  member".
  `?demo` on the address shows a sample day that saves nothing.
- **Automation** is a **Settings tab** since 2026-10-24 (it was an item in
  the top menu called Marketing): `set-marketing`, after Team; the key is
  still `marketing`. Since 2026-10-30 (on request) it is named Automation
  and is one page: the automations (`#mktCard`), then **Email History**
  under them (`#mailCard`), with no switch between them. Both old addresses
  (`/marketing/automation`, `/marketing/history`; `group: 'settings'`,
  `view: 'settings'`) open it, the second scrolled to the history; the gear
  opens My settings. Each automation in the list shows its trigger under
  its name (`a.when[1]`, the line that heads its flow; 2026-10-30), e.g.
  Appointment Booking: "A client books an appointment". Email History is its
  own module now, with a search by name or address and a filter by message
  (`?history=1&q=&kind=`), each row a compact one-line card opening that email (`?sent=<id>`,
  `sentMessage`), the list capped at 760px. The whole section opens and
  closes from its header (2026-10-30; closed by default, remembered per
  browser as `ss-mail-open`, opened by the history address), with an info
  button on the header's far right saying the email is rebuilt from the
  booking. The tab and the list's
  heading read Automations (on request, later on 2026-10-30). The log keeps who, which message and when, not a copy, so
  the email is rendered again from the booking as it is now and the window
  says so; the manage link carries a dummy token, never the guest's; a
  booking deleted since shows sample details. **Finance** moved to Home on
  2026-10-24, and on 2026-11-03 to Settings, Money, above Subscription
  (`#homeFin`, an `.acard`, drawn by `renderFinance()` when the tab opens;
  `/marketing/finance` still lands on Home), owners, admins and managers only (the card stays hidden for
  anyone else, and a 403 from `?finance=1&from=&to=`): what visits were
  worth in a period, total and by stylist -- earned so far, average visit,
  booked ahead -- counted as Home counts value (kept = not cancelled and not
  a no-show; the booked price, else the service's; unpriced visits named, not
  guessed). The app records no payments yet, and Finance says so on the
  page. The old `/marketing/email` address opens Email History.
- **Booking references are not shown** (asked for 2026-10-24; the client's
  Activity lost its "Ref" line on 2026-11-03, which shows the visit's own
  date instead): not in Email History or its email window, the appointment window, Karen's
  "all set" card, any guest email (`detailRows` has no Reference row) or the
  guest's manage page. The ref still travels in links and addresses, where
  it finds the booking.
- Marketing, Automation (checklist of 2026-10-22): no search box; compact
  rows, about half their old height, two columns, all twelve on one screen,
  each with On/Off in words beside its switch. Turning one **off** opens a
  confirmation that requires typing the automation's name (`confirmTurnOff`,
  GoHighLevel-style); turning on needs nothing. Windows (automation, message
  preview, the off confirmation) share `.au-head`: one flat brand colour
  (`--indigo-deep`) with white type, readable in light and dark mode. Every
  flow's first step carries a "Start · Trigger" label, and its steps show
  Off when the automation is switched off. The booking flow uses the
  client's words: "A client books an appointment online, at the front desk,
  or in this app.", "Block the calendar" (it goes in the appointment book so
  another client cannot book the same time), "Confirmation Message", and
  every step's link reads "View Message". The message preview offers only
  the channels its step sends (asked for 2026-10-22): an email-only step
  shows the email with no tabs; the Confirmation Message has Email and SMS
  tabs. The "Plain text" tab is gone. Email keeps its From, To, Replies and
  Subject. SMS is from "Karen from <salon>" at Karen's connected number
  (Settings, Karen AI; "No number connected yet" until then) to the sample
  client's name and phone, with the text itself (`smsText` in
  karen-sms.js, kept to one text) and its length. No SMS is sent anywhere
  yet.
- **Automations has a submenu of two** (asked for 2026-11-06), laid out
  as the Finance card's period buttons (`.seg .fin-seg`): **Booking
  Management**, every automation the app runs (the Appointment Book
  heading over them was removed on request) (all are started by an appointment or its absence; the owner's
  Team Member Invitation is there too, having no better home), and
  **Marketing**: **All Holidays**, **Slow Day** and **Invite a Friend**,
  each a Coming soon card with no switch (`AUTO_GROUPS`). They are not
  built on purpose: marketing to a list needs an unsubscribe link and the
  clients' agreement, and the texting registration says no marketing. The
  tab is remembered per browser (`ss-auto-tab`).
- **Sent History under each automation** (asked for 2026-11-02; on the
  Automations page for a few hours on 2026-11-03, then back in the window on
  request): below "View only. This is what the app does on its own." in the
  automation's window, a card that opens and closes like Email History (`#autoHist`,
  remembered as `ss-auhist-open`, closed by default) lists who that
  automation reached, newest first, 40 at a time with Show more: the
  client, Email or SMS, the address or number, which message when it has
  more than one, when, and Sent or Failed (the provider's reason on hover).
  From `GET /api/staff/business?sends=<its kinds>` (`automationSends`):
  `message_sends` and the outgoing `client_texts` of the same kinds, merged.
  An email row opens the email (`openSentEmail`), a text row the client's
  profile. The flow, that line and the card scroll together (`.au-scroll`).
  `tests/automation-sends.integration.test.js`.
- Marketing, Automation lists the automations in two columns (one on a
  phone), each with its switch and no "N sent" count, and under them **Email
  history**: every email the automations have sent, newest first, 50 at a
  time with Show more, on the salon's clock (`GET /api/staff/business?history=1`,
  read from `message_sends`, so only what actually went out, and only since
  migration 024). It replaced the per-automation count and its recipients
  popup (2026-10-22).
- Marketing is Automation only: the Promotions, SMS and Email tabs, which were
  "coming soon" placeholders, were removed on request (2026-10-22). Their old
  addresses (`/staff/marketing/promotions|sms|email`, still rewritten by
  `vercel.json`) open Automation through `PAGE_ALIASES`.
- Marketing, Automation is a list of automation names (Appointment Booking,
  reminder, reschedule, cancellation). Each opens a modal with its flow as numbered icon tiles left to right (the original confirmation picture), sized to its step count, and
  each email step opens the email itself, rendered by the sending code in
  `api/_lib/email.js` (`MESSAGES`, `previewMessage`) through
  `GET /api/staff/business?preview=<kind>` with a sample appointment. Add a
  message to `MESSAGES` and it can be previewed; there is no SMS yet, so none
  is shown. Marketing takes the nav's width, like Settings.
- Settings, Salon Profile is the tenant's details, as a listing since
  2026-11-03 (in the shape of a Google business card, asked for): the logo
  on the left with Change logo and Remove under it, and on its right every
  detail as a bold label and a small value, one per line: Salon name, Phone,
  Website, Google review link, Address, Booking page, Time zone. A pencil
  turns the editable ones into fields in place with Save and Cancel
  (`bizEditing`); Booking page and Time zone are only shown. About was taken
  off and there is no standing "Save Salon Profile" button any more; the
  save leaves `about` out, so what is stored is kept. Its logo is the nav's
  mark, painted from `me.salon.logo`, so saving updates the menu at once.
- Team lists only the signed-in person for now (stylists are added later),
  plus anyone asking to join. Each person has a username (011) and their own
  services and prices, `staff_users.services` (012): Cuts, Treatments, Color,
  Styling, each on or off with a price they typed (dollars and cents, the
  field steps by 0.01; it used to step by 1 and the browser refused to save
  45.50). Never a computed price.
  Reads use `to_jsonb` so the console loads before 011 and 012 run; saving
  those fields needs them.
- An uploaded photo is cropped before it is kept (2026-10-31): Change
  picture opens it in a round frame to drag (mouse, finger, arrow keys) and
  zoom (slider, wheel, pinch, + and -), and Use photo saves exactly the
  circle as a 256px JPEG square (`cropOpen`, `cropUse`); Back returns to
  the two choices.
- Faces are pictures, real ones first: an uploaded photo, then the stylist's
  portrait (`api/_lib/stylist-photos.js`, also copied to `stylists.photo` by
  012), then an avatar the person chose, then a default avatar. Avatars are
  Microsoft's Fluent 3D emoji people (MIT, `assets/avatars/`), the style the
  team picked; the stylists are all women, so the default is always a woman,
  and men are only there to be chosen. A chosen avatar is stored in
  `staff_users.avatar` as its `/assets/avatars/...` path. Someone added
  with no picture chosen is saved with the default the window showed them
  (drawn from their name as it is typed, `charAvatar`); before 2026-11-03 it
  was left unsaved, the window had drawn it from "new" and the Team list
  drew another from the name, so the face changed once they were added.
- `api/_lib/ensure-schema.js` adds the 011 to 013 columns on the first
  `/api/staff/me` of each warm function, because production ran ahead of
  `db:migrate`. Idempotent; `db:migrate` remains the record.
- Team Members lists you, then everyone else on the team, each card opening
  the same modal, then an "Add a team member" row. A card (`memberRow`,
  redesigned on request 2026-10-16) is the picture, the name with the role
  chip beside it, the phone under it (not the email, not the services), and
  on the right two status boxes (`.tm-stat`, 2026-10-23, replacing one
  "Calendar connected" chip): Connected (green, a tick) or Disconnected
  (red, a no-entry sign) over CALENDAR, from `m.google.connected`, which is
  what decides whether a guest can book them online; and the same over
  PAYROLL, which is Stripe and reads Disconnected for everyone until
  something connects it. A stylist
  without a sign in reads as not connected. Since 2026-11-03 only the owner
  reads the team; anyone else sees their own account only (below). Until
  then everybody could read the
  team (name, picture, email, phone, role, services, hours: `GET
  /api/staff/team` is `requireStaff`), as the salon asked, but only the admin
  changes anybody else: POST is `requireTeamAdmin`, and a non-admin opening a
  colleague gets the window read-only (fields disabled, no pencils, no Save,
  no Remove, no Connect, a note saying the admin changes it). A non-admin's
  copy leaves out requests to join, invite state, notes, who approved whom
  and which Google account a colleague connected (only connected or not).
  `canManageTeam` in `auth.js` (role owner, or an email in `TEAM_ADMIN_EMAILS`
  in `config.js`, today support@unclelouieproductions.com) gates every
  change on `/api/staff/team`, connecting a calendar for somebody else, and
  the console's admin controls (`me.user.canManageTeam`). The admin views and
  edits every account, owners included (the "only an owner can change an
  owner" checks in `team.js` use `canManageTeam`, so the support login is not
  blocked). Appt. Book's day sends a colleague's connected Google address
  only to that person and the admin.
  `/api/staff/me` still lists everybody's name, role and username for the
  Clients filters and the diary. Managers keep the rest of `canAdmin`
  (billing, deleting clients). Adding somebody sends the welcome
  (`sendInvite`, `welcomeContent` in `email.js`): the one-use setup link
  (they choose their own password; none is ever emailed), the app address,
  what to fill in on their own account, and how to connect their calendar.
  It is skipped without `RESEND_API_KEY`. Since 2026-10-14 the key is set,
  so the dialog says only that they have been emailed; the link is shown
  just when sending failed or no provider is connected (`invite.emailed`
  from `team.js`, commit `7cb18b4`). The sender used to be `BOOKING_FROM_EMAIL`,
  which **must** be on the domain verified in Resend: the salon verified
  `noreply.synergysalon.com` while the code still defaulted to the root
  domain, and every send failed with a 403 that never reached the console.
  **Every email the app sends** (booking confirmation, reminder, reschedule,
  cancellation and the team welcome) comes from `noreply@synergysalon.com`
  (`SENDER` in `email.js`, `FROM_EMAIL` overrides), asked for 2026-10-15.
  The root domain **is verified** in the salon's Resend since 2026-11-12
  (DKIM `resend._domainkey`, CNAMEs `send` and `rsend` at GoDaddy, added by
  hand; Google's MX, SPF and DMARC on `@` untouched), so mail goes out from
  it. If Resend ever refuses that sender, `send()` still retries from
  `noreply@` on `BOOKING_FROM_EMAIL`'s domain (`FALLBACK`,
  `noreply@noreply.synergysalon.com`, also still verified), logging why.
  Replies go to `shopFrom().replyTo` (`admin@synergysalon.com` since
  2026-11-06, asked for; `hair@synergysalon.com` before), which is a
  different address on purpose and not a Resend domain.
- **Karen answers the salon's email** (asked for 2026-11-06,
  `api/_lib/karen-email.js`). Mail to the reply-to inbox (admin@, Google
  Workspace) is copied by a Workspace routing rule to Karen's receiving
  address at Resend (Resend Inbound, a subdomain with its MX at GoDaddy);
  Resend's `email.received` webhook calls `/api/staff/karen-mail`
  (`_routes/karen-mail.js`, no session). The webhook is trusted for the
  email's id only: the email is fetched from Resend with `RESEND_API_KEY`
  (`GET /emails/receiving/{id}`), so a forged call can only point at mail
  Resend really received. Each email is stored once (057:
  `email_messages` unique on Message-ID and on Resend's id), threaded by
  References, else same sender and subject within 30 days, and answered at
  most once (the reply row is claimed first, `answers` unique; a retried
  webhook is a duplicate and does nothing). Not answered, with the reason
  kept: the salon's own mail and Karen's (`X-Synergy-Karen`, `APP_SENDERS`,
  the inbox itself: Karen's alerts go to admin@ too, so this is the loop
  guard), auto-replies, bulk and list mail, no-reply senders, a team
  member's email (Karen's team powers stay on text), a sender neither
  Resend nor Google vouched for (DKIM or DMARC pass, Google's verdict read
  from `ARC-Authentication-Results` since the copy has been routed), a new
  conversation the sorter (Haiku, one word) calls `sensitive` (flagged) or
  `other` (skipped), anyone Karen answered six times this hour, and
  anything she hands to the team with `alert_salon`. Otherwise she answers
  with the text conversation itself (`converse` in karen-sms.js, state in
  `karen_threads` under `email:<address>`, `KAREN_EMAIL_PROMPT`), and a YES
  on the first line of a reply carries out what she proposed, as by text.
  The signature is added by code. She sends as the inbox
  (`sendKarenEmail`), from admin@synergysalon.com since the root domain
  was verified (2026-11-12, checked live: signed-by synergysalon.com,
  inbox not spam); if Resend refused it she would send from the fallback
  with Reply-To the inbox. Settings, Karen AI, Email Inbox (the admin only)
  lists it all, with the switch (`tenants.karen_email_on`).
- Appt. Book shows only appointments of a client who still exists (since
  2026-10-31, `ct.id IS NOT NULL` in `diary.js`): deleting a client
  (`removeContact`, which cancels what was still to come) sets their
  appointments' `contact_id` to NULL through the foreign key, and they
  leave the calendar, Day and Month, and its counts. The rows are kept, not
  deleted. A booking that never had a client is left off too; every
  booking has had one since `contactFor`.
  Removing somebody deletes them (`action:"delete"` on `/api/staff/team`,
  "Remove from team" in their window), asked for in place of turning the
  account off. Their `stylists` row is switched off first, not deleted:
  appointments keep their name, and a stylist with no login would otherwise
  count as bookable. It is also marked `removed_at` (022, also in
  ensure-schema): with the login gone the row has no `staff_user_id`, which is
  what a stylist without a sign-in looks like, so until 2026-10-16 the person
  just removed came back on the next load of the Team list. `listStandalone`
  leaves removed rows out. A stylist without a sign-in can be removed the
  same way (`st_<id>`, which used to be refused). ensure-schema also marks
  members removed before the column existed: any switched-off row with no
  login whose slug is not one of the salon's own (`GOOGLE_OPTIONAL_STYLISTS`).
  `tests/team-remove.integration.test.js` drives the real handler. Sessions and calendar tokens go with the login; booked-by
  and approved-by links become empty. Only an owner can remove an owner, and
  nobody can remove themselves.
- Appearance is per browser (`localStorage` `ss-theme`), applied in the head
  before first paint.
- **Language** (asked for 2026-10-31) sits under Appearance: English or
  Español, per browser (`localStorage` `ss-lang`), and choosing one reloads.
  Spanish is a layer, not a rewrite: the page is still written in English and
  a MutationObserver at the top of the module swaps whole phrases from
  `I18N_ES` (exact text) and `I18N_ES_RX` (counts, greetings, server dates)
  as they reach the screen, text and placeholder/title/aria-label alike.
  It never touches what somebody typed (inputs, textareas, `[data-no-i18n]`,
  your own chat bubbles), names, notes or emails. A phrase not in the
  dictionary simply stays English: add it there, by its exact English text,
  rather than translating at the call site. Dates use `LOCALE`; the salon
  clock's `Intl.DateTimeFormat('en-US')` stays English because code parses
  it. Karen says hello in Spanish (`kHello`), and her AI answers in Spanish
  because the page sends `lang: 'es'` to `/api/staff/karen`, which
  `karen-desk.js` turns into one line of her prompt. Texts and emails to
  clients are not translated.
- Nav and buttons follow RocketOS's restraint on Synergy colours. The ring
  under the current page is a still gradient edge (`--ring-grad`) around a
  2px glass inset, sprung by motion's `animate()` at stiffness 300, damping
  20, mass 0.8, measured in `requestAnimationFrame` (`moveRing()`); no glow,
  no spin. Primary buttons use `--cta-grad` and `--cta-shadow`, hover is
  opacity .9, and only the page's one primary carries `--cta-glow` (capped at
  RocketOS's gold-glow strength). Ambient page light stays at about 5%.
- The salon's logo is a chip of its own left of the menu pill (2026-10-26;
  briefly on the right that day); it used to be inside the pill. Under 640px it is
  hidden so the menu fits a phone. The client profile has no header Edit
  button: each card's pencil edits in place. On Home under 760px the two
  figure tiles (`.hm-num`) stay side by side, half each.

- **The client profile, 2026-11-03** (asked for): the appointments (Appt.
  Book) come first, then Contact details; the Tags and status card is gone.
  The header carries the status (a native `<select>` styled as a chip,
  because the app's pop-up menu draws under a modal dialog's top layer),
  Card on file, and the client's **tags** (`contacts.tags`, migration 041,
  also in ensure-schema; `PATCH {op: 'tags', tags: [...]}`, `setTags`: up to
  20, 30 characters each, duplicates dropped whatever their capitals). The
  plus (or pencil once there are tags) opens an editor in the header:
  removable chips, a box (Enter or comma adds), a chip clicked goes back in
  the box to be renamed, Done. Each change saves as it is made.
  **Activity runs oldest to newest** (Luis, 2026-12-07): the newest line
  sits at the bottom by the message box, as in a conversation, and the
  panel opens scrolled there (`tlOrder`, a copy; the server still sends
  newest first, which Karen's tools read). A no-show reads **No Show**
  (was "Didn't show up"), on the Activity and Appt. Book's card mark, and a
  time up to five minutes ahead reads "just now", not "upcoming" (`ago`:
  the browser's clock ran behind the server's).
  `tests/profile-activity-order.test.js`.
  **Activity** filters are All, Appointments, Email, SMS and **Admin**
  (was Automations, which never had anything; Forms went too). Admin is
  `contact_changes` (041): every change the team makes to a client's record,
  field, old and new, who and when, written by `logChanges` from the edit
  form's save (name, phone, email, status, source, notes, diffed so a save
  that changes nothing logs nothing), Add note, the preference switches,
  Card on file and tags. Older changes were never recorded. "Added as a
  contact" reads "Client Created"; every booking reads "Appointment Booked"
  (`bookedLabel` still says who, for Karen's tools); no event shows a ref,
  each event of a visit shows the visit's own date (`apptAt`). Every line
  carries `by` (`bookedBy`, `staff()` in `contactDetail`): Karen, a team
  member (their face from `people`, the photos `contactDetail` returns once
  each), the client (website), an automation by its name, "The team" where
  the app knows the desk did it but not who (check-in, done, no-show), or
  nothing where nothing recorded who (a cancellation). Automated emails and
  texts are titled with their automation (`AUTOMATION_NAME` in contacts.js,
  the names the Automations list now uses too, in Title Case: Appointment
  Booking, Appointment Reminder, Reschedule Notice, ...), the subject beside
  the visit; a direct email by its subject, its writer from the body's
  `fromName`. The message box starts on **Text** (blue) every time, Email is
  red: the switch, the box's edge and "Send text"/"Send email" take the
  colour (`--pc`; Text blue and Email red since later that day). Each of
  the two buttons keeps its own colour on hover, light blue for Text and
  light red for Email, whichever is chosen (`--own`). `tests/client-changes.integration.test.js`,
  `tests/staff-profile-ui.test.js`.
- **The second round of 2026-11-03** (asked for):
  - The ticket: the close button on the name's line; No Show, Cancel Appt.
    and Move Appt. small, with Check in (Done once in, Reopen when
    cancelled) filled at the same row's right end (`.tkt-main`, moved there
    from the top left on request), above a divider, then the details; "Delete Ticket" as red
    words bottom left (removed on 2026-12-12, below). No "Open client": the client's name is the button
    (`.ad-name`, `data-ad="client"`).
  - Dates of a visit read "Today, Nov 3", "Tomorrow, Nov 4", else "Wed, Nov
    5" (`dateLabel`): the move confirmation, the Move window, the ticket's
    When and Next appt, and the Activity's appointment line. The move's two
    choices are "Send the Client a Notification" and "Just Move the
    Appointment".
  - Appt. Book: the day's date and count are two lines at the right of the
    toolbar's row; each column header has a scissors icon, not Google's
    mark; a card is the service small in capitals with the time, the
    client's name, their phone (the booking's, else the client's, from
    diary.js), and its status marks in the bottom-right corner.
    Since 2026-11-06 (asked for) a card is headed by its exact time on the
    left, start and end ("9:00 AM - 10:00 AM", `cardTime`, `exactClock`),
    from the same minutes that place it on the grid; the service follows
    across the card's whole width (beside the time it was cut short). Each
    part of a visit with a processing break shows its own start and end; a
    short card shows the start beside the name; in a narrow column the end
    wraps under the start. Cards start 1px under their minute and stop 5px
    short of their end (`cardH`, the drag ghost and the dropped card
    alike), so back-to-back visits never touch. Week and Month follow
    (same day, after "I still can't see it": Appt. Book reopens on the
    view last used, and those draw chips of their own): Week's chips lead
    with the exact start and end (`cardTime`), Month's with the exact start
    ("10:00 AM", `exactClock`), and Month's chips have 3px between them.
    **Week is a time grid on a computer** (asked for the same day: "the time
    on the left side should be on Day and Week"): the hours down the left
    as on Day (`renderWeekGrid`, `.wkt`, 72px an hour, the salon's hours
    from `salonWeek` widened to anything booked), the seven days across,
    each visit at its exact start and length, overlaps side by side, the
    time first in the website's short form ("10:00a - 11:00a",
    `shortClock`, so it fits a day's column; the full times are in the
    card's title). The page widens to 160px a day as Day widens for its
    people. Its columns are the month's `.cal-cell[data-add]` and its cards
    `.cal-ev[data-ref]`, so clicking, opening a day, opening a visit and
    dragging to another day work as before (the dragged copy drops the
    card's grid position). Cancelled visits are left off the grid and
    counted under it. Under 861px (`WK_LIST`) Week stays the list.
  - Activity: who did it is a small picture on the bottom-right corner of
    the event's icon (`.tl-badge`, who it was on hover; the name line under
    the event was taken off on request);
    no "Sent" chip (an entry is a sent email; Failed is still marked); the
    website form's line reads "Client Created"; an automation's email shows
    the visit, not its subject line. Manual messages: Text blue, Email red.
  - The nav bar and logo chip are 24px round, so their corners run parallel
    to the 18px ring inside. Money has no Billing card.
- **A move redraws in place** (2026-11-03): `refreshDiary()` is quiet by
  default (`loadDay(..., {quiet, force})`, `loadMonth(..., {quiet})`), so a
  move, a check-in or a block no longer wipes Appt. Book to a skeleton and
  jumps to the top. A dragged card moves to where it was dropped as soon as
  the move is confirmed (its Finish part hidden until the redraw), and the
  quiet redraw puts everything where the server says.

- **Onboarding and who sees what** (asked for 2026-11-03).
  **Onboarding.** Somebody added to the team (by the owner, or approved
  after asking to join) completes their own account before the app opens.
  `staff_users.onboarded_at` (migration 042, also in ensure-schema): added
  with `DEFAULT now()` so everyone already on the team counts as done, then
  the default dropped, so every row inserted after is NULL (re-running
  either statement fills nothing). `needsOnboarding` in auth.js: NULL and
  not `canManageTeam` (owners and admins are never held). `requireStaff`
  refuses such a person with 403 and code `ONBOARDING` everywhere except
  the endpoints that pass `{ onboarding: true }`: `/me`, `/profile` and
  `/calendars` (and the Google sign-in, which uses `currentUser`). The
  console's `api()` turns that 403 into the setup screen (`#onboard`,
  `showOnboarding`, `obPaint`), led by Karen (2026-11-03, redesigned the
  same day on request as a guide rather than a chat bubble): her own panel
  beside the form from 900px (`#obGuide`, sticky), a band above it on a
  phone. She types what she says (`obSays`, a caret, her clip and three
  talking bars while she does; read whole by `#obSayLive`; still for
  reduced motion), lists the steps and a checklist for this one (`#obPath`,
  `#obTodo`), and rings the next thing to do on the form (`.ob-hl`, from
  `obGuide()`: each step's items, done or not read from the form as it is,
  required ones first, then the step's button; the field in use is ringed
  while it is and she says what it is for). On a phone her tip sits under
  that field (`#obTip`) instead of resizing her band. Refusals are said by
  her too. The picture is **Upload a photo** (with the crop) or **Choose an
  avatar**, the Team window's own `#picDlg` through `openPicFor(take, ...)`
  (`picFor` set, so the choice goes to the setup and not to `memberPic`).
  Step 2 is the Team window's own services control (asked for
  2026-11-03): `#memberSvcs` moved into the form (`#obSvcSlot`) and back
  home before the form is redrawn (`obSvcsHome`), painted and read by
  `paintServices`/`readServices`, so a kind switched on opens to its
  services and one switched off folds to a line, exactly as in Team and My
  Settings; Back keeps what was typed (and saving Step 1 again does not
  replace it with the stored copy). On a phone a kind switched off is one
  line everywhere (`.svc.off > .svc-f`).
  Step 1 who they are and what they do: picture, name, mobile
  (required for a stylist, as everywhere: Karen knows them by it), their
  role (shown) and their title (`staff_users.job_title`, migration 043,
  also in ensure-schema, copied to their chair's `title` for the website;
  required for a stylist), Step 2
  for a stylist their services, prices and minutes (at least one on),
  then their hours, Connect your calendar (optional, "Skip for now") and
  Review & Finish.
  **Reworked 2026-11-04** (on request): a stylist has five steps, About
  you, Services & Pricing, Hours & Availability, Calendar, Review & Finish;
  anyone else About you, Calendar, Review. Everything saves as it is
  typed (`obQueueSave`/`obFlush`, 0.9 s after the last keystroke, one save
  at a time and each reading the form when its turn comes, or two would
  both add the same new service), with "Saving…"/"All changes saved" under
  the buttons (`#obSaved`) and **Save & continue later**. The step they are
  on is saved too, `staff_users.onboarding_step` (migration 044, also in
  ensure-schema; `onboardingStep` on `/profile`, cleared on finish), so a
  reload, a closed tab or signing in again resumes there; it used to start
  at step 1 every time. A copy of About you and the step sits in
  `localStorage` (`ss-ob-<email>`) only as a backup for what the server
  does not have. Steps already reached reopen from Karen's list and from
  Edit on the review; Back and a jump keep what was typed (`obKeep`) even
  if it cannot be saved yet. Continue checks the step and puts each
  message under its field (`.ob-err`, `aria-invalid`). The Hours step is
  My Settings' own hours control (`#memberHoursWrap`, moved in and home
  like the services); the stylist sets their own hours and the owner sees
  and changes them in Team, as decided on 2026-10-15. The server now
  refuses `finishOnboarding` for a stylist until their chair offers a
  service and has hours (`ONBOARDING_SERVICES`, `ONBOARDING_HOURS`), on top
  of name and mobile. "Fields that cannot be filled" was never reproduced;
  the likeliest cause was greyed boxes: a kind's Price and Minutes are
  disabled until its switch is on, and tapping one did nothing. Now the tap
  switches the kind on (a day's times likewise), the role box says it is
  set by the owner, and the phone box formats with `phoneAsTyped` (it used
  `usPhone` on every keystroke, which put the caret at the end and a
  deleted bracket straight back).
  **Hours take up to three time slots a day** everywhere the control is
  (onboarding, My Settings, Team): "Add hours", a remove button, and a
  message on the day for an empty, backwards or overlapping slot
  (`dayProblem`, `hoursProblem`); the server always took several
  (`readHours`, roster.js).
  **A stylist's own services** (2026-11-04): "Add a service" under the four
  kinds, in onboarding and My Settings: name, kind, optional description,
  price and minutes (both required), on or off. They are rows in
  `services` with `owner_staff_id` (migration 045, also in ensure-schema,
  no foreign key on purpose) and an `own-<id>-<name>` slug, and their
  on/minutes/price live in the stylist's `services.items` like every other
  figure (`ownPrice` in timing.js now reads an item's price first).
  `serviceIdsFor` in roster.js offers one only with its owner, whatever
  kinds anybody else has on, and whether or not the owner's own kind is
  on. A name already on the salon's list or theirs is refused. Dropping
  one, or removing the stylist from the team, switches it off rather than
  deleting it (appointments point at it). `/me` lists them with `owner`
  (the owner sees everyone's, anyone else only their own); the Team window
  shows them as "Their own services" (switch, price, minutes; no add).
  `tests/onboarding-progress.integration.test.js` covers the step and the
  services. The onboarding text is not translated for the Spanish setting
  yet. On finish the app reloads and Karen flies from the
  middle of the screen into her Call Karen button (`karenFlyHome`, through
  `sessionStorage` `ss-karen-home`; a toast alone for reduced motion). The
  setup link is emailed and, since 2026-11-03, texted from Karen's number
  to the mobile the owner typed (`textInvite` in sms-notify.js, on add and
  on Resend; skipped without Twilio or a number, never failing the add;
  `invite.texted`), so they can finish on their phone. The
  Team list marks them Invited (link not used yet), then Setting up.
  **Salon Settings are the owner's** (2026-11-03). Anyone else, Dina
  included unless she holds the Owner or Admin role, has Settings, My
  Settings only: the tab bar is hidden, `showSetting` sends any other tab
  (typed, bookmarked or linked) to My Settings, and `go()` does the same
  for the Automations, Email History, Team (`/account`) and calendars
  addresses. The server agrees: `GET /api/staff/team` is 403 for them,
  `/api/staff/business` (the salon profile and its save) needs `seesAll`
  except one sent email of their own client, Karen's settings (`GET
  /api/staff/karen`) are `requireTeamAdmin`, and booking calendars are
  managed by Owner or Admin only. Clients' "Choose your stylist" is shown
  to the owner only. **My Settings holds your own services, pricing and
  hours** (`#myWorkCard`): the Team window's `#memberWork` block is moved
  into it (`workTo('self')`, back with `workTo('dialog')` when the owner
  opens somebody else) and saved by `PATCH /api/staff/profile`, which now
  keeps the hours you send (`readHours`): everyone sets their own
  available hours, and the owner still sees and changes everyone's in
  Team, so a wrong one is visible. Hours belong to a chair, so they are
  kept only once a service is on. The card is compact (asked for 2026-11-03): two
  tabs, Services & pricing and Available hours (`#mwTabs`,
  `#myWorkSlot[data-mw]`), one shown at a time; in it the long
  explanations and the Price/Duration labels are hidden, an opened kind's
  services sit two to a row, the days are one bordered list, and on a
  phone a kind or a day switched off is a single line. All of it is CSS
  under `#myWorkSlot`, so the Team window is unchanged.
  **Who sees what.** Only the owner (`canManageTeam`: role Owner or Admin,
  or the support login) sees everyone's calendar, appointments and clients.
  Everybody else, stylists included, sees only their own chair (the
  `stylists` rows linked to their login), its appointments, the clients in
  their book (booked into their chair at least once, or added by them) and
  their own account. One rule, `api/_lib/scope.js` (`seesAll`, `chairOf`,
  `clientInChairSql`, `assertClientInChair`, `bookableSlug`), used on the
  server by diary.js (appointments, blocks, hours, their own Google column
  only; blocks only on their own chair), appointment.js (ticket, times,
  every action and move: anything else is 404), availability.js and book.js
  (their own chair only), home.js (figures, Coming up, charts; the tiles
  read "My Appts." for them), contacts.js (list, profile with only their
  chair's visits, every change, delete), team.js (themselves only), me.js
  (stylists and team lists), business.js (Email History, Sent History, the
  automations' counts, Finance: the owner's; one sent email opens for the
  stylist whose client it went to), Karen in the app (karen-desk.js tools,
  karen-actions.js proposals) and Karen by text (`chairAhead`, the schedule,
  `deskBook` and the stylists she offers: their own chair; the owner the
  salon). The console hides Money and Automations from them. A team member
  with no chair (front desk) sees no appointments at all: that is what the
  salon asked for, and the place to change it is `seesAll`.
  **Whose calendar** (RJ, 2026-12-15): a dropdown on Appt. Book right after
  the calendar button (`#seeSel`, `seeCal`, `paintSee`, `seeFilter`): Mine
  (the default on every load, not remembered), each stylist, Everyone's
  (My calendar and All stylists until Sydaria's note that day); hidden with
  fewer than two calendars. It only filters what the server sent.
  **A stylist sees only their own book** (Luis, 2026-12-16, ClickUp
  1k58pwrkan6). For a day the dropdown gave every stylist the others' busy
  times (`see=all`, `mask`); that is gone, the server ignores the request
  (`mine` and `calendars` name only their own chair, and so do the grace
  periods), and the dropdown stays hidden for them. The same for a client
  who visits two stylists: Next appt (ticket and card; `ticketFor` takes the
  viewer), the Clients list's visits, next, last and stylist, the profile's
  emails, one email by its address, and Karen's look-ups count only the
  viewer's chair. What is about a visit without saying which (automatic
  texts, `visit_%` changes, the last visit kept on the client) is left out
  only when another chair sees that client too (`seenElsewhereSql`,
  scope.js). New client or Returning still counts every visit.
  **The salon device's login** (Luis, 2026-12-16, same card) is the role
  `device`, "Salon device" (migration 079, also in ensure-schema), given by
  the owner or an admin in Add Team Member with a name and the device's own
  email address, no phone. `seesAllBooks` (scope.js) is the owner's logins
  plus it, and `chairOf` answers null for it, so it works every stylist's
  book and every client. `seesAll` and `canManageTeam` stay false: those
  gate settings, the team, pay, refunds and reports, so **a new endpoint that
  shows money or settings must ask `seesAll`, never a null chair**, and what
  only a person has (payroll, their calendar, their profile, import, Karen's
  calls) calls `notOnDevice` (403 `SALON_DEVICE`). It is nobody: no setup,
  never a chair (`syncStylist`; a stylist with visits to come cannot become
  one), never matched to a chair by first name (`chairLoginSql`), no clock,
  no pay, no phone (Karen answers the team's texts by number). In the console
  it has one Settings page, no Import or Select, "Choose your stylist", and
  Home without value or stylists. Dina's Owner login and the agency's keep
  seeing everyone's. Stylists see only their own with every device, the
  salon's own included, when they sign in as themselves.
  **The private calendar link** (`api/calendar.js`) follows the same rule
  since that day: it gave the whole salon's day to any login with no active
  chair, a stylist whose services were switched off included. Only an owner
  or admin with no chair of their own gets the salon's now; anybody else
  their own chair, and nothing with none.
  `tests/diary-see-all.integration.test.js`, `tests/diary-see-all-ui.test.js`,
  `tests/stylist-own-book.integration.test.js`,
  `tests/salon-device.integration.test.js`, `tests/salon-device-ui.test.js`,
  `tests/calendar-feed-own.integration.test.js`.
  `tests/onboarding-access.integration.test.js` drives the real endpoints.
- **A plain face in setup** (asked for 2026-12-09, RJ). Setup shows and
  saves `assets/avatars/person.png` (`OB_AVATAR`, `obPic`), a plain
  periwinkle head and shoulders, until a photo is uploaded; it replaces the
  emoji face the invite drew (`charAvatar`), so the face does not change
  again when setup ends. Everywhere else keeps the emoji defaults.
  `tests/onboarding-avatar.test.js`.
- **Inviting a team member, led by Karen** (asked for 2026-11-04).
  Add Team Member opens its own small form (`#invNewDlg`,
  `openInviteNew`): Name, Phone number, Email, Role and **Send
  Invitation**; the phone is asked of everybody, since the welcome text
  goes there. The big team window (`#memberDlg`) is now only for editing.
  Sending creates the account as before (`action: 'create'`, the drawn
  default picture saved with it) and `deliverInvite` in team.js sends
  Karen's welcome both ways and says what came of each (`emailed`,
  `emailFailed`, `texted`, `textFailed`, `hasPhone`, `off`). The window
  that follows (`#inviteDlg`, `showInviteLink`) reads "<name> has been
  invited", Karen waving (her clip, looped while it is open) with "I'll
  take it from here!" typed in a bubble, then a row each for the welcome
  email, the welcome text and the account setup, ticked or not and why.
  The link is shown only when neither went. An unused invite can be sent
  again from the person's window (**Resend invitation**, `reinvite`,
  which mints a fresh link). The welcome email (`welcomeContent` in
  email.js) is Karen introducing herself and the app, who invited them,
  the button, and the four steps she then leads; the text
  (`inviteText` in sms-notify.js) is plain GSM-7, two segments with the
  link. **The Team Member Invitation automation** (kind `team_invite`,
  `INVITE_KIND`) is in Settings, Automations with the twelve, its switch
  in `automations_off` like theirs: off, neither is sent and the owner is
  handed the link. It is not in `MESSAGE_KINDS` (the queue and the
  client's Activity deal only in guest messages): business.js lists
  `AUTOMATION_KINDS`. The email is logged in `message_sends` (kind
  `team_invite`, no appointment, no client) with the facts it was written
  from in `body`, **never the link**: Email History lists it and opens it
  rebuilt with the app's address on the button (`previewInvite`). The text
  is logged in `team_texts` (migration 046, also in ensure-schema; not
  `client_texts`, whose client is required) with the link replaced by
  "[setup link]", and the automation's Sent History merges both. A client
  who shares the address never sees it on their Activity (contacts.js and
  Karen's tools leave `team_invite` out). Karen meets them on the
  password page too (`#pwKaren`: her clip waving once, what to do, and
  how many characters are still needed), which now has the salon's logo
  (`#inviteMark` was an empty box). **Setup changes**: no title field (the
  server still takes one, nothing asks), no avatars (the photo window
  opens straight on the file chooser with `uploadOnly`; the face has a
  camera badge, and "Your photo" is ticked only for an uploaded one,
  `obHasPhoto`). About you also shows their **email** above the mobile
  number (2026-11-04), prefilled from the invitation and editable: it is
  their sign-in, so only a whole address that changed is saved
  (`OB_EMAIL`, `PATCH /profile {email}`, which refuses one another team
  member already uses). **Prices are per service**: each kind's services list has
  Price beside Minutes (`data-it="price"`), saved as
  `services.items[slug].price`, which `ownPrice` already read first; the
  kind row has no price box and saves `price: null` (a kind with no
  services on the menu keeps what it had, `data-price`). A kind's old
  price is shown in each of its services until they are given their own,
  so nothing priced before is lost. The same control is in Team, My
  Settings and onboarding; on a phone each service's name has its own line
  with price and minutes under it. **Lunch break** reads "Flexible" under
  its title. **Google Calendar** has its own logo (`GCAL_LOGO`; Google's G
  stays for signing in) on the tools card and the onboarding step; once
  connected the button is green with a tick and "Connected" (`.gcal-ok`),
  The onboarding step shows the logo once, centred on the card with
  "Google Calendar" and its status under it (no logo on the button, no
  explanatory lists: both taken off on request), one main Connect button,
  and Skip for now as the quiet way on (`.ob-skip`);
  the account in green under the name, and Disconnect a quiet link.
  `tests/team-invite.integration.test.js` drives the invite through the
  real handler with stand-ins for Resend and Twilio.
- **Resend Invitation follows where they are** (asked for 2026-11-04).
  It used to send the first welcome again word for word, and refused
  anybody who had chosen a password but not finished, who then had no way
  to be reminded. `reinvite` in team.js now reads their state: a link never
  used (or run out) gets Karen's reminder with a fresh link (`stage:
  'invite'`; minting it ends the old one); a password chosen with setup
  unfinished gets Karen's "you're almost there" reminder (`stage:
  'finish'`) with the app's address and the step they stopped at
  (`onboarding_step`, `SETUP_STEP_NAMES`), never a link that sets a
  password; finished is refused, nothing to resend. Both are
  `reminderContent` in email.js and `inviteText({stage})`, from the same
  sender as the welcome, logged as `team_invite_reminder` (Email History,
  and the Team Member Invitation automation's new Reminder Message step
  and its Sent History) under the same switch. The button shows for
  Invited and Setting up; the window says "Invitation resent to" or
  "Reminder sent to", Karen saying "I'll give them a friendly nudge!".
  The Team list reads **Invite expired** once an unused link runs out
  (`inviteExpired`), and Setting up says the step on hover. A dead link
  says it may have been replaced or already used, and offers Sign in
  (`INVITE_DEAD`). `tests/team-resend.integration.test.js`.
- **The invite link remembers their progress** (asked for 2026-11-04).
  Choosing the password used to spend the link, so clicking it again
  halfway through setup said it had expired. Now its hash moves to
  `staff_users.setup_hash` (migration 047, also in ensure-schema) and
  `GET /api/staff/invite?t=` answers `{resume: true, step}` for it until
  setup is finished (`onboarded_at`, which clears it). It grants nothing:
  POST refuses it (`INVITE_RESUME`) and it never makes a session, because
  the link sits in email and texts. The page (`showInvite`) then opens
  setup straight at the saved step when this device is still signed in as
  them, else the sign-in page with their email filled in and "Karen kept
  your place ... she'll take you back to <step>"; signing in lands there
  through `onboarding_step` as before. A link replaced by Resend is still
  dead. Covered in `tests/team-resend.integration.test.js`.
- **The round of 2026-11-04 afternoon** (asked for):
  - **Appt. Book shows only team members on the team with a calendar.**
    diary.js reads `shown` per visit (stylist not `removed_at`, linked to a
    login, `GOOGLE_CONNECTED_SQL` true) and returns only those, Day, Month
    and counts alike, after placing the flexible lunch from every booking.
    The rows are untouched: tickets stay on each client's profile. The
    console no longer makes "Not connected" or "Removed from team" columns;
    the remove window's "Remove anyway, keep their tickets" says so. This
    hides the stylists without a sign-in (Dina, Tami, Kim) from
    the book until they have a login with a calendar.
  - **Invited** is a yellow chip (`.chip.invited`), Setting up periwinkle.
  - **Karen in the team's emails smiles** (asked for 2026-11-04, later): the
    picture is the frame at 5.0s of `karen-wave.mp4` (smiling at the reader,
    hand open), cut to the same 192px circle and periwinkle ring, in place of
    the clip's first frame, whose mouth is flat. The line under the greeting
    reads "(813) 555-0199 · Synergy Salon's Assistant" (her name dropped on
    request: the greeting says it), the number from `tenants.karen_phone`
    (`shopFrom().karenPhone`, written as the salon writes numbers by
    `usPhoneText`, a `tel:` link); without a number it is "Synergy Salon's
    Assistant".
  - **Karen's hello after setup** (asked for 2026-11-04): once Karen has
    flown into her button at the end of onboarding, a bold bubble with a
    soft periwinkle glow is pinned to the Call Karen button (under it on a
    computer, above it on a phone, its tail pointing at her): "I'm right
    here if you need help! Just click my menu to chat with me."
    (`karenHelloBubble`, `.k-hello`; it replaced a toast at the foot of the
    page). Pressing it opens her chat; its cross, Escape or opening her any
    other way dismisses it. Shown once, with no animation for reduced motion.
  - **Karen's emails carry Karen and the wordmark**: `karenImages` in
    email.js, from the salon's own site (`/assets/karen/karen-email.png`, a
    192px PNG already cut to a circle with her ring, because Outlook ignores
    border-radius and not every client shows webp; and the console's
    wordmark `7c1e4b2a…png`), beside the greeting in a table. The team's
    emails use the wordmark rather than `tenants.logo`, whose live address
    drew a broken picture. Left out with no `https` site (tests).
  - **No length on a kind of service**: each service has its own minutes
    beside its price. A kind's old Duration is carried into each of its
    services with none (`mins`), the row keeps it in `data-dur`, and it is
    saved only for Color (the server reckons Color from its parts) or a kind
    with no services on the menu.
  - **Add client**: a duplicate is the same name (trimmed, any case) with the
    same email or phone; a different name sharing one is added. The old rule
    refused "Marian Test" for sharing Fulano Detal's email, and a stylist
    could not even see Fulano. Editing follows the same rule.
  - **Stylists in Settings** (anyone but `canManageTeam`): the tab bar shows
    My Settings, Team, Automations, Money and Karen AI; Salon is the owner's
    (`showSetting`, `go()`; calendars stay the owner's). **Team** is a
    roster (`GET /api/staff/team` answers `{roster: true}` with name, role
    and picture only; `renderRoster`, greyed, not clickable). **Automations**:
    each switch is their own, for their own clients (`staff_users.
    automations_off`, migration 048, also in ensure-schema; `PATCH
    /business {automation, on}` writes theirs; `sendMessage` skips a visit
    whose stylist turned it off, `stylistOptedOut`, so queued sends obey
    it); one the salon turned off reads "Off for the salon" and is
    disabled; the team's own invitation is not listed; Sent History and
    Email History are their own clients only (`mineSql`: a visit in their
    chair, or with no visit a client in their book). **Money**: My income,
    Finance scoped to their chair (`own: true`); **Cash out**: an amount and
    a note (`cashout_requests`, 048; `PATCH {cashout}`; the salon's inbox is
    emailed, `sendCashoutNotice`); the owner sees Cash-out requests in
    Money with Mark paid or Decline (`PATCH {cashoutId, status}`, owner
    only). The app moves no money. Subscription stays the owner's. **Karen
    AI**: read-only, her number, their own Chat History (`history=people`
    cut to themselves, another's refused) and their clients' calls
    (`karenCalls({chair, userId})`). `tests/stylist-settings.integration.test.js`.
  - **My services, pricing & hours** is folded each time My Settings opens
    (`setMyWorkOpen(false)`), opened from its header.
- **Dina's calendar, the tab title and phones** (asked for 2026-11-04).
  - **Why Dina's calendar failed**: her Owner login's Google account had
    never set up Google Calendar, so every read answered 403
    `notACalendarUser` ("The user must be signed up for Google Calendar"),
    seen in production logs on every load of Appt. Book, while the app
    showed her as Connected. Now: the OAuth callback checks a fresh token
    can read a calendar (`checkCalendarAccount`) and refuses one that
    cannot, saying to open calendar.google.com once with that account or
    connect the one they use; a read that fails that way is recorded in
    `staff_users.google_problem` (migration 049, also in ensure-schema;
    `noteProblem` in google.js, cleared by the next read that works, by
    reconnecting and by disconnecting), and `googleStatus` carries it as
    `problem`, so the tools card reads "Needs attention" with Reconnect and
    the Team list's Calendar box says the same. Her Appt. Book column says
    what is wrong instead of "Google did not answer". **Her existing
    connection heals by itself** once she opens calendar.google.com with
    that Google account; otherwise she reconnects with the right account.
  - **A login and its chair without a login** (`chairLoginSql`,
    `chairLoginJoin` in google-busy.js): a chair with no `staff_user_id`
    belongs to the active login with the same first name, when that login
    has no chair of its own and no other chair without a login shares the
    name. Dina again: Owner logins get no chair (her services would vanish),
    and her bookable chair is the separate "Dina Lara". Used by Appt. Book
    (her column's `stylistSlug`, so clicking it books with her chair, and
    `shown`, so that chair's visits are on the book), online availability's
    Google busy time (google-busy.js), the Google copies of bookings
    (google-mirror.js) and blocks. `tests/chair-login.integration.test.js`.
  - **The tab title is "Synergy Salon" on every page** (public pages, the
    bundles' templates as well as their static heads, join, shop and the
    manage page). The console's is **"Synergy App"** (asked for
    2026-11-23; `<title>` and `go()`, which no longer adds the page
    name). A new export brings the old titles back: re-apply.
  - Popups that cap their height with `100dvh` have a `100vh` line first,
    for older iPhone Safari, which drops the whole declaration otherwise.
    Every page and popup was checked at 360, 390 and 768px with nothing
    running off the screen.
- **A removed stylist's clients are handed on, never stranded** (asked
  for 2026-11-04, after a removed "Luis Lara" still held booked clients).
  Removing keeps the chair (switched off, `removed_at`), so appointments
  never lose their stylist; what was missing was a decision about the ones
  still to come. Now `delete` on `/api/staff/team` is refused with code
  `HAS_APPOINTMENTS` and the list (`guardUpcoming`) while the person has
  booked visits that have not started, until the owner gives `reassignTo`
  (a stylist's slug) or `keepAppointments: true`. `reassignChair` moves
  each visit to that stylist at its own time through `moveAppointment`,
  the desk's move (service offered, hours, the no-overlap constraint;
  `notify` as the move window's choice); one that cannot move stays put
  and comes back with why, and then nobody is removed
  (`REASSIGN_INCOMPLETE`). Past visits stay with whoever did them. The
  console asks in `#reasDlg` (`openReassign`), pre-choosing a stylist of
  the same name (the same person re-added). A chair already removed shows
  on Appt. Book as "Removed from team" (`stylistRemoved` from diary.js)
  with **Move appointments** for the owner (`action: 'reassign'`, and
  `'upcoming'` to list them). HttpError can carry `extra` into its reply,
  and the console's `api()` keeps `code` and `data` on the error.
  `tests/reassign.integration.test.js`.

- **The round of 2026-11-05** (asked for):
  - **Payroll payouts are switched off since 2026-11-13** (Luis: payouts,
    booth rent and commission are Synergy App 2.0). `STRIPE_SECRET_KEY` is
    now the app's own *platform* key (below), so payroll.js asks
    `payoutsOn()`, which also needs `STRIPE_PAYOUTS=on`; without that
    switch, setting the key would have paid stylists out of the platform's
    balance. Leave it unset until 2.0 is designed.
  - **Payroll is real, through Stripe Connect.** Money's "Cash out" card is
    now **Payroll** (`#cashCard`, `renderPayroll()`), and the separate
    "Payroll · Coming soon" card is gone. It shows the balance of earned
    income with a $ ("Earned Income" under it) and a **Cash Out** button:
    a window with **Cash Me Out** (the whole balance) and **Partial
    Cashout** (a second window, amount typed, slid or 25/50/75%/All, also
    Cash Me Out). `api/staff/_routes/payroll.js` (`/api/staff/payroll`,
    through the staff router, no new function) and `api/_lib/stripe.js`
    (plain REST, no SDK). The balance (`balanceOf`) was the booked value of
    the person's kept visits that have started, in their chair, less every
    cash out paid, processing or still a manual request (until 2026-12-07:
    see **What Cash Out may pay**, just below). A cash out locks
    the person's row, checks the balance and writes the row as
    `processing` before Stripe is called (two taps cannot spend it twice),
    sends a transfer to the account **stored on their login** (never one
    the browser names) with the row's id as the idempotency key and
    `transfer_group`, reads the transfer back and marks it `paid` only if
    amount, currency and destination match; a Stripe refusal is `failed`
    and the money returns to the balance; a lost answer stays `processing`
    and `settleStuck` looks it up by group (never re-sends) when Payroll
    next opens. The dollar confetti (`dollarBurst`, none for reduced
    motion) waits for that verified reply. Each stylist connects their own
    Stripe Express account from the window (`action: 'connect'`, Stripe's
    own onboarding; it returns to `/settings?tab=money&stripe=return`).
    Migration 050 (also in ensure-schema): `staff_users.stripe_account_id`,
    `cashout_requests.stripe_transfer_id` and `error`, and the states
    `processing` and `failed`. **Needs `STRIPE_SECRET_KEY` in Vercel and
    Connect switched on in the salon's Stripe account**; until then Payroll
    says payouts are not switched on and nothing can be cashed out. The
    salon's Stripe balance must hold the money or Stripe refuses
    (`balance_insufficient`, said plainly). The balance is 100% of the
    booked price: if the salon pays a commission, that rule belongs in
    `balanceOf`. Old manual requests still show, and the owner can still
    mark them paid. `tests/payroll.integration.test.js` runs every path
    against a stand-in Stripe, the race included.
  - **What Cash Out may pay** (Chief, 2026-12-07, before `STRIPE_PAYOUTS`
    goes on for anyone): only card tickets charged from go-live forward.
    Go-live is `PAYOUTS_FROM` in Vercel, a timestamp with its offset
    (`2026-12-10T00:00:00-05:00`); unset, or a bare date, and nothing is
    payable (fails closed at $0). `payableSql` in visit-money.js is the one
    rule, used by the balance (`balanceAt`, also the team-removal check),
    the Cash Out list (`balanceRows`) and the owner's Staff pay figures:
    a ticket's rows count when it was paid by card from go-live; a cash or
    outside-card ticket the salon kept never adds (that money never went
    through Stripe), and one the stylist kept still takes the salon's
    share off (Luis's rule); pay the owner adds counts from go-live, and
    its undo by the pay it undoes. Cash outs count against it only from
    go-live (`from_ledger`). Booked visits are never a balance, whichever
    way `TICKET_CHECKOUT` is set: Payroll always reads the ledger now, and
    the booked-value path (`EARNED_FROM`) is gone. **The first cash out is
    $1 at most** per person (`FIRST_CAP_CENTS`, `capCents` on the
    balance): Cash Me Out pays $1, a larger Partial Cashout is refused
    (`FIRST_CAP`), one still on its way holds the cap (`FIRST_PENDING`, so
    two presses cannot each send $1), and it lifts once a cash out since
    go-live is `paid`. `tests/payroll-payable.integration.test.js`.
  - **Payroll first on Money, Finance under it** (asked for 2026-12-10),
    then the Stripe card and the rest.
  - **Finance and Payroll come in** (asked for 2026-12-10): on Money each
    card rises in as it is scrolled to (`onSeen`, `moneyCardIn`), its tiles,
    rows and payouts follow one by one, the stylists' bars grow and the
    dollar figures count up (`countUpMoney`); Finance's body again on each
    period switch, Payroll only when the tab opens (`payrollIntro`), never
    after a Cash Out. Nothing moves for reduced motion. `onSeen` queues every wait on an element under one observer: when
    a second wait replaced the first, a card that opened below the screen
    stayed invisible (`mny-wait`) for good.
  - **Email History is on Karen AI** (`#mailCard` under Chat and Call
    History); `/marketing/history` opens it there. Automations is the list
    only.
  - **Need Help?** on a client's window (`#pxHelp`, Karen's picture) opens
    her chat already holding that client (`openKarenForClient`: the
    contact for a booking, and a first exchange naming them for her AI),
    with Book, next appointment and reminder chips.
  - **Appt. Book's bar**: Today, back, forward and a calendar button (the
    browser's date picker, `#pickDay` over a hidden `#dayPicker`) on the
    left, the date written out ("Thursday, 5 November 2026", `longDate`)
    and the count under them (`paintWhen`); **Day, Week, Month** on the
    right. **Week** is new (`loadWeek`, `renderWeek`): Sunday to Saturday
    from the month's own data (two months when it crosses), the month's
    cells and chips, so open, add and drag to another day work as there;
    one row per day on a phone.
  - **Later on 2026-11-05**: the calendar button opens the console's own
    picker (`#dpPop`, `openDayPop`/`paintDayPop`, laid out as the salon's
    Google Flights reference: the chosen date in a field on top with Today,
    this month and the next side by side, Sunday first, arrows at the
    sides, Done at the foot; one month under 640px; arrow keys, Enter,
    Escape, double click). `#dayPicker` is now a hidden input that only
    holds the day. Day/Week/Month is a dropdown (`#viewSel`), no longer
    three buttons. **Karen wears a black coat and a purple shirt**: only
    the clothes were recoloured, frame by frame, in the still, the waving
    clip and the email picture (shading kept, face, hair, hand and the
    276-frame loop untouched). They are new files, `karen-still-v2.webp`,
    `karen-wave-v2.mp4`, `karen-email-v2.png`, because `/assets/` is cached
    as immutable for a year and the old names would have kept the orange
    coat in browsers; `karen-email.png` stays for emails already sent.
  - **No "Haircut"**: the generic service is switched off (migration 051,
    also in ensure-schema), so Cuts is Women's, Men's, Teen, Kids' and the
    Bang Trim, as the website survey already had it; the pages' service
    lists and JSON-LD dropped it too. The integration tests book Women's
    Cut where they booked Haircut.
  - **Later the same day** (asked for):
    - (Appt. Book's Day/Week/Month dropdown was asked for in the same
      round; it is `#viewSel` from #110, above, not a second one.)
    - **Email History is laid out as Chat and Call History**: `#mailCard`
      is a third `.kx` box inside `#kaHistory` on the Karen AI card (it was
      a card of its own under it), with the envelope mark, the same header,
      and one row a send in Call History's `kc-row` (name, kind and address,
      time on the right, Failed when refused). Search and the kind filter
      are kept.
    - **No hover on a team member**: the Team list's rows no longer lift,
      shade or show the pencil under the pointer; a click still opens them.
    - **The Cash Out window says what the balance is made of** (now the
      ledger's list, `ledgerSummary`; the booked-value list below went on
      2026-12-07): earned from
      N completed services, less already paid out and on its way, equals
      ready to cash out; then every service behind it, newest first, with
      its date, what it was (each line of a visit of several services),
      the client and what it earned ("No price" for an unpriced one, which
      adds nothing and is said under the list). `earningsOf` in
      `payroll.js` (on `GET /api/staff/payroll` as `earnings`) and
      `balanceOf` share one clause (`EARNED_FROM`), so the list cannot add
      up to anything but the balance; the newest 1,000 are listed and the
      totals count all. The payroll test checks the two agree.
    - **The client window's status chip has no arrow**: it sat outside the
      native list, so pressing it did nothing. The chip still opens the list.

- **The service menu, 2026-11-05 (evening)** (asked for). Migration 052
  (also in ensure-schema): **Cuts** lose Teen Cut; **Treatments** gain
  Condition Treatment and Mask Treatment, and Bond Repair is one service,
  "Bond Repair: Olaplex & K18" (the survey's separate Olaplex and K18
  choices are one now); **Color** loses Highlights & Foils and Color & Cut
  and gains **Partial Highlights** and **Full Highlights**, keeping
  Balayage, Single Process Color, Biolage Highlights, Gloss or Toner and
  Corrective Color; **Styling**: Bridal Styling is off and Special Event &
  Updo is renamed **Updos** (slug `special-event` kept), Extensions is
  renamed **Consultation** (slug `extensions` kept). Switched off, never
  deleted. New services were linked once to everyone who offers their kind
  (guarded so a stylist's untick is not undone on the next cold start).
  **Color's three fields** above its services: Color, Partial Highlights,
  Full Highlights, each Start, Break, Finish and its total under one header
  (`timeRow`, `.tr-h`). Full Highlights is the set that was "Highlights"
  (still `color.highlights`); Partial is new (`color.partial`,
  `servicesFrom`). Partial and Full are services too, so their tick and
  price sit on their row (`FIELD_SVCS`, read as `.svc-it`) and they are
  not repeated in the list. timing.js: `timingKey` gives `partial` for a
  partial highlight (its figures, else the Full ones), `highlights` for
  every other highlight, balayage or foil. The rows lay out by the card's
  own width (`container-type`), stacking under 620px, because the Team
  window is narrower than My Settings. **Available Hours totals**
  (`paintHoursTotals`, `dayMinutes`): each day shows its bookable time
  under its name ("7h 30m available": the slots, less the flexible 30 min
  lunch when at least 30 minutes of the day fall between 11 and 1), and
  the week's total is beside the heading (`#whTotal`) and on My Settings'
  Available hours tab (`#mwHrsTot`). **The website survey matches** in all
  nine pages (Color: Single Process, Partial Highlights, Full Highlights,
  Balayage, Other; Cuts without Teen or Color & Cut; Treatments with Bond
  Repair as one, Condition and Mask; Styling: Blowout, Updos,
  Consultation), and so do `SERVICE_SLUG` there and `SERVICE_BY_LABEL` in
  enquiry.js (old labels still map where a service exists, for cached
  pages), and the pages' service lists and JSON-LD. A new export brings the
  old lists back: re-apply with this list.

- **The agency's login is backend-only** (asked for 2026-11-06: "we want
  to work on the backend, we don't want to be on the team"). A login whose
  email is in `TEAM_ADMIN_EMAILS` (`isAgency` in `auth.js`, today
  support@unclelouieproductions.com) keeps every admin right
  (`canManageTeam`), but `notAgencySql` leaves it out of the Team list and
  roster (it still sees itself), the Clients stylist filters (`/me`'s
  team), Appt. Book's columns and Karen's team roster; it never sees the
  setup screens; `syncStylist` never gives it a bookable chair, whatever is
  switched on; and its My Settings has no services, prices or hours card
  (`me.user.agency`, `body.agency`). Give it the Admin role.
  `tests/agency-login.integration.test.js` drives it, and refuses to run
  where that login already exists.

- **Later still on 2026-11-05**: Available Hours' week total is its own
  row under Lunch break (`.wh-sum`, `#whTotal`, `#whDays`), no longer by
  the heading or on My Settings' tab. The Color row has a **Price**
  (`data-kp="color"`, saved as `color.price`): every Color service without
  its own price shows it as its hint (`data-inherit`, updated as it is
  typed) and is booked at it (`ownPrice`: Partial and Full Highlights fall
  back to it too); the onboarding check counts such a hinted price as a
  price. Service names in the lists wrap rather than being cut, and My
  Settings puts two services to a row only from 440px each, so nothing is
  truncated at 1024px. Checked at 1440, 1024, 768, 390 and 360px in My
  Settings and the Team window for clipped text, overlaps and anything
  outside the card.

- **Shampoo Blowout** (asked for 2026-11-06): a Styling service, between
  Blowout & Styling and Updos (migration 053, also in ensure-schema; 45
  minutes, an estimate like the rest; linked once to whoever offers
  Styling). The website survey's Styling choices, both label maps and the
  pages' service lists and JSON-LD have it too.

- **Perm** (asked for 2026-11-09): a Treatments service after Mask
  Treatment (migration 058, also in ensure-schema; 120 minutes, an estimate
  like the rest; linked once to whoever offers Treatments). The website
  survey's Treatments choices ("Lasting curl, wave and body"), its subtitle,
  `SERVICE_SLUG` in all nine pages, `SERVICE_BY_LABEL` in enquiry.js, the
  pages' service lists and JSON-LD, Karen's guide and the SynergyApp
  documentation have it. A new export brings the old list back: re-apply.

- **The round of 2026-11-09** (asked for):
  - **A client's Created line**: Contact details reads "Created" with the
    date and the exact time ("Nov 9, 2026 · 10:32 AM", salon clock), where
    it was "Added" with the date only. Leads are the same window.
  - **Karen's message box grows** as it is typed in: a textarea
    (`#karenText`, `kFit`) from one line up to about six, then scrolling
    inside; text wraps rather than running off the right edge, which is what
    the one-line input did. Enter sends, Shift+Enter is a new line, 1,000
    characters (what karen.js reads). The summary card's values can shrink
    and wrap too (`.kd-card dl` was `auto 1fr`).
  - **Clients: Import, Select, Export, Delete.** Import and Select are pills
    at the right of the Filters row. Select shows a checkbox in each row's
    picture place and a bar with Select all (indeterminate when some) and the
    count; Export and Delete appear once anyone is ticked; Select reads
    Cancel while on, and Escape or leaving the page ends it. A ticked row is
    picked by a click, not opened. **Export** is written in the browser from
    the loaded rows (`downloadCsv`, BOM for Excel, a cell starting = + - @ is
    quoted against formulas unless it is a phone): Name, Email, Phone,
    Status, Source, Tags, Notes (the columns Import reads), then Visits,
    Next visit, Last visit, Stylist, Created; the list now carries `tags`.
    **Delete** (`#clDelDlg`, the automation turn-off window's style) needs
    DELETE typed exactly, and `DELETE /api/staff/contacts {ids, confirm:
    'DELETE'}` (`removeMany`) refuses without the word; up to 300, owner,
    admin or manager (`CAN_DELETE`, the button hidden for anyone else), each
    one in the person's own book, all in one transaction through
    `removeContact`. **Import** (`#clImpDlg`) reads a CSV in the browser
    (`parseCsv`: quotes, comma, semicolon or tab), finds columns by their
    usual names (`IMP_COLS`: First and Last Name too), previews six rows,
    and `POST {op: 'import', rows}` (`importContacts`, 2,000 a request, the
    console sending larger files in parts) adds each row the Add client
    rule allows (same name with the same email or phone is "Already a
    client", and twice in one file once), status from the row (Lead, Client
    and the app's own words) or the window's "Rows with no Status import as",
    source "Import" unless given, tags, notes, `created_by` the importer (so
    a stylist sees what they imported). Skipped rows come back with their
    line and reason. `tests/clients-bulk.integration.test.js`.

- **Later on 2026-11-09** (asked for):
  - **Clients is more compact**: the count ("8 Clients") sits on the right
    of the Choose your stylist row (`.cl-meta`, alone on the right for
    anyone who has no stylist row), not on a line of its own under it; the
    Filters, sort, Import and Select pills are 34px (were 40) with smaller
    type, and the sort list is as wide as its words.
  - **Select and Delete in Karen AI's histories**: Chat, Call and Email
    History each have a compact bar at the top (`hxBarHtml`, `.hx-bar`):
    Select (Cancel while on), then Select all, the count and Delete. While
    on, each row's picture gives its place to a checkbox (`HX_BOX`) and a
    click picks the row (a capture listener on the card, so nothing opens).
    Delete asks in `#hxDelDlg` (Cancel or Delete, no typing), then `DELETE
    /api/staff/karen {kind: 'chat'|'calls'|'emails', ids, confirm: true}`
    (`deleteHistory`, `requireTeamAdmin`: Owner and Admin roles and the
    agency login; the bar is shown only to them). Chat deletes a person's
    whole conversation (`karen_messages` by `user_id`, or 'removed' for a
    login that is gone), Calls rows of `karen_calls`, Emails rows of
    `message_sends`, which also leave the client's Activity and Sent
    History. One kind is never deleted: `hold_released` (card on file) is
    the claim that the "your held time was released" notice went, read
    before sending it (unique per visit), so deleting it could send it
    again; every other kind is only a record and nothing is sent again.
    Up to 500 at a time, this salon's rows only.
    `tests/karen-history-delete.integration.test.js`.

- **Open time and both halves of a color on Appt. Book** (asked for
  2026-11-09, with screenshots of the Week list beside Envision's day).
  `visitParts` (console) splits a visit with breaks into start, proc and
  finish; the **Week list** (phone) is now a timeline per day of those
  parts, each processing as a dashed "Processing · <times>" row, and the
  open time between, sorted by time, so a client booked into a processing
  sits between its Start and Finish as in Envision; the **Week grid**
  lays out the parts on their own (no false overlap lane), draws the
  processing as a dashed band, and the **Day** Finish card is now a full
  card (times, service · Finish, name, phone; it was one short line), the
  Start's service reading "· Start". Only the Start drags. **Open time**
  (`openGaps`, `dayGaps`): a stylist's hours less their visits (whole,
  processing included: it is shown as its own row), blocks (theirs and the
  salon's) and, on the Day view, Google busy time and the flexible lunch,
  from now on, 15 minutes or more; green dashed (`--ok`), with its times
  and length. Week rows and bands are buttons (`data-gap-*`) that open New
  appointment on that date with that stylist; Day bands let the click
  through to the column, which books that time. diary.js now sends a
  month's `blocks` too and `weekHours` (`{slug: {name, days: [7 x
  [[from, to]]]}}`, the stylists the book shows, within the viewer's
  chair); `loadWeek` merges both months' blocks. With several stylists
  working one day the Week grid merges their open time into one band with
  no stylist preset; the Week list names each slot's stylist.

- **K18/Olaplex Treatment** (asked for 2026-11-06) is Bond Repair's name
  now (migration 054; slug `bond-repair` kept, so bookings, prices and
  stylists stay). ensure-schema's 052 line, which renamed it on every cold
  start, carries the new name. The survey, both label maps, the pages'
  menus, the Treatments page's heading and the service lists say it too.

- **Step 1 leftovers and bounces** (2026-11-12, from Luis's Oct 21
  recordings and QC 90140280925611):
  - **Special Instructions for Karen** (Rec 2e): a box on Settings, Karen
    AI under her number, `tenants.karen_instructions` (059, also in
    ensure-schema), 2,000 characters, `GET`/`PATCH /api/staff/karen
    {instructions}` (the owner and admins write, everyone reads greyed).
    `karen-instructions.js` puts it into every Karen's prompt after her
    own rules (by text and email through `facts` in karen-sms.js, in the
    app in karen-desk.js), framed as notes that cannot change them: she
    still only proposes, times come from the diary, no prices.
    `tests/karen-instructions.integration.test.js`.
  - **No "Change picture" link** under the name in the team and profile
    window (Rec 1b): the picture with its camera badge opens the same
    window.
  - **Karen's window opens slowly** (Rec 3e): `kd-open`, 0.8s (plain ease)
    rising from a little lower and smaller, the veil 0.7s; every other window still
    0.22s, closing still quick, none for reduced motion.
  - **A bounce turns an email Failed.** `send` in email.js keeps Resend's
    id on the logged row (`message_sends.provider_id`, 060, also in
    ensure-schema) and `/api/staff/karen-mail` also takes `email.bounced`
    (`email-bounce.js`): it asks Resend for that email and marks the row
    Failed, with the bounce reason, only if Resend says bounced, failed or
    suppressed, so a forged call cannot fail a delivered email. Needs
    email.bounced ticked on the Resend webhook. Emails sent before this
    have no id and stay as they were.
    `tests/email-bounce.integration.test.js`.

- **Starting prices for clients** (Luis, 2026-11-19, 20 and 12-01, ClickUp
  1k58pwrdan3: "every service offered, with the lowest available price and
  'starting at...' wording"). `/api/services` gives each service
  `startingAt` (dollars or null) and `priceUnit` (`visit` or `hour`):
  the lowest price among the stylists a client can book online, by the rule
  a booking is priced by (`ownPrice`, then the menu's;
  `api/_lib/starting-price.js`). Nothing is stored or typed in a page, an
  unpriced service shows none, and a 0 counts as none. Off per salon until
  the owner turns on **Show starting prices to clients** in Settings, Salon,
  Prices clients see (`tenants.show_prices`, migration 070, also in
  ensure-schema); while off the prices are not in the answer at all.
  **The Prices clients see card is gone** (asked for 2026-12-10): prices
  are set only in each person's Services & pricing, and the switch stays
  as stored (on for Synergy; `PATCH /business {showPrices}` and
  `?prices=1` still answer). A stylist's own added service shows on
  /pricing under its kind once it is on and priced, its name and
  description given a capital first there (`tidy` in pricing.html). The same
  card lists every service with the price clients see and Per visit / Per
  hour (`services.price_unit`, Corrective Color at Synergy set to hour once,
  with the column). A per-hour service is booked at its rate as one price, as
  before: the ticket says "Priced per hour" and to type the final amount with
  the pencil. Emails and the manage page stay price-free (`CLIENT_PRICES`).
  On the nine pages: `<script id="ss-prices">` in the static head fills every
  `[data-ss-price="slug slug"]` (the lower of two), the survey's details step
  reads `window.__ssPriceOf(__ssServiceSlug(label))`, and the note under it
  says the price can change with add-ons and hair length. **/pricing**
  (`pricing.html`, a standalone page like the Privacy Policy) lists what can
  be booked online now, all from the feed; it is in the menu, the phone menu
  and the footer of the nine pages. The survey gained what it was missing:
  Gloss or Toner, Corrective Color and the Skin kind (Eyebrow Wax, Lip Wax).
  The hosted booking page (`shop/`) shows the same prices. **A new design
  export drops the menu links, the cards' price lines, the survey's prices
  and its new services**: `tests/starting-price-ui.test.js` lists each one
  and fails until they are back.
- **Updos is out of online booking until a stylist offers it** (Luis,
  2026-12-03, same card): nobody who can be booked online does it, so a
  client who picked it found no open times. On the nine pages `ss-prices`
  has `WHEN_OFFERED` (only `special-event`) and `window.__ssHidden(slug)`,
  and the survey draws its options without those (`bkHid`); it is hidden
  when the app does not answer too, and returns by itself once a bookable
  stylist has it switched on. The hosted booking page (`shop/`) leaves out
  any service nobody can be booked for, for every salon, unless that is all
  of them (`bookable`). The Styling card says "Blowouts and consultations".
  The service pages still describe event styling: they say what the salon
  does, not what is bookable. A new design export drops this; the same test
  file fails until it is back.
- **The survey offers only who does what was picked** (asked for
  2026-12-10, from a screenshot: Sydaria, who does cuts only, offered for
  Color). Step 2 lists only stylists with a service of every kind picked
  in step 1 (`bkDoesCat`), step 4 only the chosen stylist's services
  (`bkMine`, never an empty list); a kind they do not offer clears the
  stylist, and a new stylist drops services they do not offer. Who offers
  what is `/api/services`' own answer, read by `window.__ssDoes` in
  `ss-prices` (all nine pages): yes before the app answers and for "Other",
  no for a service it does not list. A new design export drops it:
  `tests/survey-who-does-what.test.js` fails until it is back.

- **Settings as Luis laid it out** (his final review, recording of
  2026-12-10). **Salon Settings** is the first tab (key still `me`; it was
  My Settings, and the Salon tab is folded into it, old links land there):
  Salon Profile, then the salon's Stripe and
  Subscription side by side (`.set-duo`, `#salonDuo`), then **Pay rules**
  (`#payCard`: who pays a dispute fee, rent carry-forward; owner and
  admins), Appearance, Sign out. **Team** opens with My profile (your
  picture, Edit my profile, My services, pricing & hours) above Team
  Members, which no longer lists you; each person has a **⋯ menu**
  (`memberMenu`): Send password reset (`/api/staff/reset {action:
  'request'}`, the sign-in page's own link) and Remove from team
  (`removeMember`; it left the window). In somebody's window the owner
  changes **email and role** only (name, phone and picture are view only),
  the calendar card only says whether it is connected (only the person
  connects their own), **Stylist pay** is that person's row
  (`paintMemberPay`, `memberPayRow`, `savePayRow`, by the server's
  `canEdit`), and Services & pricing and Available Hours open folded
  (`setWorkFolds`). After the five kinds, **Other** (`otherGroup`, not a
  `.svc`, so `readServices` never reads it as a kind) holds their own
  services and the No-show & late-cancel fee box, moved home before each
  redraw. **Money** is Payroll and Fees to review side by side
  (`#moneyDuo`), Finance under them.
  `tests/settings-layout-ui.test.js`. Still waiting on Luis: whether the
  fee is required, and what stylists see in Salon Settings.

- **With the policy off, the website still offers the card form**
  (2026-12-17, RJ: "if dina have turn off or even other stylist its been
  asked but its optional"). The visit is booked outright first; then
  `/api/enquiry`'s final reply carries `cardOfferUrl` (its own name, so a
  cached older page never follows it as a needed `cardUrl`), and the same
  layer opens as "Save a card for your visit (optional)" with Skip for now
  (Escape too). Whatever happens the popup answers "You're booked!": the
  form not there within 9 seconds, Stripe down, skipped. `card-offer.js`,
  `POST /api/appointment {action: 'card-offer'}`; `confirmCard` puts the
  card on the visit, and on the client when the booking owns them
  (`metadata.optional`). No policy is stored, so no fee can ever ride on
  it; its words are Save a card's (`cardKeptText`). Offered only while a
  saved card can pay (`SAVED_CARD_CHECKOUT`, `publishableKey()`). The
  pages' block is written by `scripts/card-step-adapter.mjs`: change it
  there and run it, never in a page. `tests/card-offer.integration.test.js`.
- **Checkout on any day** (2026-12-17, RJ, from a Jan 1 ticket that said
  "Payment can be taken from the day of the visit."). That rule is gone:
  a visit can be paid for before its day, and Checkout is on the ticket
  before check-in too (the main button once checked in). The stylist's
  part of a visit paid ahead joins their balance on the day of the visit,
  salon clock (`payableSql`); until then it is `aheadCents`, said on
  Payroll as paid ahead, and counted when somebody is being removed. A paid
  visit is still held as paid for (no cancel, No Show, price or stylist
  change until refunded), but Move Appt. now shows on it, since the same
  stylist's day and time may change.
  `tests/payroll-payable.integration.test.js`, `tests/ticket-pay-ui.test.js`.
- **The price is typed in Checkout itself** (2026-12-17, RJ, from a visit
  with no price on Dina's first morning). Checkout used to send the desk back
  to the ticket ("Add the prices"). Now an unpriced visit opens with a box
  for each service (one total for a visit booked before itemizing), and Save
  and continue saves them through the ticket's own `setVisitPrice`, reads
  Checkout again, and goes on to how the client pays (`payPricing`,
  `payPriceHtml`, `pricesFrom`, `savePayPrice`). The pencil by Checkout's
  Total opens the same boxes for a price typed wrong. Who may change a price
  is unchanged (`canPrice`). `tests/ticket-pay-ui.test.js`.
- **The card form is inside the booking popup** (asked for 2026-12-11,
  RJ: "I don't want this on the next page"). Book Me Now! with a covered
  stylist no longer sends the guest to the manage page: the adapter's
  `cardInline` (ss-card-step, all nine pages) asks `POST /api/appointment
  {action: 'card-inline'}` for an **embedded** Checkout (`startCardCheckout`
  with `embedded`, `ui_mode: 'embedded'`, `redirect_on_completion:
  'never'`, setup mode, the same consent text, metadata, hold and
  `extendHoldOnce`), loads Stripe.js from js.stripe.com and mounts it in a
  layer over the popup (`#ss-card-layer`; the template drops anything put
  inside the popup). Saved, it asks the manage API's own return
  (`&card=saved&cs=`) until `cardSaved`, then answers the popup, so
  "You're booked!" and the confetti come only with a saved card. The cross
  or Escape closes it and the popup says the time is held (its own 20 s
  "couldn't reach the salon" is replaced); Book Me Now! opens it again.
  It needs **`STRIPE_PUBLISHABLE_KEY`** in Vercel, of the same mode as the
  secret key (`publishableKey()` in stripe.js); without it `card-inline` is
  409 `INLINE_OFF` and the guest goes to the manage page as before, which
  also stays the fallback for anything else going wrong.
  `tests/appointment-card.integration.test.js`, `tests/site-card-step.test.js`.
- **Each stylist's own no-show policy** (Luis via Chief, 2026-12-11:
  "each stylist should get their own no-show on/off and fee, AND the
  cancel window and grace period"). `stylists.noshow` (migration 074, also
  in ensure-schema, `stylist-noshow-schema.js`; 073 is the unmerged
  owner-stylist-view branch's) holds `{on, windowHours, graceMin,
  version}`. When the column first appears each active chair is given the
  salon policy as it stood for it (on only if the salon's was on and
  covered it), and the salon policy is switched off, so a chair added
  later starts Off; it runs once, by the column's absence. `policyFor`
  reads the chair's own first (`chair.own`, from `NOSHOW_CHAIRS_SQL`) and
  the salon's only for a chair with none (test databases); the login and
  fee rules are unchanged, and a booking still keeps the policy it agreed
  to (`agreedFrom`). In the console it is in the person's window, Other,
  under their fee (`#memberNs`, `setMemberNs`, `paintMemberNs`), saved by
  `PATCH /api/staff/money {noShow: {stylist, on, windowHours, graceMin}}`
  (`saveStylistNoShow`, `stylistPolicyPatch`): the owner and admins only;
  a stylist reads their own (GET's `chairs` is cut to their own chair)
  until `STYLISTS_SET_OWN_NOSHOW` in config.js is switched on (Chief: build
  it so self-edit can be turned on later). Switching on needs a login
  (`NO_LOGIN`) and card charges (`CHARGES_OFF`). The desk's consent line
  and `policyVersion` (`cofPolicyOf(slug)`), the website's card step and
  first-available wording (`cardPolicyOf` in services.js: a window only if
  every covered stylist shares one), the "No-show?" mark (diary.js
  `noShowAfterBy`) and Home's no-show list (home.js) all read the
  stylist's own grace and window.
- **Also works as a stylist** (Chief, 2026-12-11: an option for an Admin,
  off by default). `staff_users.also_stylist` (074, `NOT NULL DEFAULT
  false`; backfilled on for an owner or admin who had an active chair, so
  Dina stays bookable). `syncStylist` (roster.js) gives an Owner or Admin a
  chair only with it on; switching it off with visits still to come is
  refused (409 `HAS_APPOINTMENTS`) and saves nothing, so move them first.
  The switch is at the top of the person's services (`#memberAlsoWrap`,
  `paintAlsoStylist`), shown for owners and admins (never the agency's
  own), saved at once through `/api/staff/team` `{action: 'update',
  alsoStylist}` or `/api/staff/profile {alsoStylist}`, owner and admins
  only; off hides their services and hours (`#memberWork.not-sty`). A role
  change and the chair it implies now save in one transaction.
  Promoting somebody to Owner or Admin without saying anything about the
  switch (the window's Save sends the role alone, and the switch only shows
  once they are an owner or admin) turns it on if they have an active chair
  (2026-12-15: making Sydaria Admin was refused, `HAS_APPOINTMENTS`, because
  her one booked visit would have lost its chair). Somebody with no chair
  stays off; `alsoStylist` sent with the role still wins. The separate
  `action: 'role'` follows the same rule (`hasOpenChair`).
  `tests/stylist-noshow.integration.test.js`,
  `tests/noshow-fee-policy-ui.test.js`.
- **Sydaria's quick fixes** (her notes from Dina's training call,
  2026-12-15). The Activity title and filters stay at the top as it scrolls
  (`.tl-head`, sticky; `top: -22px` because a sticky part stops at its
  scroller's padding; on a phone the whole window scrolls, so `.px-right`
  is `min-height: auto` there or it lets go a screen down). **Scrolling
  never changes a number**: one capture `wheel` listener takes the cursor
  out of a number box (Dina's $63.00 read $62.78; nothing was saved), and
  prices have no little arrows. **Book Appointment's Service box is typed
  in** (`#bookSvcFind`, `#bookSvcList`, `findServices`: "cuts" lists every
  cut; a click lists everything; `#bookSvcSel` is gone). **Karen offers
  only the add-ons there is time for** once a day is known (`kFitting`):
  `GET /api/staff/availability?...&fits=a,b&at=675` answers `fits`, worked
  out by `availableSlots` itself (`tryExtras`, `tryAt`) from the one diary
  it has read; with none she says so and goes on, and one asked for by name
  that does not fit gets "Find a time for both".
  `tests/addons-that-fit.integration.test.js`,
  `tests/sydaria-quick-fixes-ui.test.js`. Still waiting on Luis: who pays
  a dispute fee, and who may see every book.
- **Notes are edited where they are shown, and a client has a Formula**
  (Sydaria, 2026-12-15). One window, `#memoDlg` (`openMemo`, `saveMemo`,
  any `[data-memo]` button), edits three texts whole: the visit's note from
  the pencil beside Notes on the ticket (`POST /api/staff/appointment
  {action: 'note', note, was}`, `setVisitNote`, 2,000 characters), and the
  client's notes and color formula from the profile and Book Appointment's
  Notes tab, the formula from the ticket's Formula button too (`PATCH
  /api/staff/contacts {op: 'notes'|'formula', text, was}`, `setClientText`;
  `contacts.formula`, migration 078, also in ensure-schema). `was` is the
  text the window opened with: if somebody saved since, 409 `TEXT_CHANGED`
  with theirs as `now` (`shared-text.js`). Each change is on the client's
  Admin activity without its words; `contact_changes` keeps old and new. A
  visit's "Services:" and "Released:" lines are the app's: they are not in
  the box (`noteText`), stay whatever is typed, and a typed line may not
  start like one, because "Services:" names older visits (visit.js). The
  team's only: the guest's page API no longer returns `notes` (nothing
  showed it), and Karen's tools are not given the formula. The visit's note
  is still in the stylist's own Google copy. A done visit or a No Show keeps
  its `updated_at` when its note is edited (the Activity dates both by it),
  so an edit after that does not reach the Google copy. A click outside or Esc keeps
  the window open while something typed is unsaved.
  `tests/notes-and-formula.integration.test.js`,
  `tests/notes-and-formula-ui.test.js`.
- **The time clock** (asked for 2026-12-11, RJ: "a timer like ClickUp, for
  each user", to pay someone by the hour; then "we need just to record").
  The app records clock-ins and clock-outs and works out no pay: no rates,
  no shift limits, no automatic close, no pay week, nothing in Payroll or
  Stripe. Only a login marked **Uses the time clock** (the person's window,
  under Role, owner and admins, `/api/staff/team {action: 'update',
  timeClock}`; never the agency's login) sees the clock in the top bar
  (`#clockBtn`, bottom-left on a phone). It is **Start, Pause and Stop**
  like ClickUp's timer (asked for the same day, "play pause stop like
  ClickUp instead of manual time in time out"): a green Start, then green
  with the day's running total (H:MM:SS, `today.workedSec` plus the open
  stretch) and Pause and Stop; Pause closes the entry as a break
  (`time_entries.ended_by = 'pause'`, migration 076) and the pill turns
  periwinkle, "Paused · 2:14:05", with play to carry on (a new entry) and
  Stop; Stop is confirmed ("Stop for the day", `#clockDlg`) and ends the day
  from running or paused (`ended_by = 'stop'`, adding no time when
  paused). Paused is judged by the latest entry having ended today by
  Pause, so yesterday's pause never carries over. A clock-in left open from
  an earlier day is amber, "On the clock since Tue 9:02 AM", with Stop only.
  The API's `out` still means Stop, for tabs opened before. The owner's
  Fix and Add missed entry stay, for corrections only. The time is
  always the server's `now()`; the request names none. `time_entries`
  (migration 075, also in ensure-schema, `time-clock-schema.js`) has no
  foreign key to the login, so a removed person's hours stay under the name
  kept at clock-in, and a partial unique index allows one open entry per
  person (two devices or a double tap get 409 `ALREADY_IN`). Team shows
  **My hours** (yours, read-only) and, for the owner and admins, the **Time
  clock** card (`#tcCard`): a Monday-to-Sunday week for reading, each
  person's entries and total (closed entries only, whole minutes), **Fix**
  and **Add missed entry** (`#tcFixDlg`: a reason always, no future times,
  no overlap, `OVERLAP`; an Out earlier than In is the next day), each
  change kept in `time_entry_changes` with who, when, before and after, and
  **Download week (CSV)** (every entry with its date, open ones as OPEN, a
  total per person; cells that start like a formula are quoted). No delete.
  `/api/staff/clock` (`_routes/clock.js`), rules in `time-clock.js`.
  `tests/time-clock.test.js`, `tests/time-clock.integration.test.js`,
  `tests/time-clock-pause.integration.test.js`, `tests/time-clock-ui.test.js`.

## Small screens

Checked on 2026-10-22 at 375, 390, 768 and 1440px against the real console
and API running locally on a test database (every page, New appointment,
the client profile, the automation, message and turn-off windows, Karen):
nothing pushes the page sideways. What was fixed then: under 390px the
profile chip in the nav is its picture alone (a later `.grn-me` rule had
been overriding the 420px padding, so it ran off the edge); under 600px the
month grid has no "+" buttons, since the whole cell already adds and they
squeezed the dates; Home's chart labels thin by the chart's own width
(container query on `.hm-x`). The Appt. Book day grid is wider than a phone
on purpose -- one column per stylist -- and scrolls sideways inside its card
(`#dgWrap`, `overflow-x: auto`).

## Gotchas worth knowing before you hit them

**Untyped query parameters.** `tstzrange($1, $1 + make_interval(mins => $2))`
fails with `42P08` or `42883`: Postgres cannot deduce the type. Cast every
parameter inside a function call: `$1::timestamptz`, `$2::int`. This has bitten
in four places and each time the failure was silent until that path ran.

**Vercel Hobby allows 12 serverless functions.** One file under `api/` is one
function. The staff endpoints live under `api/staff/_routes/` behind
`api/staff/[action].js` for this reason; `_`-prefixed paths are not functions.
The build succeeds and the *deploy* is refused, so watch for a READY build that
never goes live.

**Hobby crons run once a day.** Anything needing to be prompt does the work
inline and leaves the cron as a safety net.

**Supabase keeps extensions in an `extensions` schema.** `schema.sql` sets
`search_path` so the gist operator class is found; without it the exclusion
constraint silently fails to create and there is no double-booking protection
at all.

**Use the transaction pooler** (port 6543). Supabase's direct connection is
IPv6 only and Vercel cannot reach it: works from a laptop, fails in production.

**`\u002F` inside a RegExp literal is a `/`.** The design exports escape
every `</` as `<\u002F` so the outer script cannot close early, but
`new RegExp('<\\u002Fspan>')` matches a literal `</span>` and therefore
never matches the escaped text in the file. This cost an afternoon twice.
Use plain string operations -- `indexOf`, `endsWith`, `slice` -- on the
template, never a regex.

**`[hidden]` loses to any author rule that sets `display`.** The browser's
own `[hidden] { display: none }` is beaten by `label { display: block }` and
`.btn { display: inline-flex }` in the console's stylesheet, so setting
`el.hidden = true` on either did nothing at all and the change looked like
it had not deployed. `staff/index.html` now carries
`[hidden] { display: none !important; }`. Check anything that was relying on
the attribute quietly failing -- the `.gday` rows in Appt. Book will now
actually hide.

**Gmail throws away most of an email.** It strips `<style>` from the head,
so every rule has to be an inline `style` attribute, and it drops `<img>`
whose `src` is a `data:` URI, which is why `shopFrom()` only passes a logo
through when it is `http(s)`. Declare the charset in the document itself
and not only in the MIME headers, or apostrophes arrive as `â€™`.

**Never trust a locale to write YYYY-MM-DD.** The console wrote the salon's
date with `toLocaleDateString('en-CA')`, and in Safari on Sydaria's Mac
(2026-12-14) it came out in another format, so Appt. Book sent the server a
date it refused ("Date must be a date like 2026-10-01"). `ymdIn` in the
console reads year, month and day by `formatToParts`; use it.
`tests/salon-date-format-ui.test.js`. The public pages' Soonest Opening
(`ss-earliest`) reads its dates the same way (`ymd`, 2026-12-15); an export
brings `en-CA` back: `node --test tests/public-date-format.test.js`.

**Never grow a window's inside from a zero basis.** A dialog with only a
max-height is as tall as its content, and in some Safari versions a part
inside it with `flex: 1` (a 0 basis) makes that height zero: the ticket
collapsed on an iPhone (2026-11-13) and New appointment to a thin white
line on a Mac (2026-12-09), while Chrome and new WebKit drew both fine.
Use `flex: 1 1 auto; min-height: 0`; `tests/dialog-flex-basis.test.js`.

**A push to `main` has twice produced no deployment at all**, with Branch
Tracking on and no failed build to show for it. Confirm what is live by
fetching the page and counting something you changed, rather than trusting
the dashboard; recover by creating the production deployment from the sha.

## Texting (A2P 10DLC), from 2026-10-27

The salon is registering a Twilio number for texting (account under
support@unclelouieproductions.com; brand "SYNERGY SALON OF TAMPA BAY INC",
campaign Low Volume Mixed: customer care and appointment notifications, no
marketing). What the campaign describes must stay true on the site:

- **`/sms-opt-in`** (`sms-opt-in.html`; `/contact` until 2026-10-27, which
  now redirects there) is the registered opt-in: name, email, an
  optional mobile number, a message, and an **optional, unticked** consent
  box whose wording was registered with the carriers. Do not make the box
  required, pre-tick it, or add marketing to its wording. It posts to
  `/api/enquiry` with `kind: 'contact'` (`api/_lib/contact-form.js`; no
  new function, the project is at twelve): the contact is saved with a
  dated note saying where and how they agreed, `sms_ok` goes on only for a
  ticked box with a 10-digit number, an unticked box never turns a yes off,
  and the salon is emailed (`sendContactNotice`, reply goes to the guest).
  A hidden field and a 2.5-second floor quietly drop bots. A ticked box
  also texts the opt-in confirmation (`optInText`, from Karen's number) that
  carriers require of every recurring programme and that the resubmitted
  message flow (2026-10-27, after rejection 30909) says is sent; it fails
  quietly until the number is approved. Twilio's own opt-in reply (START)
  should read the same. Karen's first reply in a conversation ends
  "<salon name>: Reply STOP to opt out, HELP for help." so every
  conversation names the brand.
- Every page's footer links it ("Contact & Text Updates", beside Privacy
  Policy, 2026-10-27), because the carriers' reviewer looks for the opt-in
  from the site itself and rejected the campaign once ("issues verifying the
  Call to Action") while nothing linked to it. It sits in the design
  template of the six bundled pages, so **a new export drops it**: re-add it,
  or add it in Claude Design.
- **Privacy Policy section 4 and Terms section 11** are the texting terms
  (`#sms`), including "No mobile information will be shared with third
  parties or affiliates for marketing or promotional purposes."
- **Karen** stays silent on a whole-message carrier keyword (STOP, CANCEL,
  END, QUIT, HELP, START and the rest, `isCarrierKeyword`): the provider
  answers those, and "cancel" alone unsubscribes, so she tells people to say
  "cancel my appointment". Her first reply in a conversation ends "Reply STOP
  to opt out, HELP for help."
- `contacts.sms_ok` **defaults to true** (031) and so is not consent. Anything
  that starts sending texts must decide what counts as opted in first.
- The standalone pages (contact, privacy, terms) once pointed at a logo and
  fonts a site export deleted, so the live Privacy and Terms showed a broken
  logo for weeks. They now use the homepage's own files
  (`0502ac51…png`, Geist `fe9fff11…`, Anton `3828f8dd…`); after an export,
  check those still exist.

## Appointment texts, from 2026-10-28

Karen texts a client the confirmation, a move, a cancellation and the
day-before reminder (`api/_lib/sms-notify.js`, from Karen's number, through
`api/_lib/twilio.js`). They ride on the email of the same kind:
`sendMessage` in `email.js` texts first (never throwing), then emails if
there is an address, so the Marketing switches govern both and every place
that books or changes a visit reaches them. A desk booking with only a
phone now goes through `sendConfirmation` too, and the reminder cron picks
up visits with a client but no email.

**Only to a client whose consent is on record** (`contacts.sms_consent_at`,
`_source`, `_phone`; migration 034, also in ensure-schema). The website
opt-in box sets it ("Website opt-in form"); a START/UNSTOP/OPTIN reply sets
it ("Replied START"); STOP and the other opt-out words clear it
(`consentKeyword`, recorded by the SMS webhook before anything else, the
provider answering the keyword itself). Never use `sms_ok` for this: it
defaults to true. The A2P registration says texts go only to people who
opted in on the website, so a client booked at the chair is **not** texted
until the salon adds a "client agreed to texts" box at booking **and** the
campaign is updated to include that method (decided 2026-10-28: after the
first approval). Texts: the salon's name first, "Reply STOP to opt out." last
(`appointmentText`, also what Marketing's preview shows). Follow-ups such
as review requests are never texted: they read as marketing.

## Karen on Claude (Opus 5.5), from 2026-10-27

With `ANTHROPIC_API_KEY` set (Production, since 2026-10-27), texts are read
by `claude-opus-5-5` at low effort (`api/_lib/karen-ai.js`). Since
2026-10-28 that includes **the team**: a stylist texts Karen to cancel or
move a client's appointment (asked for: "Karen manages appointments when
the stylist asks by text"). A stylist sees and changes only their own
chair's next two weeks (`chairAhead`); the admin (`canManageTeam`) the
whole salon's; a team member with no chair, nothing. They book new clients
in the app, not by text. A yes cancels or moves it through the same
functions, leaves a note on the client ("asked by <stylist>"), and the
client gets the usual email, plus a text if they opted in. Calls to Karen's
number still greet and forward to the salon (decided 2026-10-28).
Karen knows a stylist only by the phone on their team profile, so **a
stylist's mobile number is required** (`assertStylistPhone` in profile.js,
enforced by team.js on add, edit and role change and by your own profile;
the team window says so before saving, and a stylist's card reads "Mobile
number needed" in red until it is set). Stylists without a sign-in (the
four kept by slug) have no phone and are not covered.
What keeps it safe is outside the model, so keep it there:

- **The model only proposes.** Its tools look up free times or *propose* a
  booking, move or cancellation; the proposal waits on `karen_threads.state`.
  `smart()` in `karen-sms.js` carries it out only when the client's next text
  is a plain yes (`PLAIN_YES`), through the rules' own `bookIt`/`moveIt`/
  `cancelIt`, and a plain no drops it. **A proposal lives for one reply:**
  anything else drops it, so "no wait, keep it" and a later "yes" cancel
  nothing. Do not let the model's text, or a tool, commit a change.
- Times come only from `availableSlots` (`openTimes`, `stillFree`), checked
  at proposal and again on yes. Appointments are a numbered list of the
  texter's own, so the model can neither name nor reach anybody else's.
- No prices reach it (its service list has none); its rules give the one
  cleared figure, AI scalp analysis $40.
- `alert_salon` emails the reply-to inbox (`sendKarenAlert`, hair@ for
  Synergy) once a conversation, with the conversation in it.
- Every change leaves a dated line on the client's notes.
- The STOP/HELP line on a conversation's first reply is added by code, never
  left to the model. Changes the system made are told back to the model
  ("Done in this conversation"), because without that it read the system's
  "All set!" as its own mistake and told the client nothing had moved.
- If the model fails (error, refusal, timeout at 30s, six tool rounds), the
  rules answer that text.
- **Replies are sent after the webhook returns.** The model takes 2 to 7
  seconds and Twilio gives up at 15, so with the key and
  `TWILIO_ACCOUNT_SID` set the SMS webhook answers empty at once and
  `waitUntil` sends Karen's reply through Twilio's Messages API
  (`sendText`). Without either it answers inline with the rules, as before.
- Tests use a scripted stand-in for Claude (`tests/karen-ai.integration.test.js`):
  they cost nothing and test the guarantees above, not the wording.

## Local setup

```bash
npm install
cp .env.example .env        # then fill it in; never commit it
npm run db:setup            # schema + seed
npm run db:migrate          # anything newer
npm run ghl:link            # verify and store the CENTRO credentials
npm run staff:create        # a login for yourself
npm test                    # 131 tests; the database ones skip without DATABASE_URL
```

Secrets are shared out of band, not through the repo. `.env` is gitignored and
must stay that way: anything committed here is served publicly.

## Conventions

- Comments explain **why**, not what. The repo is full of decisions that look
  wrong until you know the reason; say the reason.
- Verify against production rather than asserting. Most of the bugs here passed
  a local check first.
- Test data is named `ZZ ...` so it can be found and removed afterwards.
  Always remove it.
- Never invent a price. The PMC blocks all pricing until Dina supplies the
  menu; AI scalp analysis at $40 is the single cleared figure.
- A booking's price is the one its stylist typed (since 2026-10-31,
  `ownPrice` in `timing.js`, through `timedService`): by kind, Highlights by
  their Highlights price, Color & Cut as Cuts plus Color only when both are
  typed, else the services table's (empty). Before, every booking was "Not
  priced" because it took only the table's. The team sees it on the
  appointment window and its total. Clients do not:
  `CLIENT_PRICES = false` in `config.js` keeps it out of every guest email
  and the manage page (the salon's choice, by the PMC), pinned by
  `tests/email-preview.test.js`. An appointment window still says "Booked
  before visits were itemized" with a dash on the line until migration 031
  (the `services` column) is approved and run on the live database; the
  total shows either way.

## Still outstanding

- ~~**Stylists are to set their own availability (salon's decision, 2026-10-15).**~~
  Done 2026-11-03, in My Settings (see Onboarding and who sees what), in
  the shape below: they edit their own, the owner sees and changes
  everyone's. Kept for the reasoning. Until then they could not: `hoursOpen()` in the console opens Working hours only to
  an admin editing somebody else, and `/api/staff/profile` throws away any
  hours sent from your own window (`const hours = null`). Both say in their
  comments that this is what the salon asked for, and both now say the
  opposite of what the salon wants, so read them with this note beside them.

  That rule was not arbitrary. Online booking was paused on 2026-09-30 because
  "the public calendar offered 9 AM with stylists who do not start then, and
  guests took it" (config.js): hours are not a personal preference here, they
  are what the website sells. The fix made one person own the rota.

  Whoever implements this should keep that failure in mind rather than simply
  deleting the check. The shape that keeps both: a stylist edits their own
  hours, and the admin still sees and can change everyone's, so a mistake is
  visible and correctable rather than silently sold. Changing only the console
  is not enough -- the server discards the values, which is deliberate, because
  hiding a control never stopped anyone posting to the API.

  Not scheduled. Doing it before the roster is filled would mix a new rule in
  with the first real bookings, which is how the 30 September problem started.


- **Settings, Salon, and Forgot Password?** (2026-11-06, asked for).
  - **Everyone reads the Salon Profile; only the owner and admins change
    it** (asked for the same day). The Salon tab is shown to every role;
    `GET /api/staff/business` answers anyone signed in (only `recipients`
    stays the owner's) with `canEdit: seesAll(user)`, and every save,
    logo included, is refused (403) for anyone else, managers too. A
    reader gets no pencil and no logo buttons, and a line saying who can
    change it. The "Where do you want people to reply to" card is on Karen
    AI now (below Email History), changed by the owner or an admin.
  - The Salon Profile no longer shows the Booking page (`bookingUrl` is
    still in the API). Labels sit level with the top of their box
    (`.biz-row.edit` is `align-items: start`): centred on the row, the
    Google review link's note had pushed its label below its box.
  - **Hours of Operation** (`tenants.hours`, 055, also in ensure-schema;
    `api/_lib/hours.js`): seven days, Sunday first, each `{open, close}` or
    null for closed, set by the owner in the Salon Profile's edit (each day
    Open with its times, or Closed). Never set, they are the hours the
    website had hard-coded (`DEFAULT_SALON_HOURS`). Shown on the Salon
    Profile (`hoursText`), at the foot of every email (`shopFrom().hoursLines`;
    `tenant.js` loads `hours` everywhere, the reminder cron too), to Karen
    (karen-ai's details and karen-desk's `salon_settings`), and on the
    website's "Open today": the pages' own clock reads `window.__ssHours`
    first, filled by `<script id="ss-hours">` in each page's static head
    from `/api/services` (`salon.hours`, written "9a to 3p"). These are
    opening hours for people to read; what is bookable is still each
    stylist's Available Hours. The JSON-LD opening hours in the pages are
    static and were not touched. `tests/salon-hours.integration.test.js`.
  - **Forgot Password?** under the password on the sign-in page opens a
    form for the email; `/api/staff/reset` (`reset.js`, through the staff
    router, no new function) answers the same words for any address and
    does the lookup and the email after answering (`waitUntil`), so neither
    the words nor the time tell who has an account. Only an active login
    gets a link: random, only its SHA-256 kept (`staff_users.reset_hash`,
    056, also in ensure-schema), one hour, spent on use, replaced by a newer
    request, requests two minutes apart. The link (`/reset?t=`, a vercel.json
    rewrite like `/invite`) opens `#reset`: the new password twice, then the
    sign-in form with the email filled; every session with the old password
    is deleted. The email (`sendPasswordReset`) is not an automation and is
    not kept in Email History, since it holds a working link.
    `tests/password-reset.integration.test.js`.

- **Clients has Filters and Sort** (2026-11-06, asked for), under the
  search: a Filters button opening a small panel (Status, Next visit: has a
  visit booked or not, Tag: only tags clients have, Card on file only; a
  count on the button, Clear filters) and a sort list (Recently added, Name
  A-Z and Z-A, Next visit soonest, Last visit most recent, Most visits,
  remembered per browser as `ss-client-sort`). Both are done by
  `/api/staff/contacts` (`next`, `card`, `tag`, `sort`, `CLIENT_SORTS`), so
  they cover every client and not just the first page; the page asks for up
  to 300. The list's next visit is now the soonest one ahead: it was `max()`,
  which showed a client with several visits booked their last as their next.
  `tests/clients-list.integration.test.js`.

- **The SynergyApp Documentation lives on thesynergyapp.com/documentation**
  (moved 2026-12-02, Luis: it is not the salon's to host). It was written
  here on 2026-11-06 (`documentation.html`, nine sections, every label read
  from the live app, no prices, no CRM named) and now sits in the
  `ULP2026/thesynergyapp` repo in that site's /docs frame, with the
  salon-only references made generic. This site keeps no copy:
  `/documentation` is a permanent redirect there (vercel.json) and the
  sitemap no longer lists it (`tests/documentation-moved.test.js`). When a
  screen changes, change that page with it.

- **The website's hero and header** (2026-11-06, asked for, in two rounds;
  all nine pages). The hero's glowing button is **Call Now** to the salon's
  own number (`tel:8136542055`, never Karen's), with 813.654.2055 under it:
  `.hero-bk` and `.hero-call`, in `.hero-ctas` on the home page and in every
  copy of `.sv-ctas` on the others (their `.hero-ctas` is in a hidden
  `.hero-foot`). It said BOOK ME NOW with Karen's number for a few hours.
  Later that day (asked for, to a reference) it reads **Call 813.654.2055**
  as a clear glass pill (the photo showing through; dark for an hour, then
  lightened on request) with a thin light edge and the periwinkle arrow
  circle, a soft glow breathing on its two sides (`a.btn.hero-bk`,
  `heroSideGlow`, still for reduced motion); the number line under it is
  hidden (`a.hero-call`), since the button says it.
  The header's button is **Book Now** (was Book Online), wrapped in
  `.nav-book` with an **Earliest Appointment** line (`.nav-soon`,
  `[data-ss-earliest]`): under the button on a computer; on a phone (where
  the button used to be hidden) the button is its own full-width row under
  the logo, about three times the computer one, the date under it, the hero
  words moved down and the hero made taller to match. The date is filled by
  `<script id="ss-earliest">` in each page's static head (a script in the
  bundle never runs): the first open Women's Cut from tomorrow, two weeks at
  a time up to six, cached ten minutes in sessionStorage; no time or no
  answer, and the line stays hidden. Left of the button (later that day,
  asked for in rounds) is **SOONEST OPENING**, plain text with a green dot
  (`.nav-open[data-ss-soon]`), and the time is the line under the button,
  "TOMORROW 9:00a with Dina" (`.nav-soon`; TODAY, TOMORROW, else "SAT, NOV
  8"; the stylist's first name from the slot's `stylists` in
  `/api/availability`), centred under the button (asked for), both shown or hidden together by `ss-earliest`. The
  label took the place of an OPEN NOW indicator (its `ss-open` script went
  with it) and shows only from 1440px wide, where it clears the menu's
  links; phones show the time centred under their full-width button. The button reads **Book Online** (was
  Book Now) and is 66px tall with 23px type from 768px up (asked for:
  twice the size, then a little back, then a little up again), 56px with
  18px type from 992 to 1199px where the menu's links share the bar;
  phones keep their own full-width row.
  Then (2026-11-07, to the salon's reference picture) the two swapped
  again: beside the button, **"Soonest Available Opening:"** over the time,
  now with the service ("TOMORROW 9:00a haircut with Dina", plain text
  on the photo; a dark box behind it was removed on request), and under the button a green **OPEN NOW**
  (`.nav-now[data-ss-now]`, inside `.nav-under` with the stacked time).
  OPEN NOW is worked out in `ss-earliest` from the salon's Hours of
  Operation (`window.__ssHours`, which `ss-hours` fills), on the salon's
  clock, every minute; when closed it says CLOSED NOW with a grey dot, and
  with no hours it is hidden: never assumed. Side by side only from 1680px
  (the longer line ran into Contact at 1512); below that the label, the
  time and OPEN NOW stack under the button, right-aligned; on a phone the
  time is on the left under the full-width button and OPEN NOW on the
  right. The `.hero-bar` prefix on these rules is what beats the export's
  own, media queries included. A new export of any page undoes all of it:
  re-apply.
  "Open today" in the top strip and the drawer: the template redraws the
  hours itself every minute from `window.__ssHours`, and draws "Open today "
  and the hours as two pieces of text, so `ss-hours` changes only the
  hours piece. Writing the hours into the "Open today " piece showed them
  twice ("9a to 6p9a to 6p", fixed 2026-11-07).
  **Moved on 2026-11-19** (asked for): the open/closed line now sits
  above the hero's Call button, not under Book Online, and reads "Salon
  is currently open" (green dot) or "Salon is currently closed" (grey
  dot): `.hero-now[data-ss-now]` at the top of every `.hero-book` (the
  service pages' `.sv-ctas` copies too), painted by the same `paintNow`
  in `ss-earliest`. The `.nav-now` rules under `.hero-bar` are left but
  match nothing. The fold badge reads **"Complimentary consultation,
  always."** (the PMC's own words for the consultation-first promise; it
  said "Consultation first. Always."). Both are in the template: a new
  export undoes them.

- **/pricing's menu and footer** (asked for 2026-12-10, to the salon's
  reference of round photos on menu panels). Each kind is an indigo panel
  (`.mcat`, `.mpanel`) with a round photo breaking out of its left edge
  (on top under 640px): the home page's own service-card pictures, and for
  Skin a generated photo of a brow shaping (`ee7f6c11…webp`, asked for
  2026-12-10; swap it for a real one of the salon when there is one,
  `LOOK` in the page's script). Anton titles, a dotted leader to
  each "Starting at" price, a link to the kind's page. Every name and price
  still comes from `/api/services`; nothing is typed in. The class is
  `.pmenu`, since the header's mega menu is `.menu`. Under it the call
  section (`.ask`, big Call and Book Online), then the home page's black
  footer, copied (Team and Reviews point at `/#team`, `/#testimonials`).
  Change the home footer and change this one with it.
- **/pricing has the home page's whole first screen** (asked for 2026-12-04;
  its own plain bar looked like another site, and a short photo band under the
  home page's header still did). `pricing.html` is not a bundle, so the header,
  menus, phone menu, photo, title, chair, rating, Call button and the CSS they
  use are a copy in it (`<style id="ss-header">`, `.p-price`), with small
  scripts for the menus and for placing the chair as `placeChair` does. Its own
  words are the title ("Salon services and pricing.") and the starting-price
  note along the foot. No loader, so prices are never held up. Change any of it
  on the home page and change it there too: `tests/starting-price-ui.test.js`
  compares them.

- **Online booking is paused (2026-12-17, Luis, Humans channel: "TURN OFF
  ALL SYNERGYSALON ONLINE BOOKING ASAP").** The `ss-booking-paused` block is
  back on all nine pages (every Book link, `/book` and `/pricing`'s included,
  opens the call-the-salon notice) and `ONLINE_BOOKING = false`, so the
  server makes no booking from the website, the hosted page or a client's
  text to Karen. The desk, Appt. Book and the team through Karen book as
  before, and visits already booked keep their manage page. To reopen,
  revert this commit (8e4d411). Where a note below says booking is live, this
  one wins. The tests still run with booking on (`tests/guard.js`), so the
  code stays tested while it is off; `tests/online-booking-switch.test.js`
  checks the real switch and that the nine pages agree with it.


- **Online booking is live again (2026-11-06, asked for).** The
  `ss-booking-paused` block is gone from all nine pages and
  `ONLINE_BOOKING = true`, so every "Book" opens the real survey and the
  server takes online bookings (and Karen books clients by text, which
  follows the same flag). The only bookable stylist is Dina Lara
  (`dina-lara-2`: services on, Google connected), on the hours the app has
  for her, **Wednesday 10-5 and Thursday 10-7**, kept on request although
  Envision shows her working Thursday, Friday and Saturday. Envision still
  holds the salon's diary: Dina's Nov 12-20 and Dec 1-17 are copied in (see
  the memory note on the Envision import), and Thursdays not yet copied are
  blocked in `time_off` with the reason "Not yet copied from Envision"
  (Nov 26, Dec 24 and 31 all day; Dec 3 and 10 2:00-2:30; Dec 17
  2:00-3:30). Remove each block once that day is imported. Anything booked
  in Envision after the import is unknown here and can double-book.
  To pause again: `git show ae6b0ab` has the block as it was; put it back in
  the static head of every page that has a Book link (`grep -l
  ss-booking-paused` before this commit lists them) and set the flag false.
  `ONLINE_BOOKING` being a hardcoded constant still wants to become "this
  tenant has a bookable stylist".

- **Go-live checklist for online booking** (the code is done and tested
  against a local Postgres; nothing below is code):
  1. In Team, give each stylist their services and the admin sets their
     hours (Dina, Tami and Kim are there as stylists without a
     sign-in, keeping the slugs the website's links use). Anybody added
     after them needs their Google Calendar connected to be offered
     online.
  2. ~~`RESEND_API_KEY` in Vercel~~ **done 2026-10-14**, together with
     `BOOKING_FROM_EMAIL=bookings@noreply.synergysalon.com` and the
     verified sending domain. Confirmations, reminders and the manage link
     all send.
  3. Dina confirms service durations.
  4. Remove the CENTRO booking widget (the leadconnectorhq iframe in the
     contact section of `index.html` and `hair-salon-riverview.html`): it is
     a second calendar the Synergy Calendar cannot see, so guests booking
     there would double-book. It is left in place only because it is the
     salon's live online booking until this goes live.
  5. Envision's appointments imported, or the first weeks double-book.
  6. Then lift the pause (below).
  Google sign-in (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TOKEN_KEY`)
  is optional: it lets bookings be copied into stylists' Google Calendars.
- **Service durations need Dina.** Every one in `db/seed.sql` and
  `db/migrations/004` is an industry estimate, and they decide which slots get
  sold. A wrong one either wastes a chair or sells an appointment that cannot
  be finished.
- ~~**No `RESEND_API_KEY`**~~ Resolved 2026-10-14: the key is set, the
  domain is verified and guest email sends. Two things still owed on it --
  the key and the Google client secret both passed through a chat window
  and **want rotating**, and no template carries an unsubscribe link, so
  these may send transactional mail (a booking the guest asked for) but
  not marketing to a list.
- **Envision still holds the live diary.** The salon books there today. Nothing
  moves until its appointments and client list are exported and imported.
- FK Screamer is referenced but never published, so it 404s on every page and
  falls back to Anton. Harmless, still worth removing.

- **Connect with Stripe: the salon's own Stripe** (Synergy App 1.0, asked
  for 2026-11-13: "connect like Centro does", the priority being Dina's
  Stripe). Settings, Money opens with a **Stripe** card for the owner and
  admins (`canManageTeam`): **Connect with Stripe** is a plain link to
  `/api/staff/stripe?start=1` (`_routes/stripe.js`, through the staff
  router), which sends them to Stripe Connect's own sign-in
  (`connect.stripe.com/oauth/authorize`, `scope=read_write`), where they
  sign in to the salon's existing Stripe account or make one. Stripe sends
  them back to `/api/staff/stripe?code=&state=`; the state is signed
  (`SESSION_SECRET`, else `TOKEN_KEY`), names the person and the salon, runs
  out in 15 minutes, and the person back must be signed in as them. The
  code is swapped (`/oauth/token`), the account read back through the
  platform, and only its id is kept (`tenants.stripe_account_id`,
  `stripe_livemode`, `stripe_connected_at`, `stripe_connected_by`, 061,
  also in ensure-schema; 061 because unshipped step1-leftovers holds 059
  and 060). Stripe's keys for the account are never stored: the platform
  key with `Stripe-Account` (`call(..., { account })` in stripe.js) is how
  saved cards and no-show fees will be made in the salon's own Stripe.
  Then Settings, Money comes back with `?salon-stripe=connected|cancelled|error&why=`
  and a toast. The card shows the account's name and email, Connected, or
  "Finish setup in Stripe" (charges not enabled yet), or "Needs attention"
  (the platform cannot read it), with Disconnect (in place, then
  `/oauth/deauthorize`). **The app's own Stripe account is the platform**,
  not the salon's (as LeadConnector's is for Centro), agreed by Luis.
  **Needs, in Vercel Production:** `STRIPE_SECRET_KEY` (the platform's
  secret key) and `STRIPE_CLIENT_ID` (its Connect client id, `ca_...`),
  typed straight into Vercel, and in the platform's Stripe dashboard:
  Connect switched on, OAuth for Standard accounts on, and
  `https://app.synergysalon.com/api/staff/stripe` listed as a redirect
  URI. Until both variables are set the card says "Coming soon". Test
  mode first: test keys and test client id, Dina's test connection, then
  the live pair. `tests/salon-stripe.integration.test.js`.
  **The salon's own key** (2026-12-08, RJ: "Why the Stripe still not
  integrated?"): Connect was never switched on. Since 2026-12-05
  `STRIPE_SECRET_KEY` is the salon's own account's key (Synergy Salon,
  live, restricted) with no `STRIPE_CLIENT_ID`, and saved cards, no-show
  fees and ticket payments are made on it directly, so the card read
  "Not connected · Coming soon" while payments ran. With a key, no client
  id and no linked account (`ownKey()` in stripe.js), `GET
  /api/staff/stripe` now answers `direct: true`, connected, the account's
  name from `GET /v1/account` (`getOwnAccount`), live or test from the
  key's prefix (`keyIsLive`, the key itself never sent), and the two
  switches, `cardsOn` (`cardFeesOn()`) and `checkoutOn`
  (`TICKET_CHECKOUT`), which the card lists as On or Off so "Connected" is
  not read as "taking payments". No Connect or Disconnect button: there is
  nothing to sign in to (`ownStripeHtml` in the console). A restricted key
  not allowed to read the account still shows Connected, without a name;
  a key Stripe refuses (401) shows Needs attention. Setting
  `STRIPE_CLIENT_ID` brings the Connect card back as above.
  `tests/salon-stripe-ui.test.js` and the integration test.
  Next (Luis's 1.0 brief, decisions in memory): a card saved at every
  booking (website survey's last screen; a link for desk, phone and Karen
  bookings; the card on file reused), a No-Show Fee in Salon Settings
  (default $25, Luis's figure), charged only when staff mark or confirm a
  no-show at least 20 minutes after the start, not cancelled or checked
  in, idempotent, with Try again on a failure.

- **Luis's video of 2026-11-13** (a 5-minute walk through Dina's app and
  the website, transcribed):
  - Home says **New client**, not "First visit" (count: "new clients").
    Who is new is unchanged; Envision clients read as new until their
    history is imported (asked for in the same video; the import is still
    held).
  - **Skin**, a fifth kind (`SERVICE_KINDS` in roster.js, profile.js and
    the console, `BOOK_KINDS`, Karen's kinds), with **Eyebrow Wax** and
    **Lip Wax** on the salon's list (062, also in ensure-schema; 15 min
    estimates, no price). A stylist's own services of those names move onto
    them once: price and minutes into `services.items`, Skin on, the chair
    offering the new ones, the old ones switched off.
  - **Biolage Highlights** off the menu (063, also in ensure-schema) and off
    the website's service lists and JSON-LD; Biolage the brand stays.
  - **Every color service in its own Start, Break and Finish**: under the
    Color, Partial and Full Highlights rows, Balayage, Single Process, Gloss
    or Toner and Corrective each have a row (`svc:<slug>` in `timeRow`),
    saved in `services.items[slug]` as `start/break/finish`; they beat
    everything in `ownTiming`, and left empty a service is timed as before.
    **No break**: a small tick on every row, saved as `{ noBreak: true,
    duration }`, one block with no processing gap (`parts()` in timing.js;
    Single Process's minimum 45 break does not apply).
  - **Gallery** on the website opens instagram.com/synergythesalon (it was
    a disabled link; no gallery page exists).
  - **Website booking**: step 4's choices are full-width buttons like step
    1's; step 5 from 720px is the calendar on the left and the day as one
    column on the right (popup 46rem), taken times inside the stylist's
    hours greyed (no names), times outside them left out, and a small bar
    of the working day showing "Your visit: 1:30p to 2:30p" (`dayPreview`
    in the booking adapter; `/api/availability` sends each day's `open`).
    Since 2026-11-19 (asked for) it says "Pick a time." over the empty
    bar, and once a time is picked the bar goes and only "Your visit: ..."
    stays. Continue and Book Me Now! (`.bk-next`) lift 2px with a deeper
    shadow on hover, eased (none disabled or for reduced motion), also in
    `ss-bk-polish`.
    The CSS is in `ss-bk-polish`; the Gallery link and Biolage removals are
    in the template, so **a new export undoes them**: re-apply.
