import prisma, { getTenantId } from '../prisma';
import { AppError } from '../middleware/errorHandler';
import { getMonthlyLessonNumber, getStudentAttendanceReport } from './attendanceService';
import { getUnconfirmedBillingList } from './billingService';
import { BillingMethod, ChargeStatus, Prisma, Role } from '@prisma/client';
import {
  getCairoDayBounds,
  getCairoToday,
  getCurrentMonth,
  getMonthFromDate,
  isDateValid,
  isMonthValid,
} from '../utils/date';
import { buildPaginatedResponse, parsePagination } from '../utils/pagination';
import { normalizeArabic } from '../utils/arabic';

export { getStudentAttendanceReport };

/** Build a normalized multi-token student search filter (name, number, phone). */
function buildStudentSearchWhere(search?: string): Prisma.StudentWhereInput | null {
  const trimmed = (search ?? '').trim();
  if (!trimmed) return null;

  const phoneDigits = trimmed.replace(/[\s\-+]/g, '');
  if (/^\d{6,}$/.test(phoneDigits)) {
    return {
      OR: [
        { studentPhone: { contains: phoneDigits } },
        { guardianPhone: { contains: phoneDigits } },
      ],
    };
  }

  const normalized = normalizeArabic(trimmed);
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  const tokenClauses: Prisma.StudentWhereInput[] = tokens.map((token) => ({
    OR: [
      { normalizedName: { contains: token, mode: 'insensitive' } },
      { fullName: { contains: token, mode: 'insensitive' } },
    ],
  }));

  const numeric = /^\d+$/.test(trimmed) ? parseInt(trimmed, 10) : null;
  if (numeric !== null) {
    return {
      OR: [
        { studentNumber: numeric },
        ...(tokenClauses.length === 1 ? tokenClauses : [{ AND: tokenClauses }]),
      ],
    };
  }

  return tokenClauses.length === 1 ? tokenClauses[0] : { AND: tokenClauses };
}

