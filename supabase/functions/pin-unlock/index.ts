// Salonzoft · terminal PIN unlock & quick user switch (Supabase Edge Function, Deno).
//
// Called from the Lock Screen with the terminal's current Supabase JWT:
//   POST /functions/v1/pin-unlock
//   Authorization: Bearer <user_jwt>
//   Body: { tenant_id: string, branch_id?: string | null, pin: string }
//
// Security:
//   1. Verifies the caller's JWT via GoTrue (`auth.getUser()`).
//   2. Calls service-role RPC `resolve_pin_login`, which checks that:
//      - the caller is an active member of `tenant_id` (authorized terminal),
//      - failed attempts are under the per-tenant rate limit,
//      - `pin` matches an active member of the SAME tenant, and
//      - if `branch_id` is set, that member has access to the SAME branch.
//   3. If the PIN belongs to a different user, generates a one-time magic-link
//      `hashed_token` (no email sent) so the client can call `auth.verifyOtp`
//      and switch directly into that user's full Supabase session.
import { createClient } from 'npm:@supabase/supabase-js@2.49.1';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const env = (k: string) => Deno.env.get(k) ?? '';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);

  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    return json({ code: 'UNAUTHENTICATED', message: 'Sign in first' }, 401);
  }

  const supabaseUrl = env('SUPABASE_URL');
  const anonKey = env('SUPABASE_ANON_KEY');
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY');

  // Verify the locked terminal's current session JWT.
  const callerClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false },
    global: { headers: { Authorization: authHeader } },
  });
  const { data: userData, error: userErr } = await callerClient.auth.getUser();
  if (userErr || !userData?.user) {
    return json({ code: 'UNAUTHENTICATED', message: 'Session expired. Please sign in again.' }, 401);
  }

  let body: { tenant_id?: string; branch_id?: string | null; pin?: string };
  try {
    body = await req.json();
  } catch {
    return json({ code: 'INVALID_REQUEST', message: 'Invalid JSON body' }, 400);
  }

  const tenantId = (body.tenant_id ?? '').trim();
  const branchId = body.branch_id ? String(body.branch_id).trim() : null;
  const pin = (body.pin ?? '').trim();

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const { data: resolved, error: rpcErr } = await admin.rpc('resolve_pin_login', {
    p_tenant_id: tenantId,
    p_actor_user_id: userData.user.id,
    p_pin: pin,
    p_branch_id: branchId || null,
  });

  if (rpcErr || !resolved) {
    const raw = rpcErr?.message ?? 'INVALID_PIN';
    const match = raw.match(/\b(PIN_RATE_LIMITED|PIN_WRONG_BRANCH|INVALID_PIN|FORBIDDEN)\b/);
    const code = match ? match[1] : 'INVALID_PIN';
    const status = code === 'PIN_RATE_LIMITED' ? 429 : code === 'FORBIDDEN' ? 403 : 400;
    return json({ code, message: raw }, status);
  }

  if (resolved.same_user) {
    return json({ same_user: true });
  }

  // Generate a one-time OTP token hash for the target user (no email is sent).
  const { data: linkData, error: linkErr } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email: resolved.email,
  });
  const tokenHash = linkData?.properties?.hashed_token;
  if (linkErr || !tokenHash) {
    console.error('generateLink failed', linkErr?.message);
    return json({ code: 'AUTH_SWITCH_FAILED', message: 'Could not switch user session' }, 500);
  }

  return json({ same_user: false, token_hash: tokenHash });
});
