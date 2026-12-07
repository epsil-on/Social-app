// Fetches a picture from an allowed free stock photo site so the app can download it
// or put it in a story (those sites do not allow other websites to read their files).
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
import { createClient } from 'npm:@supabase/supabase-js@2';
const ALLOWED = new Set(['cdn.stocksnap.io', 'images.rawpixel.com']);
const MAX = 15 * 1024 * 1024;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: CORS });
  // Only people signed in to Lumen may use the relay
  const auth = req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return new Response('Sign in first', { status: 401, headers: CORS });
  const client = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } } });
  const { data: { user } } = await client.auth.getUser();
  if (!user) return new Response('Sign in first', { status: 401, headers: CORS });
  let url: URL;
  try { url = new URL((await req.json()).url); } catch { return new Response('Bad request', { status: 400, headers: CORS }); }
  if (url.protocol !== 'https:' || !ALLOWED.has(url.hostname)) return new Response('This site is not allowed', { status: 403, headers: CORS });
  const r = await fetch(url, { redirect: 'error', headers: { 'user-agent': 'Lumen image relay' } }).catch(() => null);
  if (!r || !r.ok) return new Response('Could not get the picture', { status: 502, headers: CORS });
  const type = (r.headers.get('content-type') || '').split(';')[0];
  if (!type.startsWith('image/')) return new Response('Not a picture', { status: 415, headers: CORS });
  const len = Number(r.headers.get('content-length') || 0);
  if (len > MAX) return new Response('Picture too large', { status: 413, headers: CORS });
  const buf = await r.arrayBuffer();
  if (buf.byteLength > MAX) return new Response('Picture too large', { status: 413, headers: CORS });
  return new Response(buf, { headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'private, max-age=3600' } });
});
