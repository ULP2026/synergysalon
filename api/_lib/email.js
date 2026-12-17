/**
 * Guest email: confirmation, reschedule, cancellation and the day-before
 * reminder.
 *
 * Sending is always best-effort. A booking that is safely in the database has
 * happened, and throwing away a real appointment because a mail provider had
 * a bad minute would be the worse failure. Callers log and carry on.
 */
import { DateTime } from 'luxon';
import { Resend } from 'resend';

import { CLIENT_PRICES, DEFAULT_TZ, shopFrom } from './config.js';
// Safe to import without a database: db.js builds its pool lazily, so the
// template functions and previewMessage still work with no DATABASE_URL.
import { query } from './db.js';
import { textGuest } from './sms-notify.js';
import { visitLines } from './visit.js';

const senderAddress = (v) => { const m = String(v).match(/<([^>]+)>/); return (m ? m[1] : String(v)).trim(); };

/**
 * Who the message is from: noreply@synergysalon.com, for every email the
 * app sends, guests' and the team's alike (asked for 2026-10-15; it used to
 * be bookings@). FROM_EMAIL overrides.
 *
 * One address for every shop, because the sending domain has to be one
 * verified with the provider -- a shop's own address in the From header is
 * what gets the whole platform marked as spam. The shop's name still leads
 * it, so a guest sees who is writing, and replies go to the shop itself.
 *
 * Resend refuses any domain not verified with it, and the one verified is
 * BOOKING_FROM_EMAIL's (noreply.synergysalon.com). Until synergysalon.com
 * itself is verified there, a refusal is retried from noreply@ on that
 * domain (FALLBACK) rather than the email being lost: a confirmation that
 * never arrives is worse than one from the longer address.
 */
const SENDER = process.env.FROM_EMAIL || 'noreply@synergysalon.com';
const VERIFIED = senderAddress(process.env.BOOKING_FROM_EMAIL || 'bookings@synergysalon.com');
const FALLBACK = `noreply@${VERIFIED.split('@')[1] || 'synergysalon.com'}`;

function fromFor(shop, sender = SENDER) {
  return `${shop.name} <${senderAddress(sender)}>`;
}

function client() {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  if (!globalThis.__synergyResend) globalThis.__synergyResend = new Resend(key);
  return globalThis.__synergyResend;
}

/**
 * Where a guest reschedules or cancels.
 *
 * Built on the shop's own site where it has one, so the link a guest clicks
 * carries the name they recognise rather than the platform's.
 */
export function manageUrl(shop, ref, token) {
  const base = shop && shop.site ? shop.site : '';
  return `${base}/appointment?ref=${encodeURIComponent(ref)}&t=${encodeURIComponent(token)}`;
}

/**
 * "Wednesday 1 October 2026 at 2:30 PM" -- unambiguous, and never a numeric
 * date, because 01/10 means two different days either side of the Atlantic.
 * Always rendered on the salon's clock, not the server's.
 */
export function prettyWhen(startsAt, zone = DEFAULT_TZ) {
  return DateTime.fromJSDate(new Date(startsAt))
    .setZone(zone)
    .toFormat("cccc d LLLL yyyy 'at' h:mm a");
}

/**
 * "1 hour 30 minutes", "45 minutes" -- how long to set aside.
 *
 * Returns an empty string for anything that is not a positive number of
 * minutes, and every caller checks, because a row reading "Plan for about
 * undefined" is worse than no row at all.
 */
export function prettyDuration(min) {
  const m = Number(min);
  if (!Number.isFinite(m) || m <= 0) return '';
  const hours = Math.floor(m / 60);
  const rest = Math.round(m % 60);
  const parts = [];
  if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (rest) parts.push(`${rest} minutes`);
  return parts.join(' ');
}

/**
 * "Add to my calendar", as a Google Calendar link.
 *
 * A link, not an .ics attachment: an attachment needs somewhere to serve the
 * file from and a twelfth serverless function to do it, and Vercel's Hobby
 * plan allows twelve in total. This costs nothing, works on a phone, and the
 * guest's own calendar app takes it from there.
 *
 * Google wants both ends in UTC basic format. The end is the start plus the
 * service's own duration; without one there is nothing honest to put, so the
 * caller leaves the link out rather than inventing an hour.
 */
export function calendarUrl(appt, shop, zone = DEFAULT_TZ) {
  const minutes = Number(appt.duration_min);
  if (!Number.isFinite(minutes) || minutes <= 0) return '';
  const start = DateTime.fromJSDate(new Date(appt.starts_at)).toUTC();
  const stamp = (d) => d.toFormat("yyyyLLdd'T'HHmmss'Z'");
  const p = new URLSearchParams({
    action: 'TEMPLATE',
    text: `${appt.service_name} at ${shop.name}`,
    dates: `${stamp(start)}/${stamp(start.plus({ minutes }))}`,
    // No booking reference (2026-10-23): guests never need it, and the
    // confirmation's main button is now this calendar entry.
    details: `With ${appt.stylist_name}.`,
    location: shop.addressLines.join(', '),
    ctz: zone,
  });
  return `https://calendar.google.com/calendar/render?${p}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/**
 * The salon's colours, as the site uses them.
 *
 * Inline styles only, and no stylesheet: Gmail strips <style> from the head,
 * so anything not written on the element itself is lost on the client most
 * guests read this in.
 */
const INK = '#1E1F5C';
const BRAND = '#5560A6';
const TINT = '#E6E8F7';
const MUTED = '#6E6E85';
const PAPER = '#F4F5FA';

function layout({ heading, intro, rows, action, secondary, where, change, steps, footnote, avatar, logo }, shop) {
  const cells = rows
    .map(([label, value]) => `
      <tr>
        <td style="padding:7px 16px 7px 0;color:${MUTED};font-size:14px;">${escapeHtml(label)}</td>
        <td style="padding:7px 0;color:${INK};font-size:14px;font-weight:600;white-space:pre-line;">${escapeHtml(value)}</td>
      </tr>`)
    .join('');

  const button = action
    ? `<p style="margin:28px 0 0;">
         <a href="${action.href}" style="background:${BRAND};color:#ffffff;text-decoration:none;
            padding:13px 24px;border-radius:999px;font-weight:600;font-size:15px;display:inline-block;">
           ${escapeHtml(action.label)}
         </a>
       </p>`
    : '';

  // A quieter second link under the button -- "Add to my calendar" today.
  // A plain link, not a second pill: two buttons of equal weight make a
  // guest choose, and the one that matters is the first.
  const extra = secondary
    ? `<p style="margin:14px 0 0;">
         <a href="${escapeHtml(secondary.href)}" style="color:${BRAND};font-size:14px;">
           ${escapeHtml(secondary.label)}
         </a>
       </p>`
    : '';

  // Under the button: where the salon is, then how to change the booking,
  // with the manage link on "this link" and the number tappable. Asked for
  // on the booking confirmation, 2026-10-23.
  const whereLine = where
    ? `<p style="margin:24px 0 0;color:#4A4A57;font-size:14px;line-height:1.55;">${escapeHtml(where)}</p>`
    : '';
  const changeLine = change
    ? `<p style="margin:12px 0 0;color:#4A4A57;font-size:14px;line-height:1.55;">
         Need to change something? Use
         <a href="${escapeHtml(change.href)}" style="color:${BRAND};font-weight:600;">this link</a>
         or ${change.phone
           ? `call us at <a href="${escapeHtml(change.phoneHref)}" style="color:${BRAND};font-weight:600;text-decoration:none;">${escapeHtml(change.phone)}</a>`
           : 'give us a call'}.
       </p>`
    : '';

  // Numbered instructions, for the one message that has any: the welcome.
  const list = steps && steps.items && steps.items.length
    ? `<h2 style="margin:32px 0 4px;font-size:16px;color:${INK};">${escapeHtml(steps.title || 'What to do next')}</h2>
       <ol style="margin:0;padding:0 0 0 20px;color:#4A4A57;font-size:14px;line-height:1.6;">
         ${steps.items.map((it) => `<li style="margin:10px 0 0;"><b style="color:${INK};">${escapeHtml(it.title)}</b><br>${escapeHtml(it.text)}</li>`).join('')}
       </ol>`
    : '';

  // The wordmark, linked to the salon's own site. Width and height are set as
  // attributes as well as in the style, because Outlook ignores the style and
  // would otherwise draw it at its full 363px.
  // `logo` in the content wins: the team's emails carry the app's own
  // wordmark, which is always there (2026-11-04: a salon's uploaded logo
  // address had gone missing and drew a broken picture).
  const markSrc = logo || shop.logo;
  const mark = markSrc
    ? `<p style="margin:0 0 24px;">
         <a href="${shop.site}"><img src="${markSrc}" alt="${escapeHtml(shop.name)}"
            width="150" height="38" style="width:150px;height:auto;border:0;display:block;"></a>
       </p>`
    : `<p style="margin:0 0 24px;font-size:17px;font-weight:700;color:${INK};letter-spacing:.01em;">
         ${escapeHtml(shop.name)}
       </p>`;

  // The charset is declared in the document as well as the MIME headers: a
  // client that reads only the body guesses windows-1252 otherwise, and every
  // curly apostrophe in the copy arrives as "a€™".
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;background:${PAPER};font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;padding:32px 16px;">
    <div style="background:#ffffff;border:1px solid ${TINT};border-radius:16px;padding:32px 28px;">
      ${mark}
      ${avatar
    // Whoever is writing, beside the greeting (Karen, in the team's emails).
    // A table, because Outlook ignores flexbox; the picture is already a
    // circle, because Outlook ignores border-radius too.
    ? `<table role="presentation" style="border-collapse:collapse;margin:0 0 8px;"><tr>
         <td style="padding:0 14px 0 0;vertical-align:middle;"><img src="${avatar.src}" alt="${escapeHtml(avatar.alt || '')}"
            width="64" height="64" style="width:64px;height:64px;border:0;display:block;border-radius:50%;"></td>
         <td style="vertical-align:middle;"><h1 style="margin:0;font-size:22px;line-height:1.3;color:${INK};">${escapeHtml(heading)}</h1>
           ${avatar.caption ? `<p style="margin:3px 0 0;color:${MUTED};font-size:13px;line-height:1.4;">${
    [].concat(avatar.caption).map((part) => (part === avatar.phone && avatar.phoneHref
      ? `<a href="${avatar.phoneHref}" style="color:${MUTED};text-decoration:none;white-space:nowrap;">${escapeHtml(part)}</a>`
      : escapeHtml(part))).join(' &middot; ')}</p>` : ''}</td>
       </tr></table>`
    : `<h1 style="margin:0 0 8px;font-size:22px;line-height:1.3;color:${INK};">${escapeHtml(heading)}</h1>`}
      <p style="margin:0 0 24px;color:#4A4A57;font-size:15px;line-height:1.55;white-space:pre-line;">${escapeHtml(intro)}</p>
      <table style="border-collapse:collapse;">${cells}</table>
      ${button}
      ${extra}
      ${whereLine}
      ${changeLine}
      ${list}
      ${footnote ? `<p style="margin:28px 0 0;color:${MUTED};font-size:13px;line-height:1.55;white-space:pre-line;">${escapeHtml(footnote)}</p>` : ''}
      <hr style="border:none;border-top:1px solid ${TINT};margin:28px 0 16px;">
      <p style="margin:0;color:${MUTED};font-size:13px;line-height:1.6;">
        ${escapeHtml(shop.name)}<br>
        ${shop.addressLines.map(escapeHtml).join('<br>')}${shop.addressLines.length ? '<br>' : ''}
        ${shop.phone ? `<a href="${shop.phoneHref}" style="color:${BRAND};text-decoration:none;">${escapeHtml(shop.phone)}</a>` : ''}
        ${(shop.hoursLines || []).length ? `<br><span style="color:${MUTED};">Hours: ${shop.hoursLines.map(escapeHtml).join(' · ')}</span>` : ''}
      </p>
    </div>
  </div>
</body></html>`;
}

