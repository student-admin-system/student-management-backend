import prisma, { getTenantId } from '../prisma';
import { AppError } from '../middleware/errorHandler';
import {
  getCairoToday,
  getCurrentMonth,
  getMonthFromDate,
  compareDates,
  formatCairoDate,
  isMonthValid,
} from '../utils/date';
import { getEffectiveFee } from './feeService';
import { ChargeStatus, Prisma } from '@prisma/client';
import { buildPaginatedResponse, parsePagination } from '../utils/pagination';
import { normalizeArabic } from '../utils/arabic';
import {
  activeEnrollmentWhere,
} from './enrollmentService';

// ---------------------------------------------------------------------------
// Types & Helpers
// ---------------------------------------------------------------------------

export type BillingAction =
  | 'PAY_PER_LESSON'
  | 'ATTEND_UNPAID'
  | 'PAY_SUBSCRIPTION'
  | 'DEFER_SUBSCRIPTION';

export interface RecordAttendanceInput {
  studentId: string;
  lessonDate: string; // YYYY-MM-DD
  levelId: string;
  subjectId: string;
  billingAction?: BillingAction;
  paidForLesson?: boolean; // backwards compatibility alias for PAY_PER_LESSON
  recordedById: string;
}

/** Compute dynamic sequential lesson number within the month for level+subject */
export async function getMonthlyLessonNumber(
  levelId: string,
  subjectId: string,
  date: string
): Promise<number> {
  const month = getMonthFromDate(date);
  const count = await prisma.lesson.count({
    where: {
      levelId,
      subjectId,
      cancelledAt: null,
      date: {
        gte: `${month}-01`,
        lte: date,
      },
    },
  });
  return count;
}

// ---------------------------------------------------------------------------
// recordAttendance (BR-02 Streamlined Attendance & Billing in v2.0)
// ---------------------------------------------------------------------------

