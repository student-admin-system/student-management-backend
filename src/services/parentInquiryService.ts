import { ChargeStatus, Prisma } from '@prisma/client';
import prisma from '../prisma';
import { AppError } from '../middleware/errorHandler';
import { getCurrentMonth, getCairoToday, isMonthValid } from '../utils/date';
import { getStudentExamResults } from './examService';

const arabicIndicDigits = '٠١٢٣٤٥٦٧٨٩';
const easternArabicDigits = '۰۱۲۳۴۵۶۷۸۹';

export function normalizePhone(phone: string): string {
  return phone
    .trim()
    .replace(/[٠-٩]/g, (digit) => String(arabicIndicDigits.indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String(easternArabicDigits.indexOf(digit)))
    .replace(/\D/g, '');
}

function assertMonth(month: string) {
  if (!isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'يرجى اختيار شهر صحيح بصيغة YYYY-MM');
  }
}

function statusAtDate(
  histories: Array<{ status: 'ACTIVE' | 'INACTIVE'; effectiveDate: string }>,
  date: string,
  fallback: 'ACTIVE' | 'INACTIVE'
) {
  let status = fallback;
  for (const history of histories) {
    if (history.effectiveDate > date) break;
    status = history.status;
  }
  return status;
}

export async function getParentInquiry(phone: string, requestedMonth?: string) {
  const normalizedPhone = normalizePhone(phone);
  if (normalizedPhone.length < 7 || normalizedPhone.length > 15) {
    throw new AppError(400, 'INVALID_PHONE', 'يرجى إدخال رقم هاتف صحيح من 7 إلى 15 رقماً');
  }

  const month = requestedMonth || getCurrentMonth();
  assertMonth(month);

  const matchedIds = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "students"
    WHERE "deletedAt" IS NULL
      AND (
        regexp_replace(
          translate(translate(COALESCE("studentPhone", ''), '٠١٢٣٤٥٦٧٨٩', '0123456789'), '۰۱۲۳۴۵۶۷۸۹', '0123456789'),
          '[^0-9]', '', 'g'
        ) = ${normalizedPhone}
        OR regexp_replace(
          translate(translate(COALESCE("guardianPhone", ''), '٠١٢٣٤٥٦٧٨٩', '0123456789'), '۰۱۲۳۴۵۶۷۸۹', '0123456789'),
          '[^0-9]', '', 'g'
        ) = ${normalizedPhone}
      )
  `;

  if (!matchedIds.length) {
    throw new AppError(404, 'PARENT_INQUIRY_NOT_FOUND', 'لم نعثر على بيانات مرتبطة برقم الهاتف المدخل');
  }

  const students = await prisma.student.findMany({
    where: {
      id: { in: matchedIds.map((item) => item.id) },
      deletedAt: null,
    },
    select: {
      id: true,
      studentNumber: true,
      fullName: true,
      enrollmentDate: true,
      status: true,
      guardianName: true,
      combinationHistories: {
        where: { month: { lte: month } },
        orderBy: { month: 'desc' },
        take: 1,
        select: {
          month: true,
          level: {
            select: {
              id: true,
              name: true,
              subject: { select: { id: true, name: true } },
            },
          },
        },
      },
      statusHistories: {
        where: { effectiveDate: { lte: `${month}-31` } },
        orderBy: { effectiveDate: 'asc' },
        select: { status: true, effectiveDate: true },
      },
      billingStates: {
        where: { month },
        take: 1,
        select: { method: true, isConfirmed: true },
      },
      charges: {
        where: { billedMonth: month, status: { not: ChargeStatus.VOIDED } },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          type: true,
          status: true,
          amount: true,
          payments: {
            where: {
              isVoided: false,
              paymentGroup: { isVoided: false },
            },
            select: { amount: true },
          },
        },
      },
    },
    orderBy: { studentNumber: 'asc' },
  });

  const today = getCairoToday();
  const results = await Promise.all(students.map(async (student) => {
    const combination = student.combinationHistories[0];
    const level = combination?.level;
    const lessons = level
      ? await prisma.lesson.findMany({
          where: {
            levelId: level.id,
            date: {
              gte: `${month}-01`,
              lte: today < `${month}-31` ? today : `${month}-31`,
            },
          },
          select: {
            id: true,
            date: true,
            attendances: {
              where: { studentId: student.id, isVoided: false },
              select: { id: true },
            },
          },
          orderBy: { date: 'asc' },
        })
      : [];

    const sessions = lessons
      .filter((lesson) =>
        lesson.date >= student.enrollmentDate &&
        statusAtDate(student.statusHistories, lesson.date, student.status) === 'ACTIVE'
      )
      .map((lesson) => ({
        date: lesson.date,
        subject: level!.subject.name,
        level: level!.name,
        status: lesson.attendances.length ? 'ATTENDED' : 'ABSENT',
      }));

    const charges = student.charges.map((charge) => {
      const paid = charge.payments.reduce(
        (sum, payment) => sum.add(payment.amount),
        new Prisma.Decimal(0)
      );
      const remaining =
        charge.status === ChargeStatus.UNPAID
          ? Prisma.Decimal.max(charge.amount.sub(paid), new Prisma.Decimal(0))
          : new Prisma.Decimal(0);
      return {
        id: charge.id,
        type: charge.type,
        status: charge.status,
        amount: charge.amount.toString(),
        paidAmount: paid.toString(),
        remainingAmount: remaining.toString(),
      };
    });

    const financialTotals = charges.reduce(
      (totals, charge) => ({
        paid: totals.paid.add(charge.paidAmount),
        waived: totals.waived.add(
          charge.status === ChargeStatus.WAIVED ? charge.amount : '0'
        ),
        due: totals.due.add(charge.remainingAmount),
      }),
      { paid: new Prisma.Decimal(0), waived: new Prisma.Decimal(0), due: new Prisma.Decimal(0) }
    );

    const examResults = await getStudentExamResults(student.id, month);
    return {
      student: {
        id: student.id,
        studentNumber: student.studentNumber,
        fullName: student.fullName,
        guardianName: student.guardianName,
        enrollmentDate: student.enrollmentDate,
        status: student.status,
      },
      month,
      enrollments: level
        ? [{ subject: level.subject, level: { id: level.id, name: level.name } }]
        : [],
      attendance: {
        attendedCount: sessions.filter((session) => session.status === 'ATTENDED').length,
        absentCount: sessions.filter((session) => session.status === 'ABSENT').length,
        records: sessions,
      },
      billing: {
        method: student.billingStates[0]?.method ?? null,
        isConfirmed: student.billingStates[0]?.isConfirmed ?? false,
        paidAmount: financialTotals.paid.toString(),
        waivedAmount: financialTotals.waived.toString(),
        dueAmount: financialTotals.due.toString(),
        charges,
      },
      exams: examResults.results,
    };
  }));

  return { month, students: results };
}
