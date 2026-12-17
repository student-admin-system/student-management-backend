CREATE INDEX IF NOT EXISTS "students_tenantId_status_deletedAt_studentNumber_idx"
  ON "students"("tenantId", "status", "deletedAt", "studentNumber");
CREATE INDEX IF NOT EXISTS "student_subject_enrollments_tenantId_levelId_subjectId_isActive_month_endedMonth_idx"
  ON "student_subject_enrollments"("tenantId", "levelId", "subjectId", "isActive", "month", "endedMonth");
CREATE INDEX IF NOT EXISTS "student_status_history_tenantId_studentId_effectiveDate_idx"
  ON "student_status_history"("tenantId", "studentId", "effectiveDate");
CREATE INDEX IF NOT EXISTS "attendances_tenantId_studentId_lessonId_isVoided_idx"
  ON "attendances"("tenantId", "studentId", "lessonId", "isVoided");
