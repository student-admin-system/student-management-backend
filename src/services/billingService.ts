import prisma, { getTenantId } from '../prisma';
import { AppError } from '../middleware/errorHandler';
import {
  getCurrentMonth,
  getPreviousMonth,
  compareMonths,
  isMonthValid,
} from '../utils/date';
import { getEffectiveFee } from './feeService';
import { buildPaginatedResponse, parsePagination } from '../utils/pagination';
import { normalizeArabic } from '../utils/arabic';
import {
  BillingMethod,
  ChargeSource,
  ChargeStatus,
  ChargeType,
  Prisma,
} from '@prisma/client';
import {
  assertSubjectOffered,
  getStudentLevelForMonth,
} from './enrollmentService';

export interface StudentBillingSelectionItem {
  studentId: string;
  studentNumber: number;
  fullName: string;
  levelId: string;
  levelName: string;
  subjectId: string;
  subjectName: string;
  suggestedMethod: BillingMethod;
  isConfirmed: boolean;
  confirmedMethod?: BillingMethod | null;
  unchargedAttendancesCount: number;
  unchargedAttendanceCount: number;
}

export interface BillingConfirmation {
  studentId: string;
  subjectId: string;
  method: BillingMethod;
}

/**
 * Get monthly billing selection list for a given month (BR-10).
 * One row per (student, subject) because billing is tracked per subject.
 * Lists all Active students except those enrolled in the target month (BR-10.1).
 * Includes suggestion from previous month (BR-10.2).
 */
export interface BillingListOptions {
  search?: string;
  q?: string;
  page?: string | number;
  pageSize?: string | number;
}