function plain({ heading, intro, rows, action, secondary, where, change, steps, footnote }, shop) {
  return [
    heading,
    '',
    intro,
    '',
    ...rows.map(([label, value]) => `${label}: ${value}`),
    ...(action ? ['', `${action.label}: ${action.href}`] : []),
    ...(secondary ? [`${secondary.label}: ${secondary.href}`] : []),
    ...(where ? ['', where] : []),
    ...(change ? [`Need to change something? Use this link: ${change.href}${
      change.phone ? ` or call us at ${change.phone}` : ' or give us a call'}.`] : []),
    ...(steps && steps.items && steps.items.length
      ? ['', steps.title || 'What to do next', ...steps.items.map((it, i) => `${i + 1}. ${it.title}: ${it.text}`)]
      : []),
    ...(footnote ? ['', footnote] : []),
    '',
    shop.name,
    ...shop.addressLines,
    shop.phone,
    ...((shop.hoursLines || []).length ? [`Hours: ${shop.hoursLines.join(' · ')}`] : []),
  ].join('\n');
}

async function send(shop, to, subject, content) {
  const resend = client();
  if (!resend) {
    console.warn('RESEND_API_KEY is not set; skipping email to', to);
    return { skipped: true };
  }
  const message = {
    from: fromFor(shop),
    replyTo: shop.replyTo || undefined,
    to,
    subject,
    html: layout(content, shop),
    text: plain(content, shop),
  };
  let { data, error } = await resend.emails.send(message);
  if (error && senderAddress(SENDER) !== FALLBACK) {
    console.warn(`Resend refused ${senderAddress(SENDER)} (${error.message}); sending from ${FALLBACK}`);
    ({ data, error } = await resend.emails.send({ ...message, from: fromFor(shop, FALLBACK) }));
  }
  if (error) throw new Error(`Resend refused the message: ${error.message}`);
  // Resend's id, kept on the log row so a later bounce can mark it Failed
  // (email-bounce.js).
  return { sent: true, id: data?.id || null };
}

/** "Maria" out of "Maria Lopez", and "there" out of nothing at all. */
function first(name) {
  return String(name || '').trim().split(/\s+/)[0] || 'there';
}

function detailRows(appt, zone) {
  // No Reference row (asked for 2026-10-23 on the confirmation, 2026-10-24 on
  // every email): guests never need it, since the manage link carries the
  // booking itself. Staff see it only in a client's contact details.
  // Every service of the visit, one per line (asked for 2026-10-31: only
  // the first used to show), from the itemized list, else the visit's name
  // (visit.js). Prices only once the salon shows clients its prices
  // (CLIENT_PRICES): then each line's, where it has one, and the total.
  const lines = visitLines(appt.lines, appt.service_name);
  const money = (c) => `$${(c / 100).toFixed(2)}`;
  const priced = (l) => (CLIENT_PRICES && l.priceCents != null ? `${l.name} · ${money(l.priceCents)}` : l.name);
  const rows = lines.length > 1
    ? [['Services', lines.map(priced).join('\n')]]
    : [['Service', appt.service_name]];
  rows.push(['With', appt.stylist_name], ['When', prettyWhen(appt.starts_at, zone)]);
  if (CLIENT_PRICES && appt.price_cents != null) {
    rows.splice(1, 0, [lines.length > 1 ? 'Total' : 'Price', money(appt.price_cents)]);
  }
  // How long to set aside, under the time, because "2:30 PM" alone has sent
  // more than one guest back to work before their colour was finished. Left
  // out entirely when the service has no duration on it.
  const howLong = prettyDuration(appt.duration_min);
  if (howLong) {
    rows.splice(rows.findIndex(([label]) => label === 'When') + 1, 0, ['How long', howLong]);
  }
  return rows;
}

/** The "add to my calendar" link as a secondary action, or nothing at all. */
function calUrl(appt, shop, zone) {
  const href = calendarUrl(appt, shop, zone);
  return href ? { label: 'Add to my calendar', href } : undefined;
}

/**
 * Every one of these takes the tenant now rather than just a timezone.
 *
 * The line that made this urgent was "Your appointment at Synergy Salon is
 * confirmed", which every shop's guests would have received.
 */
/**
 * The welcome a new team member gets the moment they are invited, from
 * Karen (asked for 2026-11-04): she introduces herself, says in two lines
 * what the app is, and hands them the link that sets them up. The steps are
 * the ones she then walks them through on screen: choose a password, then
 * their profile (photo, mobile, and for a stylist their services, prices and
 * hours), then their calendar. No password is ever in it: there is none to
 * send, since they choose it themselves through the link, which is the only
 * credential here and says plainly how long it lasts and not to forward it.
 *
 * `link` is null when the welcome is rebuilt for Email History or a preview:
 * the link is a credential and is never kept, so a placeholder stands in.
 */
export const INVITE_KIND = 'team_invite';

/**
 * The same for the salon device's login (2026-12-16): no profile, services or
 * calendar to set up, so only the password and what the login is for. The
 * reminder says any earlier link is dead, as a person's does.
 */
