# student-management-backend — Agent Guide

Express 5 + TypeScript + Prisma + PostgreSQL REST API for **طلّابي (Tollabi)**.

## Directory Structure

- `prisma/`
  - `schema.prisma` — PostgreSQL data model, enums, and relations
  - `seed.ts` — Seeds default admin user and initial settings (`npm run seed`)
  - `migrations/` — Prisma SQL migrations for the initial schema, billing v2, soft deletion, exams, multi-subject enrollments/index fixes, and empty lesson cancellation
- `src/`
  - `app.ts` — Express app setup (`helmet`, CORS, JSON body parser, `/health` & `/api/health`, `/api/*` route mounting, 404 & error handler)
  - `index.ts` — Local entry point: boots `embedded-postgres` on port `54332`, creates `sms_db`, runs `prisma migrate deploy` and `seed.ts`, and listens on `PORT` (`4000`) unless `VERCEL` is set
  - `config/index.ts` — Environment configuration (`DATABASE_URL`, `PORT`, `JWT_*`, seed defaults)
  - `prisma.ts` — Shared `PrismaClient` instance
  - `routes/` — Thin Express routers with Zod validation: `auth.ts`, `users.ts`, `students.ts`, `subjects.ts`, `fees.ts`, `attendance.ts`, `billing.ts`, `charges.ts`, `payments.ts`, `reports.ts`, `dashboard.ts`, `settings.ts`, `exams.ts`, `parentInquiry.ts`
  - `services/` — Business logic and Prisma transactions: `attendanceService.ts`, `authService.ts`, `billingService.ts`, `chargeService.ts`, `dashboardService.ts`, `examService.ts`, `feeService.ts`, `parentInquiryService.ts`, `paymentService.ts`, `reportService.ts`, `settingsService.ts`, `studentService.ts`, `subjectService.ts`, `userService.ts`
- `scripts/manage-super-admin.ts` — Interactive/secret-environment CLI to create or update a database-backed Super Admin.
  - `middleware/` — `auth.ts` (`authenticate`, `requireAdmin`, `requireAdminOrAssistant`, `loginRateLimiter`, `clearLoginAttempts`), `errorHandler.ts` (`AppError`, `errorHandler`), `validateRequest.ts` (`validateBody`, `validateQuery`), `parentInquiryRateLimit.ts`
  - `utils/` — `arabic.ts` (`normalizeArabic`), `date.ts` (`Africa/Cairo` date/month helpers), `pagination.ts`
  - `types/` — Request/user TypeScript definitions and `embedded-postgres.d.ts`
  - Tests (Vitest): `src/billing.test.ts`, `src/security.test.ts`, `src/services/examService.test.ts`, `src/services/parentInquiryService.test.ts`, `src/services/studentService.test.ts`
- `api/index.ts` — Vercel serverless handler re-exporting `src/app.ts`

## Core Models & Relations (`prisma/schema.prisma`)

- `Tenant` (`name`, immutable unique `slug`, `isActive`) owns all tenant data. Each tenant-owned row has `tenantId`; auth validates the JWT tenant claim against the DB user and active tenant, then Prisma query middleware scopes every model operation. Raw SQL must include an explicit tenant filter. `User` (`role`: `ADMIN` | `ASSISTANT`, `isActive`, global unique username) belongs to one tenant; an Admin manages only that tenant's assistants. `SuperAdmin` is a separate platform identity table with independent authentication and no tenant scope; `PlatformAuditLog` persists platform actions.
- `Subject` is independent of `Level`; `LevelSubject` (unique `[levelId, subjectId]`) defines the subjects offered within each level. `Subject` also owns exams.
- `Level` is the student's single stage/grade and has many subject offerings, subject enrollments, fees (unique `[levelId, subjectId, month]`), lessons (unique `[levelId, subjectId, date]`, optional `cancelledAt` soft-cancels empty sessions), and exams.
- `Student` (`studentNumber` sequence, `normalizedName`, `enrollmentDate` `YYYY-MM-DD`, `status` `ACTIVE` | `INACTIVE`, `deletedAt` soft delete) →
  - `StudentLevelHistory` (unique `[studentId, month]` → `Level`)
  - `StudentSubjectEnrollment` (one row per enrolled subject and start month, with `endedMonth`, `isActive`, and subject-scoped student number; uniqueness `[studentId, subjectId, month]`)
  - `StudentStatusHistory` (`status`, `effectiveDate` `YYYY-MM-DD`)
  - `MonthlyBillingState` (unique `[studentId, subjectId, month]`, `method`: `SUBSCRIPTION` | `PER_LESSON`, `isConfirmed`)
  - `Attendance` (`lessonId` → level+subject+date `Lesson`, `recordedById` → `User`, `isVoided`)
  - `Charge` (`billedMonth` `YYYY-MM`, subject/level scoped when applicable, `type`: `SUBSCRIPTION` | `PER_LESSON`, `status`: `UNPAID` | `PAID` | `VOIDED` | `WAIVED`, `source`: `ATTENDANCE` | `MONTHLY_CONFIRMATION`, optional `attendanceId`)
  - `PaymentGroup` (`receivedOn` `YYYY-MM-DD`, `totalAmount`, `isVoided`) → many `Payment` (`chargeId` → `Charge`, `studentId` → `Student`, `recordedById` → `User`)
  - `ExamResult` (unique `[examId, studentId]`, `score` Decimal)
