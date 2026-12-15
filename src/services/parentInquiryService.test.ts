import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../app';
import prisma from '../prisma';
import { tenantContext } from '../prisma';
import { getCairoToday, getCurrentMonth, getPreviousMonth } from '../utils/date';
import { getParentInquiry, normalizePhone } from './parentInquiryService';

describe('Parent inquiry by phone', () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let subjectId = '';
  let levelId = '';
  let studentId = '';
  let userId = '';
  let examId = '';
  let lessonId = '';
  let otherTenantId = '';
  let otherTenantSlug = '';
  const phone = '+20 (10) 1234-5678';

  beforeAll(async () => {
    const subject = await prisma.subject.create({
      data: { name: `Parent Inquiry Subject ${suffix}` },
    });
    subjectId = subject.id;

    const level = await prisma.level.create({
      data: { name: `Parent Inquiry Level ${suffix}` },
    });
    levelId = level.id;
    await prisma.levelSubject.create({ data: { levelId, subjectId } });

    const student = await prisma.student.create({
      data: {
        fullName: `Parent Inquiry Student ${suffix}`,
        enrollmentDate: '2020-01-01',
        guardianPhone: phone,
        levelId,
        levelHistories: {
          create: { levelId, month: '2020-01' },
        },
        subjectEnrollments: {
          create: {
            levelId,
            subjectId,
            month: '2020-01',
            subjectStudentNumber: 1,
          },
        },
        statusHistories: {
          create: { status: 'ACTIVE', effectiveDate: '2020-01-01' },
        },
        billingStates: {
          create: {
            subjectId,
            month: getCurrentMonth(),
            method: 'SUBSCRIPTION',
            isConfirmed: true,
          },
        },
        charges: {
          create: {
            levelId,
            subjectId,
            billedMonth: getCurrentMonth(),
            type: 'SUBSCRIPTION',
            amount: 250,
            source: 'MONTHLY_CONFIRMATION',
            status: 'UNPAID',
          },
        },
      },
    });
    studentId = student.id;

    const user = await prisma.user.create({
      data: {
        username: `parent-inquiry-${suffix}`,
        passwordHash: 'test-hash',
        name: 'Parent Inquiry Test',
        role: 'ADMIN',
      },
    });
    userId = user.id;

    const previousMonthCharge = await prisma.charge.create({
      data: {
        studentId,
        levelId,
        subjectId,
        billedMonth: getPreviousMonth(getCurrentMonth()),
        type: 'SUBSCRIPTION',
        amount: 300,
        source: 'MONTHLY_CONFIRMATION',
        status: 'UNPAID',
      },
    });
    const paymentGroup = await prisma.paymentGroup.create({
      data: {
        studentId,
        subjectId,
        receivedOn: getCairoToday(),
        recordedById: userId,
        totalAmount: 50,
      },
    });
    await prisma.payment.create({
      data: {
        paymentGroupId: paymentGroup.id,
        studentId,
        chargeId: previousMonthCharge.id,
        amount: 50,
        receivedOn: getCairoToday(),
        recordedById: userId,
      },
    });

    const lesson = await prisma.lesson.create({
      data: { levelId, subjectId, date: getCairoToday() },
    });
    lessonId = lesson.id;

    const exam = await prisma.exam.create({
      data: {
        subjectId,
        levelId,
        title: 'اختبار استعلام ولي الأمر',
        date: getCairoToday(),
        month: getCurrentMonth(),
        maxScore: 100,
      },
    });
    examId = exam.id;

    await tenantContext.run(null, async () => {
      const otherTenant = await prisma.tenant.create({ data: { name: `Other Tenant ${suffix}`, slug: `other-${suffix.toLowerCase().replace(/[^a-z0-9-]/g, '-')}` } });
      otherTenantId = otherTenant.id;
      otherTenantSlug = otherTenant.slug;
      await prisma.student.create({
        data: {
          tenantId: otherTenant.id,
          fullName: `Other Tenant Student ${suffix}`,
          enrollmentDate: '2020-01-01',
          guardianPhone: phone,
        },
      });
    });
  });

  afterAll(async () => {
    if (otherTenantId) await prisma.tenant.delete({ where: { id: otherTenantId } });
    if (examId) await prisma.exam.deleteMany({ where: { id: examId } });
    if (lessonId) await prisma.lesson.deleteMany({ where: { id: lessonId } });
    if (studentId) {
      await prisma.payment.deleteMany({ where: { studentId } });
      await prisma.paymentGroup.deleteMany({ where: { studentId } });
      await prisma.charge.deleteMany({ where: { studentId } });
    }
    if (studentId) await prisma.student.deleteMany({ where: { id: studentId } });
    if (levelId) {
      await prisma.levelSubject.deleteMany({ where: { levelId } });
      await prisma.level.deleteMany({ where: { id: levelId } });
    }
    if (subjectId) await prisma.subject.deleteMany({ where: { id: subjectId } });
    if (userId) await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it('normalizes Arabic digits and punctuation in phone input', () => {
    expect(normalizePhone(' +٢٠ (١٠) ١٢٣٤-٥٦٧٨ ')).toBe('201012345678');
  });

  it('returns clear errors for a missing or unmatched phone number', async () => {
    await expect(getParentInquiry('')).rejects.toMatchObject({
      statusCode: 400,
      message: 'يرجى إدخال رقم هاتف صحيح من 7 إلى 15 رقماً',
    });
    await expect(getParentInquiry('0000000', getCurrentMonth(), 'default-islam-rashad')).rejects.toMatchObject({
      statusCode: 404,
      message: 'لم نعثر على بيانات مرتبطة برقم الهاتف المدخل',
    });
  });

  it('returns monthly enrollment, attendance, billing, and absent exam details', async () => {
    const result = await getParentInquiry('+٢٠ (١٠) ١٢٣٤-٥٦٧٨', getCurrentMonth(), 'default-islam-rashad');

    expect(result.students).toHaveLength(1);
    expect(result.students[0]).toMatchObject({
      student: { id: studentId },
      enrollments: [{ subject: { id: subjectId }, level: { id: levelId } }],
      attendance: { attendedCount: 0, absentCount: 1 },
      billing: {
        method: 'SUBSCRIPTION',
        isConfirmed: true,
        dueAmount: '500',
        dueMonths: [
          { month: getPreviousMonth(getCurrentMonth()), amount: '250' },
          { month: getCurrentMonth(), amount: '250' },
        ],
      },
      exams: [
        expect.objectContaining({
          id: examId,
          status: 'ABSENT',
          score: null,
        }),
      ],
    });
  });

  it('scopes the public parent inquiry route to its tenant slug', async () => {
    const response = await request(app)
      .post('/api/parent-inquiry/islam-rashad')
      .send({ phone, month: getCurrentMonth() });

    expect(response.status).toBe(200);
    expect(response.body.students).toHaveLength(1);
    expect(response.body.students[0].billing).toMatchObject({
      dueAmount: '500',
      dueMonths: [
        { month: getPreviousMonth(getCurrentMonth()), amount: '250' },
        { month: getCurrentMonth(), amount: '250' },
      ],
    });
    await request(app).post('/api/parent-inquiry').send({ phone, month: getCurrentMonth() }).expect(404);
    await request(app).post('/api/parent-inquiry/unknown-tenant').send({ phone }).expect(404);
    const legacy = await request(app).get('/api/parent-inquiry/legacy-target');
    expect(legacy.body).toMatchObject({ hasSingleTenant: false, slug: null });
    await prisma.tenant.update({ where: { id: otherTenantId }, data: { isActive: false } });
    await request(app).get(`/api/parent-inquiry/${otherTenantSlug}`).expect(404);
  });
});