export async function recordAttendance(data: RecordAttendanceInput) {
  const today = getCairoToday();

  // BR-18.1: No future dates
  if (compareDates(data.lessonDate, today) > 0) {
    throw new AppError(400, 'FUTURE_DATE', 'Attendance cannot be recorded for future dates');
  }
  const lessonMonth = getMonthFromDate(data.lessonDate);

  // Load student
  const [student, statusEntry, enrollment] = await Promise.all([
    prisma.student.findUnique({
    where: { id: data.studentId },
    select: {
      id: true,
      fullName: true,
      status: true,
      enrollmentDate: true,
      deletedAt: true,
      levelId: true,
    },
    }),
    prisma.studentStatusHistory.findFirst({
      where: { studentId: data.studentId, effectiveDate: { lte: data.lessonDate } },
      orderBy: { effectiveDate: 'desc' },
      select: { status: true },
    }),
    prisma.studentSubjectEnrollment.findFirst({
      where: {
        studentId: data.studentId,
        levelId: data.levelId,
        subjectId: data.subjectId,
        isActive: true,
        month: { lte: lessonMonth },
        OR: [{ endedMonth: null }, { endedMonth: { gte: lessonMonth } }],
      },
      select: { id: true },
    }),
  ]);
  if (!student) throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  if (student.deletedAt) {
    throw new AppError(404, 'STUDENT_DELETED', 'لا يمكن تسجيل الحضور لطالب محذوف');
  }

  // BR-18.4 / BR-11.3: Student must be Active when attendance is recorded
  if (student.status !== 'ACTIVE') {
    throw new AppError(400, 'STUDENT_INACTIVE', 'Student is not Active. Reactivate before recording attendance.');
  }

  // BR-20: Must have been enrolled on or before the lesson date
  if (compareDates(student.enrollmentDate, data.lessonDate) > 0) {
    throw new AppError(
      400,
      'BEFORE_ENROLLMENT',
      `Attendance date is before the student's enrollment date (${student.enrollmentDate})`
    );
  }

  // BR-20: Must have been Active on the lesson date
  const wasActive = statusEntry?.status === 'ACTIVE';
  if (!wasActive) {
    throw new AppError(
      400,
      'INACTIVE_ON_DATE',
      'The student was Inactive on the specified date. Attendance is not allowed for inactive periods.'
    );
  }

  // BR-13: Student must belong to the lesson's single level for that month.
  if (!student.levelId) {
    throw new AppError(
      400,
      'NO_COMBINATION',
      'Student has no level assigned for this month'
    );
  }

  if (student.levelId !== data.levelId) {
    const [studentLevel, lessonLevel] = await Promise.all([
      prisma.level.findUnique({ where: { id: student.levelId } }),
      prisma.level.findUnique({ where: { id: data.levelId } }),
    ]);
    throw new AppError(
      400,
      'COMBINATION_MISMATCH',
      `Student's level (${studentLevel?.name ?? student.levelId}) does not match the lesson's level (${lessonLevel?.name ?? data.levelId})`
    );
  }

  // Multi-subject: student must be enrolled in the lesson's subject.
  if (!enrollment) {
    throw new AppError(400, 'NO_COMBINATION', 'Student is not enrolled in this subject for this month');
  }

  // Find or create a lesson for any non-future date. Historical attendance
  // must not depend on a session having been pre-created.
  const lesson = await prisma.lesson.upsert({
    where: {
      levelId_subjectId_date: {
        levelId: data.levelId,
        subjectId: data.subjectId,
        date: data.lessonDate,
      },
    },
    update: { cancelledAt: null },
    create: { levelId: data.levelId, subjectId: data.subjectId, date: data.lessonDate },
  });

  // BR-15: At most one attendance per student per lesson
  const existingAttendance = await prisma.attendance.findFirst({
    where: {
      studentId: student.id,
      lessonId: lesson.id,
      isVoided: false,
    },
  });

  if (existingAttendance) {
    throw new AppError(
      409,
      'DUPLICATE_ATTENDANCE',
      'Student is already recorded for this lesson'
    );
  }

  // Determine effective billing action (BR-02 in v2.0)
  let resolvedAction: BillingAction = 'PAY_PER_LESSON';
  if (data.billingAction) {
    resolvedAction = data.billingAction;
  } else if (data.paidForLesson === false) {
    resolvedAction = 'ATTEND_UNPAID';
  }

  // Atomic transaction: Attendance + Billing/Payment (per subject)
  const result = await prisma.$transaction(async (tx) => {
    const att = await tx.attendance.create({
      data: {
        studentId: student.id,
        lessonId: lesson!.id,
        recordedById: data.recordedById,
      },
    });

    // Resolve fee inside the transaction client so it shares the transaction connection.
    const fee = await tx.fee.findFirst({
      where: { levelId: data.levelId, subjectId: data.subjectId, month: { lte: lessonMonth } },
      orderBy: { month: 'desc' },
    });
    const perLessonFee = fee ? fee.perLessonFee : new Prisma.Decimal(0);
    const subscriptionFee = fee ? fee.subscriptionFee : new Prisma.Decimal(0);

    let billingState = await tx.monthlyBillingState.findUnique({
      where: {
        studentId_subjectId_month: {
          studentId: student.id,
          subjectId: data.subjectId,
          month: lessonMonth,
        },
      },
    });

    let billingResult:
      | 'CHARGE_CREATED'
      | 'CHARGE_CREATED_AND_PAID'
      | 'SUBSCRIPTION_COVERED'
      | 'SUBSCRIPTION_PAID'
      | 'SUBSCRIPTION_UNPAID' = 'CHARGE_CREATED_AND_PAID';

    let chargeRecord: any = null;
    let paymentGroupRecord: any = null;
    let paymentRecord: any = null;
    let note: string | null = null;
    const entryTimestamp = new Date();

    const upsertBillingState = async (
      method: 'SUBSCRIPTION' | 'PER_LESSON'
    ) => {
      await tx.monthlyBillingState.upsert({
        where: {
          studentId_subjectId_month: {
            studentId: student.id,
            subjectId: data.subjectId,
            month: lessonMonth,
          },
        },
        update: { method, isConfirmed: true, confirmedAt: entryTimestamp },
        create: {
          studentId: student.id,
          subjectId: data.subjectId,
          month: lessonMonth,
          method,
          isConfirmed: true,
          confirmedAt: entryTimestamp,
        },
      });
    };

    const createPaymentForCharge = async (charge: any, amount: Prisma.Decimal) => {
      paymentGroupRecord = await tx.paymentGroup.create({
        data: {
          studentId: student.id,
          subjectId: data.subjectId,
          receivedOn: data.lessonDate,
          entryTimestamp,
          recordedById: data.recordedById,
          totalAmount: amount,
        },
      });

      paymentRecord = await tx.payment.create({
        data: {
          paymentGroupId: paymentGroupRecord.id,
          studentId: student.id,
          chargeId: charge.id,
          amount,
          receivedOn: data.lessonDate,
          entryTimestamp,
          recordedById: data.recordedById,
        },
      });
    };

    if (!billingState || !billingState.isConfirmed) {
      if (resolvedAction === 'PAY_SUBSCRIPTION' || resolvedAction === 'DEFER_SUBSCRIPTION') {
        const waivedSubscriptionCharge = await tx.charge.findFirst({
          where: {
            studentId: student.id,
            subjectId: data.subjectId,
            billedMonth: lessonMonth,
            type: 'SUBSCRIPTION',
            status: 'WAIVED',
          },
        });

        if (waivedSubscriptionCharge) {
          throw new AppError(
            400,
            'SUBSCRIPTION_WAIVED',
            `تم إعفاء اشتراك هذه المادة لهذا الشهر (${lessonMonth})، ولا يمكن تسجيل سداد له أو إنشاء مطالبة جديدة.`
          );
        }
      }

      if (resolvedAction === 'PAY_SUBSCRIPTION') {
        await upsertBillingState('SUBSCRIPTION');

        chargeRecord = await tx.charge.create({
          data: {
            studentId: student.id,
            levelId: data.levelId,
            subjectId: data.subjectId,
            billedMonth: lessonMonth,
            type: 'SUBSCRIPTION',
            amount: subscriptionFee,
            source: 'MONTHLY_CONFIRMATION',
            status: 'PAID',
          },
        });

        await createPaymentForCharge(chargeRecord, subscriptionFee);

        billingResult = 'SUBSCRIPTION_PAID';
        note = 'تم قفل الشهر لهذه المادة بنظام الاشتراك الشهري وسداد الاشتراك مع تسجيل الحضور بنجاح.';
      } else if (resolvedAction === 'DEFER_SUBSCRIPTION') {
        await upsertBillingState('SUBSCRIPTION');

        chargeRecord = await tx.charge.create({
          data: {
            studentId: student.id,
            levelId: data.levelId,
            subjectId: data.subjectId,
            billedMonth: lessonMonth,
            type: 'SUBSCRIPTION',
            amount: subscriptionFee,
            source: 'MONTHLY_CONFIRMATION',
            status: 'UNPAID',
          },
        });

        billingResult = 'SUBSCRIPTION_UNPAID';
        note = 'تم تسجيل الحضور وتثبيت الاشتراك الشهري لهذه المادة كرسوم مستحقة دون تحصيل دفعة الآن.';
      } else if (resolvedAction === 'ATTEND_UNPAID') {
        await upsertBillingState('PER_LESSON');

        chargeRecord = await tx.charge.create({
          data: {
            studentId: student.id,
            levelId: data.levelId,
            subjectId: data.subjectId,
            billedMonth: lessonMonth,
            type: 'PER_LESSON',
            amount: perLessonFee,
            source: 'ATTENDANCE',
            attendanceId: att.id,
            status: 'UNPAID',
          },
        });

        billingResult = 'CHARGE_CREATED';
        note = 'تم قفل الشهر لهذه المادة بنظام الحصة الواحدة وتسجيل الحضور، ورسم الحصة مستحق للدفع لاحقاً.';
      } else {
        await upsertBillingState('PER_LESSON');

        chargeRecord = await tx.charge.create({
          data: {
            studentId: student.id,
            levelId: data.levelId,
            subjectId: data.subjectId,
            billedMonth: lessonMonth,
            type: 'PER_LESSON',
            amount: perLessonFee,
            source: 'ATTENDANCE',
            attendanceId: att.id,
            status: 'PAID',
          },
        });

        await createPaymentForCharge(chargeRecord, perLessonFee);

        billingResult = 'CHARGE_CREATED_AND_PAID';
        note = 'تم تسجيل الحضور وسداد رسوم الحصة فورياً بنجاح.';
      }
    } else if (billingState.method === 'SUBSCRIPTION') {
      billingResult = 'SUBSCRIPTION_COVERED';
      note = 'الحصة مشمولة ضمن الاشتراك الشهري المسجل لهذه المادة.';
    } else if (resolvedAction === 'ATTEND_UNPAID') {
      chargeRecord = await tx.charge.create({
        data: {
          studentId: student.id,
          levelId: data.levelId,
          subjectId: data.subjectId,
          billedMonth: lessonMonth,
          type: 'PER_LESSON',
          amount: perLessonFee,
          source: 'ATTENDANCE',
          attendanceId: att.id,
          status: 'UNPAID',
        },
      });
      billingResult = 'CHARGE_CREATED';
      note = 'تم تسجيل الحضور، ورسم الحصة مستحق للدفع لاحقاً.';
    } else {
      chargeRecord = await tx.charge.create({
        data: {
          studentId: student.id,
          levelId: data.levelId,
          subjectId: data.subjectId,
          billedMonth: lessonMonth,
          type: 'PER_LESSON',
          amount: perLessonFee,
          source: 'ATTENDANCE',
          attendanceId: att.id,
          status: 'PAID',
        },
      });

      await createPaymentForCharge(chargeRecord, perLessonFee);

      billingResult = 'CHARGE_CREATED_AND_PAID';
      note = 'تم تسجيل الحضور وسداد رسوم الحصة فورياً بنجاح.';
    }

    return {
      attendance: att,
      billingResult,
      charge: chargeRecord,
      paymentGroup: paymentGroupRecord,
      payment: paymentRecord,
      note,
    };
  });

  const [level, subject, lessonNumber] = await Promise.all([
    prisma.level.findUnique({ where: { id: data.levelId }, select: { name: true } }),
    prisma.subject.findUnique({ where: { id: data.subjectId }, select: { name: true } }),
    getMonthlyLessonNumber(data.levelId, data.subjectId, data.lessonDate),
  ]);

  return {
    attendance: result.attendance,
    billingResult: result.billingResult,
    charge: result.charge,
    paymentGroup: result.paymentGroup,
    payment: result.payment,
    note: result.note,
    studentName: student.fullName,
    combination: level && subject ? `${level.name} - ${subject.name}` : data.levelId,
    levelName: level?.name ?? null,
    subjectName: subject?.name ?? null,
    lessonDate: data.lessonDate,
    lessonNumber,
  };
}

