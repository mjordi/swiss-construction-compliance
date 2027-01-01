# BauCompliance.ch

**SaaS platform for Swiss construction compliance — OR 2026 ready.**

[![CI](https://github.com/mjordi/swiss-construction-compliance/actions/workflows/ci.yml/badge.svg)](https://github.com/mjordi/swiss-construction-compliance/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## Overview

BauCompliance.ch helps Swiss construction firms navigate the 2026 revision of the Code of Obligations (Obligationenrecht / OR). Capture handover protocol data and signature drawings, calculate warranty deadlines, assess canton-specific legislative risk, and organize supporting evidence — all in one platform.

---

## Features

| Feature | Description |
|---|---|
| **Digital Handover Protocol** | Capture SIA 118 handover protocol details and signature drawings on-site; downloaded PDFs contain finalized protocol details and the captured signature drawing when safely renderable |
| **Canton Risk Map** | Real-time legislative risk scores for all 26 Swiss cantons |
| **Tech Vault** | Geo-tagged photo evidence storage to defend against unjustified defect claims |
| **PDF Generation** | Generate PDF reports from finalized protocol data with `@react-pdf/renderer` |
| **Multi-language** | Full support for DE / FR / IT / RM / EN |

---

## Tech Stack

| Layer | Technology |
|---|---|
| Framework | Next.js 16 (App Router) |
| UI | React 19 + Tailwind CSS 4 |
| Animation | Framer Motion |
| PDF | @react-pdf/renderer |
| Language | TypeScript 5 |
| Hosting and API | Cloudflare Workers with static assets |
| Database and files | D1 and a private R2 bucket |
| Authentication | Better Auth with verified email and Resend |

---

## Local development

Use Node 22.12+ or Node 24. The Next.js build exports the UI into `out/`. Wrangler serves that export and runs the same-origin API against local D1 and R2.

```bash
npm ci
# Create .dev.vars once, keeping it outside version control
echo 'APP_ORIGIN=http://127.0.0.1:8787' > .dev.vars
echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)" >> .dev.vars
npm run dev
```

Open [the local app](http://127.0.0.1:8787). Local verification and recovery links appear in the Wrangler terminal. Keep those links and logs private. The local database starts empty and persists in `.wrangler/`.

- `npm run dev` builds the UI, applies local migrations, and starts Wrangler. Restart after UI edits.
- `npm run dev:ui` runs Next.js alone for UI development. Authentication and data need the Worker.
- `npm run lint`, `npm test` and `npm run build` check the project.
- `npx wrangler deploy --dry-run` checks the bundle after building.
- For the local two-user integration test, launch `npm start > .wrangler/test.log 2>&1` after building and applying local migrations. In another terminal run `node scripts/test-cloudflare.mjs .wrangler/test.log`. Use a disposable local database. The test creates synthetic accounts and checks account isolation, work queue grants, file access, deletion, audit records and password recovery.

## Fresh Cloudflare deployment

This deployment starts with no accounts, cases or files. All users must register again. The SQL in `migrations/` is the active D1 schema. The old PostgreSQL scripts under `supabase/` are historical references only. No Supabase credentials are required.

1. Authenticate Wrangler for the target account and check `npx wrangler whoami`. Enable R2 and verify a sender domain with Resend. Decide on storage jurisdiction **before** creating the database and bucket. The following example uses the EU. This provides no Switzerland-only guarantee and does not constrain Worker execution or email delivery. See [D1 jurisdictions](https://developers.cloudflare.com/d1/configuration/data-location/) and [R2 jurisdictions](https://developers.cloudflare.com/r2/reference/data-location/).

   ```bash
   npx wrangler d1 create baucompliance --jurisdiction=eu
   npx wrangler r2 bucket create baucompliance-evidence --jurisdiction=eu
   ```

2. Replace the all-zero `database_id` in `wrangler.jsonc` with the returned ID. For the EU bucket, set `"jurisdiction": "eu"` on the R2 binding. Leave the bucket private. Confirm the account and resource names before applying the schema.

   ```bash
   npx wrangler d1 migrations apply DB --remote
   npm run build
   npx wrangler deploy --dry-run
   ```

3. Set the Worker secrets via Wrangler. Use a unique random secret of at least 32 bytes for Better Auth. Set `APP_ORIGIN` to the one HTTPS origin being tested, without a trailing slash. Use the verified sender for `EMAIL_FROM`. Never use local values or public Next.js environment variables for these settings.

   ```bash
   npx wrangler secret put APP_ORIGIN
   npx wrangler secret put BETTER_AUTH_SECRET
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put EMAIL_FROM
   npx wrangler deploy
   ```

4. Test sign-up, actual email delivery, login, password recovery, a case, a signed protocol, R2 upload and deletion, and access revocation on the new origin. Check Worker CPU usage during password hashing and configure an appropriate plan. For cutover, switch `APP_ORIGIN` to the production origin and attach the production domain. Keep the former deployment available for rollback. Review any existing Vercel Git integration before merging to main.

Browser queries go through the Worker. It derives the owner from the verified session, restricts the allowed tables and operations, and checks each download. Shared queues expose a narrow read-only projection. Deleting a case queues its file keys transactionally. The Cases page retries R2 cleanup, including delayed cleanup for in-flight uploads. Inspect outstanding `case_evidence_cleanup_jobs` if a user leaves before the retry.

---

## Daily Product Improvement Pipeline

A Hermes-driven daily pipeline is documented in:

- `scripts/baucompliance-pipeline/README.md`
- `scripts/baucompliance-pipeline/daily-product-improvement-prompt.md`

It performs:

- daily product research (S / M / L ideas) with a user-and-market lens
- PM calibration, strategic portfolio review, and approval decisions
- implementation of one focused approved change that should be user-visible or strategically compounding
- artifact generation under `scripts/baucompliance-pipeline/{proposals,decisions}/`

Manual trigger:

```bash
bash scripts/baucompliance-pipeline/run-pipeline.sh
```

---

## Project Structure

```
app/
  page.tsx                  # Landing page
  dashboard/
    page.tsx                # Handover wizard
    risk/page.tsx           # Canton risk map
    vault/page.tsx          # Evidence vault
    settings/page.tsx       # User settings
locales/index.ts            # All translations (DE/FR/IT/RM/EN)
context/
  AuthContext.tsx           # Auth state
  LanguageContext.tsx       # i18n context
__tests__/
  locales.test.ts           # Translation key parity tests
.github/workflows/ci.yml   # CI pipeline
```

---

## License

MIT © 2026 BauCompliance.ch