/** FR-RPT-01: Student Statement */
export async function getStudentStatement(
  studentId: string,
  options: {
    chargesPage?: string | number;
    paymentsPage?: string | number;
    attendancePage?: string | number;
    pageSize?: string | number;
  } = {}
) {
  const { page: chargesPage, pageSize } = parsePagination({
    page: options.chargesPage,
    pageSize: options.pageSize,
  });
  const { page: paymentsPage } = parsePagination({
    page: options.paymentsPage,
    pageSize: options.pageSize,
  });
  const { page: attendancePage } = parsePagination({
    page: options.attendancePage,
    pageSize: options.pageSize,
  });

  const student = await prisma.student.findUnique({
    where: { id: studentId },
    include: {
      level: true,
      subjectEnrollments: {
        where: { isActive: true, endedMonth: null },
        include: { subject: true, level: true },
        orderBy: { subjectStudentNumber: 'asc' },
      },
    },
  });
  if (!student) {
    throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  }

  const [totalCharges, totalPayments, totalAttendances, charges, paymentGroups, attendances, totals] = await Promise.all([
    prisma.charge.count({ where: { studentId } }),
    prisma.paymentGroup.count({ where: { studentId } }),
    prisma.attendance.count({ where: { studentId } }),
    prisma.charge.findMany({
      where: { studentId },
      include: { level: true, subject: true },
      orderBy: { createdAt: 'desc' },
      skip: (chargesPage - 1) * pageSize,
      take: pageSize,
    }),
    prisma.paymentGroup.findMany({
      where: { studentId },
      include: {
        subject: true,
        payments: { include: { charge: true } },
        recordedBy: { select: { id: true, name: true, username: true } },
      },
      orderBy: { entryTimestamp: 'desc' },
      skip: (paymentsPage - 1) * pageSize,
      take: pageSize,
    }),
    prisma.attendance.findMany({
      where: { studentId },
      include: {
        lesson: { include: { level: true, subject: true } },
        recordedBy: { select: { id: true, name: true } },
      },
      orderBy: { entryTimestamp: 'desc' },
      skip: (attendancePage - 1) * pageSize,
      take: pageSize,
    }),
    Promise.all([
      prisma.charge.aggregate({
        where: { studentId, status: { not: ChargeStatus.VOIDED } },
        _sum: { amount: true },
      }),
      prisma.charge.aggregate({
        where: { studentId, status: ChargeStatus.UNPAID },
        _sum: { amount: true },
      }),
      prisma.charge.aggregate({
        where: { studentId, status: ChargeStatus.WAIVED },
        _sum: { amount: true },
      }),
      prisma.paymentGroup.aggregate({
        where: { studentId, isVoided: false },
        _sum: { totalAmount: true },
      }),
    ]),
  ]);
  const [chargedTotal, outstandingTotal, waivedTotal, paidTotal] = totals;
  const currentSubjects = student.subjectEnrollments.map((enrollment) => ({
    id: enrollment.subject.id,
    name: enrollment.subject.name,
    subjectId: enrollment.subjectId,
    subjectStudentNumber: enrollment.subjectStudentNumber,
    enrollmentId: enrollment.id,
    levelId: enrollment.levelId,
    levelName: enrollment.level.name,
  }));
  const currentCombination = student.level
    ? `${student.level.name}${currentSubjects.length ? ` - ${currentSubjects.map((item) => item.name).join(' / ')}` : ''}`
    : null;
  const formattedCharges = charges.map((charge) => ({
    ...charge,
    month: charge.billedMonth,
    subjectName: charge.subject?.name ?? null,
    levelName: charge.level?.name ?? null,
  }));
  const formattedPaymentGroups = paymentGroups.map((group) => ({
    ...group,
    user: group.recordedBy,
  }));

  return {
    ...student,
    charges: formattedCharges,
    paymentGroups: formattedPaymentGroups,
    attendances,
    currentLevel: student.level,
    currentCombination,
    currentSubjects,
    totals: {
      charged: (chargedTotal._sum.amount ?? new Prisma.Decimal(0)).toString(),
      paid: (paidTotal._sum.totalAmount ?? new Prisma.Decimal(0)).toString(),
      waived: (waivedTotal._sum.amount ?? new Prisma.Decimal(0)).toString(),
      outstanding: (outstandingTotal._sum.amount ?? new Prisma.Decimal(0)).toString(),
    },
    totalCharged: (chargedTotal._sum.amount ?? new Prisma.Decimal(0)).toString(),
    totalPaid: (paidTotal._sum.totalAmount ?? new Prisma.Decimal(0)).toString(),
    totalWaived: (waivedTotal._sum.amount ?? new Prisma.Decimal(0)).toString(),
    outstandingBalance: (outstandingTotal._sum.amount ?? new Prisma.Decimal(0)).toString(),
    chargesPagination: buildPaginatedResponse(formattedCharges, totalCharges, {
      page: chargesPage,
      pageSize,
    }),
    paymentsPagination: buildPaginatedResponse(formattedPaymentGroups, totalPayments, {
      page: paymentsPage,
      pageSize,
    }),
    attendancePagination: buildPaginatedResponse(attendances, totalAttendances, {
      page: attendancePage,
      pageSize,
    }),
  };
}

/**
 * FR-RPT-02: Debtors List (Admin and Assistant)
 * Filter by subjectId and levelId
 */
