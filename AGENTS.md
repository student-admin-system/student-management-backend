# student-management-backend — Agent Guide

Express 5 + TypeScript + Prisma + PostgreSQL REST API for **طلّابي (Tollabi)**.

## Directory Structure

- `prisma/`
  - `schema.prisma` — PostgreSQL data model, enums, and relations
  - `seed.ts` — Seeds default admin user and initial settings (`npm run seed`)
  - `migrations/` — Prisma SQL migrations (`init`, `v2_migration`, `student_soft_delete`, `add_exams_and_grades`)
- `src/`
  - `app.ts` — Express app setup (`helmet`, CORS, JSON body parser, `/health` & `/api/health`, `/api/*` route mounting, 404 & error handler)
  - `index.ts` — Local entry point: boots `embedded-postgres` on port `54332`, creates `sms_db`, runs `prisma migrate deploy` and `seed.ts`, and listens on `PORT` (`4000`) unless `VERCEL` is set
  - `config/index.ts` — Environment configuration (`DATABASE_URL`, `PORT`, `JWT_*`, seed defaults)
  - `prisma.ts` — Shared `PrismaClient` instance
  - `routes/` — Thin Express routers with Zod validation: `auth.ts`, `users.ts`, `students.ts`, `subjects.ts`, `fees.ts`, `attendance.ts`, `billing.ts`, `charges.ts`, `payments.ts`, `reports.ts`, `dashboard.ts`, `settings.ts`, `exams.ts`, `parentInquiry.ts`
  - `services/` — Business logic and Prisma transactions: `attendanceService.ts`, `authService.ts`, `billingService.ts`, `chargeService.ts`, `dashboardService.ts`, `examService.ts`, `feeService.ts`, `parentInquiryService.ts`, `paymentService.ts`, `reportService.ts`, `settingsService.ts`, `studentService.ts`, `subjectService.ts`, `userService.ts`
  - `middleware/` — `auth.ts` (`authenticate`, `requireAdmin`, `requireAdminOrAssistant`, `loginRateLimiter`, `clearLoginAttempts`), `errorHandler.ts` (`AppError`, `errorHandler`), `validateRequest.ts` (`validateBody`, `validateQuery`), `parentInquiryRateLimit.ts`
  - `utils/` — `arabic.ts` (`normalizeArabic`), `date.ts` (`Africa/Cairo` date/month helpers), `pagination.ts`
  - `types/` — Request/user TypeScript definitions and `embedded-postgres.d.ts`
  - Tests (Vitest): `src/billing.test.ts`, `src/security.test.ts`, `src/services/examService.test.ts`, `src/services/parentInquiryService.test.ts`, `src/services/studentService.test.ts`
- `api/index.ts` — Vercel serverless handler re-exporting `src/app.ts`

## Core Models & Relations (`prisma/schema.prisma`)

- `User` (`role`: `ADMIN` | `ASSISTANT`, `isActive`) — records `Attendance`, `Payment`, and `PaymentGroup`.
- `Subject` → many `Level` (unique `[subjectId, name]`) and `Exam`.
- `Level` → belongs to `Subject`; has many `Fee` (unique `[levelId, month]`), `Lesson` (unique `[levelId, date]`), `StudentCombinationHistory`, and `Exam`.
- `Student` (`studentNumber` sequence, `normalizedName`, `enrollmentDate` `YYYY-MM-DD`, `status` `ACTIVE` | `INACTIVE`, `deletedAt` soft delete) →
  - `StudentCombinationHistory` (unique `[studentId, month]` → `Level`)
  - `StudentStatusHistory` (`status`, `effectiveDate` `YYYY-MM-DD`)
  - `MonthlyBillingState` (unique `[studentId, month]`, `method`: `SUBSCRIPTION` | `PER_LESSON`, `isConfirmed`)
  - `Attendance` (`lessonId` → `Lesson`, `recordedById` → `User`, `isVoided`)
  - `Charge` (`billedMonth` `YYYY-MM`, `type`: `SUBSCRIPTION` | `PER_LESSON`, `status`: `UNPAID` | `PAID` | `VOIDED` | `WAIVED`, `source`: `ATTENDANCE` | `MONTHLY_CONFIRMATION`, optional `attendanceId`)
  - `PaymentGroup` (`receivedOn` `YYYY-MM-DD`, `totalAmount`, `isVoided`) → many `Payment` (`chargeId` → `Charge`, `studentId` → `Student`, `recordedById` → `User`)
  - `ExamResult` (unique `[examId, studentId]`, `score` Decimal)
- `Exam` (`subjectId`, `levelId`, `title`, `date` `YYYY-MM-DD`, `month` `YYYY-MM`, `maxScore`) → many `ExamResult`.
- `Setting` (`key` PK, `value`) — stores system settings such as `businessName`.

## Key Endpoints (under `/api`)

All endpoints except `/health`, `/api/health`, `/api/auth/login`, and `/api/parent-inquiry` require `authenticate` (`Authorization: Bearer <jwt>`).

- `POST /api/auth/login` — Rate-limited (`loginRateLimiter`: 10 attempts / 15 min in production; skipped for localhost in non-production), clears attempts on success. Also `GET /api/auth/me`, `POST /api/auth/change-password`.
- `POST /api/parent-inquiry` — **Public** inquiry by `phone` and optional `month` (`YYYY-MM`). Protected by `parentInquiryRateLimit` (`src/middleware/parentInquiryRateLimit.ts`: max **8** requests per **15 minutes** per IP, sets `Retry-After` header and returns `429 RATE_LIMIT_EXCEEDED`). Normalizes Arabic/Persian numerals in `studentPhone`/`guardianPhone` and returns student enrollments, attendance summary/records, due billing months, and exam results.
- `/api/users` — Admin-only assistant account CRUD and password resets.
- `/api/students` — Search (`GET /` with `normalizeArabic`, pagination, subject/level/status/debt filters), register (`POST /`), profile (`GET /:id`); Admin-only `PATCH /:id`, `PATCH /:id/status`, `DELETE /:id` (soft delete).
- `/api/subjects` & `/api/fees` — Read access for authenticated users (`GET /subjects`, `GET /subjects/levels`, `GET /fees`, `GET /fees/effective`); Admin-only create/update/delete.
- `/api/attendance` — `GET /lesson`, `GET /student/:studentId`, `POST /` (records attendance + optional `billingAction`), `POST /:id/void` (Admin or same-Cairo-day Assistant).
- `/api/billing` — Admin-only `GET /selection`, `GET /candidates`, `GET /unconfirmed`, `POST /confirm`, `POST /reopen`; Admin/Assistant `PATCH /method`.
- `/api/charges` — `GET /` (Assistants must provide `studentId`), `GET /:id`, `POST /:id/waive` (Admin/Assistant).
- `/api/payments` — `GET /` (Assistants must provide `studentId`), `GET /:id`, `POST /` (settle charges), `POST /subscription` (standalone monthly subscription); Admin-only `POST /:id/void` and `POST /groups/:id/void`.
- `/api/reports` — `GET /statement/:studentId`, `GET /debtors`, `GET /attendance`, `GET /attendance/student/:studentId`, `GET /collections`; Admin-only `GET /financial`, `GET /unconfirmed`.
- `/api/exams` — Admin/Assistant: `GET /`, `POST /`, `GET /:examId/students`, `PUT /:examId/results`, `DELETE /:examId`, `GET /students/:studentId/results`.
- `/api/dashboard` & `/api/settings` — Role-aware dashboard stats (`GET /dashboard`); settings read (`GET /settings`) and Admin-only update (`PATCH /settings`).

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
