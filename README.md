# Lumen - social app (PWA + Supabase)

Feed, posts, reels, stories, notes, DMs (unread / requests / groups), locked chats,
ghost mode, notifications, period tracker, chat fonts and themes.

## Run it
The repository root is a static site with no build step. Host it on any HTTPS static host
(GitHub Pages, Netlify, Cloudflare Pages, Vercel). HTTPS is required for install,
the microphone and the offline shell.

Local test: `python3 -m http.server 8080` then open http://localhost:8080

## Supabase
- Project: social-app (ssurgdkdkefpqqvbbnxd). The schema in `supabase/schema.sql` is already applied.
- Auth > URL Configuration: set Site URL to the address where you host the app and add it
  to Redirect URLs, so confirmation and password-reset emails point to the right place.
- Email confirmation is on by default. The built-in email sender is rate-limited; add
  your own SMTP in Auth settings before inviting many people.

## Settings
`js/config.js` holds the project URL, the publishable key (safe in the browser,
access is enforced by Row Level Security) and the app name.