// ---------------------------------------------------------------------------
// voidAttendance (BR-06, BR-07, PERM-08 with Africa/Cairo timezone check)
// ---------------------------------------------------------------------------

export async function voidAttendance(
  attendanceId: string,
  requestingUserId: string,
  requestingUserRole: 'ADMIN' | 'ASSISTANT'
) {
  const attendance = await prisma.attendance.findUnique({
    where: { id: attendanceId },
    include: {
      lesson: true,
      student: true,
      charges: {
        where: { status: { not: 'VOIDED' } },
        include: {
          payments: {
            where: { isVoided: false },
          },
        },
      },
    },
  });

  if (!attendance) throw new AppError(404, 'ATTENDANCE_NOT_FOUND', 'Attendance not found');
  if (attendance.isVoided) throw new AppError(400, 'ALREADY_VOIDED', 'Attendance is already voided');

  if (requestingUserRole === 'ASSISTANT') {
    if (attendance.recordedById !== requestingUserId) {
      throw new AppError(403, 'FORBIDDEN', 'Assistants can only void their own attendance entries');
    }
    const entryDateCairo = formatCairoDate(attendance.entryTimestamp);
    const todayCairo = getCairoToday();
    if (entryDateCairo !== todayCairo) {
      throw new AppError(403, 'FORBIDDEN', 'Assistants can only void attendance recorded today');
    }
  }

  const perLessonCharges = attendance.charges.filter((c) => c.type === 'PER_LESSON');
  const hadPaidPerLesson = perLessonCharges.some(
    (charge) => charge.status === 'PAID' || (charge.payments && charge.payments.length > 0)
  );
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "lessons" WHERE "id" = ${attendance.lessonId} FOR UPDATE`;
    await tx.attendance.update({
      where: { id: attendanceId },
      data: { isVoided: true, voidedAt: now },
    });

    let voidedPayments = 0;
    const affectedPaymentGroups = new Set<string>();

    // Per-lesson billing: whether the lesson charge is PAID or deferred/unpaid,
    // cancelling attendance voids both any payment(s) and the charge itself so no
    // debt remains for that lesson. Monthly subscription charges are left intact.
    for (const charge of perLessonCharges) {
      const activePayments = charge.payments ?? [];
      if (activePayments.length > 0) {
        await tx.payment.updateMany({
          where: { chargeId: charge.id, isVoided: false },
          data: { isVoided: true, voidedAt: now },
        });
        voidedPayments += activePayments.length;
        for (const payment of activePayments) {
          if (payment.paymentGroupId) {
            affectedPaymentGroups.add(payment.paymentGroupId);
          }
        }
      }

      await tx.charge.update({
        where: { id: charge.id },
        data: { status: 'VOIDED', voidedAt: now },
      });
    }

    // Keep payment groups consistent after voiding their per-lesson payments:
    // recalculate totals for mixed groups, or void groups left with no active payments.
    for (const paymentGroupId of affectedPaymentGroups) {
      const remainingPayments = await tx.payment.findMany({
        where: { paymentGroupId, isVoided: false },
        select: { amount: true },
      });
      if (remainingPayments.length === 0) {
        await tx.paymentGroup.update({
          where: { id: paymentGroupId },
          data: { isVoided: true, voidedAt: now },
        });
      } else {
        const totalAmount = remainingPayments.reduce(
          (sum, payment) => sum.add(payment.amount),
          new Prisma.Decimal(0)
        );
        await tx.paymentGroup.update({
          where: { id: paymentGroupId },
          data: { totalAmount },
        });
      }
    }

    // Auto-cancel an empty lesson session when no non-voided attendance remains,
    // so it no longer appears as an absent lesson or shifts monthly lesson numbers.
    const remainingAttendanceCount = await tx.attendance.count({
      where: { lessonId: attendance.lessonId, isVoided: false },
    });
    let lessonDeleted = false;
    let lessonCancelled = false;
    if (remainingAttendanceCount === 0) {
      await tx.lesson.update({
        where: { id: attendance.lessonId },
        data: { cancelledAt: now },
      });
      lessonDeleted = true;
      lessonCancelled = true;
    }

    return { voidedPayments, lessonDeleted, lessonCancelled };
  });

  return {
    voided: true,
    lessonDeleted: result.lessonDeleted,
    lessonCancelled: result.lessonCancelled,
    voidedChargesCount: perLessonCharges.length,
    voidedPaymentsCount: result.voidedPayments,
    hadPaidPerLesson,
  };
}

// ---------------------------------------------------------------------------
// getLessonAttendance — attendees and absent list for a level+subject lesson
// ---------------------------------------------------------------------------

export interface LessonAttendanceOptions {
  page?: string | number;
  pageSize?: string | number;
  recordedPage?: string | number;
  absentPage?: string | number;
  q?: string;
  search?: string;
}

function normalizePageNumber(value: string | number | undefined, fallback: number): number {
  const parsed = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  if (Number.isNaN(parsed) || parsed < 1) return fallback;
  return parsed;
}

function buildPaginationMeta(page: number, pageSize: number, totalItems: number) {
  return {
    page,
    pageSize,
    totalItems,
    totalPages: Math.ceil(totalItems / pageSize) || 1,
  };
}

export async function getLessonAttendance(
  levelId: string,
  subjectId: string,
  date: string,
  options: LessonAttendanceOptions = {}
) {
  const { page, pageSize } = parsePagination({
    page: options.page,
    pageSize: options.pageSize,
  });
  const recordedPage = normalizePageNumber(options.recordedPage, page);
  const absentPage = normalizePageNumber(options.absentPage, page);
  const searchTerm = (options.q ?? options.search ?? '').trim();
  const numericSearch = /^\d+$/.test(searchTerm) ? parseInt(searchTerm, 10) : null;
  const nameTokens = normalizeArabic(searchTerm).split(/\s+/).filter(Boolean);

  const lesson = await prisma.lesson.findUnique({
    where: { levelId_subjectId_date: { levelId, subjectId, date } },
    include: {
      level: true,
      subject: true,
    },
  });

  if (lesson?.cancelledAt || (!lesson && compareDates(date, getCairoToday()) > 0)) {
    const emptyRecordedPagination = buildPaginationMeta(recordedPage, pageSize, 0);
    const emptyAbsentPagination = buildPaginationMeta(absentPage, pageSize, 0);
    return {
      lesson: null,
      lessonExists: false,
      lessonNumber: 0,
      attendances: [],
      informationalAbsentList: [],
      recordedStudentIds: [],
      recordedTotal: 0,
      absentTotal: 0,
      pagination: emptyRecordedPagination,
      recordedPagination: emptyRecordedPagination,
      absentPagination: emptyAbsentPagination,
      levelId,
      subjectId,
      date,
    };
  }

  const lessonNumber = lesson ? await getMonthlyLessonNumber(levelId, subjectId, date) : 0;
  const lessonMonth = getMonthFromDate(date);
  const attendanceWhere: Prisma.AttendanceWhereInput = {
    lessonId: lesson?.id ?? '__no_lesson__',
    isVoided: false,
  };
  if (numericSearch !== null || nameTokens.length > 0) {
    attendanceWhere.student = {
      ...(numericSearch !== null
        ? {
            OR: [
              { studentNumber: numericSearch },
              {
                AND: nameTokens.map((token) => ({
                  OR: [
                    { normalizedName: { contains: token } },
                    { fullName: { contains: token, mode: 'insensitive' as const } },
                  ],
                })),
              },
            ],
          }
        : {
            AND: nameTokens.map((token) => ({
              OR: [
                { normalizedName: { contains: token } },
                { fullName: { contains: token, mode: 'insensitive' as const } },
              ],
            })),
          }),
    };
  }

  const tenantId = getTenantId();
  const absentBaseWhere = Prisma.sql`
    s."tenantId" = ${tenantId}
    AND s."deletedAt" IS NULL
    AND s."levelId" = ${levelId}
    AND s."enrollmentDate" <= ${date}
    AND EXISTS (
      SELECT 1 FROM "student_subject_enrollments" e
      WHERE e."tenantId" = ${tenantId} AND e."studentId" = s."id"
        AND e."levelId" = ${levelId} AND e."subjectId" = ${subjectId}
        AND e."isActive" = TRUE AND e."month" <= ${lessonMonth}
        AND (e."endedMonth" IS NULL OR e."endedMonth" >= ${lessonMonth})
    )
    AND COALESCE((
      SELECT h."status"::text FROM "student_status_history" h
      WHERE h."tenantId" = ${tenantId} AND h."studentId" = s."id"
        AND h."effectiveDate" <= ${date}
      ORDER BY h."effectiveDate" DESC LIMIT 1
    ), s."status"::text) = 'ACTIVE'
    ${lesson ? Prisma.sql`AND NOT EXISTS (
      SELECT 1 FROM "attendances" a
      WHERE a."tenantId" = ${tenantId} AND a."lessonId" = ${lesson.id}
        AND a."studentId" = s."id" AND a."isVoided" = FALSE
    )` : Prisma.empty}
    ${searchTerm
      ? numericSearch !== null
        ? Prisma.sql`AND (s."studentNumber" = ${numericSearch} OR s."normalizedName" ILIKE ${`%${nameTokens[0] ?? ''}%`} OR (s."normalizedName" = '' AND s."fullName" ILIKE ${`%${searchTerm}%`}))`
        : Prisma.join(nameTokens.map((token) => Prisma.sql`AND (s."normalizedName" ILIKE ${`%${token}%`} OR (s."normalizedName" = '' AND s."fullName" ILIKE ${`%${token}%`}))`), ' ')
      : Prisma.empty}
  `;

  const [recordedTotal, pagedAttendances, allRecordedIds, absentCountRows, absentPageRows] = await Promise.all([
    prisma.attendance.count({ where: attendanceWhere }),
    prisma.attendance.findMany({
      where: attendanceWhere,
      include: {
        student: { select: { id: true, studentNumber: true, fullName: true, status: true, deletedAt: true } },
        recordedBy: { select: { id: true, name: true } },
        charges: {
          where: { status: { not: ChargeStatus.VOIDED } },
          select: { type: true, status: true, payments: { where: { isVoided: false }, select: { id: true } } },
        },
      },
      orderBy: { entryTimestamp: 'asc' },
      skip: (recordedPage - 1) * pageSize,
      take: pageSize,
    }),
    prisma.attendance.findMany({ where: attendanceWhere, select: { studentId: true } }),
    prisma.$queryRaw<Array<{ total: bigint }>>`SELECT COUNT(*) AS total FROM "students" s WHERE ${absentBaseWhere}`,
    prisma.$queryRaw<Array<{ id: string; studentNumber: number; fullName: string }>>`
      SELECT s."id", s."studentNumber", s."fullName"
      FROM "students" s WHERE ${absentBaseWhere}
      ORDER BY s."studentNumber" ASC
      OFFSET ${(absentPage - 1) * pageSize} LIMIT ${pageSize}
    `,
  ]);
  const absentTotal = Number(absentCountRows[0]?.total ?? 0);
  const absentPageIds = absentPageRows.map((student) => student.id);
  const absentStudents = absentPageIds.length
    ? await prisma.student.findMany({
        where: { id: { in: absentPageIds } },
        select: {
          id: true,
          studentNumber: true,
          fullName: true,
          billingStates: { where: { subjectId, month: lessonMonth }, select: { method: true, isConfirmed: true }, take: 1 },
          charges: { where: { subjectId, billedMonth: lessonMonth, type: 'SUBSCRIPTION', status: ChargeStatus.WAIVED }, select: { id: true }, take: 1 },
        },
      })
    : [];
  const absentById = new Map(absentStudents.map((student) => [student.id, student]));
  const pagedAbsentStudents = absentPageIds.flatMap((id) => {
    const student = absentById.get(id);
    return student ? [student] : [];
  });

  const recordedPagination = buildPaginationMeta(recordedPage, pageSize, recordedTotal);
  const absentPagination = buildPaginationMeta(absentPage, pageSize, absentTotal);

  return {
    lesson,
    lessonExists: !!lesson,
    lessonNumber,
    attendances: pagedAttendances,
    informationalAbsentList: pagedAbsentStudents.map((s) => ({
      id: s.id,
      studentNumber: s.studentNumber,
      fullName: s.fullName,
      monthlyBillingState: s.billingStates[0] ?? null,
      hasWaivedSubscriptionCharge: s.charges.length > 0,
    })),
    recordedStudentIds: allRecordedIds.map((attendance) => attendance.studentId),
    recordedTotal,
    absentTotal,
    pagination: recordedPagination,
    recordedPagination,
    absentPagination,
  };
}

// ---------------------------------------------------------------------------
// getStudentAttendanceReport — per-subject attendance across the single level
// ---------------------------------------------------------------------------

export async function getStudentAttendanceReport(
  studentId: string,
  options: {
    month?: string;
    subjectId?: string;
    page?: string | number;
    pageSize?: string | number;
  } = {}
) {
  const month = options.month || getCurrentMonth();
  if (!isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'Invalid month format (YYYY-MM)');
  }
  const { page, pageSize } = parsePagination(options);
  const today = getCairoToday();

  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: {
      id: true,
      studentNumber: true,
      fullName: true,
      deletedAt: true,
      enrollmentDate: true,
      status: true,
      level: true,
      subjectEnrollments: {
        include: { subject: true },
        orderBy: { subjectStudentNumber: 'asc' },
      },
      statusHistories: {
        where: { effectiveDate: { lte: today } },
        orderBy: { effectiveDate: 'asc' },
        select: { effectiveDate: true, status: true },
      },
    },
  });

  if (!student) {
    throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  }

  const allEnrollments = student.subjectEnrollments;
  const monthEnrollments = allEnrollments.filter(
    (enrollment) =>
      enrollment.month <= month &&
      (!enrollment.endedMonth || enrollment.endedMonth >= month)
  );
  const uniqueSubjectEnrollments = Array.from(
    new Map(
      allEnrollments.map((enrollment) => [enrollment.subjectId, enrollment])
    ).values()
  );
  const enrolledSubjects = uniqueSubjectEnrollments.map((enrollment) => ({
    subjectId: enrollment.subjectId,
    subjectName: enrollment.subject.name,
    subjectStudentNumber: enrollment.subjectStudentNumber,
  }));
  const selectedEnrollments = options.subjectId
    ? monthEnrollments.filter((enrollment) => enrollment.subjectId === options.subjectId)
    : monthEnrollments;
  const subjects = selectedEnrollments.map((enrollment) => enrollment.subject);
  const subjectIds = subjects.map((subject) => subject.id);
  const selectedSubjectId = options.subjectId ?? null;
  const profileSubjects = monthEnrollments.map((enrollment) => enrollment.subject);
  const studentSummary = {
    id: student.id,
    studentNumber: student.studentNumber,
    fullName: student.fullName,
    deletedAt: student.deletedAt,
    enrollmentDate: student.enrollmentDate,
    status: student.status,
    levelName: student.level?.name ?? '',
    subjectName: profileSubjects.map((subject) => subject.name).join(' / '),
    combination: student.level
      ? `${student.level.name}${profileSubjects.length ? ` - ${profileSubjects.map((s) => s.name).join(' / ')}` : ''}`
      : '',
  };

  const buildEmptyBreakdown = () =>
    selectedEnrollments.map((enrollment) => ({
      subjectId: enrollment.subjectId,
      subjectName: enrollment.subject.name,
      totalHeld: 0,
      totalAttended: 0,
      totalAbsent: 0,
    }));

  const emptyResponse = () => ({
    ...buildPaginatedResponse([], 0, { page, pageSize }),
    student: studentSummary,
    summary: { totalHeld: 0, totalAttended: 0, totalAbsent: 0 },
    subjectBreakdown: buildEmptyBreakdown(),
    selectedSubjectId,
    subjects: enrolledSubjects,
    records: [],
    lessons: [],
  });

  if (!student.level || subjectIds.length === 0) return emptyResponse();

  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(
    Number(month.slice(0, 4)),
    Number(month.slice(5, 7)),
    0
  )).toISOString().slice(0, 10);
  const endDate = monthEnd < today ? monthEnd : today;
  const startDate = student.enrollmentDate > monthStart ? student.enrollmentDate : monthStart;
  if (startDate > endDate || month > getCurrentMonth()) return emptyResponse();

  const monthLessons = await prisma.lesson.findMany({
    where: {
      levelId: student.level.id,
      subjectId: { in: subjectIds },
      cancelledAt: null,
      date: { gte: monthStart, lte: endDate },
    },
    include: {
      level: true,
      subject: true,
    },
    orderBy: [{ date: 'asc' }, { subject: { name: 'asc' } }],
  });

  const isActiveOnDate = (date: string): boolean => {
    let status = 'INACTIVE';
    for (const sh of student.statusHistories) {
      if (sh.effectiveDate <= date) {
        status = sh.status;
      }
    }
    return status === 'ACTIVE';
  };

  const eligibleLessons = monthLessons.filter(
    (lesson) => lesson.date >= student.enrollmentDate && isActiveOnDate(lesson.date)
  );
  if (eligibleLessons.length === 0) return emptyResponse();

  const eligibleLessonIds = eligibleLessons.map((lesson) => lesson.id);
  const [total, pageLessons, attendances] = await Promise.all([
    prisma.lesson.count({ where: { id: { in: eligibleLessonIds } } }),
    prisma.lesson.findMany({
      where: { id: { in: eligibleLessonIds } },
      include: { level: true, subject: true },
      orderBy: [{ date: 'asc' }, { subject: { name: 'asc' } }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.attendance.findMany({
      where: {
        studentId,
        lessonId: { in: eligibleLessonIds },
        isVoided: false,
      },
      select: {
        id: true,
        lessonId: true,
        entryTimestamp: true,
        recordedBy: { select: { id: true, name: true } },
      },
    }),
  ]);
  const attendanceByLesson = new Map(
    attendances.map((attendance) => [attendance.lessonId, attendance])
  );

  // Sequential lesson numbers are independent per subject.
  const lessonNumbers = new Map<string, number>();
  const counters = new Map<string, number>();
  for (const lesson of monthLessons) {
    const next = (counters.get(lesson.subjectId) ?? 0) + 1;
    counters.set(lesson.subjectId, next);
    lessonNumbers.set(lesson.id, next);
  }

  const records = pageLessons.map((lesson) => {
    const attendedEntry = attendanceByLesson.get(lesson.id);
    const lessonNumber = lessonNumbers.get(lesson.id) ?? 0;
    return {
      lessonId: lesson.id,
      date: lesson.date,
      month,
      monthlyLessonNumber: lessonNumber,
      lessonNumber,
      combination: `${lesson.level.name} - ${lesson.subject.name}`,
      levelId: lesson.levelId,
      levelName: lesson.level.name,
      subjectId: lesson.subjectId,
      subjectName: lesson.subject.name,
      status: attendedEntry ? ('PRESENT' as const) : ('ABSENT' as const),
      statusLabel: attendedEntry ? 'حاضر' : 'غائب',
      attendanceId: attendedEntry?.id ?? null,
      recordedBy: attendedEntry?.recordedBy ?? null,
      entryTimestamp: attendedEntry?.entryTimestamp ?? null,
    };
  });
  const totalAttended = attendanceByLesson.size;
  const totalAbsent = Math.max(total - totalAttended, 0);

  const breakdownBySubject = new Map<
    string,
    {
      subjectId: string;
      subjectName: string;
      totalHeld: number;
      totalAttended: number;
      totalAbsent: number;
    }
  >();
  for (const enrollment of selectedEnrollments) {
    breakdownBySubject.set(enrollment.subjectId, {
      subjectId: enrollment.subjectId,
      subjectName: enrollment.subject.name,
      totalHeld: 0,
      totalAttended: 0,
      totalAbsent: 0,
    });
  }
  for (const lesson of eligibleLessons) {
    let entry = breakdownBySubject.get(lesson.subjectId);
    if (!entry) {
      entry = {
        subjectId: lesson.subjectId,
        subjectName: lesson.subject.name,
        totalHeld: 0,
        totalAttended: 0,
        totalAbsent: 0,
      };
      breakdownBySubject.set(lesson.subjectId, entry);
    }
    entry.totalHeld += 1;
    if (attendanceByLesson.has(lesson.id)) {
      entry.totalAttended += 1;
    } else {
      entry.totalAbsent += 1;
    }
  }

  return {
    ...buildPaginatedResponse(records, total, { page, pageSize }),
    student: studentSummary,
    summary: {
      totalHeld: total,
      totalAttended,
      totalAbsent,
    },
    subjectBreakdown: Array.from(breakdownBySubject.values()),
    selectedSubjectId,
    subjects: enrolledSubjects,
    records,
    lessons: records,
  };
}
