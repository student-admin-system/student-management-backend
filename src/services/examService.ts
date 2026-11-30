import { Prisma } from '@prisma/client';
import prisma from '../prisma';
import { AppError } from '../middleware/errorHandler';
import { getCurrentMonth, getMonthFromDate, isDateValid, isMonthValid } from '../utils/date';

export interface CreateExamInput {
  subjectId: string;
  levelId: string;
  title: string;
  date: string;
  maxScore: number;
}

export interface ExamGradeInput {
  studentId: string;
  score: number | null;
}

function assertMonth(month: string) {
  if (!isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'يرجى اختيار شهر صحيح بصيغة YYYY-MM');
  }
}

function assertScorePrecision(score: number) {
  if (
    !Number.isFinite(score) ||
    Math.abs(score * 100 - Math.round(score * 100)) >= 1e-8
  ) {
    throw new AppError(400, 'INVALID_SCORE', 'يجب أن تحتوي الدرجة على منزلتين عشريتين كحد أقصى');
  }
}

async function findExam(examId: string) {
  const exam = await prisma.exam.findUnique({
    where: { id: examId },
    include: {
      subject: { select: { id: true, name: true } },
      level: { select: { id: true, name: true, subjectId: true } },
    },
  });
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'الامتحان غير موجود');
  return exam;
}

async function getEligibleStudents(exam: { id: string; date: string; month: string; levelId: string }) {
  const candidates = await prisma.student.findMany({
    where: {
      deletedAt: null,
      enrollmentDate: { lte: exam.date },
      combinationHistories: {
        some: { levelId: exam.levelId, month: { lte: exam.month } },
      },
    },
    select: {
      id: true,
      studentNumber: true,
      fullName: true,
      combinationHistories: {
        where: { month: { lte: exam.month } },
        orderBy: { month: 'desc' },
        take: 1,
        select: { levelId: true },
      },
      statusHistories: {
        where: { effectiveDate: { lte: exam.date } },
        orderBy: { effectiveDate: 'desc' },
        take: 1,
        select: { status: true },
      },
    },
    orderBy: { studentNumber: 'asc' },
  });

  return candidates.filter(
    (student) =>
      student.combinationHistories[0]?.levelId === exam.levelId &&
      student.statusHistories[0]?.status === 'ACTIVE'
  );
}

export async function listExams(filters: {
  subjectId?: string;
  levelId?: string;
  month?: string;
}) {
  if (filters.month) assertMonth(filters.month);
  if (filters.levelId && filters.subjectId) {
    const level = await prisma.level.findUnique({
      where: { id: filters.levelId },
      select: { subjectId: true },
    });
    if (!level) throw new AppError(404, 'LEVEL_NOT_FOUND', 'المستوى غير موجود');
    if (level.subjectId !== filters.subjectId) {
      throw new AppError(400, 'LEVEL_SUBJECT_MISMATCH', 'المستوى لا يتبع المادة المختارة');
    }
  }

  return prisma.exam.findMany({
    where: {
      ...(filters.subjectId && { subjectId: filters.subjectId }),
      ...(filters.levelId && { levelId: filters.levelId }),
      ...(filters.month && { month: filters.month }),
    },
    include: {
      subject: { select: { id: true, name: true } },
      level: { select: { id: true, name: true } },
      _count: { select: { results: true } },
    },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
  });
}

export async function createExam(input: CreateExamInput) {
  const title = input.title.trim();
  if (!title) throw new AppError(400, 'INVALID_TITLE', 'يرجى إدخال اسم الامتحان');
  if (!isDateValid(input.date)) {
    throw new AppError(400, 'INVALID_DATE', 'تاريخ الامتحان غير صحيح');
  }
  if (!Number.isFinite(input.maxScore) || input.maxScore <= 0) {
    throw new AppError(400, 'INVALID_MAX_SCORE', 'الدرجة النهائية يجب أن تكون أكبر من صفر');
  }
  assertScorePrecision(input.maxScore);
  if (input.maxScore > 99999999.99) {
    throw new AppError(400, 'INVALID_MAX_SCORE', 'الدرجة النهائية أكبر من الحد المسموح');
  }

  const level = await prisma.level.findUnique({
    where: { id: input.levelId },
    select: { id: true, subjectId: true, isActive: true, subject: { select: { isActive: true } } },
  });
  if (!level) throw new AppError(404, 'LEVEL_NOT_FOUND', 'المستوى غير موجود');
  if (level.subjectId !== input.subjectId) {
    throw new AppError(400, 'LEVEL_SUBJECT_MISMATCH', 'المستوى لا يتبع المادة المختارة');
  }
  if (!level.isActive || !level.subject.isActive) {
    throw new AppError(400, 'SUBJECT_LEVEL_INACTIVE', 'لا يمكن إنشاء امتحان لمادة أو مستوى غير نشط');
  }

  return prisma.exam.create({
    data: {
      subjectId: input.subjectId,
      levelId: input.levelId,
      title,
      date: input.date,
      month: getMonthFromDate(input.date),
      maxScore: new Prisma.Decimal(input.maxScore),
    },
    include: {
      subject: { select: { id: true, name: true } },
      level: { select: { id: true, name: true } },
    },
  });
}

