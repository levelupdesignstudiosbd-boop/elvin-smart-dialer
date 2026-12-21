// Tiny .env reader shared by the scripts (real environment variables win over the file).
import { readFileSync, existsSync } from 'node:fs';

const fromFile = {};
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) fromFile[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
export const env = (key, fallback = '') => process.env[key] || fromFile[key] || fallback;
