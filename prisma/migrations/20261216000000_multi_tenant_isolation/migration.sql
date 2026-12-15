-- CreateTable
CREATE TABLE "tenants" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenants_pkey" PRIMARY KEY ("id")
);

INSERT INTO "tenants" ("id", "name", "slug", "isActive", "createdAt", "updatedAt") VALUES ('default-islam-rashad', 'إسلام محمد رشاد', 'islam-rashad', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

-- DropIndex
DROP INDEX "subjects_name_key";

-- DropIndex
DROP INDEX "levels_name_key";

-- DropIndex
DROP INDEX "students_studentNumber_key";

-- DropIndex
DROP INDEX "students_normalizedName_idx";

-- DropIndex
DROP INDEX "students_levelId_idx";

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "subjects" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "levels" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "level_subjects" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "fees" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "students" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "student_level_history" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "student_subject_enrollments" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "student_status_history" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "lessons" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "exams" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "exam_results" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "attendances" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "monthly_billing_states" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "charges" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "payment_groups" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad';

-- AlterTable
ALTER TABLE "settings" DROP CONSTRAINT "settings_pkey",
ADD COLUMN     "tenantId" TEXT NOT NULL DEFAULT 'default-islam-rashad',
ADD CONSTRAINT "settings_pkey" PRIMARY KEY ("tenantId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "tenants_slug_key" ON "tenants"("slug");

-- CreateIndex
CREATE INDEX "users_tenantId_idx" ON "users"("tenantId");

-- CreateIndex
CREATE INDEX "subjects_tenantId_idx" ON "subjects"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "subjects_tenantId_name_key" ON "subjects"("tenantId", "name");

-- CreateIndex
CREATE INDEX "levels_tenantId_idx" ON "levels"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "levels_tenantId_name_key" ON "levels"("tenantId", "name");

-- CreateIndex
CREATE INDEX "level_subjects_tenantId_idx" ON "level_subjects"("tenantId");

-- CreateIndex
CREATE INDEX "fees_tenantId_idx" ON "fees"("tenantId");

-- CreateIndex
CREATE INDEX "students_tenantId_normalizedName_idx" ON "students"("tenantId", "normalizedName");

-- CreateIndex
CREATE INDEX "students_tenantId_levelId_idx" ON "students"("tenantId", "levelId");

-- CreateIndex
CREATE UNIQUE INDEX "students_tenantId_studentNumber_key" ON "students"("tenantId", "studentNumber");

-- CreateIndex
CREATE INDEX "student_level_history_tenantId_idx" ON "student_level_history"("tenantId");

-- CreateIndex
CREATE INDEX "student_subject_enrollments_tenantId_idx" ON "student_subject_enrollments"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "student_subject_enrollments_tenantId_levelId_subjectId_subj_key" ON "student_subject_enrollments"("tenantId", "levelId", "subjectId", "subjectStudentNumber");

-- CreateIndex
CREATE INDEX "student_status_history_tenantId_idx" ON "student_status_history"("tenantId");

-- CreateIndex
CREATE INDEX "lessons_tenantId_idx" ON "lessons"("tenantId");

-- CreateIndex
CREATE INDEX "exams_tenantId_idx" ON "exams"("tenantId");

-- CreateIndex
CREATE INDEX "exam_results_tenantId_idx" ON "exam_results"("tenantId");

-- CreateIndex
CREATE INDEX "attendances_tenantId_idx" ON "attendances"("tenantId");

-- CreateIndex
CREATE INDEX "monthly_billing_states_tenantId_idx" ON "monthly_billing_states"("tenantId");

-- CreateIndex
CREATE INDEX "charges_tenantId_idx" ON "charges"("tenantId");

-- CreateIndex
CREATE INDEX "payment_groups_tenantId_idx" ON "payment_groups"("tenantId");

-- CreateIndex
CREATE INDEX "payments_tenantId_idx" ON "payments"("tenantId");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subjects" ADD CONSTRAINT "subjects_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "levels" ADD CONSTRAINT "levels_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "level_subjects" ADD CONSTRAINT "level_subjects_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fees" ADD CONSTRAINT "fees_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "students" ADD CONSTRAINT "students_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_level_history" ADD CONSTRAINT "student_level_history_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_subject_enrollments" ADD CONSTRAINT "student_subject_enrollments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_status_history" ADD CONSTRAINT "student_status_history_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exams" ADD CONSTRAINT "exams_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam_results" ADD CONSTRAINT "exam_results_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendances" ADD CONSTRAINT "attendances_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monthly_billing_states" ADD CONSTRAINT "monthly_billing_states_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "charges" ADD CONSTRAINT "charges_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_groups" ADD CONSTRAINT "payment_groups_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settings" ADD CONSTRAINT "settings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

