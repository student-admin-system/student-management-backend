-- Keep academic and finance uniqueness explicitly scoped to a tenant.
-- The legacy unique indexes remain for compatibility with existing Prisma
-- selectors; these additional indexes make tenant ownership part of each key.
CREATE UNIQUE INDEX "level_subjects_tenantId_levelId_subjectId_key"
  ON "level_subjects"("tenantId", "levelId", "subjectId");

CREATE UNIQUE INDEX "fees_tenantId_levelId_subjectId_month_key"
  ON "fees"("tenantId", "levelId", "subjectId", "month");

CREATE UNIQUE INDEX "student_level_history_tenantId_studentId_month_key"
  ON "student_level_history"("tenantId", "studentId", "month");

CREATE UNIQUE INDEX "student_subject_enrollments_tenantId_studentId_subjectId_month_key"
  ON "student_subject_enrollments"("tenantId", "studentId", "subjectId", "month");

CREATE UNIQUE INDEX "lessons_tenantId_levelId_subjectId_date_key"
  ON "lessons"("tenantId", "levelId", "subjectId", "date");

CREATE UNIQUE INDEX "exam_results_tenantId_examId_studentId_key"
  ON "exam_results"("tenantId", "examId", "studentId");

CREATE UNIQUE INDEX "monthly_billing_states_tenantId_studentId_subjectId_month_key"
  ON "monthly_billing_states"("tenantId", "studentId", "subjectId", "month");
