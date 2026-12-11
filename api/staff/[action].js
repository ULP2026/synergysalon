/**
 * Every staff endpoint, behind one serverless function.
 *
 * Vercel's Hobby plan allows twelve functions per deployment and one file
 * under api/ becomes one function, so ten separate staff endpoints took the
 * whole project over the limit: the build succeeded and the deploy was
 * refused. A dynamic segment collapses them into a single function while
 * keeping the URLs exactly as they were.
 *
 * The handlers live under _routes/ because Vercel ignores paths beginning
 * with an underscore, which is what stops them becoming functions again.
 *
 * vercel.json gives this function 60 seconds (JSON holds no comment, so the
 * reason is here): Stripe's webhook settles a fee in several Stripe calls of
 * up to 20 seconds each, and a run cut off at the default limit leaves its
 * event unfinished until Stripe sends it again (stripe-hook.js).
 */
import { json } from '../_lib/http.js';

import appointment from './_routes/appointment.js';
import availability from './_routes/availability.js';
import book from './_routes/book.js';
import bookingCalendars from './_routes/booking-calendars.js';
import business from './_routes/business.js';
import calendars from './_routes/calendars.js';
import centro from './_routes/centro.js';
import checkout from './_routes/checkout.js';
import clock from './_routes/clock.js';
import contacts from './_routes/contacts.js';
import diary from './_routes/diary.js';
import home from './_routes/home.js';
import login from './_routes/login.js';
import invite from './_routes/invite.js';
import karen from './_routes/karen.js';
import karenMail from './_routes/karen-mail.js';
import karenSms from './_routes/karen-sms.js';
import logout from './_routes/logout.js';
import me from './_routes/me.js';
import money from './_routes/money.js';
import payroll from './_routes/payroll.js';
import profile from './_routes/profile.js';
import requestAccess from './_routes/request-access.js';
import reset from './_routes/reset.js';
import stripe from './_routes/stripe.js';
import stripeHook from './_routes/stripe-hook.js';
import team from './_routes/team.js';

const ROUTES = {
  appointment,
  availability,
  book,
  'booking-calendars': bookingCalendars,
  business,
  calendars,
  centro,
  checkout,
  clock,
  contacts,
  diary,
  home,
  login,
  invite,
  karen,
  'karen-mail': karenMail,
  'karen-sms': karenSms,
  'karen-voice': karenSms,
  logout,
  me,
  money,
  payroll,
  profile,
  'request-access': requestAccess,
  reset,
  stripe,
  // Stripe's webhook: never reads req.body here, or its raw bytes are gone.
  'stripe-hook': stripeHook,
  team,
};

export default async function handler(req, res) {
  // Vercel supplies the dynamic segment, but a direct invocation may not, so
  // fall back to the last path segment.
  const fromQuery = req.query?.action;
  const action = typeof fromQuery === 'string' && fromQuery
    ? fromQuery
    : new URL(req.url, 'http://localhost').pathname.split('/').filter(Boolean).pop();

  const route = Object.prototype.hasOwnProperty.call(ROUTES, action) ? ROUTES[action] : null;
  if (!route) return json(res, 404, { error: 'Not found' });

  return route(req, res);
}