export async function getDebtorsList(
  filters: {
    subjectId?: string;
    levelId?: string;
    search?: string;
    q?: string;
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
  const whereStudent: Prisma.StudentWhereInput = {};

  const currentMonth = getCurrentMonth();

  const searchWhere = buildStudentSearchWhere(filters?.search ?? filters?.q);
  if (searchWhere) {
    whereStudent.AND = [searchWhere];
  }

  const chargeFilters = {
    status: ChargeStatus.UNPAID,
    ...(filters?.levelId ? { levelId: filters.levelId } : {}),
    ...(filters?.subjectId ? { subjectId: filters.subjectId } : {}),
  };
  whereStudent.charges = { some: chargeFilters };

  if (filters?.levelId || filters?.subjectId) {
    whereStudent.subjectEnrollments = {
      some: {
        isActive: true,
        month: { lte: currentMonth },
        OR: [{ endedMonth: null }, { endedMonth: { gte: currentMonth } }],
        ...(filters.levelId ? { levelId: filters.levelId } : {}),
        ...(filters.subjectId ? { subjectId: filters.subjectId } : {}),
      },
    };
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
            ...chargeFilters,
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
        ...chargeFilters,
        student: { is: whereStudent },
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
    include: { level: true, subject: true },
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

  if (!lesson || lesson.cancelledAt) {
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
  const tenantId = getTenantId();
  const reportRows = Prisma.sql`
    WITH eligible AS (
      SELECT s."id", s."studentNumber", s."fullName"
      FROM "students" s
      JOIN LATERAL (
        SELECT h."status" FROM "student_status_history" h
        WHERE h."tenantId" = ${tenantId} AND h."studentId" = s."id"
          AND h."effectiveDate" <= ${date}
        ORDER BY h."effectiveDate" DESC LIMIT 1
      ) status_on_date ON status_on_date."status" = 'ACTIVE'
      WHERE s."tenantId" = ${tenantId}
        AND s."deletedAt" IS NULL
        AND s."levelId" = ${options.levelId}
        AND s."enrollmentDate" <= ${date}
        AND EXISTS (
          SELECT 1 FROM "student_subject_enrollments" e
          WHERE e."tenantId" = ${tenantId} AND e."studentId" = s."id"
            AND e."levelId" = ${options.levelId} AND e."subjectId" = ${subjectId}
            AND e."month" <= ${lessonMonth}
            AND (e."endedMonth" IS NULL OR e."endedMonth" >= ${lessonMonth})
        )
    ), report_rows AS (
      SELECT
        a."id"::text AS "id", s."id"::text AS "studentId",
        s."studentNumber", s."fullName", s."deletedAt",
        'PRESENT'::text AS "status",
        COALESCE(billing."method"::text, recent_charge."method") AS "paymentMethod",
        a."id"::text AS "attendanceId", a."entryTimestamp",
        u."id"::text AS "recordedById", u."name" AS "recordedByName"
      FROM "attendances" a
      JOIN "students" s ON s."id" = a."studentId" AND s."tenantId" = ${tenantId}
      LEFT JOIN "users" u ON u."id" = a."recordedById" AND u."tenantId" = ${tenantId}
      LEFT JOIN LATERAL (
        SELECT b."method" FROM "monthly_billing_states" b
        WHERE b."tenantId" = ${tenantId} AND b."studentId" = s."id"
          AND b."subjectId" = ${subjectId} AND b."month" = ${lessonMonth}
          AND b."isConfirmed" = TRUE LIMIT 1
      ) billing ON TRUE
      LEFT JOIN LATERAL (
        SELECT CASE WHEN c."type" = 'SUBSCRIPTION' THEN 'SUBSCRIPTION' ELSE 'PER_LESSON' END AS "method"
        FROM "charges" c
        WHERE c."tenantId" = ${tenantId} AND c."studentId" = s."id"
          AND c."subjectId" = ${subjectId} AND c."billedMonth" = ${lessonMonth}
          AND c."status" <> 'VOIDED'
        ORDER BY c."createdAt" DESC LIMIT 1
      ) recent_charge ON billing."method" IS NULL
      WHERE a."tenantId" = ${tenantId} AND a."lessonId" = ${lesson.id}
        AND a."isVoided" = FALSE

      UNION ALL

      SELECT
        e."id"::text AS "id", e."id"::text AS "studentId",
        e."studentNumber", e."fullName", NULL::timestamp AS "deletedAt",
        'ABSENT'::text AS "status",
        COALESCE(billing."method"::text, recent_charge."method") AS "paymentMethod",
        NULL::text AS "attendanceId", NULL::timestamp AS "entryTimestamp",
        NULL::text AS "recordedById", NULL::text AS "recordedByName"
      FROM eligible e
      LEFT JOIN LATERAL (
        SELECT b."method" FROM "monthly_billing_states" b
        WHERE b."tenantId" = ${tenantId} AND b."studentId" = e."id"
          AND b."subjectId" = ${subjectId} AND b."month" = ${lessonMonth}
          AND b."isConfirmed" = TRUE LIMIT 1
      ) billing ON TRUE
      LEFT JOIN LATERAL (
        SELECT CASE WHEN c."type" = 'SUBSCRIPTION' THEN 'SUBSCRIPTION' ELSE 'PER_LESSON' END AS "method"
        FROM "charges" c
        WHERE c."tenantId" = ${tenantId} AND c."studentId" = e."id"
          AND c."subjectId" = ${subjectId} AND c."billedMonth" = ${lessonMonth}
          AND c."status" <> 'VOIDED'
        ORDER BY c."createdAt" DESC LIMIT 1
      ) recent_charge ON billing."method" IS NULL
      WHERE NOT EXISTS (
        SELECT 1 FROM "attendances" a
        WHERE a."tenantId" = ${tenantId} AND a."lessonId" = ${lesson.id}
          AND a."studentId" = e."id" AND a."isVoided" = FALSE
      )
    )
    SELECT * FROM report_rows
  `;
  const reportFilter = Prisma.sql`
    WHERE (${statusFilter} = 'ALL' OR report_rows."status" = ${statusFilter})
      AND (${paymentMethodFilter} = 'ALL' OR report_rows."paymentMethod" = ${paymentMethodFilter})
  `;
  type AttendanceReportDbRow = {
    id: string;
    studentId: string;
    studentNumber: number;
    fullName: string;
    deletedAt: Date | null;
    status: 'PRESENT' | 'ABSENT';
    paymentMethod: BillingMethod | null;
    attendanceId: string | null;
    entryTimestamp: Date | null;
    recordedById: string | null;
    recordedByName: string | null;
  };

  const [summaryRows, pagedDbRows] = await Promise.all([
    prisma.$queryRaw<Array<{
      totalStudents: bigint;
      presentCount: bigint;
      absentCount: bigint;
      subscriptionCount: bigint;
      perLessonCount: bigint;
      unconfirmedCount: bigint;
      filteredTotal: bigint;
    }>>`
      SELECT
        COUNT(*) AS "totalStudents",
        COUNT(*) FILTER (WHERE report_rows."status" = 'PRESENT') AS "presentCount",
        COUNT(*) FILTER (WHERE report_rows."status" = 'ABSENT') AS "absentCount",
        COUNT(*) FILTER (WHERE report_rows."paymentMethod" = 'SUBSCRIPTION') AS "subscriptionCount",
        COUNT(*) FILTER (WHERE report_rows."paymentMethod" = 'PER_LESSON') AS "perLessonCount",
        COUNT(*) FILTER (WHERE report_rows."paymentMethod" IS NULL) AS "unconfirmedCount",
        COUNT(*) FILTER (${reportFilter}) AS "filteredTotal"
      FROM (${reportRows}) report_rows
    `,
    prisma.$queryRaw<AttendanceReportDbRow[]>`
      SELECT report_rows.* FROM (${reportRows}) report_rows
      ${reportFilter}
      ORDER BY report_rows."studentNumber" ASC, report_rows."id" ASC
      OFFSET ${(page - 1) * pageSize} LIMIT ${pageSize}
    `,
  ]);
  const summaryRow = summaryRows[0];
  const total = Number(summaryRow?.filteredTotal ?? 0);
  const pagedRows: DailyAttendanceReportRow[] = pagedDbRows.map((row) => ({
    id: row.id,
    studentId: row.studentId,
    studentNumber: row.studentNumber,
    fullName: row.fullName,
    deletedAt: row.deletedAt,
    status: row.status,
    paymentMethod: row.paymentMethod,
    billingMethod: row.paymentMethod,
    attendanceId: row.attendanceId,
    entryTimestamp: row.entryTimestamp,
    recordedBy: row.recordedById && row.recordedByName
      ? { id: row.recordedById, name: row.recordedByName }
      : null,
  }));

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
      totalStudents: Number(summaryRow?.totalStudents ?? 0),
      presentCount: Number(summaryRow?.presentCount ?? 0),
      absentCount: Number(summaryRow?.absentCount ?? 0),
      subscriptionCount: Number(summaryRow?.subscriptionCount ?? 0),
      perLessonCount: Number(summaryRow?.perLessonCount ?? 0),
      unconfirmedCount: Number(summaryRow?.unconfirmedCount ?? 0),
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
export async function getMonthlyFinancialSummary(
  month: string,
  options: { page?: string | number; pageSize?: string | number } = {}
) {
  if (!isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'Invalid month format (YYYY-MM)');
  }
  const { page, pageSize } = parsePagination(options);

  // Get all level/subject offerings
  const offers = await prisma.levelSubject.findMany({
    include: {
      level: true,
      subject: true,
    },
    orderBy: [{ level: { name: 'asc' } }, { subject: { name: 'asc' } }],
  });
  const offersByLevel = new Map<string, number>();
  for (const offer of offers) {
    offersByLevel.set(offer.levelId, (offersByLevel.get(offer.levelId) ?? 0) + 1);
  }

  const summary: Array<{
    subjectId: string | null;
    subjectName: string;
    levelId: string | null;
    levelName: string;
    archivedStudentsCount: number;
    studentsCount: number;
    charged: string;
    collected: string;
    waived: string;
    outstanding: string;
  }> = [];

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

    const archivedStudentsCount = studentIds.length
      ? await prisma.student.count({
          where: {
            id: { in: studentIds },
            deletedAt: { not: null },
          },
        })
      : 0;
    const subjectChargeScope: Prisma.ChargeWhereInput =
      offersByLevel.get(offer.levelId) === 1
        ? { OR: [{ subjectId: offer.subjectId }, { subjectId: null }] }
        : { subjectId: offer.subjectId };

    // 1. Non-voided charges billed in the month for this level+subject
    const charges = await prisma.charge.findMany({
      where: {
        billedMonth: month,
        levelId: offer.levelId,
        ...subjectChargeScope,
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
          ...subjectChargeScope,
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

  const unassignedCharges = await prisma.charge.findMany({
    where: {
      billedMonth: month,
      subjectId: null,
      status: { not: ChargeStatus.VOIDED },
    },
    select: { id: true, levelId: true, amount: true, status: true },
  });
  const unassignedChargeRows = unassignedCharges.filter(
    (charge) => !charge.levelId || offersByLevel.get(charge.levelId) !== 1
  );
  const unassignedPayments = await prisma.payment.findMany({
    where: {
      receivedOn: { startsWith: month },
      isVoided: false,
      charge: { subjectId: null },
    },
    select: {
      amount: true,
      charge: { select: { levelId: true } },
    },
  });
  const unassignedPaymentRows = unassignedPayments.filter(
    (payment) =>
      !payment.charge.levelId || offersByLevel.get(payment.charge.levelId) !== 1
  );
  if (unassignedChargeRows.length > 0 || unassignedPaymentRows.length > 0) {
    const charged = unassignedChargeRows.reduce(
      (sum, charge) => sum.add(charge.amount),
      new Prisma.Decimal(0)
    );
    const waived = unassignedChargeRows
      .filter((charge) => charge.status === ChargeStatus.WAIVED)
      .reduce((sum, charge) => sum.add(charge.amount), new Prisma.Decimal(0));
    const outstanding = unassignedChargeRows
      .filter((charge) => charge.status === ChargeStatus.UNPAID)
      .reduce((sum, charge) => sum.add(charge.amount), new Prisma.Decimal(0));
    const collected = unassignedPaymentRows.reduce(
      (sum, payment) => sum.add(payment.amount),
      new Prisma.Decimal(0)
    );
    summary.push({
      subjectId: null,
      subjectName: 'مادة غير محددة',
      levelId: null,
      levelName: 'مستوى غير محدد',
      archivedStudentsCount: 0,
      studentsCount: 0,
      charged: charged.toString(),
      collected: collected.toString(),
      waived: waived.toString(),
      outstanding: outstanding.toString(),
    });
  }

  const totals = summary.reduce(
    (result, item) => ({
      charged: result.charged.add(item.charged),
      collected: result.collected.add(item.collected),
      waived: result.waived.add(item.waived),
      outstanding: result.outstanding.add(item.outstanding),
    }),
    {
      charged: new Prisma.Decimal(0),
      collected: new Prisma.Decimal(0),
      waived: new Prisma.Decimal(0),
      outstanding: new Prisma.Decimal(0),
    }
  );
  const total = summary.length;
  const start = (page - 1) * pageSize;
  return {
    ...buildPaginatedResponse(summary.slice(start, start + pageSize), total, { page, pageSize }),
    month,
    summary: summary.slice(start, start + pageSize),
    summaryTotals: {
      charged: totals.charged.toString(),
      collected: totals.collected.toString(),
      waived: totals.waived.toString(),
      outstanding: totals.outstanding.toString(),
    },
  };
}

/**
 * FR-RPT-05: Daily Collections
 * Payments recorded on a specific date (based on entryTimestamp, D2).
 * Admin and Assistant see the same daily collection totals and entries.
 */
export async function getDailyCollections(
  date: string,
  options: {
    search?: string;
    q?: string;
    page?: string | number;
    pageSize?: string | number;
  } = {}
) {
  if (!isDateValid(date)) {
    throw new AppError(400, 'INVALID_DATE', 'Invalid date format (YYYY-MM-DD)');
  }
  const { page, pageSize } = parsePagination({
    page: options.page,
    pageSize: options.pageSize,
  });
  const { start: startOfDay, end: endOfDay } = getCairoDayBounds(date);

  const where: Prisma.PaymentWhereInput = {
    isVoided: false,
    entryTimestamp: {
      gte: startOfDay,
      lte: endOfDay,
    },
  };

  const searchWhere = buildStudentSearchWhere(options.search ?? options.q);
  if (searchWhere) {
    where.student = { is: searchWhere };
  }

  const [total, totalAmountAgg, payments] = await Promise.all([
    prisma.payment.count({ where }),
    prisma.payment.aggregate({ where, _sum: { amount: true } }),
    prisma.payment.findMany({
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
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  const totalAmount = totalAmountAgg._sum.amount ?? new Prisma.Decimal(0);

  return {
    ...buildPaginatedResponse(payments, total, { page, pageSize }),
    date,
    totalAmount: totalAmount.toString(),
    paymentsCount: total,
    payments,
  };
}

/**
 * Dedicated Waived Charges Report.
 * Scoped by level, subject, billed month, and student search, with pagination.
 */
export async function getWaivedChargesReport(
  filters: {
    levelId?: string;
    subjectId?: string;
    month?: string;
    billedMonth?: string;
    search?: string;
    q?: string;
    page?: string | number;
    pageSize?: string | number;
  } = {}
) {
  const month = filters.billedMonth ?? filters.month;
  if (month && !isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'Invalid month format (YYYY-MM)');
  }
  const { page, pageSize } = parsePagination({
    page: filters.page,
    pageSize: filters.pageSize,
  });

  const where: Prisma.ChargeWhereInput = {
    status: ChargeStatus.WAIVED,
  };
  if (filters.levelId) where.levelId = filters.levelId;
  if (filters.subjectId) where.subjectId = filters.subjectId;
  if (month) where.billedMonth = month;

  const searchWhere = buildStudentSearchWhere(filters.search ?? filters.q);
  if (searchWhere) {
    where.student = { is: searchWhere };
  }

  const [total, totalWaivedAgg, charges] = await Promise.all([
    prisma.charge.count({ where }),
    prisma.charge.aggregate({ where, _sum: { amount: true } }),
    prisma.charge.findMany({
      where,
      include: {
        student: {
          select: {
            id: true,
            studentNumber: true,
            fullName: true,
            deletedAt: true,
            guardianPhone: true,
            studentPhone: true,
          },
        },
        level: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true } },
        attendance: {
          include: {
            lesson: {
              select: { id: true, date: true },
            },
          },
        },
      },
      orderBy: [{ waivedAt: 'desc' }, { createdAt: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  const data = charges.map((charge) => ({
    id: charge.id,
    studentId: charge.studentId,
    studentNumber: charge.student.studentNumber,
    studentName: charge.student.fullName,
    studentDeletedAt: charge.student.deletedAt,
    guardianPhone: charge.student.guardianPhone,
    studentPhone: charge.student.studentPhone,
    levelId: charge.levelId,
    levelName: charge.level?.name ?? null,
    subjectId: charge.subjectId,
    subjectName: charge.subject?.name ?? null,
    billedMonth: charge.billedMonth,
    type: charge.type,
    amount: charge.amount.toString(),
    status: charge.status,
    source: charge.source,
    waivedAt: charge.waivedAt,
    lessonDate: charge.attendance?.lesson?.date ?? null,
    attendanceId: charge.attendanceId,
  }));

  return {
    ...buildPaginatedResponse(data, total, { page, pageSize }),
    month: month ?? null,
    levelId: filters.levelId ?? null,
    subjectId: filters.subjectId ?? null,
    totalWaivedAmount: (totalWaivedAgg._sum.amount ?? new Prisma.Decimal(0)).toString(),
    waivedCount: total,
    charges: data,
  };
}

/**
 * FR-RPT-06: Unconfirmed Billing List (paginated + searchable)
 */
export async function getUnconfirmedReport(
  month: string,
  options: {
    search?: string;
    q?: string;
    page?: string | number;
    pageSize?: string | number;
  } = {}
) {
  return getUnconfirmedBillingList(month, options);
}
