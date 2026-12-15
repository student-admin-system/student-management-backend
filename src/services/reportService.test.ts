import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import app from '../app';
import { config } from '../config';
import prisma from '../prisma';
import { getCairoToday, getCurrentMonth, getPreviousMonth } from '../utils/date';
import { getAttendanceReport } from './reportService';

describe('Daily attendance report filtering and pagination', () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const today = getCairoToday();
  const month = getCurrentMonth();
  const prevMonth = getPreviousMonth(month);

  let subjectId = '';
  let levelId = '';
  let userId = '';
  let lessonId = '';
  let authToken = '';
  const studentIds: string[] = [];

  beforeAll(async () => {
    const subject = await prisma.subject.create({
      data: { name: `Daily Report Subject ${suffix}` },
    });
    subjectId = subject.id;

    const level = await prisma.level.create({
      data: { name: `Daily Report Level ${suffix}` },
    });
    levelId = level.id;
    await prisma.levelSubject.create({ data: { levelId, subjectId } });

    const user = await prisma.user.create({
      data: {
        username: `daily_report_user_${suffix}`,
        passwordHash: 'unused-hash',
        name: 'Daily Report Tester',
        role: 'ADMIN',
      },
    });
    userId = user.id;

    authToken = jwt.sign(
      { id: user.id, username: user.username, name: user.name, role: user.role, tenantId: user.tenantId },
      config.jwt.secret,
      { expiresIn: '1h' }
    );

    const lesson = await prisma.lesson.create({
      data: { levelId, subjectId, date: today },
    });
    lessonId = lesson.id;

    // Create 25 active students enrolled in this level:
    // - 1..10: PRESENT + SUBSCRIPTION
    // - 11..15: PRESENT + PER_LESSON
    // - 16..20: ABSENT + SUBSCRIPTION
    // - 21..23: ABSENT + PER_LESSON
    // - 24..25: ABSENT + unconfirmed (null)
    for (let i = 1; i <= 25; i++) {
      const isPresent = i <= 15;
      const method =
        i <= 10 || (i >= 16 && i <= 20)
          ? ('SUBSCRIPTION' as const)
          : i <= 15 || (i >= 21 && i <= 23)
            ? ('PER_LESSON' as const)
            : null;

      const student = await prisma.student.create({
        data: {
          fullName: `Daily Report Student ${String(i).padStart(2, '0')} ${suffix}`,
          enrollmentDate: `${prevMonth}-01`,
          status: 'ACTIVE',
          levelId,
          statusHistories: {
            create: { status: 'ACTIVE', effectiveDate: `${prevMonth}-01` },
          },
          levelHistories: {
            create: { levelId, month: prevMonth },
          },
          subjectEnrollments: {
            create: {
              levelId,
              subjectId,
              month: prevMonth,
              subjectStudentNumber: i,
            },
          },
          ...(method
            ? {
                billingStates: {
                  create: { subjectId, month, method, isConfirmed: true },
                },
              }
            : {}),
        },
      });
      studentIds.push(student.id);

      if (isPresent) {
        await prisma.attendance.create({
          data: {
            studentId: student.id,
            lessonId,
            recordedById: userId,
          },
        });
      }
    }
  });

  afterAll(async () => {
    if (lessonId) {
      await prisma.attendance.deleteMany({ where: { lessonId } });
      await prisma.lesson.deleteMany({ where: { id: lessonId } });
    }
    if (studentIds.length > 0) {
      await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    }
    if (levelId) {
      await prisma.levelSubject.deleteMany({ where: { levelId } });
      await prisma.level.deleteMany({ where: { id: levelId } });
    }
    if (subjectId) {
      await prisma.subject.deleteMany({ where: { id: subjectId } });
    }
    if (userId) {
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  });

  it('paginates with default pageSize 20 and returns accurate summary counts', async () => {
    const page1 = await getAttendanceReport({ levelId, date: today });
    expect(page1.lessonExists).toBe(true);
    expect(page1.page).toBe(1);
    expect(page1.pageSize).toBe(20);
    expect(page1.total).toBe(25);
    expect(page1.totalPages).toBe(2);
    expect(page1.rows).toHaveLength(20);
    expect(page1.summary).toEqual({
      totalStudents: 25,
      presentCount: 15,
      absentCount: 10,
      subscriptionCount: 15,
      perLessonCount: 8,
      unconfirmedCount: 2,
      filteredTotal: 25,
    });

    const page2 = await getAttendanceReport({ levelId, date: today, page: 2 });
    expect(page2.page).toBe(2);
    expect(page2.pageSize).toBe(20);
    expect(page2.total).toBe(25);
    expect(page2.totalPages).toBe(2);
    expect(page2.rows).toHaveLength(5);
  });

  it('filters by attendance status (PRESENT / ABSENT / ALL)', async () => {
    const presentOnly = await getAttendanceReport({
      levelId,
      date: today,
      status: 'PRESENT',
      pageSize: 10,
    });
    expect(presentOnly.total).toBe(15);
    expect(presentOnly.totalPages).toBe(2);
    expect(presentOnly.rows).toHaveLength(10);
    expect(presentOnly.rows.every((row) => row.status === 'PRESENT')).toBe(true);

    const absentOnly = await getAttendanceReport({
      levelId,
      date: today,
      status: 'absent',
      pageSize: 20,
    });
    expect(absentOnly.total).toBe(10);
    expect(absentOnly.totalPages).toBe(1);
    expect(absentOnly.rows).toHaveLength(10);
    expect(absentOnly.rows.every((row) => row.status === 'ABSENT')).toBe(true);
  });

  it('filters by payment method (SUBSCRIPTION / PER_LESSON / monthly / session) and combines with status', async () => {
    const subAll = await getAttendanceReport({
      levelId,
      date: today,
      paymentMethod: 'SUBSCRIPTION',
    });
    expect(subAll.total).toBe(15);
    expect(subAll.rows.every((row) => row.paymentMethod === 'SUBSCRIPTION')).toBe(true);

    const sessionPresent = await getAttendanceReport({
      levelId,
      date: today,
      status: 'PRESENT',
      paymentMethod: 'session',
      pageSize: 3,
      page: 2,
    });
    expect(sessionPresent.total).toBe(5);
    expect(sessionPresent.totalPages).toBe(2);
    expect(sessionPresent.rows).toHaveLength(2);
    expect(
      sessionPresent.rows.every(
        (row) => row.status === 'PRESENT' && row.paymentMethod === 'PER_LESSON'
      )
    ).toBe(true);

    const monthlyAbsent = await getAttendanceReport({
      levelId,
      date: today,
      status: 'ABSENT',
      paymentMethod: 'monthly',
    });
    expect(monthlyAbsent.total).toBe(5);
    expect(
      monthlyAbsent.rows.every(
        (row) => row.status === 'ABSENT' && row.paymentMethod === 'SUBSCRIPTION'
      )
    ).toBe(true);
  });

  it('caps oversized pageSize safely at 100 and validates filter parameters', async () => {
    const capped = await getAttendanceReport({
      levelId,
      date: today,
      pageSize: 500,
    });
    expect(capped.pageSize).toBe(100);
    expect(capped.rows).toHaveLength(25);

    await expect(
      getAttendanceReport({ levelId, date: today, status: 'UNKNOWN' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_STATUS' });

    await expect(
      getAttendanceReport({ levelId, date: today, paymentMethod: 'CASH' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_PAYMENT_METHOD' });
  });

  it('serves filtered and paginated daily report over GET /api/reports/attendance', async () => {
    const res = await request(app)
      .get('/api/reports/attendance')
      .set('Authorization', `Bearer ${authToken}`)
      .query({
        levelId,
        subjectId,
        date: today,
        status: 'PRESENT',
        paymentMethod: 'SUBSCRIPTION',
        page: 2,
        pageSize: 4,
      });

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(10);
    expect(res.body.page).toBe(2);
    expect(res.body.pageSize).toBe(4);
    expect(res.body.totalPages).toBe(3);
    expect(res.body.rows).toHaveLength(4);
    expect(
      res.body.rows.every(
        (row: any) => row.status === 'PRESENT' && row.paymentMethod === 'SUBSCRIPTION'
      )
    ).toBe(true);
  });
});
