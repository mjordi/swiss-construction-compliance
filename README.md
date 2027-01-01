# BauCompliance.ch

**SaaS platform for Swiss construction compliance — OR 2026 ready.**

[![CI](https://github.com/mjordi/swiss-construction-compliance/actions/workflows/ci.yml/badge.svg)](https://github.com/mjordi/swiss-construction-compliance/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## Overview

BauCompliance.ch helps Swiss construction firms navigate the 2026 revision of the Code of Obligations (Obligationenrecht / OR). Capture handover protocol data and signature drawings, calculate warranty deadlines, assess canton-specific legislative risk, and track project records. Organize supporting evidence separately and mark it as saved in the case checklist.

---

## Features

| Feature | Description |
|---|---|
| **Digital Handover Protocol** | Capture SIA 118 handover protocol details and signature drawings on-site; downloaded PDFs contain finalized protocol details and the captured signature drawing when safely renderable |
| **Canton Risk Map** | Real-time legislative risk scores for all 26 Swiss cantons |
| **Tech Vault** | Manage projects, linked protocols, checklists and CSV audit exports |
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
| Database | Cloudflare D1 |
| Authentication | Better Auth with verified email and Resend |

---

## Local development

Use Node 22.12+ or Node 24. The Next.js build exports the UI into `out/`. Wrangler serves that export and runs the same-origin API against local D1.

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
- For the local two-user integration test, launch `npm start > .wrangler/test.log 2>&1` after building and applying local migrations. In another terminal run `node scripts/test-cloudflare.mjs .wrangler/test.log`. Use a disposable local database. The test creates synthetic accounts and checks account isolation, work queue grants, blocked uploads, project archiving, deletion, audit records and password recovery.

## Cloudflare deployment

This deployment starts with no accounts, cases or files. All users must register again. The SQL in `migrations/` is the active D1 schema. The old PostgreSQL scripts under `supabase/` are historical references only. No Supabase credentials are required.

The [Workers deployment](https://swiss-construction-compliance.michael-jordi.workers.dev) has the EU D1 database, `APP_ORIGIN` and a generated `BETTER_AUTH_SECRET`. Account access is limited to the address in `AUTH_ALLOWED_EMAIL`. Registration and password reset return HTTP 503 until the email settings are complete.

File uploads are disabled in `lib/evidence-uploads.ts`. The Vault uses D1 to track projects, linked protocols and manual checklist updates. The evidence checklist records whether the user has saved supporting materials separately. The existing schema retains its file metadata tables for future use.

1. Authenticate Wrangler for the target account and check `npx wrangler whoami`. The Worker needs the `DB` binding in `wrangler.jsonc` and the existing `BETTER_AUTH_SECRET`.
2. The first three migrations are applied. Confirm the database ID in `wrangler.jsonc` before applying future migrations.

   ```bash
   npx wrangler d1 migrations apply DB --remote
   npm run build
   npx wrangler deploy --dry-run
   ```

3. For private testing, use `BauCompliance <onboarding@resend.dev>` as the sender and set `AUTH_ALLOWED_EMAIL` to the inbox associated with the Resend account. Resend's test sender delivers only to that inbox. Store the owner email, sender and sending-only API key as Worker secrets.

   ```bash
   npx wrangler deploy --minify
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put EMAIL_FROM
   npx wrangler secret put AUTH_ALLOWED_EMAIL
   ```

4. Test sign-up, actual email delivery, login, password recovery, a case, a signed protocol, Vault archiving and audit export, and access revocation on the new origin. Check Worker CPU usage during password hashing and configure an appropriate plan. For cutover, switch `APP_ORIGIN` to the production origin and attach the production domain. Keep the former deployment available for rollback. Review any existing Vercel Git integration before merging to main.

Browser queries go through the Worker. It derives the owner from the verified session and restricts the allowed tables and operations. Shared queues expose a narrow read-only projection.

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
