# Certarb Lead Tracker v1

Single-pane-of-glass lead attribution and ROI tracking for **The Certified Arborist Tree
Service**, scaled across Nashville, Greensboro, and Atlanta.

This is the implementation of the [`CATS_lead_tracker_prompt.md`](./CATS_lead_tracker_prompt.md)
specification. **No historical data is imported** — the system is populated entirely through
new webhooks, Google Sheets syncs, and CSV uploads as they come online.

## Status

| Phase | Description | Status |
|-------|-------------|--------|
| 1 | Foundation: schema, auth, CSV import, All Leads, Dashboard shell | ✅ implemented |
| 2 | Attribution engine + manual review queue | ✅ implemented |
| 3 | CallRail webhook + Website form webhook | ✅ implemented (cron stubs for GoTo) |
| 4 | Google Ads + Meta Ads + Google LSA spend pulls | 🟨 stub routes |
| 5 | Full dashboard charts, exports, filters | 🟨 KPIs done, charts pending |
| 6 | Google Sheets ingest, mobile polish, roles | 🟨 stub route |

## Stack

- **Next.js 14** (App Router, TypeScript)
- **Supabase** — Postgres, Auth, RLS
- **Tailwind CSS** for styling, **Recharts** for charts (Phase 5)
- **papaparse** for Jobber CSV ingest, **zod** for input validation
- **Vercel** for hosting + cron triggers

## Getting started

### 1. Install

```bash
npm install
```

### 2. Configure environment

Copy `.env.example` to `.env.local` and fill in:

- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` — from Supabase project settings
- `SUPABASE_SERVICE_ROLE_KEY` — server-only, used by webhooks and CSV import
- `CRON_SECRET` — any random string, set the same in Vercel project settings
- `CALLRAIL_WEBHOOK_SECRET`, `FORM_WEBHOOK_SECRET` — optional shared secrets

Phase 4+ env vars (GoTo, Google Ads, Meta, Google LSA, Sheets) can stay blank
until those phases are implemented.

### 3. Run the database migrations

In the [Supabase dashboard SQL editor](https://supabase.com/dashboard) run, in order:

1. `supabase/migrations/20260504000000_init_schema.sql` — schema, indexes, view, RLS
2. `supabase/migrations/20260504000001_seed_lead_sources.sql` — 10 lead sources

Or use the Supabase CLI:

```bash
supabase link --project-ref <your-ref>
supabase db push
```

### 4. Create your first user

In **Authentication → Users** in the Supabase dashboard, click **Add user → Create new user**
with email + password. Sign in at `/login`.

### 5. Run

```bash
npm run dev
```

Open http://localhost:3000 — you should land on `/login`, sign in, then on `/dashboard`.

## Verifying Phase 1

1. Drop a Jobber Quotes CSV into **Import / Sync**. The kind should auto-detect.
2. Check `/dashboard/attribution` — quotes appear, all unmatched.
3. Click **Run matching** — auto-matches and review-queue items populate.
4. Resolve items in **Review queue**.
5. Dashboard KPIs reflect totals.

## GoTo Connect call sync (Phase 3)

Inbound calls are pulled from GoTo's [Call Reports v2 API](https://developer.goto.com/Call-Reports-v2/),
mapped to a lead source via the Participants field, and upserted into `call_records` + `leads`.
Manual sync at `/dashboard/import`; auto-sync every 6 hours via `vercel.json`.

### One-time OAuth setup

1. **Create an OAuth client.** Go to https://developer.goto.com/Console and create a new app.
   - Scopes needed: `call-history.v1.notifications.manage` (for live events) or just the
     read scope for Call Reports — see the dev console for the exact name.
   - Redirect URI: anything you can intercept. `http://localhost:3000/oauth/callback` is fine.
   - Save the **Client ID** and **Client Secret**.
2. **Get an authorization code.** Open this URL in a browser (replace placeholders):
   ```
   https://authentication.logmeininc.com/oauth/authorize?client_id=<CLIENT_ID>&response_type=code&redirect_uri=<URI>
   ```
   Approve the request. The browser is redirected to your callback URL with `?code=<auth_code>`.
3. **Exchange the code for tokens.** From a terminal:
   ```bash
   curl -u "<CLIENT_ID>:<CLIENT_SECRET>" \
     -d "grant_type=authorization_code&code=<AUTH_CODE>&redirect_uri=<URI>" \
     https://authentication.logmeininc.com/oauth/token
   ```
   The response includes `refresh_token` (long-lived) and `principal` (the account key).
4. **Set env vars in Vercel:**
   - `GOTO_CLIENT_ID`, `GOTO_CLIENT_SECRET`
   - `GOTO_ACCOUNT_KEY` = the `principal` value (or the explicit account key from your GoTo admin)
   - `GOTO_REFRESH_TOKEN` = the `refresh_token` from step 3

The refresh token rotates on every refresh — the app persists the new value to `data_sync_log`
on each cron tick, so you only need to set the initial value once.

