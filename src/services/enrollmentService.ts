import prisma from '../prisma';
import { AppError } from '../middleware/errorHandler';
import { Prisma } from '@prisma/client';

type DbClient = Prisma.TransactionClient | typeof prisma;

/**
 * A student belongs to exactly one level (stage). The level is recorded per
 * month so historical attendance/billing/exams stay accurate.
 */
export async function getStudentLevelForMonth(
  studentId: string,
  month: string,
  client: DbClient = prisma
): Promise<string | null> {
  const history = await client.studentLevelHistory.findFirst({
    where: { studentId, month: { lte: month } },
    orderBy: { month: 'desc' },
    select: { levelId: true },
  });
  if (history) return history.levelId;

  const student = await client.student.findUnique({
    where: { id: studentId },
    select: { levelId: true },
  });
  return student?.levelId ?? null;
}

/** Enrollments covering a month (historical included, even if later removed). */
export function enrollmentCoverageWhere(month: string): Prisma.StudentSubjectEnrollmentWhereInput {
  return {
    month: { lte: month },
    OR: [{ endedMonth: null }, { endedMonth: { gte: month } }],
  };
}

/** Enrollments that are still active for new attendance/billing in a month. */
export function activeEnrollmentWhere(month: string): Prisma.StudentSubjectEnrollmentWhereInput {
  return {
    ...enrollmentCoverageWhere(month),
    isActive: true,
  };
}

export async function getStudentSubjectIdsForMonth(
  studentId: string,
  month: string,
  options: { activeOnly?: boolean } = {},
  client: DbClient = prisma
): Promise<string[]> {
  const enrollments = await client.studentSubjectEnrollment.findMany({
    where: {
      studentId,
      ...(options.activeOnly ? activeEnrollmentWhere(month) : enrollmentCoverageWhere(month)),
    },
    select: { subjectId: true },
  });
  return [...new Set(enrollments.map((enrollment) => enrollment.subjectId))];
}

export async function assertSubjectOffered(levelId: string, subjectId: string, client: DbClient = prisma) {
  const offer = await client.levelSubject.findFirst({
    where: { levelId, subjectId },
    include: { subject: true, level: true },
  });
  if (!offer) {
    throw new AppError(
      400,
      'SUBJECT_NOT_IN_LEVEL',
      'المادة المحددة غير متاحة داخل المستوى الدراسي للطالب'
    );
  }
  if (!offer.isActive || !offer.subject.isActive || !offer.level.isActive) {
    throw new AppError(400, 'SUBJECT_INACTIVE', 'المادة الدراسية أو المستوى غير مفعّل');
  }
  return offer;
}

async function allocateSubjectStudentNumber(
  client: DbClient,
  levelId: string,
  subjectId: string
): Promise<number> {
  const aggregate = await client.studentSubjectEnrollment.aggregate({
    where: { levelId, subjectId },
    _max: { subjectStudentNumber: true },
  });
  return (aggregate._max.subjectStudentNumber ?? 0) + 1;
}

/**
 * Enroll (or re-activate) a student in a subject offered by their level.
 * The per-(level, subject) number stays stable across removals.
 */
export async function addSubjectEnrollment(
  client: DbClient,
  input: {
    studentId: string;
    levelId: string;
    subjectId: string;
    month: string;
  }
) {
  await assertSubjectOffered(input.levelId, input.subjectId, client);

  const existing = await client.studentSubjectEnrollment.findFirst({
    where: { studentId: input.studentId, subjectId: input.subjectId },
    orderBy: { month: 'desc' },
  });

  if (existing) {
    if (existing.isActive && !existing.endedMonth && existing.levelId === input.levelId) {
      return existing;
    }
    return client.studentSubjectEnrollment.update({
      where: { id: existing.id },
      data: {
        levelId: input.levelId,
        isActive: true,
        endedMonth: null,
      },
      include: { subject: true, level: true },
    });
  }

  const subjectStudentNumber = await allocateSubjectStudentNumber(
    client,
    input.levelId,
    input.subjectId
  );

  return client.studentSubjectEnrollment.create({
    data: {
      studentId: input.studentId,
      levelId: input.levelId,
      subjectId: input.subjectId,
      month: input.month,
      subjectStudentNumber,
      isActive: true,
    },
    include: { subject: true, level: true },
  });
}

/** Remove a subject enrollment from the given month onward (history is kept). */
export async function removeSubjectEnrollment(
  client: DbClient,
  input: { studentId: string; subjectId: string; month: string }
) {
  const enrollment = await client.studentSubjectEnrollment.findFirst({
    where: {
      studentId: input.studentId,
      subjectId: input.subjectId,
      ...enrollmentCoverageWhere(input.month),
    },
    orderBy: { month: 'desc' },
  });

  if (!enrollment) {
    throw new AppError(404, 'ENROLLMENT_NOT_FOUND', 'لا يوجد تسجيل لهذه المادة في الشهر المحدد');
  }

  return client.studentSubjectEnrollment.update({
    where: { id: enrollment.id },
    data: {
      isActive: false,
      endedMonth: input.month,
    },
    include: { subject: true, level: true },
  });
}

/** True when the student has an active enrollment in the lesson's subject. */
export async function assertStudentEnrolledInSubject(
  studentId: string,
  levelId: string,
  subjectId: string,
  month: string,
  client: DbClient = prisma
) {
  const enrollment = await client.studentSubjectEnrollment.findFirst({
    where: {
      studentId,
      levelId,
      subjectId,
      ...activeEnrollmentWhere(month),
    },
  });
  if (!enrollment) {
    throw new AppError(
      400,
      'SUBJECT_NOT_ENROLLED',
      'الطالب غير مسجل في هذه المادة خلال الشهر المحدد'
    );
  }
  return enrollment;
}
