// synergysalon.com/ shows the "Coming Soon" page (coming-soon.html) for now.
// The real homepage, index.html, is left exactly as it was: to bring it back,
// delete this file (and coming-soon.html if it is no longer wanted).
//
// A vercel.json rewrite cannot do this, because a file (index.html) always
// wins over a rewrite. Only the bare address on the public domain is changed:
// app.synergysalon.com, the API and every other page are untouched.

export const config = { matcher: '/' };

export default function middleware(request) {
  const url = new URL(request.url);
  if (url.hostname !== 'synergysalon.com') return;
  return new Response(null, {
    headers: { 'x-middleware-rewrite': new URL('/coming-soon', url).toString() },
  });
}