export async function deleteExam(examId: string) {
  await findExam(examId);
  await prisma.exam.delete({ where: { id: examId } });
  return { deleted: true };
}

export async function getExamStudents(examId: string) {
  const exam = await findExam(examId);
  const students = await getEligibleStudents(exam);
  const results = students.length
    ? await prisma.examResult.findMany({
        where: { examId, studentId: { in: students.map((student) => student.id) } },
        select: { studentId: true, score: true },
      })
    : [];
  const resultByStudent = new Map(results.map((result) => [result.studentId, result.score]));

  return {
    exam,
    students: students.map((student) => {
      const score = resultByStudent.get(student.id);
      return {
        id: student.id,
        studentNumber: student.studentNumber,
        fullName: student.fullName,
        score: score?.toString() ?? null,
        status: score === undefined ? 'ABSENT' : 'GRADED',
      };
    }),
  };
}

export async function saveExamResults(examId: string, results: ExamGradeInput[]) {
  const exam = await findExam(examId);
  const studentIds = results.map((result) => result.studentId);
  if (new Set(studentIds).size !== studentIds.length) {
    throw new AppError(400, 'DUPLICATE_STUDENTS', 'لا يمكن تكرار الطالب في درجات الامتحان');
  }

  const eligibleStudents = await getEligibleStudents(exam);
  const eligibleIds = new Set(eligibleStudents.map((student) => student.id));
  if (studentIds.some((studentId) => !eligibleIds.has(studentId))) {
    throw new AppError(400, 'STUDENT_NOT_ELIGIBLE', 'يوجد طالب غير مسجل ونشط في مادة ومستوى الامتحان');
  }

  const maxScore = new Prisma.Decimal(exam.maxScore);
  for (const result of results) {
    if (result.score === null) continue;
    assertScorePrecision(result.score);
    if (result.score < 0 || result.score > 99999999.99) {
      throw new AppError(400, 'INVALID_SCORE', 'الدرجة المدخلة خارج النطاق المسموح');
    }
    if (new Prisma.Decimal(result.score).greaterThan(maxScore)) {
      throw new AppError(400, 'SCORE_EXCEEDS_MAX', 'الدرجة لا يمكن أن تتجاوز الدرجة النهائية للامتحان');
    }
  }

  await prisma.$transaction(async (tx) => {
    for (const result of results) {
      if (result.score === null) {
        await tx.examResult.deleteMany({
          where: { examId, studentId: result.studentId },
        });
      } else {
        await tx.examResult.upsert({
          where: { examId_studentId: { examId, studentId: result.studentId } },
          create: {
            examId,
            studentId: result.studentId,
            score: new Prisma.Decimal(result.score),
          },
          update: { score: new Prisma.Decimal(result.score) },
        });
      }
    }
  });

  return getExamStudents(examId);
}

export async function getStudentExamResults(studentId: string, requestedMonth?: string) {
  const month = requestedMonth || getCurrentMonth();
  assertMonth(month);

  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: {
      id: true,
      enrollmentDate: true,
      combinationHistories: {
        where: { month: { lte: month } },
        orderBy: { month: 'desc' },
        take: 1,
        select: { levelId: true },
      },
      statusHistories: {
        where: { effectiveDate: { lte: `${month}-31` } },
        orderBy: { effectiveDate: 'asc' },
        select: { effectiveDate: true, status: true },
      },
    },
  });
  if (!student) throw new AppError(404, 'STUDENT_NOT_FOUND', 'الطالب غير موجود');

  const levelId = student.combinationHistories[0]?.levelId;
  if (!levelId) return { month, results: [] };

  const exams = await prisma.exam.findMany({
    where: {
      month,
      levelId,
      date: { gte: student.enrollmentDate },
    },
    include: {
      subject: { select: { id: true, name: true } },
      level: { select: { id: true, name: true } },
      results: {
        where: { studentId },
        select: { score: true },
        take: 1,
      },
    },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
  });

  const results = exams
    .filter((exam) => {
      let status = 'INACTIVE';
      for (const history of student.statusHistories) {
        if (history.effectiveDate <= exam.date) status = history.status;
      }
      return status === 'ACTIVE';
    })
    .map((exam) => ({
      id: exam.id,
      title: exam.title,
      date: exam.date,
      month: exam.month,
      maxScore: exam.maxScore.toString(),
      subject: exam.subject,
      level: exam.level,
      score: exam.results[0]?.score.toString() ?? null,
      status: exam.results.length ? 'GRADED' : 'ABSENT',
    }));

  return { month, results };
}
