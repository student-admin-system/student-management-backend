import { ChargeStatus, Prisma } from '@prisma/client';
import prisma from '../prisma';
import { tenantContext } from '../prisma';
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

export async function getParentInquiry(phone: string, requestedMonth?: string, tenantId?: string) {
  const normalizedPhone = normalizePhone(phone);
  if (normalizedPhone.length < 7 || normalizedPhone.length > 15) {
    throw new AppError(400, 'INVALID_PHONE', 'يرجى إدخال رقم هاتف صحيح من 7 إلى 15 رقماً');
  }

  const month = requestedMonth || getCurrentMonth();
  assertMonth(month);
  if (!tenantId) throw new AppError(404, 'TENANT_NOT_FOUND', 'Not found');
  return tenantContext.run(tenantId, async () => {

  const matchedIds = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "students"
    WHERE "deletedAt" IS NULL
      AND "tenantId" = ${tenantId}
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
      level: { select: { id: true, name: true } },
      subjectEnrollments: {
        where: {
          month: { lte: month },
          OR: [{ endedMonth: null }, { endedMonth: { gte: month } }],
        },
        orderBy: { subjectStudentNumber: 'asc' },
        select: {
          month: true,
          subject: { select: { id: true, name: true } },
          level: { select: { id: true, name: true } },
        },
      },
      statusHistories: {
        where: { effectiveDate: { lte: `${month}-31` } },
        orderBy: { effectiveDate: 'asc' },
        select: { status: true, effectiveDate: true },
      },
      billingStates: {
        where: { month },
        select: { subjectId: true, method: true, isConfirmed: true },
      },
      charges: {
        where: { status: ChargeStatus.UNPAID },
        select: {
          billedMonth: true,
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
    const level = student.level;
    const subjectIds = student.subjectEnrollments.map((enrollment) => enrollment.subject.id);
    const subjectNamesById = new Map(
      student.subjectEnrollments.map((enrollment) => [enrollment.subject.id, enrollment.subject.name])
    );
    const lessons =
      level && subjectIds.length > 0
        ? await prisma.lesson.findMany({
            where: {
              levelId: level.id,
              subjectId: { in: subjectIds },
              cancelledAt: null,
              date: {
                gte: `${month}-01`,
                lte: today < `${month}-31` ? today : `${month}-31`,
              },
            },
            select: {
              id: true,
              date: true,
              subjectId: true,
              attendances: {
                where: { studentId: student.id, isVoided: false },
                select: { id: true },
              },
            },
            orderBy: [{ date: 'asc' }, { subjectId: 'asc' }],
          })
        : [];

    const sessions = lessons
      .filter((lesson) =>
        lesson.date >= student.enrollmentDate &&
        statusAtDate(student.statusHistories, lesson.date, student.status) === 'ACTIVE'
      )
      .map((lesson) => ({
        date: lesson.date,
        subjectId: lesson.subjectId,
        subject: subjectNamesById.get(lesson.subjectId) ?? '',
        level: level!.name,
        status: lesson.attendances.length ? 'ATTENDED' : 'ABSENT',
      }));

    let totalDue = new Prisma.Decimal(0);
    const dueByMonth = new Map<string, Prisma.Decimal>();
    for (const charge of student.charges) {
      const paid = charge.payments.reduce(
        (sum, payment) => sum.add(payment.amount),
        new Prisma.Decimal(0)
      );
      const chargeDue = charge.amount.sub(paid);
      const remaining = chargeDue.isPositive() ? chargeDue : new Prisma.Decimal(0);
      if (!remaining.isPositive()) continue;

      totalDue = totalDue.add(remaining);
      dueByMonth.set(
        charge.billedMonth,
        (dueByMonth.get(charge.billedMonth) ?? new Prisma.Decimal(0)).add(remaining)
      );
    }

    const dueMonths = [...dueByMonth.entries()]
      .sort(([firstMonth], [secondMonth]) => firstMonth.localeCompare(secondMonth))
      .map(([dueMonth, amount]) => ({ month: dueMonth, amount: amount.toString() }));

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
      level: level ?? null,
      enrollments: student.subjectEnrollments.map((enrollment) => ({
        subjectId: enrollment.subject.id,
        subjectName: enrollment.subject.name,
        subject: enrollment.subject,
        level: enrollment.level,
      })),
      attendance: {
        attendedCount: sessions.filter((session) => session.status === 'ATTENDED').length,
        absentCount: sessions.filter((session) => session.status === 'ABSENT').length,
        records: sessions,
      },
      billing: {
        method: student.billingStates[0]?.method ?? null,
        isConfirmed: student.billingStates[0]?.isConfirmed ?? false,
        subjects: student.billingStates.map((state) => ({
          subjectId: state.subjectId,
          subjectName: subjectNamesById.get(state.subjectId) ?? '',
          method: state.method,
          isConfirmed: state.isConfirmed,
        })),
        dueAmount: totalDue.toString(),
        dueMonths,
      },
      exams: examResults.results,
    };
  }));

  return { month, students: results };
  });
}
