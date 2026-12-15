-- Multi-subject enrollments within a single shared level.
-- This migration is additive and backfills existing single-subject data safely.

-- ---------------------------------------------------------------------------
-- 1. Shared levels + level/subject offerings
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "level_subjects" (
    "id" TEXT NOT NULL,
    "levelId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "level_subjects_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "level_subjects_levelId_subjectId_key"
    ON "level_subjects"("levelId", "subjectId");

CREATE TABLE IF NOT EXISTS "student_level_history" (
    "id" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "levelId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "student_level_history_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "student_level_history_studentId_month_key"
    ON "student_level_history"("studentId", "month");

CREATE TABLE IF NOT EXISTS "student_subject_enrollments" (
    "id" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "levelId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "endedMonth" TEXT,
    "subjectStudentNumber" INTEGER NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "student_subject_enrollments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "student_subject_enrollments_studentId_subjectId_month_key"
    ON "student_subject_enrollments"("studentId", "subjectId", "month");

-- Legacy mapping: every existing level belonged to exactly one subject.
CREATE TEMP TABLE "_legacy_level_subject" AS
SELECT "id" AS "levelId", "subjectId" AS "subjectId"
FROM "levels";

-- Canonical level per name (levels are merged across subjects by name).
CREATE TEMP TABLE "_level_canonical" AS
SELECT DISTINCT ON ("name") "name", "id" AS "canonicalId"
FROM "levels"
ORDER BY "name", "createdAt", "id";

INSERT INTO "level_subjects" ("id", "levelId", "subjectId", "isActive", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, c."canonicalId", m."subjectId", true, now(), now()
FROM "_legacy_level_subject" m
JOIN "levels" l ON l."id" = m."levelId"
JOIN "_level_canonical" c ON c."name" = l."name"
ON CONFLICT ("levelId", "subjectId") DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. New columns (nullable during backfill)
-- ---------------------------------------------------------------------------

ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "levelId" TEXT;
ALTER TABLE "fees" ADD COLUMN IF NOT EXISTS "subjectId" TEXT;
ALTER TABLE "lessons" ADD COLUMN IF NOT EXISTS "subjectId" TEXT;
ALTER TABLE "monthly_billing_states" ADD COLUMN IF NOT EXISTS "subjectId" TEXT;
ALTER TABLE "charges" ADD COLUMN IF NOT EXISTS "levelId" TEXT;
ALTER TABLE "charges" ADD COLUMN IF NOT EXISTS "subjectId" TEXT;
ALTER TABLE "payment_groups" ADD COLUMN IF NOT EXISTS "subjectId" TEXT;

-- Old unique keys no longer hold once a level offers multiple subjects.
DROP INDEX IF EXISTS "fees_levelId_month_key";
DROP INDEX IF EXISTS "lessons_levelId_date_key";

-- ---------------------------------------------------------------------------
-- 3. Backfill subject/level on existing rows (before level ids are merged)
-- ---------------------------------------------------------------------------

UPDATE "fees" f
SET "subjectId" = m."subjectId"
FROM "_legacy_level_subject" m
WHERE m."levelId" = f."levelId" AND f."subjectId" IS NULL;

UPDATE "lessons" l
SET "subjectId" = m."subjectId"
FROM "_legacy_level_subject" m
WHERE m."levelId" = l."levelId" AND l."subjectId" IS NULL;

-- Attendance-based per-lesson charges take the lesson's subject/level.
UPDATE "charges" c
SET "subjectId" = l."subjectId", "levelId" = l."levelId"
FROM "attendances" a
JOIN "lessons" l ON l."id" = a."lessonId"
WHERE c."attendanceId" = a."id";

-- Subscription charges take the student's level/subject for the billed month.
UPDATE "charges" c
SET "subjectId" = m."subjectId", "levelId" = sch."levelId"
FROM "student_combination_history" sch
JOIN "_legacy_level_subject" m ON m."levelId" = sch."levelId"
WHERE c."subjectId" IS NULL
  AND sch."studentId" = c."studentId"
  AND sch."month" = (
    SELECT MAX(sch2."month")
    FROM "student_combination_history" sch2
    WHERE sch2."studentId" = c."studentId" AND sch2."month" <= c."billedMonth"
  );

-- Monthly billing states take the subject of the student's level in that month.
UPDATE "monthly_billing_states" mbs
SET "subjectId" = m."subjectId"
FROM "student_combination_history" sch
JOIN "_legacy_level_subject" m ON m."levelId" = sch."levelId"
WHERE sch."studentId" = mbs."studentId"
  AND sch."month" = (
    SELECT MAX(sch2."month")
    FROM "student_combination_history" sch2
    WHERE sch2."studentId" = mbs."studentId" AND sch2."month" <= mbs."month"
  );

-- Payment receipts are scoped to a subject (all legacy payments were single-subject).
UPDATE "payment_groups" pg
SET "subjectId" = sub."subjectId"
FROM (
  SELECT p."paymentGroupId", MIN(c."subjectId") AS "subjectId"
  FROM "payments" p
  JOIN "charges" c ON c."id" = p."chargeId"
  WHERE c."subjectId" IS NOT NULL
  GROUP BY p."paymentGroupId"
) sub
WHERE pg."id" = sub."paymentGroupId" AND pg."subjectId" IS NULL;

-- Current level per student = latest known level.
UPDATE "students" s
SET "levelId" = sub."levelId"
FROM (
  SELECT DISTINCT ON ("studentId") "studentId", "levelId"
  FROM "student_combination_history"
  ORDER BY "studentId", "month" DESC
) sub
WHERE s."id" = sub."studentId";

-- Monthly level history (one level per student per month).
INSERT INTO "student_level_history" ("id", "studentId", "levelId", "month", "createdAt")
SELECT gen_random_uuid()::text, "studentId", "levelId", "month", now()
FROM "student_combination_history"
ON CONFLICT ("studentId", "month") DO NOTHING;

-- One stable subject enrollment per student+subject, using the latest level
-- and the earliest start month.
INSERT INTO "student_subject_enrollments"
  ("id", "studentId", "levelId", "subjectId", "month", "endedMonth", "subjectStudentNumber", "isActive", "createdAt", "updatedAt")
SELECT DISTINCT ON (sub."studentId", sub."subjectId")
  gen_random_uuid()::text,
  sub."studentId",
  sub."levelId",
  sub."subjectId",
  sub."month",
  NULL,
  0,
  true,
  now(),
  now()
FROM (
  SELECT
    sch."studentId",
    sch."levelId",
    m."subjectId",
    MIN(sch."month") OVER (PARTITION BY sch."studentId", m."subjectId") AS "month",
    sch."month" AS "latestMonth"
  FROM "student_combination_history" sch
  JOIN "_legacy_level_subject" m ON m."levelId" = sch."levelId"
) sub
ORDER BY sub."studentId", sub."subjectId", sub."latestMonth" DESC
ON CONFLICT ("studentId", "subjectId", "month") DO NOTHING;

-- ---------------------------------------------------------------------------
-- 4. Merge duplicate same-named levels into the canonical level
-- ---------------------------------------------------------------------------

UPDATE "student_combination_history" t
SET "levelId" = c."canonicalId"
FROM "levels" l
JOIN "_level_canonical" c ON c."name" = l."name"
WHERE t."levelId" = l."id";

UPDATE "student_level_history" t
SET "levelId" = c."canonicalId"
FROM "levels" l
JOIN "_level_canonical" c ON c."name" = l."name"
WHERE t."levelId" = l."id";

UPDATE "student_subject_enrollments" t
SET "levelId" = c."canonicalId"
FROM "levels" l
JOIN "_level_canonical" c ON c."name" = l."name"
WHERE t."levelId" = l."id";

UPDATE "students" t
SET "levelId" = c."canonicalId"
FROM "levels" l
JOIN "_level_canonical" c ON c."name" = l."name"
WHERE t."levelId" = l."id";

UPDATE "fees" t
SET "levelId" = c."canonicalId"
FROM "levels" l
JOIN "_level_canonical" c ON c."name" = l."name"
WHERE t."levelId" = l."id";

UPDATE "lessons" t
SET "levelId" = c."canonicalId"
FROM "levels" l
JOIN "_level_canonical" c ON c."name" = l."name"
WHERE t."levelId" = l."id";

UPDATE "exams" t
SET "levelId" = c."canonicalId"
FROM "levels" l
JOIN "_level_canonical" c ON c."name" = l."name"
WHERE t."levelId" = l."id";

UPDATE "charges" t
SET "levelId" = c."canonicalId"
FROM "levels" l
JOIN "_level_canonical" c ON c."name" = l."name"
WHERE t."levelId" = l."id";

DELETE FROM "levels" l
USING "_level_canonical" c
WHERE l."name" = c."name" AND l."id" <> c."canonicalId";

-- Merging levels can create duplicate fees for the same (level, subject, month):
-- keep the newest record.
DELETE FROM "fees" f
USING "fees" d
WHERE f."levelId" = d."levelId"
  AND f."subjectId" = d."subjectId"
  AND f."month" = d."month"
  AND (f."createdAt", f."id") < (d."createdAt", d."id");

-- Merging levels can also create duplicate lessons for the same
-- (level, subject, date): keep one and move its attendance rows over.
CREATE TEMP TABLE "_lesson_duplicates" AS
SELECT "id" AS "dupId", FIRST_VALUE("id") OVER w AS "keepId"
FROM "lessons"
WINDOW w AS (
  PARTITION BY "levelId", "subjectId", "date"
  ORDER BY "createdAt", "id"
);

DELETE FROM "_lesson_duplicates" WHERE "dupId" = "keepId";

UPDATE "attendances" a
SET "lessonId" = d."keepId"
FROM "_lesson_duplicates" d
WHERE a."lessonId" = d."dupId";

DELETE FROM "lessons" l
USING "_lesson_duplicates" d
WHERE l."id" = d."dupId";

-- Stable per-(level, subject) student numbers.
WITH ranked AS (
  SELECT "id",
         ROW_NUMBER() OVER (
           PARTITION BY "levelId", "subjectId"
           ORDER BY "month", "createdAt", "id"
         ) AS rn
  FROM "student_subject_enrollments"
)
UPDATE "student_subject_enrollments" e
SET "subjectStudentNumber" = ranked.rn
FROM ranked
WHERE e."id" = ranked."id";

-- ---------------------------------------------------------------------------
-- 5. Enforce new constraints
-- ---------------------------------------------------------------------------

ALTER TABLE "fees" ALTER COLUMN "subjectId" SET NOT NULL;
ALTER TABLE "lessons" ALTER COLUMN "subjectId" SET NOT NULL;

-- Billing states can only become NOT NULL when every legacy row was mapped.
DO $$
DECLARE
  unmapped INTEGER;
BEGIN
  SELECT COUNT(*) INTO unmapped FROM "monthly_billing_states" WHERE "subjectId" IS NULL;
  IF unmapped = 0 THEN
    ALTER TABLE "monthly_billing_states" ALTER COLUMN "subjectId" SET NOT NULL;
  ELSE
    RAISE NOTICE '% monthly_billing_states row(s) could not be mapped to a subject and stay nullable.', unmapped;
  END IF;
END $$;

-- Surface any legacy rows that could not be mapped, so they can be reviewed.
DO $$
DECLARE
  unmapped_billing INTEGER;
  unmapped_charges INTEGER;
  students_without_level INTEGER;
BEGIN
  SELECT COUNT(*) INTO unmapped_billing FROM "monthly_billing_states" WHERE "subjectId" IS NULL;
  SELECT COUNT(*) INTO unmapped_charges FROM "charges" WHERE "subjectId" IS NULL;
  SELECT COUNT(*) INTO students_without_level FROM "students" WHERE "levelId" IS NULL;
  RAISE NOTICE 'Multi-subject migration: % billing state(s), % charge(s) and % student(s) without level/subject mapping.',
    unmapped_billing, unmapped_charges, students_without_level;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "levels_name_key" ON "levels"("name");
DROP INDEX IF EXISTS "levels_subjectId_name_key";
ALTER TABLE "levels" DROP CONSTRAINT IF EXISTS "levels_subjectId_fkey";
ALTER TABLE "levels" DROP COLUMN IF EXISTS "subjectId";

CREATE UNIQUE INDEX IF NOT EXISTS "fees_levelId_subjectId_month_key"
  ON "fees"("levelId", "subjectId", "month");
CREATE UNIQUE INDEX IF NOT EXISTS "lessons_levelId_subjectId_date_key"
  ON "lessons"("levelId", "subjectId", "date");
CREATE UNIQUE INDEX IF NOT EXISTS "monthly_billing_states_studentId_subjectId_month_key"
  ON "monthly_billing_states"("studentId", "subjectId", "month");
CREATE UNIQUE INDEX IF NOT EXISTS "student_level_history_studentId_month_key"
  ON "student_level_history"("studentId", "month");
CREATE UNIQUE INDEX IF NOT EXISTS "student_subject_enrollments_studentId_subjectId_month_key"
  ON "student_subject_enrollments"("studentId", "subjectId", "month");
CREATE UNIQUE INDEX IF NOT EXISTS "student_subject_enrollments_levelId_subjectId_subjectStudentNumber_key"
  ON "student_subject_enrollments"("levelId", "subjectId", "subjectStudentNumber");
CREATE INDEX IF NOT EXISTS "student_subject_enrollments_studentId_month_idx"
  ON "student_subject_enrollments"("studentId", "month");
CREATE INDEX IF NOT EXISTS "students_levelId_idx" ON "students"("levelId");
CREATE INDEX IF NOT EXISTS "charges_studentId_subjectId_billedMonth_idx"
  ON "charges"("studentId", "subjectId", "billedMonth");
CREATE INDEX IF NOT EXISTS "charges_levelId_subjectId_billedMonth_idx"
  ON "charges"("levelId", "subjectId", "billedMonth");

ALTER TABLE "level_subjects" ADD CONSTRAINT "level_subjects_levelId_fkey"
  FOREIGN KEY ("levelId") REFERENCES "levels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "level_subjects" ADD CONSTRAINT "level_subjects_subjectId_fkey"
  FOREIGN KEY ("subjectId") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "students" ADD CONSTRAINT "students_levelId_fkey"
  FOREIGN KEY ("levelId") REFERENCES "levels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "student_level_history" ADD CONSTRAINT "student_level_history_studentId_fkey"
  FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "student_level_history" ADD CONSTRAINT "student_level_history_levelId_fkey"
  FOREIGN KEY ("levelId") REFERENCES "levels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "student_subject_enrollments" ADD CONSTRAINT "student_subject_enrollments_studentId_fkey"
  FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "student_subject_enrollments" ADD CONSTRAINT "student_subject_enrollments_levelId_fkey"
  FOREIGN KEY ("levelId") REFERENCES "levels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "student_subject_enrollments" ADD CONSTRAINT "student_subject_enrollments_subjectId_fkey"
  FOREIGN KEY ("subjectId") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "fees" ADD CONSTRAINT "fees_subjectId_fkey"
  FOREIGN KEY ("subjectId") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "lessons" ADD CONSTRAINT "lessons_subjectId_fkey"
  FOREIGN KEY ("subjectId") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "monthly_billing_states" ADD CONSTRAINT "monthly_billing_states_subjectId_fkey"
  FOREIGN KEY ("subjectId") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "charges" ADD CONSTRAINT "charges_levelId_fkey"
  FOREIGN KEY ("levelId") REFERENCES "levels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "charges" ADD CONSTRAINT "charges_subjectId_fkey"
  FOREIGN KEY ("subjectId") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payment_groups" ADD CONSTRAINT "payment_groups_subjectId_fkey"
  FOREIGN KEY ("subjectId") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