async function getBillingListPage(
  month: string,
  options: BillingListOptions,
  unconfirmedOnly: boolean
) {
  if (!isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'Invalid month format (YYYY-MM)');
  }
  const { page, pageSize } = parsePagination(options);
  const prevMonth = getPreviousMonth(month);
  const search = (options.search ?? options.q ?? '').trim();
  const tokens = normalizeArabic(search).split(/\s+/).filter(Boolean);
  const numeric = /^\d+$/.test(search) ? Number.parseInt(search, 10) : null;
  const tenantId = getTenantId();

  const searchFilter = search && (numeric !== null || tokens.length > 0)
    ? Prisma.sql`AND (
        ${numeric !== null ? Prisma.sql`s."studentNumber" = ${numeric} OR` : Prisma.empty}
        (${Prisma.join(tokens.map((token) => Prisma.sql`(
          s."normalizedName" ILIKE ${`%${token}%`}
          OR (s."normalizedName" = '' AND s."fullName" ILIKE ${`%${token}%`})
          OR sub."name" ILIKE ${`%${token}%`}
          OR lvl."name" ILIKE ${`%${token}%`}
        )`), ' AND ')})
      )`
    : Prisma.empty;

  const fromWhere = Prisma.sql`
    FROM "student_subject_enrollments" e
    JOIN "students" s ON s."id" = e."studentId" AND s."tenantId" = ${tenantId}
    JOIN "subjects" sub ON sub."id" = e."subjectId" AND sub."tenantId" = ${tenantId}
    JOIN "levels" lvl ON lvl."id" = e."levelId" AND lvl."tenantId" = ${tenantId}
    LEFT JOIN "monthly_billing_states" currentBilling
      ON currentBilling."tenantId" = ${tenantId}
      AND currentBilling."studentId" = e."studentId"
      AND currentBilling."subjectId" = e."subjectId"
      AND currentBilling."month" = ${month}
    LEFT JOIN "monthly_billing_states" previousBilling
      ON previousBilling."tenantId" = ${tenantId}
      AND previousBilling."studentId" = e."studentId"
      AND previousBilling."subjectId" = e."subjectId"
      AND previousBilling."month" = ${prevMonth}
    WHERE e."tenantId" = ${tenantId}
      AND e."isActive" = TRUE
      AND e."month" <= ${month}
      AND (e."endedMonth" IS NULL OR e."endedMonth" >= ${month})
      AND s."status" = 'ACTIVE'
      AND s."deletedAt" IS NULL
      AND s."enrollmentDate" NOT LIKE ${`${month}%`}
      ${unconfirmedOnly ? Prisma.sql`AND COALESCE(currentBilling."isConfirmed", FALSE) = FALSE` : Prisma.empty}
      ${searchFilter}
  `;

  type BillingListRow = {
    studentId: string;
    studentNumber: number;
    fullName: string;
    levelId: string;
    levelName: string;
    subjectId: string;
    subjectName: string;
    suggestedMethod: BillingMethod;
    isConfirmed: boolean;
    confirmedMethod: BillingMethod | null;
    unchargedAttendancesCount: number;
  };

  const [countRows, data] = await Promise.all([
    prisma.$queryRaw<Array<{ total: bigint }>>`SELECT COUNT(*) AS total ${fromWhere}`,
    prisma.$queryRaw<BillingListRow[]>`
      SELECT
        e."studentId" AS "studentId",
        s."studentNumber" AS "studentNumber",
        s."fullName" AS "fullName",
        e."levelId" AS "levelId",
        lvl."name" AS "levelName",
        e."subjectId" AS "subjectId",
        sub."name" AS "subjectName",
        COALESCE(previousBilling."method"::text, 'PER_LESSON') AS "suggestedMethod",
        COALESCE(currentBilling."isConfirmed", FALSE) AS "isConfirmed",
        CASE WHEN currentBilling."isConfirmed" THEN currentBilling."method"::text ELSE NULL END AS "confirmedMethod",
        (
          SELECT COUNT(*)::int
          FROM "attendances" a
          JOIN "lessons" lesson ON lesson."id" = a."lessonId" AND lesson."tenantId" = ${tenantId}
          WHERE a."tenantId" = ${tenantId}
            AND a."studentId" = e."studentId"
            AND lesson."subjectId" = e."subjectId"
            AND lesson."date" LIKE ${`${month}%`}
            AND a."isVoided" = FALSE
            AND NOT EXISTS (
              SELECT 1 FROM "charges" charge
              WHERE charge."tenantId" = ${tenantId}
                AND charge."attendanceId" = a."id"
                AND charge."status" <> 'VOIDED'
            )
        ) AS "unchargedAttendancesCount"
      ${fromWhere}
      ORDER BY s."studentNumber" ASC, e."subjectStudentNumber" ASC, e."id" ASC
      OFFSET ${(page - 1) * pageSize}
      LIMIT ${pageSize}
    `,
  ]);
  const total = Number(countRows[0]?.total ?? 0);
  const items: StudentBillingSelectionItem[] = data.map((item) => ({
    ...item,
    confirmedMethod: item.isConfirmed ? item.confirmedMethod : null,
    unchargedAttendanceCount: item.unchargedAttendancesCount,
  }));

  return {
    ...buildPaginatedResponse(items, total, { page, pageSize }),
    month,
    items,
  };
}

/**
 * Get monthly billing selection list for a given month (BR-10).
 * One row per (student, subject) because billing is tracked per subject.
 * Lists all Active students except those enrolled in the target month (BR-10.1).
 * Includes suggestion from previous month (BR-10.2).
 * Supports search and pagination (20 per page by default).
 */
export async function getBillingSelectionList(month: string, options: BillingListOptions = {}) {
  return getBillingListPage(month, options, false);
}

/**
 * Get unconfirmed billing list for a month (BR-10.6, FR-RPT-06).
 */
export async function getUnconfirmedBillingList(month: string, options: BillingListOptions = {}) {
  return getBillingListPage(month, options, true);
}

