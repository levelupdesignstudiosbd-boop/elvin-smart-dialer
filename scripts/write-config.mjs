// Netlify build step: writes web/config.js from environment variables. These values are public by design
// (the anon key is protected by the database's locked-down RPCs); never put the service-role key here.
import { writeFileSync } from 'node:fs';
import { env as get } from './env.mjs';

const supabaseUrl = get('SUPABASE_URL').replace(/\/+$/, '');
const supabaseAnonKey = get('SUPABASE_ANON_KEY');
const emailDomain = get('AUTH_EMAIL_DOMAIN', 'elvindialer.com');

if (!/^https:\/\/[a-z0-9-]+\.supabase\.(co|in)$/i.test(supabaseUrl) || !supabaseAnonKey) {
  console.error('Set SUPABASE_URL (https://<project>.supabase.co) and SUPABASE_ANON_KEY (the anon/publishable key) in Netlify > Site settings > Environment variables.');
  process.exit(1);
}
if (supabaseAnonKey.startsWith('sb_secret_') || /service_role/i.test(supabaseAnonKey) || (supabaseAnonKey.split('.')[1] && /service_role/.test(Buffer.from(supabaseAnonKey.split('.')[1], 'base64').toString()))) {
  console.error('SUPABASE_ANON_KEY looks like a service-role key. Refusing to publish it to the browser.');
  process.exit(1);
}
writeFileSync('web/config.js', `window.ELVIN_CONFIG = ${JSON.stringify({ supabaseUrl, supabaseAnonKey, emailDomain })};\n`);
console.log('web/config.js written for', supabaseUrl);