- `Exam` (`subjectId`, `levelId`, `title`, `date` `YYYY-MM-DD`, `month` `YYYY-MM`, `maxScore`) → many `ExamResult`.
- `Setting` (composite PK `[tenantId, key]`, `value`) — stores isolated tenant settings such as `businessName`.

## Key Endpoints (under `/api`)

All endpoints except `/health`, `/api/health`, `/api/auth/login`, `/api/super-admin/login`, and public `/api/parent-inquiry/:slug` routes require authentication (`Authorization: Bearer <jwt>`); `POST /api/tenants` instead requires the platform provisioning key.

- `POST /api/auth/login` — Rate-limited (`loginRateLimiter`: 10 attempts / 15 min in production; skipped for localhost in non-production), clears attempts on success. Also `GET /api/auth/me`, `POST /api/auth/change-password`.
- `/api/super-admin` — Dedicated database-backed Super Admin login (`POST /login`), profile/password change, and tenant lifecycle/inspection endpoints. Login and mutations are rate-limited; platform JWTs require a dedicated `PLATFORM_JWT_SECRET` distinct from tenant `JWT_SECRET`.
- `GET /api/parent-inquiry/:slug` and `POST /api/parent-inquiry/:slug` — **Public**, tenant-slug-scoped portal metadata/inquiry by `phone` and optional `month` (`YYYY-MM`). Unknown/inactive slugs share a generic not-found response. `POST /api/parent-inquiry` is intentionally disabled; `GET /legacy-target` only indicates whether one active tenant exists. Inquiries are rate-limited (max **8** requests per **15 minutes** per IP) and normalize Arabic/Persian numerals.
- `POST /api/tenants` — Platform-only tenant/owner creation endpoint for future onboarding, gated by server-side `PLATFORM_TENANT_CREATION_KEY` (`X-Platform-Tenant-Key`; never expose to browser clients); requires name, validated immutable slug, global username, and owner password.
- `/api/users` — Admin-only assistant account CRUD and password resets.
- `/api/students` — Search (`GET /` with `normalizeArabic`, pagination, subject/level/status/debt filters), register (`POST /`), profile (`GET /:id`); Admin-only `PATCH /:id`, `PATCH /:id/status`, `DELETE /:id` (soft delete).
- `/api/subjects` & `/api/fees` — Read access for authenticated users (`GET /subjects`, `GET /subjects/levels`, `GET /fees`, `GET /fees/effective`); Admin-only create/update/delete.
- `/api/attendance` — `GET /lesson?levelId=...&subjectId=...&date=...` (subject-scoped recorded and eligible-not-yet-attended lists with counts), `GET /student/:studentId`, `POST /` (records attendance + optional `billingAction`), `POST /:id/void` (Admin or same-Cairo-day Assistant; per-lesson charge/payment is voided and the empty session is soft-cancelled when its last present record is cancelled).
- `/api/billing` — Admin-only `GET /selection`, `GET /candidates`, `GET /unconfirmed`, `POST /confirm`, `POST /reopen`; Admin/Assistant `PATCH /method`.
- `/api/charges` — `GET /` (Assistants must provide `studentId`), `GET /:id`, `POST /:id/waive` (Admin/Assistant).
- `/api/payments` — `GET /` (Assistants must provide `studentId`), `GET /:id`, `POST /` (settle charges), `POST /subscription` (standalone monthly subscription); Admin-only `POST /:id/void` and `POST /groups/:id/void`.
- `/api/reports` — `GET /statement/:studentId` (paginated charge/payment/attendance histories), `GET /debtors`, `GET /attendance`, `GET /attendance/student/:studentId` (optional `subjectId` filters held sessions and attendance while returning the student's subject options), `GET /collections`, `GET /waived`; Admin-only `GET /financial` (monthly subject/level totals and 20-item summary pagination), `GET /unconfirmed`.
- `/api/exams` — Admin/Assistant: `GET /`, `POST /`, `GET /:examId/students`, `PUT /:examId/results`, `DELETE /:examId`, `GET /students/:studentId/results`.
- `/api/dashboard` & `/api/settings` — Tenant-scoped dashboard stats (includes `tenantSlug` for the portal share URL); settings read (`GET /settings`) and Admin-only tenant settings update (`PATCH /settings`).

## Verification & Database Commands

Run from `student-management-backend/`:

```bash
npm run dev                                  # Starts embedded Postgres (:54332), runs migrations + seed, starts API (:4000)
npx tsc --noEmit                             # Typecheck src/ (note: tsconfig.json excludes **/*.test.ts and **/*.spec.ts)
npm run build                                # Compile TypeScript to dist/
npx vitest run                               # Run all Vitest tests once (npm test runs vitest in watch mode)
npx vitest run src/services/studentService.test.ts  # Pure unit tests (no DB required)
npx prisma generate                          # Regenerate Prisma Client (also runs via postinstall)
npx prisma migrate deploy                    # Apply migrations against DATABASE_URL
npx prisma migrate status                    # Check migration status
npm run seed                                 # Run prisma/seed.ts via tsx
```

> **Note:** Integration tests (`billing.test.ts`, `security.test.ts`, `examService.test.ts`, `parentInquiryService.test.ts`) require a running PostgreSQL instance matching `DATABASE_URL` in `.env` (e.g., started via `npm run dev`).

## Multi-Subject and Search Invariants

- Never infer a subject from a level when a request/report can carry an explicit `subjectId`. Match charges and payments through their subject-scoped charge and match lessons by `levelId + subjectId + date`.
- Historical finance totals are based on billed month and subject/level charge/payment data, not only on whether the student remains enrolled in that month. Safely attributable legacy null-subject charges are included; ambiguous ones must remain visible in an unassigned summary row instead of being silently dropped or double-counted.
- Name search is token-based and order-independent. Normalize both query and stored Arabic names; legacy rows may have an empty `normalizedName`, so search must also handle normalized `fullName`.
- Business dates/months use Cairo helpers; numeric pagination defaults to 20 and responses expose `page`, `pageSize`, `total`, and `totalPages`.

## Phase 3 platform administration

- Platform identities live in `SuperAdmin` and never in tenant `User`; platform JWTs use a separate signing secret, issuer/audience, two-hour default expiry, and `sessionVersion` revocation. Tenant tokens are rejected by platform middleware and platform-issued tokens by tenant middleware.
- There is no environment-variable account bootstrap or login fallback. Manage accounts only in the `SuperAdmin` table with `npm run super-admin:upsert -- --username <username> [--name <name>] [--active|--inactive]`; the CLI requests a password without echo. For automation, `SUPER_ADMIN_PASSWORD` may be provided through a protected environment injection. Password changes increment `sessionVersion`, invalidating prior sessions.
- `PLATFORM_JWT_SECRET` is required at runtime and must be a unique high-entropy secret distinct from `JWT_SECRET`; platform login fails closed when it is missing or matches the tenant JWT secret. `PLATFORM_JWT_EXPIRES_IN` defaults to `2h`. Never expose these secrets to frontend code.
- `PLATFORM_TENANT_CREATION_KEY` remains backend-only for trusted server-to-server `POST /api/tenants`; browser dashboard creation uses authenticated `/api/super-admin/tenants` and never receives that key.
- Platform administration endpoints require `authenticatePlatform`; the platform service explicitly clears tenant context before cross-tenant queries. Keep every such query intentional and record administrative actions in `PlatformAuditLog`.
- **Emergency password recovery:** run the upsert CLI from `student-management-backend/` against the intended database using its `DATABASE_URL`, with `--username` set to the verified account and a new hidden interactive password; add `--active` if reactivation is authorized. The CLI hashes at bcrypt cost 12 and increments `sessionVersion`. Never put plaintext passwords in command arguments, SQL, logs, source control, or browser code. Verify the target database before running; production use requires approved access to its secret-injected `DATABASE_URL`.
