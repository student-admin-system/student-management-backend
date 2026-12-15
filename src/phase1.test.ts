import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from './app';
import { config } from './config';
import prisma from './prisma';
import { recordAttendance, voidAttendance, getLessonAttendance, getStudentAttendanceReport } from './services/attendanceService';
import { changeCurrentMonthlyBillingMethod, getBillingSelectionList, getUnconfirmedBillingList } from './services/billingService';
import { listCharges } from './services/chargeService';
import { listPaymentGroups } from './services/paymentService';
import { getDailyCollections, getDebtorsList, getWaivedChargesReport } from './services/reportService';
import { registerStudent, searchStudents } from './services/studentService';
import { getCairoToday, getCurrentMonth, getPreviousMonth } from './utils/date';

describe('Phase 1 Stage 2 backend enhancements', () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const today = getCairoToday();
  const month = getCurrentMonth();
  const prevMonth = getPreviousMonth(month);
  const enrollmentDate = `${prevMonth}-01`;

  let adminId = '';
  let adminToken = '';
  let otherAdminId = '';
  const levelIds: string[] = [];
  const subjectIds: string[] = [];
  const studentIds: string[] = [];

  beforeAll(async () => {
    const admin = await prisma.user.create({
      data: {
        username: `phase1_admin_${suffix}`,
        passwordHash: 'unused',
        name: 'Phase 1 Admin',
        role: 'ADMIN',
      },
    });
    adminId = admin.id;
    adminToken = jwt.sign(
      { id: admin.id, userId: admin.id, username: admin.username, role: admin.role },
      config.jwt.secret,
      { expiresIn: '1h' }
    );
    const other = await prisma.user.create({
      data: {
        username: `phase1_admin2_${suffix}`,
        passwordHash: 'unused',
        name: 'Phase 1 Admin 2',
        role: 'ADMIN',
      },
    });
    otherAdminId = other.id;
  });

  afterAll(async () => {
    await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    await prisma.student.deleteMany({ where: { fullName: { contains: suffix } } });
    await prisma.fee.deleteMany({ where: { levelId: { in: levelIds } } });
    await prisma.lesson.deleteMany({ where: { levelId: { in: levelIds } } });
    await prisma.levelSubject.deleteMany({ where: { levelId: { in: levelIds } } });
    await prisma.level.deleteMany({ where: { id: { in: levelIds } } });
    await prisma.subject.deleteMany({ where: { id: { in: subjectIds } } });
    await prisma.user.deleteMany({ where: { id: { in: [adminId, otherAdminId].filter(Boolean) } } });
  });

  async function createStructure(subjectNames: string[] = [`مادة ${suffix}`]) {
    const level = await prisma.level.create({
      data: { name: `مستوى ${suffix}-${randomUUID()}` },
    });
    levelIds.push(level.id);
    const subjects = [];
    for (const name of subjectNames) {
      const subject = await prisma.subject.create({
        data: { name: `${name} ${randomUUID()}` },
      });
      subjectIds.push(subject.id);
      await prisma.levelSubject.create({ data: { levelId: level.id, subjectId: subject.id } });
      await prisma.fee.create({
        data: {
          levelId: level.id,
          subjectId: subject.id,
          month,
          subscriptionFee: 125,
          perLessonFee: 20,
        },
      });
      subjects.push(subject);
    }
    return { level, subjects };
  }

  async function createStudent(
    levelId: string,
    subjectIdsForStudent: string[],
    fullName: string,
    startNumber = 1
  ) {
    const student = await prisma.student.create({
      data: {
        fullName,
        enrollmentDate,
        levelId,
        levelHistories: { create: { levelId, month: prevMonth } },
        statusHistories: {
          create: { status: 'ACTIVE', effectiveDate: enrollmentDate },
        },
        subjectEnrollments: {
          create: subjectIdsForStudent.map((subjectId, index) => ({
            levelId,
            subjectId,
            month: prevMonth,
            subjectStudentNumber: startNumber + index,
          })),
        },
      },
    });
    studentIds.push(student.id);
    return student;
  }

  it('guards duplicate student creation and supports idempotent/concurrent registration', async () => {
    const { level, subjects } = await createStructure();
    const fullName = `طالب تكرار ${suffix}`;
    const payload = {
      fullName,
      enrollmentDate,
      levelId: level.id,
      subjectIds: [subjects[0].id],
      studentPhone: '01000000001',
    };

    const key = `reg-key-${suffix}`;
    const [first, second] = await Promise.all([
      request(app)
        .post('/api/students')
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', key)
        .send(payload),
      request(app)
        .post('/api/students')
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', key)
        .send(payload),
    ]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.student.id).toBe(second.body.student.id);
    expect(await prisma.student.count({ where: { fullName } })).toBe(1);

    const conflict = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', key)
      .send({ ...payload, fullName: `${fullName} معدل` });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    const duplicate = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(payload);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('DUPLICATE_STUDENT');
    expect(Array.isArray(duplicate.body.error.details.duplicates)).toBe(true);

    const confirmed = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ...payload, ignoreDuplicates: true });
    expect(confirmed.status).toBe(201);
    expect(await prisma.student.count({ where: { fullName } })).toBe(2);
  });

  it('matches multi-token Arabic search anywhere in a multi-part name', async () => {
    const { level, subjects } = await createStructure();
    const unique = `Tok${suffix.replace(/[^a-zA-Z0-9]/g, '')}`;
    await createStudent(level.id, [subjects[0].id], `محمد أحمد العلي ${unique}`);
    const found = await searchStudents({ q: `العلي محمد ${unique}`, page: 1, pageSize: 20 });
    expect(found.data.some((student) => student.fullName.includes(unique))).toBe(true);

    const reordered = await searchStudents({ q: `أحمد محمد ${unique}`, page: 1, pageSize: 20 });
    expect(reordered.data.some((student) => student.fullName.includes(unique))).toBe(true);
  });

  it('cancels paid per-lesson attendance atomically, voiding payment and charge with no debt', async () => {
    const { level, subjects } = await createStructure();
    const student = await createStudent(level.id, [subjects[0].id], `طالب مدفوع ${suffix}`);
    const recorded = await recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subjects[0].id,
      lessonDate: today,
      billingAction: 'PAY_PER_LESSON',
      recordedById: adminId,
    });
    expect(recorded.charge?.status).toBe('PAID');
    expect(recorded.paymentGroup?.id).toBeTruthy();

    const result = await voidAttendance(recorded.attendance.id, adminId, 'ADMIN');
    expect(result.voided).toBe(true);
    expect(result.hadPaidPerLesson).toBe(true);
    expect(result.lessonDeleted).toBe(true);

    const charge = await prisma.charge.findUniqueOrThrow({ where: { id: recorded.charge.id } });
    expect(charge.status).toBe('VOIDED');
    expect(charge.voidedAt).toBeInstanceOf(Date);
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: recorded.payment.id } });
    expect(payment.isVoided).toBe(true);
    expect(payment.voidedAt).toBeInstanceOf(Date);
    const group = await prisma.paymentGroup.findUniqueOrThrow({
      where: { id: recorded.paymentGroup.id },
    });
    expect(group.isVoided).toBe(true);
    expect(
      await prisma.charge.count({
        where: {
          studentId: student.id,
          status: { in: ['UNPAID', 'PAID'] },
        },
      })
    ).toBe(0);
    expect(
      await prisma.lesson.findUnique({
        where: { levelId_subjectId_date: { levelId: level.id, subjectId: subjects[0].id, date: today } },
      })
    ).toBeNull();
  });

  it('cancels deferred/unpaid per-lesson attendance and voids the charge with no debt', async () => {
    const { level, subjects } = await createStructure();
    const student = await createStudent(level.id, [subjects[0].id], `طالب آجل ${suffix}`);
    const recorded = await recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subjects[0].id,
      lessonDate: today,
      billingAction: 'ATTEND_UNPAID',
      recordedById: adminId,
    });
    expect(recorded.charge?.status).toBe('UNPAID');

    const result = await voidAttendance(recorded.attendance.id, adminId, 'ADMIN');
    expect(result.voided).toBe(true);
    expect(result.hadPaidPerLesson).toBe(false);
    const charge = await prisma.charge.findUniqueOrThrow({ where: { id: recorded.charge.id } });
    expect(charge.status).toBe('VOIDED');
    expect(
      await prisma.charge.count({ where: { studentId: student.id, status: 'UNPAID' } })
    ).toBe(0);
  });

  it('keeps subscription billing intact when subscription attendance is cancelled', async () => {
    const { level, subjects } = await createStructure();
    const student = await createStudent(level.id, [subjects[0].id], `طالب اشتراك ${suffix}`);
    const recorded = await recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subjects[0].id,
      lessonDate: today,
      billingAction: 'DEFER_SUBSCRIPTION',
      recordedById: adminId,
    });
    const result = await voidAttendance(recorded.attendance.id, adminId, 'ADMIN');
    expect(result.voided).toBe(true);
    const charge = await prisma.charge.findUniqueOrThrow({ where: { id: recorded.charge.id } });
    expect(charge.status).toBe('UNPAID');
    expect(charge.type).toBe('SUBSCRIPTION');
  });

  it('paginates and searches lesson attendance while returning all recorded IDs', async () => {
    const { level, subjects } = await createStructure();
    const names = ['سلمى', 'مريم', 'نور'];
    const students = [];
    for (let i = 0; i < names.length; i++) {
      const student = await createStudent(
        level.id,
        [subjects[0].id],
        `${names[i]} ${suffix}`,
        i + 1
      );
      students.push(student);
      await recordAttendance({
        studentId: student.id,
        levelId: level.id,
        subjectId: subjects[0].id,
        lessonDate: today,
        billingAction: 'ATTEND_UNPAID',
        recordedById: adminId,
      });
    }
    const page1 = await getLessonAttendance(level.id, subjects[0].id, today, {
      page: 1,
      pageSize: 2,
    });
    expect(page1.attendances).toHaveLength(2);
    expect(page1.recordedTotal).toBe(3);
    expect(page1.recordedPagination.totalPages).toBe(2);
    expect(page1.recordedStudentIds).toHaveLength(3);

    const searched = await getLessonAttendance(level.id, subjects[0].id, today, {
      page: 1,
      pageSize: 20,
      q: `مريم ${suffix}`,
    });
    expect(searched.attendances).toHaveLength(1);
    expect(searched.attendances[0].studentId).toBe(students[1].id);
  });

  it('switches current-month billing to SUBSCRIPTION across multiple subjects atomically', async () => {
    const { level, subjects } = await createStructure([`مادة أ ${suffix}`, `مادة ب ${suffix}`]);
    const student = await createStudent(
      level.id,
      [subjects[0].id, subjects[1].id],
      `طالب مواد ${suffix}`
    );
    for (const subject of subjects) {
      await recordAttendance({
        studentId: student.id,
        levelId: level.id,
        subjectId: subject.id,
        lessonDate: today,
        billingAction: 'PAY_PER_LESSON',
        recordedById: adminId,
      });
      await changeCurrentMonthlyBillingMethod(student.id, subject.id, 'SUBSCRIPTION');
    }
    expect(await prisma.payment.count({ where: { studentId: student.id } })).toBe(0);
    expect(await prisma.paymentGroup.count({ where: { studentId: student.id } })).toBe(0);
    const activeCharges = await prisma.charge.findMany({
      where: { studentId: student.id, status: { not: 'VOIDED' } },
    });
    expect(activeCharges).toHaveLength(2);
    expect(activeCharges.every((charge) => charge.type === 'SUBSCRIPTION' && charge.status === 'UNPAID')).toBe(true);
  });

  it('reports per-subject attendance breakdown while keeping overall totals', async () => {
    const { level, subjects } = await createStructure([`أحياء ${suffix}`, `جيولوجيا ${suffix}`]);
    const student = await createStudent(
      level.id,
      [subjects[0].id, subjects[1].id],
      `طالب تقرير ${suffix}`
    );
    const lessonA = await prisma.lesson.create({
      data: { levelId: level.id, subjectId: subjects[0].id, date: today },
    });
    await prisma.lesson.create({
      data: { levelId: level.id, subjectId: subjects[1].id, date: today },
    });
    await recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subjects[0].id,
      lessonDate: today,
      billingAction: 'ATTEND_UNPAID',
      recordedById: adminId,
    });

    const all = await getStudentAttendanceReport(student.id, { month });
    expect(all.summary).toEqual({ totalHeld: 2, totalAttended: 1, totalAbsent: 1 });
    expect(all.subjectBreakdown).toHaveLength(2);

    const onlyB = await getStudentAttendanceReport(student.id, {
      month,
      subjectId: subjects[1].id,
    });
    expect(onlyB.summary).toEqual({ totalHeld: 1, totalAttended: 0, totalAbsent: 1 });
    expect(onlyB.subjectBreakdown).toEqual([
      {
        subjectId: subjects[1].id,
        subjectName: subjects[1].name,
        totalHeld: 1,
        totalAttended: 0,
        totalAbsent: 1,
      },
    ]);
    expect(lessonA).toBeTruthy();
  });

  it('paginates and searches debtors, collections, charges, payment groups, and billing lists', async () => {
    const { level, subjects } = await createStructure();
    const unique = `Search${suffix.replace(/[^a-zA-Z0-9]/g, '')}`;
    const students = [];
    for (let i = 0; i < 3; i++) {
      const student = await createStudent(
        level.id,
        [subjects[0].id],
        `مدين ${unique} ${i}`,
        i + 1
      );
      students.push(student);
    }
    if (subjects.length) {
      // Ensure all three students are enrolled in distinct subjectStudentNumbers per subject
    }
    // Fix duplicate enrollment numbers by creating separate structure if needed
    expect(students).toHaveLength(3);

    // Debtors: create unpaid charges and search by unique full-name token
    for (const student of students) {
      await prisma.charge.create({
        data: {
          studentId: student.id,
          levelId: level.id,
          subjectId: subjects[0].id,
          billedMonth: month,
          type: 'SUBSCRIPTION',
          amount: 50,
          source: 'MONTHLY_CONFIRMATION',
          status: 'UNPAID',
        },
      });
    }
    const debtors = await getDebtorsList({ search: unique, page: 1, pageSize: 2 }, 'ADMIN' as any);
    expect(debtors.total).toBe(3);
    expect(debtors.data).toHaveLength(2);
    expect(debtors.totalPages).toBe(2);

    const charges = await listCharges({ search: unique, page: 1, pageSize: 2 });
    expect(charges.total).toBe(3);
    expect(charges.data).toHaveLength(2);

    // Collections: pay two charges today, search, paginate
    const paymentGroups = [];
    for (const student of students.slice(0, 2)) {
      const charge = await prisma.charge.findFirstOrThrow({
        where: { studentId: student.id, status: 'UNPAID' },
      });
      const group = await prisma.paymentGroup.create({
        data: {
          studentId: student.id,
          subjectId: subjects[0].id,
          receivedOn: today,
          recordedById: adminId,
          totalAmount: charge.amount,
        },
      });
      await prisma.payment.create({
        data: {
          paymentGroupId: group.id,
          studentId: student.id,
          chargeId: charge.id,
          amount: charge.amount,
          receivedOn: today,
          recordedById: adminId,
        },
      });
      await prisma.charge.update({ where: { id: charge.id }, data: { status: 'PAID' } });
      paymentGroups.push(group);
    }
    const collections = await getDailyCollections(today, {
      search: unique,
      page: 1,
      pageSize: 1,
    });
    expect(collections.total).toBe(2);
    expect(collections.data).toHaveLength(1);
    expect(Number(collections.totalAmount)).toBe(100);

    const groups = await listPaymentGroups(undefined, undefined, {
      search: unique,
      page: 1,
      pageSize: 1,
    });
    expect(groups.total).toBe(2);
    expect(groups.data).toHaveLength(1);

    // Billing selection / unconfirmed pagination + search
    const selection = await getBillingSelectionList(month, {
      search: unique,
      page: 1,
      pageSize: 2,
    });
    expect(selection.total).toBe(3);
    expect(selection.data).toHaveLength(2);
    const unconfirmed = await getUnconfirmedBillingList(month, {
      search: unique,
      page: 2,
      pageSize: 2,
    });
    expect(unconfirmed.total).toBe(3);
    expect(unconfirmed.data).toHaveLength(1);
  });

  it('builds a scoped, searchable, paginated waived-charges report', async () => {
    const { level, subjects } = await createStructure([`مواد معفاة ${suffix}`, `مادة أخرى ${suffix}`]);
    const unique = `Waived${suffix.replace(/[^a-zA-Z0-9]/g, '')}`;
    const students = [];
    for (let i = 0; i < 3; i++) {
      const student = await createStudent(
        level.id,
        [subjects[0].id],
        `معفى ${unique} ${i}`,
        i + 1
      );
      students.push(student);
      await prisma.charge.create({
        data: {
          studentId: student.id,
          levelId: level.id,
          subjectId: i === 2 ? subjects[1].id : subjects[0].id,
          billedMonth: month,
          type: 'SUBSCRIPTION',
          amount: 30 + i,
          source: 'MONTHLY_CONFIRMATION',
          status: 'WAIVED',
          waivedAt: new Date(),
        },
      });
    }

    const report = await getWaivedChargesReport({
      levelId: level.id,
      subjectId: subjects[0].id,
      month,
      search: unique,
      page: 1,
      pageSize: 1,
    });
    expect(report.total).toBe(2);
    expect(report.data).toHaveLength(1);
    expect(Number(report.totalWaivedAmount)).toBe(61);

    const routeRes = await request(app)
      .get('/api/reports/waived')
      .query({ levelId: level.id, subjectId: subjects[0].id, month, search: unique, page: 1, pageSize: 20 })
      .set('Authorization', `Bearer ${adminToken}`);
    expect(routeRes.status).toBe(200);
    expect(routeRes.body.total).toBe(2);
    expect(routeRes.body.charges).toHaveLength(2);
  });
});
