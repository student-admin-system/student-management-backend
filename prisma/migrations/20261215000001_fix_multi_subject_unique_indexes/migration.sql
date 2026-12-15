-- Multi-subject enrollments: remove legacy single-subject unique indexes that
-- were not dropped by the initial migration. In particular,
-- `monthly_billing_states_studentId_month_key` prevented creating a billing
-- state for a second subject of the same student in the same month.
DROP INDEX IF EXISTS "monthly_billing_states_studentId_month_key";
DROP INDEX IF EXISTS "lessons_levelId_date_key";
DROP INDEX IF EXISTS "fees_levelId_month_key";
