# Certarb Lead Tracker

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
