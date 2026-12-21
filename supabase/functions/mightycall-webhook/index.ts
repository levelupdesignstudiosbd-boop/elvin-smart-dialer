// Optional MightyCall webhook receiver (was doPost in Apps Script). Register: <functions-url>/mightycall-webhook?key=<MIGHTYCALL_WEBHOOK_SECRET>
import { createClient } from 'npm:@supabase/supabase-js@2';

const svc = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

// Constant-time compare so the secret cannot be guessed byte by byte.
function same(a: string, b: string) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

Deno.serve(async (req) => {
  const secret = Deno.env.get('MIGHTYCALL_WEBHOOK_SECRET') ?? '';
  const key = new URL(req.url).searchParams.get('key') ?? '';
  if (!secret || !same(key, secret)) return new Response('Unauthorized', { status: 401 });
  try {
    const e = await req.json().catch(() => ({}));
    const body = e.Body ?? {};
    const { error } = await svc.from('call_events').insert({
      event_id: e.Guid ?? '', call_id: e.CallId ?? body.Id ?? '', event_ts: e.Timestamp ?? '',
      event_type: e.EventType ?? 'Webhook Validation', from_number: body.From ?? '', to_number: body.To ?? '',
      extension: body.Extension ?? '', call_duration: String(e.CallDuration ?? ''),
      system_disposition: e.SystemDisposition ?? '', agent_disposition: e.AgentDisposition ?? '',
    });
    if (error) console.error('[webhook]', error.message);
  } catch (err) {
    console.error('[webhook]', (err as Error).message);
  }
  return new Response('OK'); // always 200 so MightyCall does not retry-storm on a bad payload
});