export function deviceInviteContent({ email, link, appUrl, expiresDays, invitedBy, stage = null }, shop) {
  const by = String(invitedBy || '').trim().split(/\s+/)[0];
  return {
    subject: stage ? `Reminder: the ${shop.name} salon device login is waiting` : `Set up the ${shop.name} salon device login`,
    content: {
      heading: 'The salon device login',
      intro: `${by ? `${by} has made` : 'Here is'} a login for the device at ${shop.name}. It opens every stylist\u2019s appointment `
        + 'book and every client, so the desk can book, check in and move visits for anyone. It does not open the salon\u2019s '
        + `settings, the team, pay, refunds or reports.${stage ? '\n\nThis is a fresh link: any earlier one no longer works.' : ''}`,
      rows: [['Sign-in email', email], ['The app', appUrl]],
      action: { label: 'Choose the password', href: link || appUrl },
      steps: {
        title: 'How to set it up',
        items: [
          { title: 'Open this on the salon\u2019s device', text: 'Tap the button above there, so it is the device that gets signed in.' },
          { title: 'Choose a password', text: `The link works once and lasts ${expiresDays} days. Nobody else ever sees the password.` },
          { title: 'Keep it for that device', text: 'Stylists sign in with their own email on their own phones, where they see only their own book.' },
        ],
      },
      footnote: 'Anyone who has this link can open every client\u2019s record, so please do not forward it.\n\nKaren',
    },
  };
}

export function welcomeContent({ name, email, link, appUrl, expiresDays, invitedBy }, shop) {
  const first = String(name || '').trim().split(/\s+/)[0] || 'there';
  const by = String(invitedBy || '').trim().split(/\s+/)[0];
  return {
    subject: `${first}, welcome to ${shop.name}! Let's set up your account`,
    content: {
      heading: `Hi ${first}, I'm Karen!`,
      intro: `${by ? `${by} has invited you` : 'You have been invited'} to join the team at ${shop.name}, `
        + 'and I\u2019m the salon\u2019s assistant. I\u2019ll be the one guiding you through getting set up.\n\n'
        + 'The app is where the team runs the salon: your appointment book, your clients, and your '
        + 'own calendar, all in one place. I live in it too, so you can ask me to look something up '
        + 'or book a client any time. Setting up takes about five minutes, and I\u2019ll be beside '
        + 'you on every step.',
      rows: [['Your sign-in email', email], ['The app', appUrl]],
      action: { label: 'Set up my account', href: link || appUrl },
      steps: {
        title: 'Here\u2019s what we\u2019ll do together',
        items: [
          {
            title: 'Choose your password',
            text: 'Tap the button above. You choose your own password, so nobody else ever knows it, '
              + `and you are signed straight in. The link works once and lasts ${expiresDays} days.`,
          },
          {
            title: 'Complete your profile',
            text: 'Add a photo of yourself and your mobile number. If you are a stylist, switch on the '
              + 'services you do with your price for each, and the hours you are available.',
          },
          {
            title: 'Connect your Google Calendar',
            text: 'One tap, and your salon bookings land in your own calendar too. You can skip it '
              + 'and do it later in My Settings.',
          },
          {
            title: 'Sign in any time after that',
            text: `Go to ${appUrl} and sign in with ${email} and the password you chose.`,
          },
        ],
      },
      footnote: 'This link is just for you: anyone who has it can set up your account, so please '
        + 'do not forward it. If it has expired, ask the owner to send a new one.\n\nSee you inside!\nKaren',
    },
  };
}

/**
 * Karen's reminder to somebody invited who has not finished (asked for
 * 2026-11-04), sent by the owner's Resend Invitation. Two versions, by where
 * they are:
 *
 * - `invite`: the link was never used (or ran out). A fresh link, since
 *   minting it ended the old one, and the same steps.
 * - `finish`: they chose a password but stopped partway through setup. No
 *   link that sets a password (they have one, and a link that set it again
 *   would hand the account to whoever holds it): the app's address to sign
 *   in, and the step they will pick up from.
 *
 * Same sender and layout as the welcome; only Karen's words differ.
 */
export const INVITE_REMINDER_KIND = 'team_invite_reminder';
export const SETUP_STEP_NAMES = {
  details: 'About you', services: 'Services & Pricing', hours: 'Hours & Availability',
  calendar: 'Connect your calendar', review: 'Review & Finish',
};
export function reminderContent({ name, email, link, appUrl, expiresDays, stage = 'invite', step = null }, shop) {
  const first = String(name || '').trim().split(/\s+/)[0] || 'there';
  if (stage === 'finish') {
    const where = SETUP_STEP_NAMES[step];
    return {
      subject: `${first}, you're almost there! Let's finish your ${shop.name} account`,
      content: {
        heading: `Hi ${first}, it's Karen again!`,
        intro: 'Just a friendly reminder: you chose your password (nice!), but your account setup isn\u2019t '
          + 'finished yet, so the app is still waiting for you. It only takes a few more minutes, and I\u2019ll '
          + `be right there with you.${where ? `\n\nYou\u2019ll pick up right where you left off, on ${where}.` : ''}`,
        rows: [['Your sign-in email', email], ['The app', appUrl]],
        action: { label: 'Finish setting up', href: appUrl },
        steps: {
          title: 'What\u2019s left',
          items: [
            { title: 'Sign in', text: `Go to ${appUrl} and sign in with ${email} and the password you chose.` },
            { title: 'Finish your profile', text: 'Your photo, your mobile number, and if you are a stylist your services, '
              + 'prices and hours. I save as you go.' },
            { title: 'Connect your Google Calendar', text: 'Optional, and you can skip it for now.' },
          ],
        },
        footnote: 'Forgot the password you chose? Ask the owner and they can help you get back in.\n\nSee you inside!\nKaren',
      },
    };
  }
  return {
    subject: `Reminder from Karen: your ${shop.name} invitation is waiting`,
    content: {
      heading: `Hi ${first}, just a friendly reminder!`,
      intro: `It\u2019s Karen, the assistant at ${shop.name}. Your invitation to join the team is still waiting, `
        + 'and I\u2019d love to get you set up. I\u2019ve made you a fresh link below; any earlier link I sent '
        + 'no longer works, so use this one.\n\nSetting up takes about five minutes, and I\u2019ll guide you through every step.',
      rows: [['Your sign-in email', email], ['The app', appUrl]],
      action: { label: 'Set up my account', href: link || appUrl },
      steps: {
        title: 'Here\u2019s what we\u2019ll do together',
        items: [
          { title: 'Choose your password', text: 'Tap the button above. You choose your own password, so nobody else '
            + `ever knows it. The link works once and lasts ${expiresDays} days.` },
          { title: 'Complete your profile', text: 'Your photo, your mobile number, and if you are a stylist your services, '
            + 'prices and hours.' },
          { title: 'Connect your Google Calendar', text: 'Optional, and you can do it later in My Settings.' },
        ],
      },
      footnote: 'This link is just for you, so please do not forward it. If it runs out again, ask the owner '
        + 'to send another.\n\nSee you inside!\nKaren',
    },
  };
}

/** The app's own address for an invite link: the app. host serves it at its root, any other under /staff. */
function appUrlFor(link, appUrl) {
  if (appUrl) return appUrl;
  try {
    const u = new URL(link);
    return u.hostname.startsWith('app.') ? u.origin : `${u.origin}/staff`;
  } catch { return 'https://app.synergysalon.com'; }
}

/**
 * Karen's picture and the wordmark for the team's emails (asked for
 * 2026-11-04), from the salon's own site: hosted files, because Gmail drops
 * an <img> with a data: source. A PNG cut to a circle with her ring, since
 * not every mail app shows webp or rounds corners. Left out when the salon
 * has no web address to serve them from (a test, a preview).
 */
const KAREN_EMAIL_PIC = '/assets/karen/karen-email-v2.png';

