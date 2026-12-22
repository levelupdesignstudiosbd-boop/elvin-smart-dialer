# Elvin Smart Dialer 3.0

The same dialer your team already uses, rebuilt on **Supabase** (database, auth, secure API), served from **Netlify**, with **Google Sheets kept as your backup and lead-intake sheet**. New in this version: a **Supervisor tab** where a supervisor assigns which MightyCall numbers each person dials *from*.

```
Browser (Netlify, static)
  ├─ database work ───────► Supabase Postgres RPCs   (queue, outcomes, undo, notes: locked behind login)
  └─ needs a secret ──────► Supabase Edge Function `api`  ──► MightyCall · Deepgram · Groq
                                         │
                              Google Sheets (backup out, new leads in)
Chrome extension 2.4.0 ◄──► the dashboard tab (Answer / Hang Up / live transcript, unchanged)
```

## What stayed exactly the same
Queue logic (New Dialing = blank status, Voicemail Dialing = any voicemail status, circular, DNC respected) · company/owner number picker and colour dots · Dial → Answer → Hang Up via the extension · outcomes (Voicemail 1-3, Wrong Number, Send Email 1-3, Booking, Not Interested) · notes autosave · live transcript + AI call description · **Undo** (restores the pre-call values) · keyboard shortcuts (Alt+Shift+D/R/Z/S/T) · day/night theme · per-person lead lists.

## What is new
| | |
|---|---|
| **Supervisor tab** | Visible to supervisors and admins only. Tick the business numbers each person may use, or switch on *All numbers*. Saved instantly; agents only see, and the server only lets them dial from, their assigned numbers. Also: Sheets import/backup buttons and a one-click system check. |
| **Real accounts** | Supabase Auth with hashed passwords, automatic session refresh, instant disable. |
| **Safer data** | Every table is locked; the browser can only call purpose-built functions scoped to the signed-in person. The API keys never reach the browser. |
| **Faster** | Queue and saves are single database calls, no spreadsheet scanning. |
| **Double-dial guard** | A 30-second server-side lock per lead (the old script used a global lock). |
| **Redesign** | Soft-structuralism design system (double-bezel cards, floating island nav, light/dark), self-hosted fonts and icons. |

## Setup (about 45 minutes)