### Source attribution from Participants

GoTo's "Participants" field on each call carries a label (e.g. `TM HURRICANE YARD SIGNS`).
Edit [`src/lib/utils/goto-labels.ts`](src/lib/utils/goto-labels.ts) to map your labels to
`lead_sources.slug` values. Calls labeled `TCATS HQ` or similar internal markers are skipped.

## Auto-import (GoTo CSV via external trigger)

GoTo's webhook delivery isn't enabled on every account, so the reliable
real-data path is the daily **Call Reports → All calls** CSV export. To
automate the upload step, set `IMPORT_TOKEN` in Vercel env vars to any
random string and configure one of these:

### A. Postmark / Mailgun / SendGrid Inbound Email

1. In your inbound-email service, configure a route that POSTs to
   `https://YOUR-DOMAIN/api/import/goto-csv?token=<IMPORT_TOKEN>` whenever
   an email matching your GoTo report subject lands.
2. Most services forward attachments as multipart `file=` field — exactly
   what our endpoint expects.
3. In GoTo Admin, configure a scheduled email export of the Call Reports
   CSV to that inbound address.

### B. Zapier / Make.com (Gmail filter)

1. Trigger: Gmail "New Email Matching Search" with filter
   `from:notifications@goto.com subject:"Call report"`.
2. Action: Webhook POST to
   `https://YOUR-DOMAIN/api/import/goto-csv?token=<IMPORT_TOKEN>` with
   the attachment.
3. Or use the URL-fetch variant: POST to
   `/api/import/goto-csv-fetch?token=<IMPORT_TOKEN>` with body
   `{"url": "<google-drive-direct-download>"}`.

### C. cron-job.org with Drive direct-download URL

1. Save your CSV to a Google Drive folder (manually or via Drive's
   email-to-Drive automation).
2. cron-job.org → daily POST to
   `/api/import/goto-csv-fetch?token=<IMPORT_TOKEN>` with the Drive
   direct-download URL in the body.

### Stale-data alert

`/api/cron/import-monitor` runs daily at noon UTC and logs a warning to
`data_sync_log` if no GoTo CSV has imported in the past 36 hours. The
dashboard's Import page surfaces this as a yellow banner so you notice
when automation breaks.

## Webhook URLs

After deploying to Vercel, configure:

- **CallRail** → `https://YOUR-DOMAIN/api/webhooks/callrail` (POST). Add header
  `X-CallRail-Secret: <CALLRAIL_WEBHOOK_SECRET>`.
- **Website form** → `https://YOUR-DOMAIN/api/webhooks/form` (POST JSON). Add header
  `X-Form-Secret: <FORM_WEBHOOK_SECRET>`. Pass `source_slug` to control attribution.

For each `lead_sources` row that uses CallRail, set `callrail_number` to the 10-digit
normalized tracking number — that's how the webhook resolves a call to a source.

## Cron jobs

`vercel.json` schedules:

- `/api/cron/run-matching` — every day at 08:00 UTC, re-runs the matching engine.
- `/api/cron/sync-ads` — daily at 07:00 (stub; implement in Phase 4).
- `/api/cron/sync-gsheets` — daily at 06:30 (stub; implement in Phase 6).
- `/api/cron/sync-goto` — daily at 06:00 (stub; implement in Phase 3).

Vercel sends `Authorization: Bearer <CRON_SECRET>`. Cron routes accept either that
header or a `?secret=...` query param.

## Structure

```
src/
  app/
    layout.tsx, page.tsx       Root shell + redirect to /dashboard
    (auth)/login/page.tsx      Login page (Supabase email/password)
    dashboard/                 All authenticated pages
      page.tsx                 KPIs
      leads/                   All Leads + lead detail
      attribution/             Jobber Attribution view
      review/                  Manual Review Queue
      import/                  CSV upload + sync log
      spend/                   Marketing spend entry
      settings/                Lead source config
    api/
      import/jobber/           POST: Jobber CSV upload
      webhooks/callrail/       POST: CallRail webhook
      webhooks/form/           POST: Website form webhook
      cron/                    sync-ads, sync-goto, sync-gsheets, run-matching
      leads/                   GET/POST list, GET/PATCH detail, GET search
      jobber/quotes|jobs|invoices  GET lists
      matching/run             POST: trigger engine
      matching/[id]            PATCH: confirm/reject match
      review/                  GET pending, GET/PATCH resolve
      dashboard/               summary, funnel, roi, trends, sources
      spend/                   GET/POST spend entries
      sources/                 GET/POST lead source config
      sync-log/                GET history
  lib/
    supabase/                  server, client, admin
    csv/                       Jobber CSV parsers (quotes, jobs, invoices)
    matching/                  Phone/name attribution engine
    utils/                     phone normalizer, GoTo label map, Jobber source map
  components/                  Sidebar, forms, table cells
supabase/
  migrations/                  Initial schema + seed
```

## License

Proprietary — Certified Arborist Tree Service.
