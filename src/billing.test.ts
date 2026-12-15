import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import prisma from './prisma';
import { recordAttendance } from './services/attendanceService';
import { changeCurrentMonthlyBillingMethod } from './services/billingService';
import { getAdminDashboard, getAssistantDashboard } from './services/dashboardService';
import { createSubscriptionPayment, voidPaymentGroup } from './services/paymentService';
import { getMonthlyFinancialSummary } from './services/reportService';
import { deleteStudent, getStudentProfile, searchStudents } from './services/studentService';
import { getCurrentMonth, getCairoToday, getNextMonth } from './utils/date';

describe('monthly billing changes', () => {
  const fixtures: Array<{ studentId: string; levelId: string; subjectId: string }> = [];
  let recordedById: string;
  const month = getCurrentMonth();
  const today = getCairoToday();

  beforeAll(async () => {
    const user = await prisma.user.create({
      data: {
        username: `billing_test_${randomUUID()}`,
        passwordHash: 'unused',
        name: 'Billing Test',
        role: 'ADMIN',
      },
    });
    recordedById = user.id;
  });

  afterAll(async () => {
    const levelIds = fixtures.map((fixture) => fixture.levelId);
    const subjectIds = fixtures.map((fixture) => fixture.subjectId);
    const studentIds = fixtures.map((fixture) => fixture.studentId);

    await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    await prisma.fee.deleteMany({ where: { levelId: { in: levelIds } } });
    await prisma.lesson.deleteMany({ where: { levelId: { in: levelIds } } });
    await prisma.levelSubject.deleteMany({ where: { levelId: { in: levelIds } } });
    await prisma.level.deleteMany({ where: { id: { in: levelIds } } });
    await prisma.subject.deleteMany({ where: { id: { in: subjectIds } } });
    await prisma.user.deleteMany({ where: { id: recordedById } });
    await prisma.$disconnect();
  });

  async function createStudentFixture() {
    const subject = await prisma.subject.create({
      data: { name: `Billing Test ${randomUUID()}` },
    });
    const level = await prisma.level.create({
      data: { name: `Test level ${randomUUID()}` },
    });
    await prisma.levelSubject.create({
      data: { levelId: level.id, subjectId: subject.id },
    });
    const student = await prisma.student.create({
      data: {
        fullName: `Billing Student ${randomUUID()}`,
        enrollmentDate: '2000-01-01',
        levelId: level.id,
        levelHistories: {
          create: { levelId: level.id, month },
        },
        subjectEnrollments: {
          create: {
            levelId: level.id,
            subjectId: subject.id,
            month,
            subjectStudentNumber: 1,
          },
        },
        statusHistories: {
          create: { status: 'ACTIVE', effectiveDate: '2000-01-01' },
        },
      },
    });
    await prisma.fee.create({
      data: {
        levelId: level.id,
        subjectId: subject.id,
        month,
        subscriptionFee: 125,
        perLessonFee: 20,
      },
    });
    fixtures.push({ studentId: student.id, levelId: level.id, subjectId: subject.id });
    return { student, level, subject };
  }

  it('creates an unpaid subscription charge for deferred first-session billing', async () => {
    const { student, level, subject } = await createStudentFixture();

    const result = await recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subject.id,
      lessonDate: today,
      billingAction: 'DEFER_SUBSCRIPTION',
      recordedById,
    });

    const state = await prisma.monthlyBillingState.findUnique({
      where: {
        studentId_subjectId_month: { studentId: student.id, subjectId: subject.id, month },
      },
    });
    expect(result.billingResult).toBe('SUBSCRIPTION_UNPAID');
    expect(state?.method).toBe('SUBSCRIPTION');
    expect(result.charge?.status).toBe('UNPAID');
    expect(Number(result.charge?.amount)).toBe(125);
    expect(await prisma.payment.count({ where: { studentId: student.id } })).toBe(0);
    expect(await prisma.paymentGroup.count({ where: { studentId: student.id } })).toBe(0);
  });

  it('removes current-month session payments and dues when switching to subscription', async () => {
    const { student, level, subject } = await createStudentFixture();
    await recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subject.id,
      lessonDate: today,
      billingAction: 'PAY_PER_LESSON',
      recordedById,
    });

    await changeCurrentMonthlyBillingMethod(student.id, subject.id, 'SUBSCRIPTION');

    const charges = await prisma.charge.findMany({
      where: { studentId: student.id, billedMonth: month },
    });
    const subscriptions = charges.filter(
      (charge) => charge.type === 'SUBSCRIPTION' && charge.status === 'UNPAID'
    );
    expect(await prisma.payment.count({ where: { studentId: student.id } })).toBe(0);
    expect(await prisma.paymentGroup.count({ where: { studentId: student.id } })).toBe(0);
    expect(charges.filter((charge) => charge.type === 'PER_LESSON' && charge.status !== 'VOIDED'))
      .toHaveLength(0);
    expect(subscriptions).toHaveLength(1);
    expect(Number(subscriptions[0].amount)).toBe(125);
  });

  it('shows the same daily attendance and collection totals to Admin and Assistant', async () => {
    const { student, level, subject } = await createStudentFixture();
    await recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subject.id,
      lessonDate: today,
      billingAction: 'PAY_PER_LESSON',
      recordedById,
    });

    const [adminDashboard, assistantDashboard] = await Promise.all([
      getAdminDashboard(),
      getAssistantDashboard(),
    ]);

    expect(assistantDashboard.todayAttendanceCount).toBe(adminDashboard.todayAttendanceCount);
    expect(assistantDashboard.todayCollectionsAmount).toBe(adminDashboard.todayCollectionsAmount);
  });

  it('keeps an exempt subscription charge waived and blocks subscription payment', async () => {
    const { student, level, subject } = await createStudentFixture();
    const charge = await prisma.charge.create({
      data: {
        studentId: student.id,
        levelId: level.id,
        subjectId: subject.id,
        billedMonth: month,
        type: 'SUBSCRIPTION',
        amount: 125,
        source: 'MONTHLY_CONFIRMATION',
        status: 'WAIVED',
      },
    });

    await expect(
      createSubscriptionPayment({
        studentId: student.id,
        subjectId: subject.id,
        month,
        receivedOn: today,
        recordedById,
      })
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_WAIVED' });

    expect((await prisma.charge.findUniqueOrThrow({ where: { id: charge.id } })).status).toBe('WAIVED');
    expect(await prisma.payment.count({ where: { studentId: student.id } })).toBe(0);
    expect(await prisma.paymentGroup.count({ where: { studentId: student.id } })).toBe(0);
    const search = await searchStudents({
      q: student.fullName,
      forAttendance: true,
      month,
      page: 1,
      pageSize: 20,
    });
    expect(search.data.find((item) => item.id === student.id)?.hasWaivedSubscriptionCharge).toBe(true);
  });

  it('blocks paid and deferred subscription attendance for an exempt month', async () => {
    const { student, level, subject } = await createStudentFixture();
    const charge = await prisma.charge.create({
      data: {
        studentId: student.id,
        levelId: level.id,
        subjectId: subject.id,
        billedMonth: month,
        type: 'SUBSCRIPTION',
        amount: 125,
        source: 'MONTHLY_CONFIRMATION',
        status: 'WAIVED',
      },
    });

    for (const billingAction of ['PAY_SUBSCRIPTION', 'DEFER_SUBSCRIPTION'] as const) {
      await expect(
        recordAttendance({
          studentId: student.id,
          levelId: level.id,
          subjectId: subject.id,
          lessonDate: today,
          billingAction,
          recordedById,
        })
      ).rejects.toMatchObject({ code: 'SUBSCRIPTION_WAIVED' });
    }

    expect((await prisma.charge.findUniqueOrThrow({ where: { id: charge.id } })).status).toBe('WAIVED');
    expect(await prisma.attendance.count({ where: { studentId: student.id } })).toBe(0);
    expect(await prisma.payment.count({ where: { studentId: student.id } })).toBe(0);
  });

  it('voids a future subscription charge instead of creating a future unpaid due', async () => {
    const { student, level, subject } = await createStudentFixture();
    const billedMonth = getNextMonth(month);
    const charge = await prisma.charge.create({
      data: {
        studentId: student.id,
        levelId: level.id,
        subjectId: subject.id,
        billedMonth,
        type: 'SUBSCRIPTION',
        amount: 125,
        source: 'MONTHLY_CONFIRMATION',
        status: 'PAID',
      },
    });
    const group = await prisma.paymentGroup.create({
      data: {
        studentId: student.id,
        subjectId: subject.id,
        receivedOn: today,
        recordedById,
        totalAmount: 125,
      },
    });
    const payment = await prisma.payment.create({
      data: {
        paymentGroupId: group.id,
        studentId: student.id,
        chargeId: charge.id,
        amount: 125,
        receivedOn: today,
        recordedById,
      },
    });

    await voidPaymentGroup(group.id);

    const [updatedCharge, updatedPayment] = await Promise.all([
      prisma.charge.findUniqueOrThrow({ where: { id: charge.id } }),
      prisma.payment.findUniqueOrThrow({ where: { id: payment.id } }),
    ]);
    expect(updatedCharge.status).toBe('VOIDED');
    expect(updatedCharge.voidedAt).toBeInstanceOf(Date);
    expect(updatedPayment.isVoided).toBe(true);
    expect(
      await prisma.charge.count({
        where: { studentId: student.id, billedMonth, type: 'SUBSCRIPTION', status: 'UNPAID' },
      })
    ).toBe(0);
  });

  it('soft-deletes students without removing their financial history or searchability by ID', async () => {
    const { student, level, subject } = await createStudentFixture();
    await recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subject.id,
      lessonDate: today,
      billingAction: 'PAY_PER_LESSON',
      recordedById,
    });
    const before = await getStudentProfile(student.id);
    const financialBefore = await getMonthlyFinancialSummary(month);
    const levelSummaryBefore = financialBefore.summary.find(
      (item) => item.levelId === level.id && item.subjectId === subject.id
    );

    await deleteStudent(student.id);

    const after = await getStudentProfile(student.id);
    const search = await searchStudents({ q: student.fullName, page: 1, pageSize: 20 });
    const financialAfter = await getMonthlyFinancialSummary(month);
    const levelSummaryAfter = financialAfter.summary.find(
      (item) => item.levelId === level.id && item.subjectId === subject.id
    );
    expect(after.deletedAt).toBeInstanceOf(Date);
    expect(after.charges).toEqual(before.charges);
    expect(after.paymentGroups).toEqual(before.paymentGroups);
    expect(search.data.some((item) => item.id === student.id)).toBe(false);
    expect(levelSummaryAfter).toMatchObject({
      charged: levelSummaryBefore?.charged,
      collected: levelSummaryBefore?.collected,
      waived: levelSummaryBefore?.waived,
      outstanding: levelSummaryBefore?.outstanding,
    });
    expect(levelSummaryAfter?.archivedStudentsCount).toBe(1);
  });
});
