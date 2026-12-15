-- Idempotent compatibility indexes. The main tenant migration also creates these;
-- IF NOT EXISTS lets upgraded local databases converge without duplicating them.
CREATE INDEX IF NOT EXISTS "users_tenantId_idx" ON "users"("tenantId");
CREATE INDEX IF NOT EXISTS "subjects_tenantId_idx" ON "subjects"("tenantId");
CREATE INDEX IF NOT EXISTS "levels_tenantId_idx" ON "levels"("tenantId");
CREATE INDEX IF NOT EXISTS "level_subjects_tenantId_idx" ON "level_subjects"("tenantId");
CREATE INDEX IF NOT EXISTS "fees_tenantId_idx" ON "fees"("tenantId");
CREATE INDEX IF NOT EXISTS "students_tenantId_idx" ON "students"("tenantId");
CREATE INDEX IF NOT EXISTS "student_level_history_tenantId_idx" ON "student_level_history"("tenantId");
CREATE INDEX IF NOT EXISTS "student_subject_enrollments_tenantId_idx" ON "student_subject_enrollments"("tenantId");
CREATE UNIQUE INDEX IF NOT EXISTS "student_subject_enrollments_tenantId_levelId_subjectId_subjectStudentNumber_key"
  ON "student_subject_enrollments"("tenantId", "levelId", "subjectId", "subjectStudentNumber");
CREATE INDEX IF NOT EXISTS "student_status_history_tenantId_idx" ON "student_status_history"("tenantId");
CREATE INDEX IF NOT EXISTS "lessons_tenantId_idx" ON "lessons"("tenantId");
CREATE INDEX IF NOT EXISTS "exams_tenantId_idx" ON "exams"("tenantId");
CREATE INDEX IF NOT EXISTS "exam_results_tenantId_idx" ON "exam_results"("tenantId");
CREATE INDEX IF NOT EXISTS "attendances_tenantId_idx" ON "attendances"("tenantId");
CREATE INDEX IF NOT EXISTS "monthly_billing_states_tenantId_idx" ON "monthly_billing_states"("tenantId");
CREATE INDEX IF NOT EXISTS "charges_tenantId_idx" ON "charges"("tenantId");
CREATE INDEX IF NOT EXISTS "payment_groups_tenantId_idx" ON "payment_groups"("tenantId");
CREATE INDEX IF NOT EXISTS "payments_tenantId_idx" ON "payments"("tenantId");