/** A stored number as the salon writes it, (813) 555-0199; anything else as it is. */
function usPhoneText(raw) {
  const d = String(raw || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(raw || '').trim();
}
const WORDMARK = '/assets/7c1e4b2a-9d3f-4e61-b8a5-2f0c6d9e1a73.png';
function karenImages(shop) {
  if (!/^https?:\/\//i.test(shop.site || '')) return {};
  return {
    logo: `${shop.site}${WORDMARK}`,
    // "(813) 555-0199 · Synergy Salon's Assistant" (asked for 2026-11-04;
    // the greeting already says she is Karen), the number tappable; just
    // her role until a number is connected.
    avatar: {
      src: `${shop.site}${KAREN_EMAIL_PIC}`, alt: 'Karen',
      caption: [usPhoneText(shop.karenPhone), `${shop.name}'s Assistant`].filter(Boolean),
      phone: usPhoneText(shop.karenPhone),
      phoneHref: shop.karenPhone ? `tel:${String(shop.karenPhone).replace(/[^\d+]/g, '')}` : '',
    },
  };
}

/** Which message and kind: the first welcome, or a reminder (`stage` invite or finish). */
function inviteMessage(args, shop) {
  const app = appUrlFor(args.link, args.appUrl);
  const reminder = args.stage === 'invite' || args.stage === 'finish';
  const { subject, content } = args.device
    ? deviceInviteContent({ ...args, appUrl: app }, shop)
    : reminder ? reminderContent({ ...args, appUrl: app }, shop)
      : welcomeContent({ ...args, appUrl: app }, shop);
  return { kind: reminder ? INVITE_REMINDER_KIND : INVITE_KIND, app, subject, content: { ...content, ...karenImages(shop) } };
}

/** The welcome (or a reminder, with `stage`) as it will be sent, for a preview or a test. */
export function welcomeEmail(args, tenant = {}) {
  const shop = shopFrom(tenant);
  const { subject, content } = inviteMessage(args, shop);
  return { from: fromFor(shop), replyTo: shop.replyTo || null, subject, html: layout(content, shop), text: plain(content, shop) };
}

/**
 * Send the welcome, or Karen's reminder (`stage` 'invite' or 'finish'), and
 * keep it in Email History (asked for 2026-11-04) as team_invite or
 * team_invite_reminder: who, the subject, sent or failed, and the facts it
 * was written from, never the link. Throws when the provider refuses, after
 * logging the failure. `{ skipped }` without a provider, or with the Team
 * Member Invitation automation switched off (`off`), which governs both.
 */
export async function sendInvite({ name, email, link, appUrl, expiresDays, invitedBy, stage = null, step = null, device = false }, tenant = {}) {
  const shop = shopFrom(tenant);
  if (!automationOn(INVITE_KIND, tenant)) return { skipped: true, off: true };
  const { kind, app, subject, content } = inviteMessage({ name, email, link, appUrl, expiresDays, invitedBy, stage, step, device }, shop);
  const log = async (status, error = null, providerId = null) => {
    if (!tenant?.id) return;
    try {
      const { rows } = await query(
        `INSERT INTO message_sends (tenant_id, kind, appointment_id, to_name, to_email, subject, status, error, contact_id, body)
         VALUES ($1::uuid, $2::text, NULL, $3::text, $4::text, $5::text, $6::text, $7::text, NULL, $8::text)
         RETURNING id`,
        [tenant.id, kind, name || null, email, subject, status, error ? String(error).slice(0, 500) : null,
          JSON.stringify({ name, email, appUrl: app, expiresDays, invitedBy: invitedBy || null, stage, step, ...(device ? { device } : {}) })],
      );
      await keepProviderId(rows[0]?.id, providerId);
    } catch (err) {
      console.warn('message_sends insert failed', kind, err.message);
    }
  };
  let out;
  try {
    out = await send(shop, email, subject, content);
  } catch (err) {
    await log('failed', err.message);
    throw err;
  }
  if (out.sent) await log('sent', null, out.id);
  return { ...out, kind };
}

/** The address the app sends from when nothing better is verified: for karen-email.js's loop guard. */
export const APP_SENDERS = () => [senderAddress(SENDER), FALLBACK, VERIFIED].map((x) => String(x).toLowerCase());

/**
 * Karen's answer to an email (2026-11-06, karen-email.js): plain, in the
 * same thread (In-Reply-To and References), from the salon's reply-to inbox
 * (admin@), as the salon asked. Resend sends as that address only once the
 * salon's own domain is verified there; until then it goes from the verified
 * sender with Reply-To set to the inbox, so the answer still comes back to
 * it. Marked X-Synergy-Karen so a copy that comes back is never answered.
 * Returns { sent, id, from } or { skipped } without a provider.
 */
export async function sendKarenEmail({ to, subject, text, inReplyTo = null, references = '' }, tenant = {}) {
  const resend = client();
  if (!resend) {
    console.warn('RESEND_API_KEY is not set; Karen does not send her reply to', to);
    return { skipped: true };
  }
  const shop = shopFrom(tenant);
  const own = shop.replyTo;
  const name = `Karen at ${shop.name}`;
  const message = {
    from: own ? `${name} <${own}>` : fromFor(shop),
    replyTo: own || undefined,
    to,
    subject,
    text,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1a1a1a;white-space:pre-line;">${escapeHtml(text)}</div>`,
    headers: {
      ...(inReplyTo ? { 'In-Reply-To': inReplyTo } : {}),
      ...(references ? { References: references } : {}),
      'X-Synergy-Karen': '1',
    },
  };
  let { data, error } = await resend.emails.send(message);
  let from = message.from;
  if (error && own) {
    console.warn(`Resend refused ${own} (${error.message}); Karen sends from ${FALLBACK}, replies to ${own}`);
    from = `${name} <${FALLBACK}>`;
    ({ data, error } = await resend.emails.send({ ...message, from }));
  }
  if (error) throw new Error(`Resend refused the message: ${error.message}`);
  return { sent: true, id: data?.id || null, from };
}

/**
 * Forgot Password? (2026-11-06): the link to choose a new password. Not an
 * automation and never switched off: somebody locked out must be able to get
 * back in. Not kept in Email History, because it holds a working link.
 */
export async function sendPasswordReset({ name, email, link, minutes }, tenant = {}) {
  const shop = shopFrom(tenant);
  const first = String(name || '').trim().split(/\s+/)[0] || 'there';
  return send(shop, email, `Choose a new password for ${shop.name}`, {
    heading: `Hi ${first},`,
    intro: `Somebody asked to reset the password for ${email} on the ${shop.name} app. `
      + 'If it was you, choose a new password with the button below.',
    rows: [],
    action: { label: 'Choose a new password', href: link },
    footnote: `The link works once, for ${minutes} minutes. If you did not ask for this, ignore this email: `
      + 'your password stays as it is, and nobody can change it without this link.\n\nKaren',
  });
}

/**
 * The code that lets a returning client reuse the card they saved (card on
 * file). Sent only to the address on the client's record, never to one typed
 * in the booking. Not an automation, and not kept in Email History, because it
 * holds a working code.
 */
export function sendCardCodeEmail({ to, name, code, minutes }, tenant = {}) {
  const shop = shopFrom(tenant);
  return send(shop, to, `Your ${shop.name} code`, {
    heading: `Hi ${first(name)},`,
    intro: `Your code is ${code}. Enter it on the booking page to use the card you saved with ${shop.name}. `
      + `It works once, for ${minutes} minutes.`,
    rows: [['Code', code]],
    footnote: 'If you did not ask for this, ignore this email: your card is not used without the code.',
  });
}

/**
 * The link the desk or Karen sends to finish a booking held for a card
 * (card-codes.js, sendCardLink). Not an automation, and not kept in Email
 * History, because it holds a working link to the booking.
 */
export function sendCardLinkEmail({ to, name, url, service, stylist, when, until }, tenant = {}) {
  const shop = shopFrom(tenant);
  return send(shop, to, `Confirm your card to finish booking with ${shop.name}`, {
    heading: `Hi ${first(name)},`,
    intro: `Your ${service} with ${stylist} is held for you until ${until}. `
      + 'Confirm your card to finish booking.',
    rows: [['When', when], ['Service', service], ['Stylist', stylist]],
    action: { label: 'Confirm my card', href: url },
    footnote: 'If you did not ask for this booking, ignore this email: the time is released and nothing is charged.',
  });
}

/**
 * The link a client opens to approve a payment with their saved card when
 * their bank wants to confirm it (pay-link.js). Not an automation and not
 * kept in Email History, because it holds a working link to the booking.
 */
export function sendPayLinkEmail({ to, name, url, total, last4, words }, tenant = {}) {
  const shop = shopFrom(tenant);
  return send(shop, to, `Please approve your payment to ${shop.name}`, {
    heading: `Hi ${first(name)},`,
    intro: `Please approve your payment of ${total} with your card ending ${last4}. `
      + 'Your bank may ask you to confirm it. The link works for 30 minutes.',
    rows: [['Total', total], ['Card', `Ending ${last4}`], ['You agree', words]],
    action: { label: 'Approve payment', href: url },
    footnote: 'If you are not at the salon or did not expect this, ignore this email: nothing is charged.',
  });
}

/** A sent welcome or reminder rebuilt from its log row (Email History), with a placeholder for the link that is never kept. */
export function previewInvite(kept, tenant = {}) {
  return welcomeEmail({ ...kept, link: null }, tenant);
}

/**
 * A message from the website's contact form, to the salon's own inbox (the
 * reply-to set in Settings, else the salon's email). Replying answers the
 * guest, because their address is the reply-to. Not a guest message, so it
 * is not in MESSAGES, not logged in Email History and not switchable.
 */
export function sendContactNotice({ name, email, phone, message, consent }, tenant = {}) {
  const shop = shopFrom(tenant);
  const to = shop.replyTo;
  if (!to) return Promise.resolve({ skipped: true });
  const pretty = phone ? `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}` : 'Not given';
  return send({ ...shop, replyTo: email }, to, `New website message from ${name}`, {
    heading: 'New message from the website',
    intro: `${name} sent this through the contact form on your website. Reply to this email to answer them.`,
    rows: [
      ['Name', name],
      ['Email', email],
      ['Mobile', pretty],
      ['Texts', consent ? 'Agreed to appointment texts' : 'Did not agree to texts'],
      ['Message', message],
    ],
  });
}

/**
 * A guest saved their card after their held time had already been given back
 * (card on file): the booking cannot be revived, since the time may have been
 * sold since, so they are told plainly and asked to book again. Not an
 * automation and not switchable: it answers something the guest just did.
 *
 * It is logged in message_sends like the guest messages, so it shows on the
 * client's Activity and in Email History, and that row is also what makes it
 * go once: Stripe sends two events for one saved card, and the guest's return
 * to the manage page asks again, so each would otherwise send it.
 */
export const HOLD_RELEASED_KIND = 'hold_released';

function holdReleasedMessage(appt, shop) {
  const zone = shop.timezone;
  return {
    subject: `Please book again: ${prettyWhen(appt.starts_at, zone)} was released`,
    content: {
      heading: `Hi ${first(appt.guest_name)},`,
      intro: 'Your time was released before your card was saved. Please book again. '
        + 'Nothing has been charged.',
      rows: detailRows(appt, zone),
      action: shop.site ? { label: 'Book again', href: shop.site } : undefined,
      footnote: shop.phone ? `Or call us at ${shop.phone} and we will find you a time.` : '',
    },
  };
}

/**
 * Claims the one released notice for this appointment, on `db` (the caller's
 * transaction, holding the appointment's row lock, so two events at once
 * cannot both claim it). Returns the log row's id, or null when it was
 * claimed before or there is no address to send to. The row reads as sent
 * from here; sendHoldReleased corrects it if the send fails or is skipped.
 */
export async function claimHoldReleased(db, appt, tenant = {}) {
  if (!appt?.id || !appt.guest_email || !tenant.id) return null;
  const { subject } = holdReleasedMessage(appt, shopFrom(tenant));
  const { rows } = await db.query(
    `INSERT INTO message_sends (tenant_id, kind, appointment_id, to_name, to_email, subject, status, contact_id)
     SELECT $1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::text, 'sent', $7::uuid
      WHERE NOT EXISTS (SELECT 1 FROM message_sends WHERE appointment_id = $3::uuid AND kind = $2::text)
     -- The unique index (065) is what holds it once: two claims at once
     -- both pass NOT EXISTS, and only one row can go in.
     ON CONFLICT (appointment_id) WHERE kind = 'hold_released' DO NOTHING
     RETURNING id`,
    [tenant.id, HOLD_RELEASED_KIND, appt.id, appt.guest_name ?? null, appt.guest_email, subject, appt.contact_id ?? null],
  );
  return rows[0]?.id ?? null;
}

/** Sends the notice claimed as `claimId`, and records on that row how it went. */
export async function sendHoldReleased(appt, tenant = {}, claimId = null) {
  const shop = shopFrom(tenant);
  if (!appt?.guest_email) return { skipped: true, noEmail: true };
  const { subject, content } = holdReleasedMessage(appt, shop);
  let out;
  try {
    out = await send(shop, appt.guest_email, subject, content);
  } catch (err) {
    if (claimId) {
      await query("UPDATE message_sends SET status = 'failed', error = $2::text WHERE id = $1::uuid",
        [claimId, String(err.message).slice(0, 500)]).catch((e) => console.warn('message_sends update failed', e.message));
    }
    throw err;
  }
  if (claimId) {
    // Nothing went (no email provider here): no record of a send, and a later
    // event may try again.
    if (!out.sent) await query('DELETE FROM message_sends WHERE id = $1::uuid', [claimId]).catch(() => {});
    else await keepProviderId(claimId, out.id);
  }
  return out;
}

/** The released notice as it was sent, for its window in Email History and on the client's Activity. */
export function previewHoldReleased(appt, tenant = {}) {
  const shop = shopFrom(tenant);
  const { subject, content } = holdReleasedMessage(appt, shop);
  return { from: fromFor(shop), replyTo: shop.replyTo || null, subject, html: layout(content, shop), text: plain(content, shop) };
}

/**
 * The receipt for a visit paid for at checkout (Luis, 2026-12-01). Prices are
 * in it whatever CLIENT_PRICES says: that keeps the menu out of booking
 * emails, and this is what the client has just been charged. Not an
 * automation and not switchable.
 *
 * Written from `facts`, kept on the log row, so it opens again as it was
 * sent, whatever is refunded later: { name, stylist, at, lines: [{name,
 * priceCents}], serviceCents, tipCents, paidWith }.
 */
export const RECEIPT_KIND = 'receipt';

function receiptMessage(facts, shop) {
  const money = (c) => `$${(c / 100).toFixed(2)}`;
  const lines = Array.isArray(facts.lines) ? facts.lines : [];
  const priced = lines.length > 0 && lines.every((l) => l.priceCents != null);
  const total = money((facts.serviceCents || 0) + (facts.tipCents || 0));
  return {
    subject: `Your receipt from ${shop.name}: ${total}`,
    content: {
      heading: 'Thank you for your visit',
      intro: `Hi ${first(facts.name)}, here is your receipt from ${shop.name}.`,
      rows: [
        [lines.length === 1 ? 'Service' : 'Services', lines.map((l) => (priced ? `${l.name} · ${money(l.priceCents)}` : l.name)).join('\n')],
        // Booked before its services were itemized: only the whole was ever recorded.
        ...(priced ? [] : [['Services total', money(facts.serviceCents || 0)]]),
        ...(facts.tipCents ? [['Tip', money(facts.tipCents)]] : []),
        ['Total paid', total],
        ['Paid with', facts.paidWith],
        ['With', facts.stylist],
        ['Visit', prettyWhen(facts.at, shop.timezone)],
      ],
      footnote: shop.phone ? `Questions about this receipt? Call us at ${shop.phone} or reply to this email.` : 'Questions about this receipt? Reply to this email.',
    },
  };
}

/** Sends it and logs it, sent or refused. Throws when the provider refuses; the caller decides what that means. */
export async function sendReceipt({ to, appointmentId, contactId, facts }, tenant = {}) {
  const shop = shopFrom(tenant);
  const { subject, content } = receiptMessage(facts, shop);
  const log = async (status, error = null, providerId = null) => {
    try {
      const { rows } = await query(
        `INSERT INTO message_sends (tenant_id, kind, appointment_id, to_name, to_email, subject, status, error, contact_id, body)
         VALUES ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::text, $7::text, $8::text, $9::uuid, $10::text)
         RETURNING id`,
        [tenant.id, RECEIPT_KIND, appointmentId, facts.name || null, to, subject, status, error ? String(error).slice(0, 500) : null,
          contactId || null, JSON.stringify(facts)]);
      await keepProviderId(rows[0]?.id, providerId);
    } catch (err) {
      console.warn('message_sends insert failed', RECEIPT_KIND, err.message);
    }
  };
  let out;
  try {
    out = await send(shop, to, subject, content);
  } catch (err) {
    await log('failed', err.message);
    throw err;
  }
  if (out.sent) await log('sent', null, out.id);
  return out;
}

/** The receipt as it was sent, for its window in Email History and on the client's Activity. */
export function previewReceipt(facts, tenant = {}) {
  const shop = shopFrom(tenant);
  const { subject, content } = receiptMessage(facts, shop);
  return { from: fromFor(shop), replyTo: shop.replyTo || null, subject, html: layout(content, shop), text: plain(content, shop) };
}

/**
 * A stylist asked to be paid out (2026-11-04): to the salon's inbox (the
 * reply-to set in Settings, else the salon's email), so the owner knows to
 * look in Settings, Money. The app moves no money.
 */
export function sendCashoutNotice({ name, amountCents, note, appUrl }, tenant = {}) {
  const shop = shopFrom(tenant);
  const to = shop.replyTo;
  if (!to) return Promise.resolve({ skipped: true });
  const amount = '$' + (amountCents / 100).toFixed(2);
  return send(shop, to, `Cash-out request: ${name}, ${amount}`, {
    heading: `${name} asked to be paid out`,
    intro: `${name} sent a cash-out request from the app. Pay it the way the salon pays its team, then mark it paid in Settings, Money, so they can see it is done.`,
    rows: [['Stylist', name], ['Amount', amount], ...(note ? [['Note', note]] : [])],
    action: appUrl ? { label: 'Open Settings, Money', href: appUrl } : undefined,
  });
}

/**
 * A no-show or late-cancel fee that was approved and did not go through
 * (card on file): to the salon's inbox (the reply-to set in Settings, else
 * the salon's email), so somebody decides whether to try again or waive it.
 * Nothing is retried by itself. No card details at all, not even the brand
 * or last 4: the inbox is shared and forwarded, and the team needs the visit
 * and Stripe's reason, not the card.
 */
export function sendFeeFailedAlert({ ref, client, stylist, kind, amountCents, status, message }, tenant = {}) {
  const shop = shopFrom(tenant);
  const to = shop.replyTo;
  if (!to) return Promise.resolve({ skipped: true });
  const amount = '$' + (amountCents / 100).toFixed(2);
  const what = kind === 'late_cancel' ? 'Late cancel fee' : 'No-show fee';
  const why = status === 'requires_action'
    ? "The client's bank asked them to approve it, and they were not there to."
    : 'Stripe did not take the payment.';
  return send(shop, to, `${what} not charged: ${client || 'a client'} (${ref})`, {
    heading: `${what} was not charged`,
    intro: `${why} Open Settings, Money in the app to try again or waive it. Nothing is tried again by itself.`,
    rows: [
      ['Booking', ref],
      ['Client', client || 'Not on file'],
      ['Stylist', stylist || 'Not on file'],
      ['Fee', what],
      ['Amount', amount],
      ['Stripe said', message || 'No reason given'],
    ],
  });
}

/**
 * A client's card was charged for a fee and nothing could be paid out of it:
 * the fee had been waived, the money came from an earlier attempt, or the
 * charge did not match the fee. Only a person can put that right (a refund
 * from Stripe's dashboard, most likely), so the salon's inbox is told once.
 * The visit and what happened only; never the card.
 */
const PAID_WHY = {
  paid_after_waive: 'The fee had been waived, and the client was charged for it anyway.',
  stale_attempt_paid: 'An earlier try at this fee went through after it was tried again.',
  charge_mismatch: 'The amount Stripe charged does not match the fee.',
};
export function sendFeePaidAlert({ ref, client, stylist, kind, amountCents, code }, tenant = {}) {
  const shop = shopFrom(tenant);
  const to = shop.replyTo;
  if (!to) return Promise.resolve({ skipped: true });
  const amount = '$' + (amountCents / 100).toFixed(2);
  const what = kind === 'late_cancel' ? 'Late cancel fee' : 'No-show fee';
  return send(shop, to, `${what} charged, needs a look: ${client || 'a client'} (${ref})`, {
    heading: `A client was charged and nothing was paid out`,
    intro: `${PAID_WHY[code] || 'The payment could not be matched to its fee.'} Nothing has been paid to the stylist or the salon from it. Check the payment in Stripe and refund the client if they should not have been charged.`,
    rows: [
      ['Booking', ref],
      ['Client', client || 'Not on file'],
      ['Stylist', stylist || 'Not on file'],
      ['Fee', what],
      ['Amount', amount],
    ],
  });
}

/** A card charged for a visit in a way the app cannot place: only a person can put it right, in Stripe. */
export function sendVisitPaymentAlert({ ref, client, stylist, amountCents, why }, tenant = {}) {
  const shop = shopFrom(tenant);
  const to = shop.replyTo;
  if (!to) return Promise.resolve({ skipped: true });
  return send(shop, to, `A visit's payment needs a look: ${client || 'a client'}`, {
    heading: 'A card payment needs checking in Stripe',
    intro: why,
    rows: [
      ['Client', client || 'Not on file'],
      ['Stylist', stylist || 'Not on file'],
      ['Amount', '$' + (Number(amountCents || 0) / 100).toFixed(2)],
      ['Booking', ref],
    ],
  });
}

/**
 * A fee's share (the stylist's, the salon's or the rent) whose send got no
 * answer, and which Stripe now shows with other figures than the app sent,
 * or more than once. Only a person can tell which is right, so the salon's
 * inbox is told once. The visit only; never the card or an account id.
 */
export function sendPayoutCheckAlert({ ref, client, stylist, kind, amountCents, share }, tenant = {}) {
  const shop = shopFrom(tenant);
  const to = shop.replyTo;
  if (!to) return Promise.resolve({ skipped: true });
  const amount = '$' + (Number(amountCents || 0) / 100).toFixed(2);
  const what = kind === 'late_cancel' ? 'Late cancel fee' : 'No-show fee';
  return send(shop, to, `${what} payout needs a look: ${client || 'a client'} (${ref})`, {
    heading: 'A payout needs checking in Stripe',
    intro: `Stripe did not answer when the ${share} of this fee was sent, and it now shows a transfer for it that does not match what the app sent. Nothing more is sent or taken back for it from the app. Check the transfer in Stripe.`,
    rows: [
      ['Booking', ref],
      ['Client', client || 'Not on file'],
      ['Stylist', stylist || 'Not on file'],
      ['Fee', what],
      ['Amount', amount],
      ['Share', share],
    ],
  });
}

/**
 * Stripe refused to take back part of a share after a refund or a lost
 * dispute (the account it went to cannot be debited). The guest's refund
 * stands; what could not come back is owed by whoever holds it, and the
 * salon is told once. Not a guest message, so not in MESSAGES or Email History.
 */
export function sendReversalRefusedAlert({ ref, client, stylist, kind, share, owedCents, owedBy, reason }, tenant = {}) {
  const shop = shopFrom(tenant);
  const to = shop.replyTo;
  if (!to) return Promise.resolve({ skipped: true });
  const amount = '$' + (Number(owedCents || 0) / 100).toFixed(2);
  const what = kind === 'late_cancel' ? 'Late cancel fee' : 'No-show fee';
  const who = { stylist: 'The stylist', salon: 'The salon' }[owedBy] || 'The salon';
  return send(shop, to, `${what} refund: ${amount} could not be taken back (${ref})`, {
    heading: 'Part of a payout could not be taken back',
    intro: `The client's money was given back, but Stripe would not take ${amount} of the ${share} back from the account it was paid to. ${who} still owes it. ${owedBy === 'stylist' ? 'The app takes it from their next fee payout.' : 'Settle it with the platform in Stripe.'}`,
    rows: [
      ['Booking', ref],
      ['Client', client || 'Not on file'],
      ['Stylist', stylist || 'Not on file'],
      ['Fee', what],
      ['Share', share],
      ['Still owed', amount],
      ['Stripe said', reason || 'Refused'],
    ],
  });
}

/**
 * Karen asking for a person (karen-ai.js, alert_salon): a complaint, a
 * consultation, somebody who wants to talk to the salon. Goes to the same
 * inbox as client replies (the reply-to set in Settings, else the salon's
 * email), with the conversation so the team need not ask again. Not a guest
 * message, so not in MESSAGES or Email History.
 */
export function sendKarenAlert({ name, phone, email = '', known, reason, summary, transcript = [] }, tenant = {}) {
  const shop = shopFrom(tenant);
  const to = shop.replyTo;
  if (!to) return Promise.resolve({ skipped: true });
  const who = name || phone || email || 'A client';
  const said = transcript.slice(-10)
    .map((m) => `${m.role === 'user' ? (first(name) === 'there' ? 'Client' : first(name)) : 'Karen'}: ${m.text}`)
    .join('\n');
  return send(shop, to, `Karen needs you: ${who} (${reason})`, {
    heading: 'A client needs a person',
    intro: email
      ? `${who} emailed the salon, and Karen has handed this to you. Please answer them yourself.`
      : `${who} texted Karen, and Karen has handed this to you. Please call or text them back.`,
    rows: [
      ['Name', name || 'Not on file'],
      ['Mobile', phone || 'Unknown'],
      ...(email ? [['Email', email]] : []),
      ['On file', known ? 'Yes, a client of the salon' : 'No, a new number'],
      ['Why', reason],
      ['Summary', summary],
      ...(said ? [['Conversation', said]] : []),
    ],
  });
}

/**
 * Each guest message as data: its subject and what goes in it.
 *
 * Kept apart from sending so the staff app can show the very message a guest
 * receives (Marketing, Automation) rather than a description of it that
 * drifts the first time the wording here changes.
 */
const MESSAGES = {
  confirmation: (appt, shop, zone) => ({
    subject: `You are booked in: ${prettyWhen(appt.starts_at, zone)}`,
    content: {
      heading: `See you soon, ${appt.guest_name.split(' ')[0]}`,
      intro: 'You are all set. Here are your details.',
      rows: detailRows(appt, zone),
      // Add to my calendar is the button now (2026-10-23); changing the
      // booking is a link in the line under it. A service with no length
      // gets no calendar link, so it falls back to the change link rather
      // than to no button at all.
      action: calUrl(appt, shop, zone)
        || { label: 'Reschedule or cancel', href: manageUrl(shop, appt.ref, appt.manage_token) },
      where: shop.addressLines.length ? `We are at ${shop.addressLines.join(', ')}.` : '',
      change: {
        href: manageUrl(shop, appt.ref, appt.manage_token),
        phone: shop.phone,
        phoneHref: shop.phoneHref,
      },
      footnote: 'We just ask for at least 24 hours notice so we can offer the time to another guest.',
    },
  }),
  reschedule: (appt, shop, zone, previousStart) => ({
    subject: `Moved: you are now booked for ${prettyWhen(appt.starts_at, zone)}`,
    content: {
      heading: 'Your appointment has moved',
      // Every send knows the old time. Email history rebuilds a sent one from
      // the log, which does not keep it, and says the rest without it rather
      // than "1 January 1970".
      intro: previousStart
        ? `You were booked for ${prettyWhen(previousStart, zone)}. That is now cancelled and `
          + 'you are booked in at the new time below.'
        : 'Your earlier time is now cancelled and you are booked in at the new time below.',
      rows: detailRows(appt, zone),
      action: { label: 'Reschedule or cancel', href: manageUrl(shop, appt.ref, appt.manage_token) },
      // The old time is already in their calendar, so the new one has to be
      // offered here or they keep the wrong entry.
      secondary: calUrl(appt, shop, zone),
    },
  }),
  cancellation: (appt, shop, zone) => ({
    subject: `Cancelled: ${prettyWhen(appt.starts_at, zone)}`,
    content: {
      heading: 'Your appointment is cancelled',
      intro: 'We have cancelled the appointment below and released the slot. '
        + 'We would love to see you another time.',
      rows: detailRows(appt, zone),
      action: shop.site ? { label: 'Book again', href: shop.site } : undefined,
    },
  }),
  reminder: (appt, shop, zone) => ({
    subject: `Tomorrow: ${prettyWhen(appt.starts_at, zone)}`,
    content: {
      heading: 'See you tomorrow',
      intro: `A quick reminder about your appointment at ${shop.name}. `
        + 'Want to add a treatment while you are here? Olaplex, K18 and deep conditioning '
        + 'pair beautifully with colour, and there is usually time if you mention it when '
        + 'you arrive.',
      rows: detailRows(appt, zone),
      action: { label: 'Reschedule or cancel', href: manageUrl(shop, appt.ref, appt.manage_token) },
      footnote: 'If you cannot make it, please tell us as soon as you can so we can offer '
        + 'the slot to someone else.',
    },
  }),

  // ---- M4 to M11: queued rather than immediate (see scheduled.js) --------
  //
  // Each takes the same (appt, shop, zone) as the four above, so the queue can
  // render any of them without knowing which it holds. Where a module has
  // several touches they are separate kinds -- no_show_1, no_show_2 -- rather
  // than one template with a counter, because the queue stores the kind and
  // Marketing should count them apart.

  /** M4 New Guest Welcome: their first ever booking, shortly after it. */
  welcome_new: (appt, shop, zone) => ({
    subject: `Your first visit to ${shop.name}`,
    content: {
      heading: `Welcome, ${first(appt.guest_name)}`,
      intro: 'We are looking forward to meeting you. Here is what to expect on your first visit, '
        + 'so none of it is a surprise.',
      rows: detailRows(appt, zone),
      action: { label: 'Reschedule or cancel', href: manageUrl(shop, appt.ref, appt.manage_token) },
      secondary: calUrl(appt, shop, zone),
      steps: {
        title: 'Before you come',
        items: [
          {
            title: 'Arrive a few minutes early',
            text: 'There is free parking outside, and it gives us time to talk properly before we start.',
          },
          {
            title: 'Bring photos if you have them',
            text: 'Pictures of what you like, and of colour you have had before, tell us more than words do.',
          },
          {
            title: 'Tell us your hair history',
            text: 'Box colour, bleach, keratin, anything in the last year. It changes what is safe to '
              + 'do, and we would rather know before anything is mixed.',
          },
        ],
      },
      footnote: `Any questions before you come, call us${shop.phone ? ` on ${shop.phone}` : ''}.`,
    },
  }),

  /** M5 No-Show Recovery, first touch. */
  no_show_1: (appt, shop, zone) => ({
    subject: 'We missed you today',
    content: {
      heading: `We missed you, ${first(appt.guest_name)}`,
      intro: 'You were booked in with us today and we did not see you. No hard feelings, things '
        + 'come up. Would you like to find another time?',
      rows: detailRows(appt, zone),
      action: shop.site ? { label: 'Book another time', href: shop.site } : undefined,
      footnote: 'If something went wrong at our end we would genuinely like to know. '
        + `Call us${shop.phone ? ` on ${shop.phone}` : ''} and tell us.`,
    },
  }),

  /** M5 second touch, a few days later. */
  no_show_2: (appt, shop) => ({
    subject: 'Still happy to see you',
    content: {
      heading: 'Your chair is still here',
      intro: `We had ${appt.service_name} held for you with ${appt.stylist_name}. Whenever you are `
        + 'ready, we will find you another time.',
      rows: [],
      action: shop.site ? { label: 'Pick a new time', href: shop.site } : undefined,
    },
  }),

  /** M6 Late Cancellation: inside 24 hours, so the slot could not be refilled. */
  late_cancel: (appt, shop, zone) => ({
    subject: 'Your appointment is cancelled',
    content: {
      heading: `Thanks for letting us know, ${first(appt.guest_name)}`,
      intro: 'We have cancelled the appointment below. Cancellations this close to the time are '
        + 'hard for us to fill, so as much notice as you can give really helps. No charge either way.',
      rows: detailRows(appt, zone),
      action: shop.site ? { label: 'Book another time', href: shop.site } : undefined,
    },
  }),

  /** M7 Post-Visit Check-In, the same day. */
  post_visit: (appt, shop) => ({
    subject: 'How do you love it?',
    content: {
      heading: `How is it looking, ${first(appt.guest_name)}?`,
      intro: `You were in with ${appt.stylist_name}. We would love to know how you are getting on `
        + 'with it now you have lived in it a little.',
      rows: [],
      action: shop.phone ? { label: 'Tell us', href: shop.phoneHref } : undefined,
      footnote: 'If anything is not right, say so and we will put it right. We would much rather '
        + 'hear it from you than not hear it at all.',
    },
  }),

  /** M7 second touch: aftercare. */
  aftercare: (appt, shop) => ({
    subject: 'Making it last',
    content: {
      heading: 'Looking after it',
      intro: 'A few things that keep colour and condition looking the way they did when you left.',
      rows: [],
      steps: {
        title: 'The short version',
        items: [
          {
            title: 'Wait 48 hours before washing',
            text: 'Colour is still settling. Washing it too soon is the quickest way to lose it.',
          },
          {
            title: 'Cooler water, gentler shampoo',
            text: 'Hot water opens the cuticle and lifts colour out. Sulphate-free keeps it in.',
          },
          {
            title: 'Heat protection every time',
            text: 'Before straighteners or a dryer, without exception. It is the difference between '
              + 'hair that lasts and hair that snaps.',
          },
        ],
      },
      footnote: 'Ask us next time about Olaplex, K18 or deep conditioning if you would like it to '
        + 'hold longer between visits.',
    },
  }),

  /** M8 Review Request, after a visit with no open issue. */
  review_ask: (appt, shop) => ({
    subject: `How did we do, ${first(appt.guest_name)}?`,
    content: {
      heading: 'Would you tell someone else?',
      intro: `If you were happy with ${appt.stylist_name}, a short review helps other people in `
        + 'Valrico find us. It takes about a minute and it makes a real difference to a salon our size.',
      rows: [],
      action: shop.reviewUrl ? { label: 'Leave a review', href: shop.reviewUrl } : undefined,
      footnote: 'If anything was less than you hoped for, reply to this instead and we will sort it.',
    },
  }),

  /** M9 Rebook: the service is about due and nothing is in the diary. */
  rebook_due: (appt, shop) => ({
    subject: 'Time for a refresh?',
    content: {
      heading: `Due about now, ${first(appt.guest_name)}`,
      intro: `It has been a while since your ${appt.service_name} with ${appt.stylist_name}. To keep `
        + 'it looking the way it did, now is about the right time.',
      rows: [],
      action: shop.site ? { label: 'Book your next visit', href: shop.site } : undefined,
    },
  }),

  /** M10 New Guest Second Visit: first visit done, nothing booked since. */
  second_visit: (appt, shop) => ({
    subject: 'Come back and see us',
    content: {
      heading: `Thanks for trying us, ${first(appt.guest_name)}`,
      intro: `We hope you liked what ${appt.stylist_name} did. The second visit is when a stylist `
        + 'really starts to know your hair, so we would love to see you again.',
      rows: [],
      action: shop.site ? { label: 'Book again', href: shop.site } : undefined,
    },
  }),

  /** M11 Lapsed Guest Win-Back: nobody has seen them in a long time. */
  win_back: (appt, shop) => ({
    subject: 'It has been a while',
    content: {
      heading: `We have missed you, ${first(appt.guest_name)}`,
      intro: 'It has been a while since we saw you at the salon. Nothing to read into it, we just '
        + 'wanted to say the chair is still here whenever you want it.',
      rows: [],
      action: shop.site ? { label: 'Book a time', href: shop.site } : undefined,
      footnote: 'If you have found somewhere you like better that is completely fine and you can '
        + 'ignore this. If something put you off, we would really like to know what.',
    },
  }),
};

export const MESSAGE_KINDS = Object.keys(MESSAGES);

/**
 * Whether this salon has switched an automation off, from Marketing.
 *
 * Off rather than on, so a salon that has never touched the switches has
 * everything running, and a message kind added later is on by default rather
 * than silently dark. A tenant row loaded before migration 024 has no column
 * at all, which reads as undefined and therefore as on.
 */
export function automationOn(kind, tenant = {}) {
  const off = tenant.automations_off;
  return !(Array.isArray(off) && off.includes(kind));
}

/**
 * Resend's id on a logged row (060), so its bounce webhook finds it. Its own
 * statement after the insert, best-effort: a database without 060 keeps
 * logging exactly as before.
 */
async function keepProviderId(rowId, providerId) {
  if (!rowId || !providerId) return;
  await query('UPDATE message_sends SET provider_id = $2::text WHERE id = $1', [rowId, providerId])
    .catch((err) => { if (err.code !== '42703') console.warn('message_sends provider id', err.message); });
}

/**
 * Write down that a guest was emailed.
 *
 * Best-effort, like the sending itself: the message has already left, and
 * failing the caller because a log row would not insert would turn a
 * delivered confirmation into a 500 and, upstream, a lost booking. A missing
 * table (migration 024 not yet run against this database) lands here too,
 * which is deliberate -- the feature is a count on a page, and it is not
 * worth taking the booking path down for.
 */
async function record(kind, appt, tenant, { subject = null, status = 'sent', error = null, providerId = null } = {}) {
  if (!tenant?.id) return;
  const base = [tenant.id, kind, appt.id ?? null, appt.guest_name ?? null, appt.guest_email];
  try {
    // With its subject, whether it went, and the client (037), so their
    // Activity lists every email they were sent, failed ones included.
    const { rows } = await query(
      `INSERT INTO message_sends (tenant_id, kind, appointment_id, to_name, to_email,
                                  subject, status, error, contact_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               COALESCE($9::uuid, (SELECT contact_id FROM appointments WHERE id = $3::uuid)))
       RETURNING id`,
      [...base, subject, status, error ? String(error).slice(0, 500) : null, appt.contact_id ?? null],
    );
    await keepProviderId(rows[0]?.id, providerId);
  } catch (err) {
    // A database without 037: the row as it was always written, for a sent
    // one (a failure was never logged before it).
    if (err.code === '42703' && status === 'sent') {
      await query(
        `INSERT INTO message_sends (tenant_id, kind, appointment_id, to_name, to_email)
         VALUES ($1, $2, $3, $4, $5)`, base,
      ).catch((e) => console.warn('message_sends insert failed', kind, e.message));
      return;
    }
    console.warn('message_sends insert failed', kind, err.message);
  }
}

/**
 * Whether the stylist of this visit switched the automation off for their
 * own clients (048, asked for 2026-11-04). The salon's switch still decides
 * first; this only takes away. Read by the appointment, so queued messages
 * (scheduled.js) obey it too. A database without the column, or a visit with
 * no stylist login, reads as on.
 */
async function stylistOptedOut(kind, appt) {
  if (!appt?.id) return false;
  try {
    const { rows } = await query(
      `SELECT $2::text IN (SELECT jsonb_array_elements_text(COALESCE(to_jsonb(u) -> 'automations_off', '[]'::jsonb))) AS off
         FROM appointments a
         JOIN stylists s ON s.id = a.stylist_id
         JOIN staff_users u ON u.id = s.staff_user_id
        WHERE a.id = $1::uuid`,
      [appt.id, kind],
    );
    return rows[0]?.off === true;
  } catch {
    return false;
  }
}

async function sendMessage(kind, appt, tenant, extra) {
  const shop = shopFrom(tenant);
  if (!automationOn(kind, tenant)) return { skipped: true, off: true };
  if (await stylistOptedOut(kind, appt)) return { skipped: true, off: true, stylistOff: true };
  // The text of the same kind, to a client who agreed to texts (sms-notify.js).
  // First, and never throwing, so a guest with no email still gets it and a
  // refused email does not stop it.
  const texted = await textGuest(kind, appt, tenant);
  if (!appt.guest_email) return { skipped: true, noEmail: true, texted: Boolean(texted.texted) };
  const { subject, content } = MESSAGES[kind](appt, shop, shop.timezone, extra);
  let out;
  try {
    out = await send(shop, appt.guest_email, subject, content);
  } catch (err) {
    // Refused by the provider: on the client's record as failed, with why,
    // and the caller still hears about it as before.
    await record(kind, appt, tenant, { subject, status: 'failed', error: err.message });
    throw err;
  }
  if (out.sent) await record(kind, appt, tenant, { subject, providerId: out.id });
  return out;
}

/**
 * Send any message kind by name, for the queue (scheduled.js), which holds
 * the kind as data and cannot call a named helper per module.
 *
 * Goes through sendMessage like everything else, so a queued message obeys
 * the same switch and is logged the same way as an immediate one.
 */
export function sendKind(kind, appt, tenant = {}, extra) {
  if (!MESSAGES[kind]) return Promise.resolve({ skipped: true, unknown: true });
  return sendMessage(kind, appt, tenant, extra);
}

/**
 * An email the team wrote to a client from their profile (asked for
 * 2026-10-31): the subject and words they typed, in the salon's layout, from
 * the same sender with replies to the salon's inbox, signed by them. Kept in
 * message_sends with its words (039), so the client's Activity lists it and
 * opens it again. Throws if the provider refuses; the failure is logged too.
 */
export function staffEmailContent({ subject, text, toName, fromName }) {
  const hello = toName ? `Hi ${first(toName)},\n\n` : '';
  return {
    subject,
    content: { heading: subject, intro: `${hello}${text}${fromName ? `\n\n${fromName}` : ''}`, rows: [] },
  };
}

export async function sendStaffEmail({ to, toName, subject, text, fromName, contactId }, tenant = {}) {
  const shop = shopFrom(tenant);
  const { content } = staffEmailContent({ subject, text, toName, fromName });
  const log = async (status, error = null, providerId = null) => {
    try {
      const { rows } = await query(
        `INSERT INTO message_sends (tenant_id, kind, appointment_id, to_name, to_email, subject, status, error, contact_id, body)
         VALUES ($1::uuid, 'direct', NULL, $2::text, $3::text, $4::text, $5::text, $6::text, $7::uuid, $8::text)
         RETURNING id`,
        [tenant.id, toName || null, to, subject, status, error ? String(error).slice(0, 500) : null, contactId || null,
          JSON.stringify({ text, fromName: fromName || null })],
      );
      await keepProviderId(rows[0]?.id, providerId);
    } catch (err) {
      console.warn('message_sends insert failed', 'direct', err.message);
    }
  };
  let out;
  try {
    out = await send(shop, to, subject, content);
  } catch (err) {
    await log('failed', err.message);
    throw err;
  }
  if (out.sent) await log('sent', null, out.id);
  return out;
}

export function sendConfirmation(appt, tenant = {}) { return sendMessage('confirmation', appt, tenant); }
export function sendReschedule(appt, previousStart, tenant = {}) { return sendMessage('reschedule', appt, tenant, previousStart); }
export function sendCancellation(appt, tenant = {}) { return sendMessage('cancellation', appt, tenant); }
export function sendReminder(appt, tenant = {}) { return sendMessage('reminder', appt, tenant); }

/**
 * A message exactly as it would go out, without sending it: same subject,
 * same HTML, same sender. The appointment is whatever the caller supplies,
 * usually a sample, since a preview must not need a real guest.
 */
export function previewStaffEmail({ subject, text, toName, fromName }, tenant = {}) {
  const shop = shopFrom(tenant);
  const { content } = staffEmailContent({ subject, text, toName, fromName });
  return {
    from: fromFor(shop),
    replyTo: shop.replyTo || null,
    subject,
    html: layout(content, shop),
    text: plain(content, shop),
  };
}

export function previewMessage(kind, appt, tenant = {}, extra) {
  if (!MESSAGES[kind]) return null;
  const shop = shopFrom(tenant);
  const { subject, content } = MESSAGES[kind](appt, shop, shop.timezone, extra);
  return {
    from: fromFor(shop),
    replyTo: shop.replyTo || null,
    subject,
    html: layout(content, shop),
    text: plain(content, shop),
  };
}
