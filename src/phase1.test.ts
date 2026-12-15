import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from './app';
import { config } from './config';
import prisma from './prisma';
import { getLessonAttendance, getMonthlyLessonNumber, getStudentAttendanceReport, recordAttendance, voidAttendance } from './services/attendanceService';
import { changeCurrentMonthlyBillingMethod, getBillingSelectionList, getUnconfirmedBillingList } from './services/billingService';
import { listCharges } from './services/chargeService';
import { listPaymentGroups } from './services/paymentService';
import { getDailyCollections, getDebtorsList, getMonthlyFinancialSummary, getStudentStatement, getWaivedChargesReport } from './services/reportService';
import { registerStudent, searchStudents } from './services/studentService';
import { getCairoToday, getCurrentMonth, getPreviousMonth } from './utils/date';
import { normalizeArabic } from './utils/arabic';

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
      { id: admin.id, userId: admin.id, username: admin.username, role: admin.role, tenantId: admin.tenantId },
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
        normalizedName: normalizeArabic(fullName),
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
    const student = await createStudent(level.id, [subjects[0].id], `محمد أحمد العلي ${unique}`);
    await prisma.student.update({
      where: { id: student.id },
      data: { normalizedName: '' },
    });
    const found = await searchStudents({ q: `العلي محمد ${unique}`, page: 1, pageSize: 20 });
    expect(found.data.some((student) => student.fullName.includes(unique))).toBe(true);

    const reordered = await searchStudents({ q: `الْعَلِي محمَّد ${unique}`, page: 1, pageSize: 20 });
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
    const cancelledLesson = await prisma.lesson.findUnique({
      where: { levelId_subjectId_date: { levelId: level.id, subjectId: subjects[0].id, date: today } },
    });
    expect(cancelledLesson?.cancelledAt).toBeInstanceOf(Date);
    expect(result.lessonCancelled).toBe(true);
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

  it('keeps a lesson until its last present record is cancelled, then removes the empty session', async () => {
    const { level, subjects } = await createStructure();
    const students = await Promise.all([
      createStudent(level.id, [subjects[0].id], `طالب حضور أول ${suffix}`, 1),
      createStudent(level.id, [subjects[0].id], `طالب حضور ثان ${suffix}`, 2),
    ]);
    const recorded = [];
    for (const student of students) {
      recorded.push(await recordAttendance({
        studentId: student.id,
        levelId: level.id,
        subjectId: subjects[0].id,
        lessonDate: today,
        billingAction: 'ATTEND_UNPAID',
        recordedById: adminId,
      }));
    }

    const firstCancellation = await voidAttendance(recorded[0].attendance.id, adminId, 'ADMIN');
    expect(firstCancellation.lessonDeleted).toBe(false);
    expect((await getLessonAttendance(level.id, subjects[0].id, today)).recordedTotal).toBe(1);

    const finalCancellation = await voidAttendance(recorded[1].attendance.id, adminId, 'ADMIN');
    expect(finalCancellation.lessonDeleted).toBe(true);
    expect(finalCancellation.lessonCancelled).toBe(true);
    expect(await getMonthlyLessonNumber(level.id, subjects[0].id, today)).toBe(0);
    expect((await getLessonAttendance(level.id, subjects[0].id, today)).lessonExists).toBe(false);
  });

  it('counts legacy active students without status-history rows in the not-yet-attended list', async () => {
    const { level, subjects } = await createStructure();
    const student = await createStudent(level.id, [subjects[0].id], `طالب حالة قديمة ${suffix}`);
    await prisma.studentStatusHistory.deleteMany({ where: { studentId: student.id } });
    await prisma.lesson.create({
      data: { levelId: level.id, subjectId: subjects[0].id, date: today },
    });

    const result = await getLessonAttendance(level.id, subjects[0].id, today);
    expect(result.recordedTotal).toBe(0);
    expect(result.absentTotal).toBe(1);
    expect(result.informationalAbsentList[0].id).toBe(student.id);
  });

  it('creates a lesson for a past date with no prior session and rejects future attendance', async () => {
    const { level, subjects } = await createStructure();
    const student = await createStudent(level.id, [subjects[0].id], `طالب تاريخ سابق ${suffix}`);
    const past = new Date(`${today}T12:00:00.000Z`);
    past.setUTCDate(past.getUTCDate() - 1);
    const pastDate = past.toISOString().slice(0, 10);

    const recorded = await recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subjects[0].id,
      lessonDate: pastDate,
      billingAction: 'ATTEND_UNPAID',
      recordedById: adminId,
    });
    expect(recorded.lessonDate).toBe(pastDate);
    expect(await prisma.lesson.findUnique({
      where: { levelId_subjectId_date: { levelId: level.id, subjectId: subjects[0].id, date: pastDate } },
    })).toMatchObject({ cancelledAt: null });

    const future = new Date(`${today}T12:00:00.000Z`);
    future.setUTCDate(future.getUTCDate() + 1);
    const futureDate = future.toISOString().slice(0, 10);
    await expect(recordAttendance({
      studentId: student.id,
      levelId: level.id,
      subjectId: subjects[0].id,
      lessonDate: futureDate,
      billingAction: 'ATTEND_UNPAID',
      recordedById: adminId,
    })).rejects.toMatchObject({ statusCode: 400, code: 'FUTURE_DATE' });
    expect(await prisma.lesson.findUnique({
      where: { levelId_subjectId_date: { levelId: level.id, subjectId: subjects[0].id, date: futureDate } },
    })).toBeNull();
  });

  it('returns accurate recorded and not-yet-attended counts from the attendance route', async () => {
    const { level, subjects } = await createStructure();
    const present = await createStudent(level.id, [subjects[0].id], `طالب حاضر عداد ${suffix}`, 1);
    await createStudent(level.id, [subjects[0].id], `طالب لم يحضر عداد ${suffix}`, 2);
    const initialResponse = await request(app)
      .get('/api/attendance/lesson')
      .query({ levelId: level.id, subjectId: subjects[0].id, date: today })
      .set('Authorization', `Bearer ${adminToken}`);
    expect(initialResponse.status).toBe(200);
    expect(initialResponse.body.recordedTotal).toBe(0);
    expect(initialResponse.body.absentTotal).toBe(2);

    await recordAttendance({
      studentId: present.id,
      levelId: level.id,
      subjectId: subjects[0].id,
      lessonDate: today,
      billingAction: 'ATTEND_UNPAID',
      recordedById: adminId,
    });

    const response = await request(app)
      .get('/api/attendance/lesson')
      .query({ levelId: level.id, subjectId: subjects[0].id, date: today })
      .set('Authorization', `Bearer ${adminToken}`);
    expect(response.status).toBe(200);
    expect(response.body.recordedTotal).toBe(1);
    expect(response.body.absentTotal).toBe(1);
    expect(response.body.attendances[0].studentId).toBe(present.id);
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
    expect(onlyB.student.subjectName).toContain(subjects[0].name);
    expect(onlyB.student.subjectName).toContain(subjects[1].name);
    expect(lessonA).toBeTruthy();
  });

  it('keeps historical enrollment subjects available while filtering report sessions to the selected month', async () => {
    const { level, subjects } = await createStructure([`تاريخ أ ${suffix}`, `تاريخ ب ${suffix}`]);
    const student = await createStudent(
      level.id,
      [subjects[0].id, subjects[1].id],
      `طالب مواد تاريخية ${suffix}`
    );
    await prisma.studentSubjectEnrollment.updateMany({
      where: { studentId: student.id, subjectId: subjects[0].id },
      data: { endedMonth: prevMonth, isActive: false },
    });
    await prisma.lesson.create({
      data: { levelId: level.id, subjectId: subjects[0].id, date: `${prevMonth}-15` },
    });

    const report = await getStudentAttendanceReport(student.id, { month });
    expect(report.subjects.map((subject) => subject.subjectId)).toContain(subjects[0].id);
    expect(report.subjects.map((subject) => subject.subjectId)).toContain(subjects[1].id);
    expect(report.summary.totalHeld).toBe(0);
  });

  it('paginates statement charges while preserving whole-student financial totals', async () => {
    const { level, subjects } = await createStructure();
    const student = await createStudent(level.id, [subjects[0].id], `طالب كشف ${suffix}`);
    for (let index = 0; index < 3; index++) {
      await prisma.charge.create({
        data: {
          studentId: student.id,
          levelId: level.id,
          subjectId: subjects[0].id,
          billedMonth: month,
          type: 'SUBSCRIPTION',
          amount: 25 + index,
          source: 'MONTHLY_CONFIRMATION',
          status: index === 0 ? 'UNPAID' : 'WAIVED',
          ...(index > 0 ? { waivedAt: new Date() } : {}),
        },
      });
    }

    const firstPage = await getStudentStatement(student.id, {
      chargesPage: 1,
      paymentsPage: 1,
      pageSize: 2,
    });
    expect(firstPage.charges).toHaveLength(2);
    expect(firstPage.chargesPagination.total).toBe(3);
    expect(firstPage.chargesPagination.totalPages).toBe(2);
    expect(firstPage.totalCharged).toBe('78');
    expect(firstPage.outstandingBalance).toBe('25');

    const secondPage = await getStudentStatement(student.id, {
      chargesPage: 2,
      paymentsPage: 1,
      pageSize: 2,
    });
    expect(secondPage.charges).toHaveLength(1);
    expect(secondPage.chargesPagination.page).toBe(2);
  });

  it('paginates the financial summary while keeping aggregate totals across all subjects', async () => {
    await createStructure([`ملخص أ ${suffix}`, `ملخص ب ${suffix}`]);
    const report = await getMonthlyFinancialSummary(month, { page: 2, pageSize: 1 });
    expect(report.total).toBeGreaterThanOrEqual(2);
    expect(report.summary).toHaveLength(1);
    expect(report.page).toBe(2);
    expect(report.pageSize).toBe(1);
    expect(report.totalPages).toBe(report.total);
    expect(Number(report.summaryTotals.charged)).toBeGreaterThanOrEqual(0);
  });

  it('includes existing monthly charges and payments even when enrollment ended before the report month', async () => {
    const { level, subjects } = await createStructure();
    const student = await createStudent(level.id, [subjects[0].id], `طالب رسوم تاريخية ${suffix}`);
    await prisma.studentSubjectEnrollment.updateMany({
      where: { studentId: student.id, subjectId: subjects[0].id },
      data: { endedMonth: prevMonth, isActive: false },
    });
    const charge = await prisma.charge.create({
      data: {
        studentId: student.id,
        levelId: level.id,
        subjectId: subjects[0].id,
        billedMonth: month,
        type: 'SUBSCRIPTION',
        amount: 125,
        source: 'MONTHLY_CONFIRMATION',
        status: 'PAID',
      },
    });
    const group = await prisma.paymentGroup.create({
      data: {
        studentId: student.id,
        subjectId: subjects[0].id,
        receivedOn: today,
        recordedById: adminId,
        totalAmount: 125,
      },
    });
    await prisma.payment.create({
      data: {
        paymentGroupId: group.id,
        studentId: student.id,
        chargeId: charge.id,
        amount: 125,
        receivedOn: today,
        recordedById: adminId,
      },
    });
    const legacyCharge = await prisma.charge.create({
      data: {
        studentId: student.id,
        levelId: level.id,
        subjectId: null,
        billedMonth: month,
        type: 'SUBSCRIPTION',
        amount: 15,
        source: 'MONTHLY_CONFIRMATION',
        status: 'PAID',
      },
    });
    const legacyGroup = await prisma.paymentGroup.create({
      data: {
        studentId: student.id,
        subjectId: subjects[0].id,
        receivedOn: today,
        recordedById: adminId,
        totalAmount: 15,
      },
    });
    await prisma.payment.create({
      data: {
        paymentGroupId: legacyGroup.id,
        studentId: student.id,
        chargeId: legacyCharge.id,
        amount: 15,
        receivedOn: today,
        recordedById: adminId,
      },
    });

    const report = await getMonthlyFinancialSummary(month, { page: 1, pageSize: 100 });
    const row = report.summary.find(
      (item) => item.levelId === level.id && item.subjectId === subjects[0].id
    );
    expect(row?.charged).toBe('140');
    expect(row?.collected).toBe('140');
  });

  it('surfaces subject-unmapped legacy financial activity instead of dropping it from totals', async () => {
    const { level, subjects } = await createStructure([`غير مصنف أ ${suffix}`, `غير مصنف ب ${suffix}`]);
    const student = await createStudent(level.id, [subjects[0].id], `طالب رسم غير مصنف ${suffix}`);
    const charge = await prisma.charge.create({
      data: {
        studentId: student.id,
        levelId: level.id,
        subjectId: null,
        billedMonth: month,
        type: 'SUBSCRIPTION',
        amount: 47,
        source: 'MONTHLY_CONFIRMATION',
        status: 'PAID',
      },
    });
    const group = await prisma.paymentGroup.create({
      data: {
        studentId: student.id,
        subjectId: subjects[0].id,
        receivedOn: today,
        recordedById: adminId,
        totalAmount: 47,
      },
    });
    await prisma.payment.create({
      data: {
        paymentGroupId: group.id,
        studentId: student.id,
        chargeId: charge.id,
        amount: 47,
        receivedOn: today,
        recordedById: adminId,
      },
    });

    const report = await getMonthlyFinancialSummary(month, { page: 1, pageSize: 100 });
    const unassigned = report.summary.find((item) => item.subjectId === null);
    expect(Number(unassigned?.charged)).toBeGreaterThanOrEqual(47);
    expect(Number(unassigned?.collected)).toBeGreaterThanOrEqual(47);
    expect(Number(report.summaryTotals.charged)).toBeGreaterThanOrEqual(47);
    expect(Number(report.summaryTotals.collected)).toBeGreaterThanOrEqual(47);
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
