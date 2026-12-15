import prisma from '../prisma';
import { AppError } from '../middleware/errorHandler';
import { getStudentProfile } from './studentService';
import { getMonthlyLessonNumber, getStudentAttendanceReport } from './attendanceService';
import { getUnconfirmedBillingList } from './billingService';
import { BillingMethod, ChargeStatus, ChargeType, Prisma, Role } from '@prisma/client';
import {
  compareDates,
  getCairoDayBounds,
  getCairoToday,
  getCurrentMonth,
  getMonthFromDate,
  isDateValid,
  isMonthValid,
} from '../utils/date';
import { buildPaginatedResponse, parsePagination } from '../utils/pagination';

export { getStudentAttendanceReport };

/**
 * FR-RPT-01: Student Statement
 */
export async function getStudentStatement(studentId: string) {
  return getStudentProfile(studentId);
}

/**
 * FR-RPT-02: Debtors List (Admin and Assistant)
 * Filter by subjectId and levelId
 */
export async function getDebtorsList(
  filters: {
    subjectId?: string;
    levelId?: string;
    page?: string | number;
    pageSize?: string | number;
  } | undefined,
  requestingRole: Role
) {
  if (requestingRole !== Role.ADMIN && requestingRole !== Role.ASSISTANT) {
    throw new AppError(403, 'FORBIDDEN', 'Admin or Assistant access required');
  }
  const { page, pageSize } = parsePagination({
    page: filters?.page,
    pageSize: filters?.pageSize,
  });

  // Find all unpaid charges
  const whereStudent: Prisma.StudentWhereInput = {
    charges: {
      some: {
        status: ChargeStatus.UNPAID,
      },
    },
  };

  const currentMonth = getCurrentMonth();

  // If level or subject filter provided, resolve students enrolled in that
  // level/subject for the current month.
  if (filters?.levelId) {
    const rows = await prisma.$queryRaw<{ studentId: string }[]>`
      SELECT "studentId"
      FROM (
        SELECT DISTINCT ON ("studentId") "studentId", "levelId"
        FROM "student_level_history"
        WHERE "month" <= ${currentMonth}
        ORDER BY "studentId", "month" DESC
      ) sub
      WHERE "levelId" = ${filters.levelId}
    `;
    whereStudent.id = { in: rows.map((r) => r.studentId) };
  }

  if (filters?.subjectId) {
    const rows = await prisma.$queryRaw<{ studentId: string }[]>`
      SELECT DISTINCT "studentId"
      FROM "student_subject_enrollments"
      WHERE "subjectId" = ${filters.subjectId}
        AND "month" <= ${currentMonth}
        AND ("endedMonth" IS NULL OR "endedMonth" >= ${currentMonth})
    `;
    const subjectStudentIds = rows.map((r) => r.studentId);
    const existing = whereStudent.id;
    whereStudent.id =
      existing && typeof existing === 'object' && 'in' in existing
        ? { in: subjectStudentIds.filter((id) => (existing.in as string[]).includes(id)) }
        : { in: subjectStudentIds };
  }

  const [total, students, totalOutstanding] = await Promise.all([
    prisma.student.count({ where: whereStudent }),
    prisma.student.findMany({
      where: whereStudent,
      include: {
        level: true,
        subjectEnrollments: {
          where: {
            month: { lte: currentMonth },
            OR: [{ endedMonth: null }, { endedMonth: { gte: currentMonth } }],
          },
          include: { subject: true },
          orderBy: { subjectStudentNumber: 'asc' },
        },
        charges: {
          where: {
            status: ChargeStatus.UNPAID,
            ...(filters?.levelId || filters?.subjectId
              ? {
                  ...(filters.levelId ? { levelId: filters.levelId } : {}),
                  ...(filters.subjectId ? { subjectId: filters.subjectId } : {}),
                }
              : {}),
          },
          include: { subject: true },
          orderBy: { billedMonth: 'asc' },
        },
      },
      orderBy: { studentNumber: 'asc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.charge.aggregate({
      where: {
        status: ChargeStatus.UNPAID,
        student: { is: whereStudent },
        ...(filters?.levelId ? { levelId: filters.levelId } : {}),
        ...(filters?.subjectId ? { subjectId: filters.subjectId } : {}),
      },
      _sum: { amount: true },
    }),
  ]);

  const data = students.map((s) => {
    const totalUnpaid = s.charges.reduce(
      (sum, c) => sum.add(c.amount),
      new Prisma.Decimal(0)
    );
    const oldestUnpaidMonth = s.charges[0]?.billedMonth ?? null;
    const subjectNames = [
      ...new Set(s.subjectEnrollments.map((enrollment) => enrollment.subject.name)),
    ];

    return {
      studentId: s.id,
      studentNumber: s.studentNumber,
      fullName: s.fullName,
      deletedAt: s.deletedAt,
      guardianPhone: s.guardianPhone,
      studentPhone: s.studentPhone,
      levelId: s.levelId ?? null,
      levelName: s.level ? s.level.name : null,
      subjectName: subjectNames.join(' / ') || null,
      subjects: s.subjectEnrollments.map((enrollment) => ({
        subjectId: enrollment.subjectId,
        subjectName: enrollment.subject.name,
        subjectStudentNumber: enrollment.subjectStudentNumber,
      })),
      totalUnpaid: totalUnpaid.toString(),
      oldestUnpaidMonth,
      unpaidChargesCount: s.charges.length,
      unpaidCharges: s.charges.map((charge) => ({
        id: charge.id,
        billedMonth: charge.billedMonth,
        amount: charge.amount.toString(),
        subjectId: charge.subjectId,
        subjectName: charge.subject?.name ?? null,
      })),
    };
  });

  return {
    ...buildPaginatedResponse(data, total, { page, pageSize }),
    totalOutstanding: totalOutstanding._sum.amount?.toString() ?? '0',
  };
}

export type DailyAttendanceStatusFilter = 'ALL' | 'PRESENT' | 'ABSENT';
export type DailyAttendancePaymentMethodFilter = 'ALL' | 'SUBSCRIPTION' | 'PER_LESSON';

export interface DailyAttendanceReportOptions {
  levelId: string;
  date?: string;
  subjectId?: string;
  status?: string;
  paymentMethod?: string;
  page?: string | number;
  pageSize?: string | number;
}

export interface DailyAttendanceReportRow {
  id: string;
  studentId: string;
  studentNumber: number;
  fullName: string;
  deletedAt: Date | null;
  status: 'PRESENT' | 'ABSENT';
  paymentMethod: BillingMethod | null;
  billingMethod: BillingMethod | null;
  attendanceId: string | null;
  entryTimestamp: Date | null;
  recordedBy: { id: string; name: string } | null;
}

function normalizeAttendanceStatusFilter(value?: string): DailyAttendanceStatusFilter {
  if (!value || value.trim() === '') return 'ALL';
  const normalized = value.trim().toUpperCase();
  if (normalized === 'ALL') return 'ALL';
  if (normalized === 'PRESENT') return 'PRESENT';
  if (normalized === 'ABSENT') return 'ABSENT';
  throw new AppError(400, 'INVALID_STATUS', 'Invalid attendance status filter (ALL, PRESENT, ABSENT)');
}

function normalizePaymentMethodFilter(value?: string): DailyAttendancePaymentMethodFilter {
  if (!value || value.trim() === '') return 'ALL';
  const normalized = value.trim().toUpperCase();
  if (normalized === 'ALL') return 'ALL';
  if (normalized === 'SUBSCRIPTION' || normalized === 'MONTHLY') return 'SUBSCRIPTION';
  if (normalized === 'PER_LESSON' || normalized === 'SESSION') return 'PER_LESSON';
  throw new AppError(
    400,
    'INVALID_PAYMENT_METHOD',
    'Invalid payment method filter (ALL, SUBSCRIPTION, PER_LESSON)'
  );
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * FR-RPT-03: Daily Attendance Report (Lesson attendance view with filtering and pagination)
 */
export async function getAttendanceReport(
  levelIdOrOptions: string | DailyAttendanceReportOptions,
  dateArg?: string
) {
  const options: DailyAttendanceReportOptions =
    typeof levelIdOrOptions === 'string'
      ? { levelId: levelIdOrOptions, date: dateArg }
      : levelIdOrOptions;

  if (!UUID_REGEX.test(options.levelId)) {
    throw new AppError(400, 'INVALID_ID', 'Invalid level ID');
  }
  if (options.subjectId && !UUID_REGEX.test(options.subjectId)) {
    throw new AppError(400, 'INVALID_ID', 'Invalid subject ID');
  }

  const date = options.date || getCairoToday();
  if (!isDateValid(date)) {
    throw new AppError(400, 'INVALID_DATE', 'Invalid date format (YYYY-MM-DD)');
  }

  const statusFilter = normalizeAttendanceStatusFilter(options.status);
  const paymentMethodFilter = normalizePaymentMethodFilter(options.paymentMethod);
  const { page, pageSize } = parsePagination({
    page: options.page,
    pageSize: options.pageSize,
  });

  const level = await prisma.level.findUnique({
    where: { id: options.levelId },
    include: {
      levelSubjects: {
        include: { subject: true },
        orderBy: { subject: { name: 'asc' } },
      },
    },
  });
  if (!level) {
    throw new AppError(404, 'LEVEL_NOT_FOUND', 'Level not found');
  }

  // Resolve the subject for this report. A level can offer several subjects, so
  // the caller must choose one (or the level must offer exactly one).
  let subjectId = options.subjectId;
  if (subjectId) {
    const offered = level.levelSubjects.some((offer) => offer.subjectId === subjectId);
    if (!offered) {
      throw new AppError(
        400,
        'LEVEL_SUBJECT_MISMATCH',
        'Level does not offer the selected subject'
      );
    }
  } else if (level.levelSubjects.length === 1) {
    subjectId = level.levelSubjects[0].subjectId;
  } else {
    throw new AppError(
      400,
      'SUBJECT_REQUIRED',
      'يجب اختيار المادة الدراسية لعرض تقرير الحضور'
    );
  }

  const subject = level.levelSubjects.find((offer) => offer.subjectId === subjectId)!.subject;

  const lesson = await prisma.lesson.findUnique({
    where: { levelId_subjectId_date: { levelId: options.levelId, subjectId, date } },
    include: {
      level: true,
      subject: true,
      attendances: {
        where: { isVoided: false },
        select: {
          id: true,
          studentId: true,
          lessonId: true,
          entryTimestamp: true,
          student: {
            select: {
              id: true,
              studentNumber: true,
              fullName: true,
              deletedAt: true,
            },
          },
          recordedBy: { select: { id: true, name: true } },
        },
        orderBy: { entryTimestamp: 'asc' },
      },
    },
  });

  const levelPayload = {
    id: level.id,
    name: level.name,
    isActive: level.isActive,
    subjectId,
    subjectName: subject.name,
    subject,
    subjects: level.levelSubjects.map((offer) => ({
      id: offer.subject.id,
      name: offer.subject.name,
      isActive: offer.subject.isActive,
      levelSubjectId: offer.id,
      isOffered: offer.isActive,
    })),
  };

  if (!lesson) {
    return {
      ...buildPaginatedResponse([], 0, { page, pageSize }),
      pageSize,
      rows: [] as DailyAttendanceReportRow[],
      lesson: null,
      lessonExists: false,
      lessonNumber: 0,
      date,
      levelId: level.id,
      subjectId,
      subjectName: subject.name,
      level: levelPayload,
      filters: {
        status: statusFilter,
        paymentMethod: paymentMethodFilter,
      },
      summary: {
        totalStudents: 0,
        presentCount: 0,
        absentCount: 0,
        subscriptionCount: 0,
        perLessonCount: 0,
        unconfirmedCount: 0,
        filteredTotal: 0,
      },
    };
  }

  const lessonNumber = await getMonthlyLessonNumber(options.levelId, subjectId, date);
  const lessonMonth = getMonthFromDate(date);

  const studentsWithEnrollment = await prisma.student.findMany({
    where: {
      deletedAt: null,
      levelId: options.levelId,
      enrollmentDate: { lte: date },
      subjectEnrollments: {
        some: {
          subjectId,
          month: { lte: lessonMonth },
          OR: [{ endedMonth: null }, { endedMonth: { gte: lessonMonth } }],
        },
      },
    },
    select: {
      id: true,
      studentNumber: true,
      fullName: true,
      enrollmentDate: true,
      statusHistories: {
        where: { effectiveDate: { lte: date } },
        orderBy: { effectiveDate: 'desc' },
        take: 1,
        select: { status: true },
      },
    },
  });

  const attendedStudentIds = new Set(lesson.attendances.map((a) => a.studentId));
  const absentStudents = studentsWithEnrollment.filter((s) => {
    const latestStatus = s.statusHistories[0];
    if (!latestStatus || latestStatus.status !== 'ACTIVE') return false;
    if (compareDates(s.enrollmentDate, date) > 0) return false;
    return !attendedStudentIds.has(s.id);
  });

  const allStudentIds = Array.from(
    new Set([
      ...lesson.attendances.map((a) => a.studentId),
      ...absentStudents.map((s) => s.id),
    ])
  );

  const billingMethodByStudent = new Map<string, BillingMethod>();
  if (allStudentIds.length > 0) {
    const billingStates = await prisma.monthlyBillingState.findMany({
      where: {
        studentId: { in: allStudentIds },
        subjectId,
        month: lessonMonth,
      },
      select: { studentId: true, method: true, isConfirmed: true },
    });

    for (const state of billingStates) {
      if (state.isConfirmed) {
        billingMethodByStudent.set(state.studentId, state.method);
      }
    }

    const unresolvedIds = allStudentIds.filter((id) => !billingMethodByStudent.has(id));
    if (unresolvedIds.length > 0) {
      const fallbackCharges = await prisma.charge.findMany({
        where: {
          studentId: { in: unresolvedIds },
          subjectId,
          billedMonth: lessonMonth,
          status: { not: ChargeStatus.VOIDED },
        },
        select: { studentId: true, type: true },
        orderBy: { createdAt: 'desc' },
      });

      for (const charge of fallbackCharges) {
        if (!billingMethodByStudent.has(charge.studentId)) {
          billingMethodByStudent.set(
            charge.studentId,
            charge.type === ChargeType.SUBSCRIPTION
              ? BillingMethod.SUBSCRIPTION
              : BillingMethod.PER_LESSON
          );
        }
      }
    }
  }

  const allRows: DailyAttendanceReportRow[] = [
    ...lesson.attendances.map((att) => {
      const paymentMethod = billingMethodByStudent.get(att.studentId) ?? null;
      return {
        id: att.id,
        studentId: att.studentId,
        studentNumber: att.student.studentNumber,
        fullName: att.student.fullName,
        deletedAt: att.student.deletedAt,
        status: 'PRESENT' as const,
        paymentMethod,
        billingMethod: paymentMethod,
        attendanceId: att.id,
        entryTimestamp: att.entryTimestamp,
        recordedBy: att.recordedBy,
      };
    }),
    ...absentStudents.map((stu) => {
      const paymentMethod = billingMethodByStudent.get(stu.id) ?? null;
      return {
        id: stu.id,
        studentId: stu.id,
        studentNumber: stu.studentNumber,
        fullName: stu.fullName,
        deletedAt: null,
        status: 'ABSENT' as const,
        paymentMethod,
        billingMethod: paymentMethod,
        attendanceId: null,
        entryTimestamp: null,
        recordedBy: null,
      };
    }),
  ].sort((a, b) => a.studentNumber - b.studentNumber);

  const subscriptionCount = allRows.filter(
    (row) => row.paymentMethod === BillingMethod.SUBSCRIPTION
  ).length;
  const perLessonCount = allRows.filter(
    (row) => row.paymentMethod === BillingMethod.PER_LESSON
  ).length;
  const unconfirmedCount = allRows.filter((row) => row.paymentMethod === null).length;

  const filteredRows = allRows.filter((row) => {
    if (statusFilter !== 'ALL' && row.status !== statusFilter) return false;
    if (paymentMethodFilter !== 'ALL' && row.paymentMethod !== paymentMethodFilter) return false;
    return true;
  });

  const total = filteredRows.length;
  const start = (page - 1) * pageSize;
  const pagedRows = filteredRows.slice(start, start + pageSize);

  return {
    ...buildPaginatedResponse(pagedRows, total, { page, pageSize }),
    pageSize,
    rows: pagedRows,
    lesson: {
      id: lesson.id,
      levelId: lesson.levelId,
      subjectId: lesson.subjectId,
      date: lesson.date,
      level: { id: lesson.level.id, name: lesson.level.name },
      subject: { id: lesson.subject.id, name: lesson.subject.name },
    },
    lessonExists: true,
    lessonNumber,
    date,
    levelId: level.id,
    subjectId,
    subjectName: subject.name,
    level: levelPayload,
    filters: {
      status: statusFilter,
      paymentMethod: paymentMethodFilter,
    },
    summary: {
      totalStudents: allRows.length,
      presentCount: lesson.attendances.length,
      absentCount: absentStudents.length,
      subscriptionCount,
      perLessonCount,
      unconfirmedCount,
      filteredTotal: total,
    },
  };
}

/**
 * FR-RPT-04: Monthly Financial Summary (Admin only)
 * By subject and level for a given billed month (D2).
 * Every level/subject offering is its own row, and charges/payments are matched
 * on the exact level+subject so a student enrolled in multiple subjects is
 * never double counted.
 */
export async function getMonthlyFinancialSummary(month: string) {
  if (!isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'Invalid month format (YYYY-MM)');
  }

  // Get all level/subject offerings
  const offers = await prisma.levelSubject.findMany({
    include: {
      level: true,
      subject: true,
    },
    orderBy: [{ level: { name: 'asc' } }, { subject: { name: 'asc' } }],
  });

  const summary = [];

  for (const offer of offers) {
    // Students enrolled in this exact level+subject for the month
    const enrollments = await prisma.studentSubjectEnrollment.findMany({
      where: {
        levelId: offer.levelId,
        subjectId: offer.subjectId,
        month: { lte: month },
        OR: [{ endedMonth: null }, { endedMonth: { gte: month } }],
      },
      select: { studentId: true },
    });
    const studentIds = [...new Set(enrollments.map((enrollment) => enrollment.studentId))];

    if (studentIds.length === 0) {
      summary.push({
        subjectId: offer.subjectId,
        subjectName: offer.subject.name,
        levelId: offer.levelId,
        levelName: offer.level.name,
        archivedStudentsCount: 0,
        studentsCount: 0,
        charged: '0',
        collected: '0',
        waived: '0',
        outstanding: '0',
      });
      continue;
    }

    const archivedStudentsCount = await prisma.student.count({
      where: {
        id: { in: studentIds },
        deletedAt: { not: null },
      },
    });

    // 1. Non-voided charges billed in the month for this level+subject
    const charges = await prisma.charge.findMany({
      where: {
        billedMonth: month,
        levelId: offer.levelId,
        subjectId: offer.subjectId,
        status: { not: ChargeStatus.VOIDED },
      },
    });

    const chargedTotal = charges.reduce(
      (sum, c) => sum.add(c.amount),
      new Prisma.Decimal(0)
    );

    const waivedTotal = charges
      .filter((c) => c.status === ChargeStatus.WAIVED)
      .reduce((sum, c) => sum.add(c.amount), new Prisma.Decimal(0));

    const outstandingTotal = charges
      .filter((c) => c.status === ChargeStatus.UNPAID)
      .reduce((sum, c) => sum.add(c.amount), new Prisma.Decimal(0));

    // 2. Collected = payments whose Received On falls in the month (D2),
    //    scoped to this level+subject through their charge.
    const payments = await prisma.payment.findMany({
      where: {
        receivedOn: { startsWith: month },
        isVoided: false,
        charge: {
          levelId: offer.levelId,
          subjectId: offer.subjectId,
        },
      },
    });

    const collectedTotal = payments.reduce(
      (sum, p) => sum.add(p.amount),
      new Prisma.Decimal(0)
    );

    summary.push({
      subjectId: offer.subjectId,
      subjectName: offer.subject.name,
      levelId: offer.levelId,
      levelName: offer.level.name,
      archivedStudentsCount,
      studentsCount: studentIds.length,
      charged: chargedTotal.toString(),
      collected: collectedTotal.toString(),
      waived: waivedTotal.toString(),
      outstanding: outstandingTotal.toString(),
    });
  }

  return { month, summary };
}

/**
 * FR-RPT-05: Daily Collections
 * Payments recorded on a specific date (based on entryTimestamp, D2).
 * Admin and Assistant see the same daily collection totals and entries.
 */
export async function getDailyCollections(date: string) {
  const { start: startOfDay, end: endOfDay } = getCairoDayBounds(date);

  const where: Prisma.PaymentWhereInput = {
    isVoided: false,
    entryTimestamp: {
      gte: startOfDay,
      lte: endOfDay,
    },
  };

  const payments = await prisma.payment.findMany({
    where,
    include: {
      student: {
        select: {
          id: true,
          studentNumber: true,
          fullName: true,
          deletedAt: true,
        },
      },
      charge: {
        include: {
          level: { select: { id: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
      },
      recordedBy: {
        select: {
          id: true,
          name: true,
          username: true,
        },
      },
    },
    orderBy: { entryTimestamp: 'asc' },
  });

  const totalAmount = payments.reduce(
    (sum, p) => sum.add(p.amount),
    new Prisma.Decimal(0)
  );

  return {
    date,
    totalAmount: totalAmount.toString(),
    paymentsCount: payments.length,
    payments,
  };
}

/**
 * FR-RPT-06: Unconfirmed Billing List
 */
export async function getUnconfirmedReport(month: string) {
  return getUnconfirmedBillingList(month);
}