async function applyCurrentMonthBillingMethod(
  tx: Prisma.TransactionClient,
  input: {
    studentId: string;
    levelId: string;
    subjectId: string;
    month: string;
    method: BillingMethod;
    subscriptionFee: Prisma.Decimal;
    perLessonFee: Prisma.Decimal;
  }
) {
  const { studentId, levelId, subjectId, month, method, subscriptionFee, perLessonFee } = input;

  const activeCharges = await tx.charge.findMany({
    where: {
      studentId,
      subjectId,
      billedMonth: month,
      status: { not: 'VOIDED' },
    },
    include: {
      payments: {
        where: { isVoided: false },
        select: { id: true, paymentGroupId: true },
      },
    },
  });
  const subscriptionCharges = activeCharges.filter((charge) => charge.type === ChargeType.SUBSCRIPTION);

  if (method === BillingMethod.SUBSCRIPTION) {
    if (
      subscriptionCharges.some(
        (charge) => charge.status === ChargeStatus.PAID || charge.payments.length > 0
      )
    ) {
      throw new AppError(
        400,
        'CHARGE_ALREADY_PAID',
        'لا يمكن تغيير الطريقة إلى الاشتراك الشهري لوجود اشتراك مسدد بالفعل لهذا الشهر'
      );
    }

    const perLessonCharges = activeCharges.filter((charge) => charge.type === ChargeType.PER_LESSON);
    const perLessonChargeIds = perLessonCharges.map((charge) => charge.id);
    const paymentsToDelete =
      perLessonChargeIds.length > 0
        ? await tx.payment.findMany({
            where: { chargeId: { in: perLessonChargeIds }, isVoided: false },
            select: { id: true, paymentGroupId: true },
          })
        : [];
    const groupIds = [...new Set(paymentsToDelete.map((payment) => payment.paymentGroupId))];

    if (paymentsToDelete.length > 0) {
      await tx.payment.deleteMany({
        where: { id: { in: paymentsToDelete.map((payment) => payment.id) } },
      });
    }

    for (const paymentGroupId of groupIds) {
      const remainingPayments = await tx.payment.findMany({
        where: { paymentGroupId, isVoided: false },
        select: { amount: true },
      });
      if (remainingPayments.length === 0) {
        await tx.paymentGroup.delete({ where: { id: paymentGroupId } });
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

    if (perLessonChargeIds.length > 0) {
      await tx.charge.updateMany({
        where: { id: { in: perLessonChargeIds } },
        data: { status: ChargeStatus.VOIDED, voidedAt: new Date() },
      });
    }

    const existingUnpaidSubscription = subscriptionCharges.find(
      (charge) => charge.status === ChargeStatus.UNPAID
    );
    if (existingUnpaidSubscription) {
      await tx.charge.update({
        where: { id: existingUnpaidSubscription.id },
        data: {
          amount: subscriptionFee,
          status: ChargeStatus.UNPAID,
          waivedAt: null,
        },
      });
    }
    const duplicateSubscriptionIds = subscriptionCharges
      .filter((charge) => charge.id !== existingUnpaidSubscription?.id)
      .map((charge) => charge.id);
    if (duplicateSubscriptionIds.length > 0) {
      await tx.charge.updateMany({
        where: { id: { in: duplicateSubscriptionIds } },
        data: { status: ChargeStatus.VOIDED, voidedAt: new Date() },
      });
    }
    if (!existingUnpaidSubscription) {
      await tx.charge.create({
        data: {
          studentId,
          levelId,
          subjectId,
          billedMonth: month,
          type: ChargeType.SUBSCRIPTION,
          amount: subscriptionFee,
          source: ChargeSource.MONTHLY_CONFIRMATION,
          status: ChargeStatus.UNPAID,
        },
      });
    }
  } else {
    if (
      subscriptionCharges.some(
        (charge) => charge.status === ChargeStatus.PAID || charge.payments.length > 0
      )
    ) {
      throw new AppError(
        400,
        'CHARGE_ALREADY_PAID',
        'لا يمكن تغيير الطريقة إلى نظام الحصة لوجود اشتراك مسدد لهذا الشهر'
      );
    }

    if (subscriptionCharges.length > 0) {
      await tx.charge.updateMany({
        where: { id: { in: subscriptionCharges.map((charge) => charge.id) } },
        data: { status: ChargeStatus.VOIDED, voidedAt: new Date() },
      });
    }

    const attendances = await tx.attendance.findMany({
      where: {
        studentId,
        isVoided: false,
        lesson: { date: { startsWith: month }, subjectId },
        charges: { none: { status: { not: ChargeStatus.VOIDED } } },
      },
      select: { id: true },
    });
    for (const attendance of attendances) {
      await tx.charge.create({
        data: {
          studentId,
          levelId,
          subjectId,
          billedMonth: month,
          type: ChargeType.PER_LESSON,
          amount: perLessonFee,
          source: ChargeSource.ATTENDANCE,
          attendanceId: attendance.id,
          status: ChargeStatus.UNPAID,
        },
      });
    }
  }

  await tx.monthlyBillingState.upsert({
    where: { studentId_subjectId_month: { studentId, subjectId, month } },
    update: { method, isConfirmed: true, confirmedAt: new Date() },
    create: { studentId, subjectId, month, method, isConfirmed: true, confirmedAt: new Date() },
  });
}

/**
 * Confirm monthly billing for one or multiple student/subject pairs
 * (BR-02, BR-04, BR-10, BR-25).
 */
export async function confirmMonthlyBilling(month: string, confirmations: BillingConfirmation[]) {
  if (!isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'Invalid month format (YYYY-MM)');
  }

  const currentMonth = getCurrentMonth();
  // BR-25: Billing can be confirmed for current or previous month, never future month
  if (compareMonths(month, currentMonth) > 0) {
    throw new AppError(400, 'FUTURE_MONTH_BILLING', 'Cannot confirm billing for future months');
  }

  const results = [];

  for (const item of confirmations) {
    const student = await prisma.student.findFirst({
      where: { id: item.studentId },
    });

    if (!student || student.deletedAt) {
      throw new AppError(404, 'STUDENT_NOT_FOUND', `Student ${item.studentId} not found`);
    }

    const levelId = await getStudentLevelForMonth(item.studentId, month);
    if (!levelId) {
      throw new AppError(
        400,
        'NO_COMBINATION',
        `Student ${student.fullName} has no level for month ${month}`
      );
    }

    await assertSubjectOffered(levelId, item.subjectId);

    const fee = await getEffectiveFee(levelId, item.subjectId, month);
    const subscriptionFee = fee?.subscriptionFee ?? new Prisma.Decimal(0);
    const perLessonFee = fee?.perLessonFee ?? new Prisma.Decimal(0);

    await prisma.$transaction(async (tx) => {
      if (month === currentMonth) {
        await applyCurrentMonthBillingMethod(tx, {
          studentId: item.studentId,
          levelId,
          subjectId: item.subjectId,
          month,
          method: item.method,
          subscriptionFee,
          perLessonFee,
        });
        return;
      }

      // 1. Upsert MonthlyBillingState
      await tx.monthlyBillingState.upsert({
        where: {
          studentId_subjectId_month: {
            studentId: item.studentId,
            subjectId: item.subjectId,
            month,
          },
        },
        update: {
          method: item.method,
          isConfirmed: true,
          confirmedAt: new Date(),
        },
        create: {
          studentId: item.studentId,
          subjectId: item.subjectId,
          month,
          method: item.method,
          isConfirmed: true,
          confirmedAt: new Date(),
        },
      });

      if (item.method === BillingMethod.SUBSCRIPTION) {
        // BR-01, BR-02: Check if non-voided subscription charge already exists
        const existingSubCharge = await tx.charge.findFirst({
          where: {
            studentId: item.studentId,
            subjectId: item.subjectId,
            billedMonth: month,
            type: ChargeType.SUBSCRIPTION,
            status: { not: 'VOIDED' },
          },
        });

        if (!existingSubCharge) {
          await tx.charge.create({
            data: {
              studentId: item.studentId,
              levelId,
              subjectId: item.subjectId,
              billedMonth: month,
              type: ChargeType.SUBSCRIPTION,
              amount: subscriptionFee,
              source: ChargeSource.MONTHLY_CONFIRMATION,
              status: 'UNPAID',
            },
          });
        }
      } else if (item.method === BillingMethod.PER_LESSON) {
        // BR-02: Retroactively create Per-Lesson charge for all non-voided attendances in month
        const attendances = await tx.attendance.findMany({
          where: {
            studentId: item.studentId,
            isVoided: false,
            lesson: {
              date: { startsWith: month },
              subjectId: item.subjectId,
            },
            charges: {
              none: {
                status: { not: 'VOIDED' },
              },
            },
          },
        });

        for (const att of attendances) {
          await tx.charge.create({
            data: {
              studentId: item.studentId,
              levelId,
              subjectId: item.subjectId,
              billedMonth: month,
              type: ChargeType.PER_LESSON,
              amount: perLessonFee,
              source: ChargeSource.ATTENDANCE,
              attendanceId: att.id,
              status: 'UNPAID',
            },
          });
        }
      }
    });

    results.push({
      studentId: item.studentId,
      subjectId: item.subjectId,
      status: 'CONFIRMED',
      method: item.method,
    });
  }

  return { month, confirmedCount: results.length, results };
}

export async function changeCurrentMonthlyBillingMethod(
  studentId: string,
  subjectId: string,
  method: BillingMethod
) {
  return confirmMonthlyBilling(getCurrentMonth(), [{ studentId, subjectId, method }]);
}

/**
 * Reopen a confirmed month for a student (BR-08).
 * Voids all charges generated by previous confirmation (unless Paid).
 * If any charge is Paid, payment group must be voided first (BR-07).
 * Waived charges are voided as well (BR-08, OQ1).
 * Attendance is untouched.
 *
 * When `subjectId` is provided only that subject is reopened, so one subject's
 * billing can be corrected without touching the others.
 */
export async function reopenMonthlyBilling(studentId: string, month: string, subjectId?: string) {
  if (!isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'Invalid month format (YYYY-MM)');
  }

  const billingStates = await prisma.monthlyBillingState.findMany({
    where: {
      studentId,
      month,
      isConfirmed: true,
      ...(subjectId ? { subjectId } : {}),
    },
  });

  if (billingStates.length === 0) {
    throw new AppError(400, 'MONTH_NOT_CONFIRMED', 'Month is not confirmed for this student');
  }

  const reopenedSubjectIds = billingStates.map((state) => state.subjectId);

  // Find all non-voided charges for these subjects in this billed month
  const charges = await prisma.charge.findMany({
    where: {
      studentId,
      subjectId: { in: reopenedSubjectIds },
      billedMonth: month,
      status: { not: 'VOIDED' },
    },
    include: {
      payments: {
        where: { isVoided: false },
      },
    },
  });

  // BR-07 & BR-08: Check if any charge is Paid
  const paidCharges = charges.filter((c) => c.status === 'PAID' && c.payments.length > 0);
  if (paidCharges.length > 0) {
    throw new AppError(
      400,
      'CHARGE_PAID',
      'Cannot reopen month because one or more charges are Paid. Void the corresponding payment group(s) first.'
    );
  }

  await prisma.$transaction(async (tx) => {
    // Void all charges for this month (scoped to the reopened subjects)
    for (const c of charges) {
      await tx.charge.update({
        where: { id: c.id },
        data: {
          status: 'VOIDED',
          voidedAt: new Date(),
        },
      });
    }

    // Set billing states to unconfirmed
    await tx.monthlyBillingState.updateMany({
      where: { id: { in: billingStates.map((state) => state.id) } },
      data: {
        isConfirmed: false,
        confirmedAt: null,
      },
    });
  });

  return {
    studentId,
    month,
    subjectId: subjectId ?? null,
    reopenedSubjectIds,
    status: 'REOPENED',
  };
}