You need: a free Supabase project, a GitHub account, a Netlify account, Node 20+, and the [Supabase CLI](https://supabase.com/docs/guides/cli).

### 1. Database
1. Create a project at supabase.com. Note the **Project URL**, the **anon/publishable key**, and the **service_role key** (Project Settings → API).
2. `supabase login` then `supabase link --project-ref <YOUR-REF>` then `supabase db push` (applies `supabase/migrations/…_init.sql`). Or paste that file into the SQL editor and run it.
3. **Authentication → Sign In / Providers**: turn **off** "Allow new users to sign up". Accounts are created by you only.

### 2. Google Sheets access (backup + lead import)
1. Google Cloud Console → create a project → enable **Google Sheets API** → IAM → Service accounts → create one → Keys → **Add key → JSON**.
2. Open your Auto Dialing sheet → **Share** → add the service account's `client_email` as **Editor**.
3. Keep the tab names the same as today (`Sheet1`, `Arslan`, `Ali Zain`, `Mahnoor`). They map to each person's lead list.

### 3. Secrets and the API
```bash
cp supabase/.env.example supabase/.env      # then fill it in
supabase secrets set --env-file supabase/.env
supabase functions deploy api
supabase functions deploy mightycall-webhook   # optional, only if you use the MightyCall webhook
```
`GOOGLE_SERVICE_ACCOUNT_JSON` must be the whole key file on one line. `GOOGLE_SHEET_ID` is the long id in your sheet's URL. Per-person MightyCall keys go in as `MIGHTYCALL_USER_KEY_<USERNAME>` (e.g. `MIGHTYCALL_USER_KEY_ARSLAN`), the same keys you had in Script Properties.

### 4. People
**No command line?** Add each person under Supabase → Authentication → Users (email `username@elvindialer.com`, your chosen password, tick *Auto Confirm User*), then paste `supabase/setup-team.sql` into the SQL Editor and Run. Prefer the command line? Use the script below.

```bash
cp .env.example .env     # fill SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (this file never leaves your computer)
npm install
npm run users -- seed    # creates Saif, Muq, Arslan, Ali Zain, Mahnoor with random temporary passwords
```
The old passwords cannot be carried over (they were one-way hashes), so each person gets a temporary password to start with; `npm run users -- reset arslan` issues a new one. More: `add`, `disable`, `enable` (run `npm run users` for usage).

### 5. First sign-in and lead import
Open the site (step 6), sign in as **Muq**, open **Supervisor**:
1. **System check → Run**: every row should be green (MightyCall, Sheets…).
2. **Import new leads**. Every existing row in your tabs is copied into Supabase, and a `Lead ID` column is added at the end of each tab.
3. Tick numbers for each agent and **Save**. (Migrating from the old script? Your previous assignments are in the `DIALER_USER_CALLER_IDS_JSON` script property; re-create them here, or run `npm run users -- assign arslan +13055550000 +13055550001`.)

### 6. GitHub + Netlify
```bash
git init && git add . && git commit -m "Elvin Smart Dialer 3.0"
git branch -M main && git remote add origin https://github.com/<you>/elvin-smart-dialer.git && git push -u origin main
```
Netlify → **Add new site → Import from Git** → pick the repo. Build settings come from `netlify.toml`. Under **Site configuration → Environment variables** add:

| Variable | Value |
|---|---|
| `SUPABASE_URL` | your Project URL |
| `SUPABASE_ANON_KEY` | the **anon / publishable** key only |
| `AUTH_EMAIL_DOMAIN` | `elvindialer.com` (see note) |

Deploy. Then lock the API to your site: `supabase secrets set ALLOWED_ORIGINS=https://<your-site>.netlify.app`.

> **Auth email domain.** Usernames are stored as `username@<AUTH_EMAIL_DOMAIN>` (no email is ever sent). The default domain is `elvindialer.com`; if Supabase rejects the address format, use any domain-looking value (e.g. `yourcompany.com`) consistently in the emails, `supabase/setup-team.sql`, and the `AUTH_EMAIL_DOMAIN` variable in Netlify.

### 7. Chrome extension 2.4.0
`extension/` is the same bridge with Netlify support. In `chrome://extensions` → **Load unpacked** (or **Reload** if already loaded) → open the dashboard → click the extension icon → **Pair this dashboard** → reload the tab. Pairing is tied to the exact site address. Using a custom domain? See the note at the top of `extension/README.md`.

### 8. Optional
* **Automatic sync**: this live project imports new and changed Sheet rows every 15 seconds and backs up dashboard edits every minute. `supabase/cron.sql.example` is an optional 10-minute combined fallback for a separate installation.
* **MightyCall webhook**: register `https://<ref>.supabase.co/functions/v1/mightycall-webhook?key=<MIGHTYCALL_WEBHOOK_SECRET>`. Events land in the `call_events` table and the `CallEvents` tab.

## How the Google Sheet works now
**Supabase is the live database. The Sheet is a mirror and your lead-intake form.**
* **Add or edit leads**: add new rows with `Lead ID` empty, or edit existing Sheet rows. Imports and the open dashboard queue refresh every 5 seconds. If a Lead ID is cleared, the importer recovers the existing row by its phone and company/contact identity instead of creating a duplicate. Sheet edits are accepted only when the database copy has no unsynced app changes.
* **Backup**: dashboard edits are written back to each Sheet row every minute, matched by `Lead ID`, so sorting or inserting rows is safe. Columns *you* add to the tab are never touched.
* **Conflict rule**: unsynced dashboard changes take priority over Sheet edits. Once the dashboard change has been backed up, a later Sheet edit can update the dashboard again.
* **Disaster recovery**: if the database were ever lost, Import re-creates every row from the Sheet with its original ID, statuses and attempts.

## Differences you should know about
* Phone colours are stored in the database (and mirrored as JSON in the `Phone Number Colors` column), but cell text is no longer *painted* in the Sheet.
* The hidden `_DialerUndo` tab is obsolete (Undo lives in the database). Safe to delete.
* The unused Apps Script helpers (`getNextLead`, `getPublicConfig`, `test*` functions) were not ported. **System check** replaces the `test*` functions.
* A latent bug was fixed: the number-based call matching compared `202-555-0101` to `+12025550101` as different, and a new call now clears the previous call's ID.

## Development
```bash
npm install
npm test                 # unit + UI tests (the UI tests need a local Postgres: set PGHOST/PGUSER, psql on PATH)
npm run test:sql         # about 100 SQL assertions against the real migration
deno check supabase/functions/api/index.ts
npm run build            # writes web/config.js from .env, then open web/index.html via any static server
```
What the tests cover: queue ordering and wrap-around, per-agent isolation, locked tables, dial lock and double-dial, undo, validation, supervisor permissions; E.164 parity between JS and SQL; MightyCall client; Sheets import/push including re-sorted rows; and a full browser-less run of the real UI (sign-in → dial → outcome → undo → supervisor assignment) against the real SQL.

## Troubleshooting
| Symptom | Fix |
|---|---|
| "This deployment is not configured" | `SUPABASE_URL` / `SUPABASE_ANON_KEY` missing in Netlify, then redeploy. |
| Profile list empty on the login screen | Run `npm run users -- seed`. |
| "No caller IDs have been assigned…" | Supervisor tab → tick numbers for that person. |
| "Add the secret MIGHTYCALL_USER_KEY_…" | `supabase secrets set MIGHTYCALL_USER_KEY_<NAME>=…` |
| Extension pill says *Pair dashboard* | Click the extension icon on the dashboard tab → Pair; reload. |
| Sheets row "Tab not found" | The tab name must equal the person's list name exactly. |
| "Run Import first" on backup | The tab has no `Lead ID` column yet; run Import once. |
| Browser console shows CORS error | `ALLOWED_ORIGINS` must contain your exact site URL (no trailing slash). |

## Security notes
Only the anon key is in the browser; the service-role key, MightyCall/Deepgram/Groq keys and the Google key exist only as Supabase secrets or on your computer (`.env` is git-ignored). Strict CSP and security headers ship in `netlify.toml`. Sign-ups are disabled. Rotate any key that was ever pasted into a chat or ticket.
