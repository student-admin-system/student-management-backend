import prisma from '../prisma';
import { getTenantId } from '../prisma';
import { AppError } from '../middleware/errorHandler';
import { normalizeArabic } from '../utils/arabic';
import {
  getCairoToday,
  getCurrentMonth,
  getMonthFromDate,
} from '../utils/date';
import { parsePagination, buildPaginatedResponse } from '../utils/pagination';
import { PaginationParams, PaginatedResponse } from '../types';
import { Prisma, StudentStatus, ChargeStatus } from '@prisma/client';
import {
  addSubjectEnrollment,
  assertSubjectOffered,
  enrollmentCoverageWhere,
  getStudentLevelForMonth,
  removeSubjectEnrollment,
} from './enrollmentService';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RegisterStudentData {
  tenantId?: string;
  fullName: string;
  enrollmentDate: string; // YYYY-MM-DD
  levelId: string;
  subjectIds?: string[];
  subjectId?: string; // legacy single-subject payload
  studentPhone?: string;
  guardianName?: string;
  guardianPhone?: string;
  school?: string;
  notes?: string;
  ignoreDuplicates?: boolean;
  idempotencyKey?: string;
}

interface UpdateStudentData {
  fullName?: string;
  enrollmentDate?: string;
  studentPhone?: string | null;
  guardianName?: string | null;
  guardianPhone?: string | null;
  school?: string | null;
  notes?: string | null;
}

interface SearchStudentsQuery extends PaginationParams {
  q?: string;
  forAttendance?: boolean;
  status?: StudentStatus;
  subjectId?: string;
  levelId?: string;
  hasDebt?: boolean;
  month?: string; // YYYY-MM
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Check for existing students with similar names (FR-STU-05). */
async function checkDuplicatesByName(fullName: string): Promise<string[]> {
  const normalized = normalizeArabic(fullName);
  const students = await prisma.student.findMany({
    where: { deletedAt: null },
    select: { id: true, fullName: true, studentNumber: true },
  });

  const duplicates: string[] = [];
  for (const s of students) {
    if (normalizeArabic(s.fullName) === normalized) {
      duplicates.push(`#${s.studentNumber} ${s.fullName}`);
    }
  }
  return duplicates;
}

function resolveSubjectIds(data: RegisterStudentData): string[] {
  const ids = data.subjectIds?.length
    ? data.subjectIds
    : data.subjectId
      ? [data.subjectId]
      : [];
  return [...new Set(ids)];
}

async function assertLevelExists(levelId: string) {
  const level = await prisma.level.findUnique({ where: { id: levelId } });
  if (!level) {
    throw new AppError(404, 'LEVEL_NOT_FOUND', 'Level not found');
  }
  if (!level.isActive) {
    throw new AppError(400, 'LEVEL_INACTIVE', 'Level is not active');
  }
  return level;
}

// ---------------------------------------------------------------------------
// registerStudent
// ---------------------------------------------------------------------------

type RegisterStudentResult = {
  student: Awaited<ReturnType<typeof prisma.student.create>>;
  enrollments: Awaited<ReturnType<typeof prisma.studentSubjectEnrollment.findMany>>;
  warnings: string[];
};

// In-process concurrency / idempotency guards. A completed request with an
// explicit idempotency key is replayed for a short window; concurrent requests
// with the same key or identical payload share the same promise so double-taps
// cannot create duplicate student records. The UI also sends a synchronous
// submit lock, while duplicate-name checking blocks accidental repeats.
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const idempotencyCache = new Map<
  string,
  { fingerprint: string; result: RegisterStudentResult; expiresAt: number }
>();
const inFlightByKey = new Map<
  string,
  { fingerprint: string; promise: Promise<RegisterStudentResult> }
>();
const inFlightByFingerprint = new Map<string, Promise<RegisterStudentResult>>();

function buildRegistrationFingerprint(data: RegisterStudentData): string {
  return JSON.stringify({
    tenantId: data.tenantId ?? getTenantId(),
    fullName: normalizeArabic(data.fullName).replace(/\s+/g, ' ').trim(),
    enrollmentDate: data.enrollmentDate,
    levelId: data.levelId,
    subjectIds: resolveSubjectIds(data).slice().sort(),
    studentPhone: (data.studentPhone ?? '').trim(),
    guardianName: (data.guardianName ?? '').trim(),
    guardianPhone: (data.guardianPhone ?? '').trim(),
    school: (data.school ?? '').trim(),
    notes: (data.notes ?? '').trim(),
    ignoreDuplicates: !!data.ignoreDuplicates,
  });
}

async function registerStudentCore(
  data: RegisterStudentData,
  _userId: string
): Promise<RegisterStudentResult> {
  const level = await assertLevelExists(data.levelId);

  const subjectIds = resolveSubjectIds(data);
  if (subjectIds.length === 0) {
    throw new AppError(400, 'SUBJECT_REQUIRED', 'يجب اختيار مادة دراسية واحدة على الأقل');
  }

  // Validate every subject is offered by this single level.
  for (const subjectId of subjectIds) {
    await assertSubjectOffered(level.id, subjectId);
  }

  // FR-STU-05: Duplicate warning. Duplicate names require an explicit
  // confirmation (ignoreDuplicates=true) before a second record is created.
  const duplicates = await checkDuplicatesByName(data.fullName);
  if (duplicates.length > 0 && !data.ignoreDuplicates) {
    throw new AppError(
      409,
      'DUPLICATE_STUDENT',
      'يوجد طالب مسجل بنفس الاسم. يرجى تأكيد المتابعة إذا كان الطالب مختلفاً.',
      { duplicates }
    );
  }

  // FR-STU-02: Phone warning
  const missingPhone = !data.studentPhone && !data.guardianPhone;

  const enrollmentMonth = getMonthFromDate(data.enrollmentDate);

  const normalized = normalizeArabic(data.fullName);

  // Transaction: student + single level + subject enrollments + status history.
  const student = await prisma.$transaction(async (tx) => {
    const created = await tx.student.create({
      data: {
        fullName: data.fullName,
        normalizedName: normalized,
        enrollmentDate: data.enrollmentDate,
        studentPhone: data.studentPhone ?? null,
        guardianName: data.guardianName ?? null,
        guardianPhone: data.guardianPhone ?? null,
        school: data.school ?? null,
        notes: data.notes ?? null,
        status: StudentStatus.ACTIVE,
        levelId: level.id,
      },
    });

    await tx.studentLevelHistory.create({
      data: {
        studentId: created.id,
        levelId: level.id,
        month: enrollmentMonth,
      },
    });

    for (const subjectId of subjectIds) {
      await addSubjectEnrollment(tx, {
        studentId: created.id,
        levelId: level.id,
        subjectId,
        month: enrollmentMonth,
      });
    }

    await tx.studentStatusHistory.create({
      data: {
        studentId: created.id,
        status: StudentStatus.ACTIVE,
        effectiveDate: data.enrollmentDate,
      },
    });

    return created;
  });

  const enrollments = await prisma.studentSubjectEnrollment.findMany({
    where: { studentId: student.id },
    include: { subject: true, level: true },
    orderBy: { subjectStudentNumber: 'asc' },
  });

  const warnings: string[] = [];
  if (duplicates.length > 0) {
    warnings.push(`Possible duplicate(s): ${duplicates.join(', ')}`);
  }
  if (missingPhone) {
    warnings.push('No phone number provided for student or guardian');
  }

  return { student, enrollments, warnings };
}

export async function registerStudent(
  data: RegisterStudentData,
  _userId: string
): Promise<RegisterStudentResult> {
  data = { ...data, tenantId: data.tenantId ?? getTenantId() ?? undefined };
  const key = data.idempotencyKey?.trim();
  const fingerprint = buildRegistrationFingerprint(data);
  const now = Date.now();

  // Prune expired idempotency entries opportunistically.
  for (const [cachedKey, entry] of idempotencyCache) {
    if (entry.expiresAt <= now) idempotencyCache.delete(cachedKey);
  }

  if (key) {
    const cached = idempotencyCache.get(key);
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_CONFLICT',
          'تم استخدام مفتاح منع التكرار هذا بطلب مختلف'
        );
      }
      return cached.result;
    }

    const keyFlight = inFlightByKey.get(key);
    if (keyFlight) {
      if (keyFlight.fingerprint !== fingerprint) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_CONFLICT',
          'تم استخدام مفتاح منع التكرار هذا بطلب مختلف'
        );
      }
      return keyFlight.promise;
    }
  }

  // Concurrent identical requests without a key still share one execution.
  const existingFlight = inFlightByFingerprint.get(fingerprint);
  if (existingFlight) {
    return existingFlight;
  }

  const promise = registerStudentCore(data, _userId)
    .then((result) => {
      if (key) {
        idempotencyCache.set(key, {
          fingerprint,
          result,
          expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
        });
      }
      return result;
    })
    .finally(() => {
      if (inFlightByFingerprint.get(fingerprint) === promise) {
        inFlightByFingerprint.delete(fingerprint);
      }
      if (key && inFlightByKey.get(key)?.promise === promise) {
        inFlightByKey.delete(key);
      }
    });

  inFlightByFingerprint.set(fingerprint, promise);
  if (key) {
    inFlightByKey.set(key, { fingerprint, promise });
  }
  return promise;
}

// ---------------------------------------------------------------------------
// searchStudents
// ---------------------------------------------------------------------------

async function resolveStudentIdsByLevel(levelId: string, month: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ studentId: string }[]>`
    SELECT "studentId"
    FROM (
      SELECT DISTINCT ON ("studentId") "studentId", "levelId"
      FROM "student_level_history"
      WHERE "month" <= ${month}
        AND "tenantId" = ${getTenantId()}
      ORDER BY "studentId", "month" DESC
    ) sub
    WHERE "levelId" = ${levelId}
  `;
  const withHistory = new Set(rows.map((row) => row.studentId));

  const fallback = await prisma.student.findMany({
    where: {
      levelId,
      deletedAt: null,
      id: { notIn: [...withHistory] },
    },
    select: { id: true },
  });

  return [...withHistory, ...fallback.map((student) => student.id)];
}

async function resolveStudentIdsBySubject(subjectId: string, month: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ studentId: string }[]>`
    SELECT DISTINCT "studentId"
    FROM "student_subject_enrollments"
    WHERE "subjectId" = ${subjectId}
      AND "tenantId" = ${getTenantId()}
      AND "month" <= ${month}
      AND ("endedMonth" IS NULL OR "endedMonth" >= ${month})
  `;
  return rows.map((row) => row.studentId);
}

export async function searchStudents(query: SearchStudentsQuery) {
  const { page, pageSize } = parsePagination(query);
  const { q, forAttendance, status, subjectId, levelId, hasDebt, month } = query;

  const targetMonth = month ?? getCurrentMonth();

  const where: Prisma.StudentWhereInput = { deletedAt: null };

  if (forAttendance) {
    where.status = StudentStatus.ACTIVE;
  } else if (status) {
    where.status = status;
  }

  if (levelId || subjectId) {
    let ids: string[] | null = null;
    if (levelId) {
      ids = await resolveStudentIdsByLevel(levelId, targetMonth);
    }
    if (subjectId) {
      const subjectIds = await resolveStudentIdsBySubject(subjectId, targetMonth);
      ids = ids ? ids.filter((id) => subjectIds.includes(id)) : subjectIds;
    }
    where.id = { in: ids ?? [] };
  }

  if (hasDebt === true) {
    where.charges = {
      some: {
        status: ChargeStatus.UNPAID,
      },
    };
  } else if (hasDebt === false) {
    where.charges = {
      none: {
        status: ChargeStatus.UNPAID,
      },
    };
  }

  if (q) {
    const trimmed = q.trim();

    const asNumber = parseInt(trimmed, 10);
    if (!isNaN(asNumber) && String(asNumber) === trimmed) {
      where.studentNumber = asNumber;
    } else {
      const isPhone = /^\d{6,}$/.test(trimmed.replace(/[\s\-+]/g, ''));
      if (isPhone) {
        const phoneDigits = trimmed.replace(/[\s\-+]/g, '');
        where.OR = [
          { studentPhone: { contains: phoneDigits } },
          { guardianPhone: { contains: phoneDigits } },
        ];
      } else {
        // Normalize the stored name at query time too: older rows may not have
        // had normalizedName backfilled when the multi-subject schema shipped.
        const normalizedTokens = normalizeArabic(trimmed)
          .split(/\s+/)
          .filter(Boolean);
        if (normalizedTokens.length > 0) {
          const matchingStudents = await prisma.$queryRaw<Array<{ id: string }>>`
            SELECT "id"
            FROM "students"
            WHERE ${Prisma.join(
              normalizedTokens.map(
                (token) => Prisma.sql`
                  lower(regexp_replace(
                    translate(COALESCE("normalizedName", '') || ' ' || "fullName", 'أإآةىـ', 'اااهي'),
                    '[ؐ-ؚٰ]',
                    '',
                    'g'
                  )) LIKE '%' || lower(${token}) || '%'
                `
              ),
              ' AND '
            )}
              AND "tenantId" = ${getTenantId()}
          `;
          const existingAnd = Array.isArray(where.AND)
            ? where.AND
            : where.AND
              ? [where.AND]
              : [];
          where.AND = [...existingAnd, { id: { in: matchingStudents.map(({ id }) => id) } }];
        }
      }
    }
  }

  const [total, students] = await Promise.all([
    prisma.student.count({ where }),
    prisma.student.findMany({
      where,
      include: {
        level: true,
        subjectEnrollments: {
          where: enrollmentCoverageWhere(targetMonth),
          include: { subject: true, level: true },
          orderBy: { subjectStudentNumber: 'asc' },
        },
        billingStates: {
          where: { month: targetMonth, ...(subjectId ? { subjectId } : {}) },
          include: { subject: true },
        },
      },
      orderBy: { studentNumber: 'asc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  const studentIds = students.map((s) => s.id);
  const [unpaidCharges, waivedSubscriptionCharges] =
    studentIds.length > 0
      ? await Promise.all([
          prisma.charge.groupBy({
            by: ['studentId'],
            where: {
              studentId: { in: studentIds },
              status: ChargeStatus.UNPAID,
            },
            _sum: {
              amount: true,
            },
          }),
          prisma.charge.findMany({
            where: {
              studentId: { in: studentIds },
              billedMonth: targetMonth,
              type: 'SUBSCRIPTION',
              status: ChargeStatus.WAIVED,
              ...(subjectId ? { subjectId } : {}),
            },
            select: { studentId: true },
          }),
        ])
      : [[], []];

  const balanceMap = new Map<string, number>();
  unpaidCharges.forEach((item) => {
    balanceMap.set(item.studentId, Number(item._sum.amount ?? 0));
  });
  const waivedSubscriptionStudentIds = new Set(
    waivedSubscriptionCharges.map((charge) => charge.studentId)
  );

  const data = students.map((s) => {
    const subjects = s.subjectEnrollments.map((enrollment) => ({
      subjectId: enrollment.subjectId,
      subjectName: enrollment.subject.name,
      subjectStudentNumber: enrollment.subjectStudentNumber,
      levelId: enrollment.levelId,
      levelName: enrollment.level.name,
    }));
    const levelName = s.level?.name ?? s.subjectEnrollments[0]?.level.name ?? null;
    const subjectNames = subjects.map((subject) => subject.subjectName);

    return {
      id: s.id,
      studentNumber: s.studentNumber,
      fullName: s.fullName,
      combination: levelName
        ? `${levelName}${subjectNames.length ? ` - ${subjectNames.join(' / ')}` : ''}`
        : null,
      levelId: s.levelId ?? null,
      currentLevel: s.level,
      levelName,
      subjectName: subjectNames[0] ?? null,
      subjectId: subjects[0]?.subjectId ?? null,
      subjects,
      subjectStudentNumbers: subjects.map((subject) => ({
        subjectId: subject.subjectId,
        subjectName: subject.subjectName,
        subjectStudentNumber: subject.subjectStudentNumber,
      })),
      status: s.status,
      studentPhone: s.studentPhone,
      guardianName: s.guardianName,
      guardianPhone: s.guardianPhone,
      school: s.school,
      enrollmentDate: s.enrollmentDate,
      monthlyBillingState: s.billingStates[0] ?? null,
      monthlyBillingStates: s.billingStates,
      hasWaivedSubscriptionCharge: waivedSubscriptionStudentIds.has(s.id),
      outstandingBalance: balanceMap.get(s.id) ?? 0,
    };
  });

  return buildPaginatedResponse(data, total, { page, pageSize });
}

// ---------------------------------------------------------------------------
// getStudentProfile
// ---------------------------------------------------------------------------

export async function getStudentProfile(id: string) {
  const student = await prisma.student.findUnique({
    where: { id },
    include: {
      level: true,
      levelHistories: {
        include: { level: true },
        orderBy: { month: 'desc' },
      },
      subjectEnrollments: {
        include: {
          subject: true,
          level: true,
        },
        orderBy: [{ month: 'desc' }, { subjectStudentNumber: 'asc' }],
      },
      statusHistories: {
        orderBy: { effectiveDate: 'desc' },
      },
      attendances: {
        include: {
          lesson: {
            include: {
              level: true,
              subject: true,
            },
          },
        },
        orderBy: { entryTimestamp: 'desc' },
      },
      charges: {
        include: { level: true, subject: true },
        orderBy: { createdAt: 'desc' },
      },
      paymentGroups: {
        include: {
          subject: true,
          payments: {
            include: { charge: true },
          },
          recordedBy: {
            select: { id: true, name: true, username: true },
          },
        },
        orderBy: { entryTimestamp: 'desc' },
      },
      billingStates: {
        include: { subject: true },
        orderBy: { month: 'desc' },
      },
    },
  });

  if (!student) {
    throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  }

  const nonVoidedCharges = student.charges.filter((c) => c.status !== 'VOIDED');
  const totalCharged = nonVoidedCharges.reduce((sum, c) => sum.add(c.amount), new Prisma.Decimal(0));

  const unpaidCharges = student.charges.filter((c) => c.status === 'UNPAID');
  const outstandingBalance = unpaidCharges.reduce((sum, c) => sum.add(c.amount), new Prisma.Decimal(0));

  const waivedCharges = student.charges.filter((c) => c.status === 'WAIVED');
  const totalWaived = waivedCharges.reduce((sum, c) => sum.add(c.amount), new Prisma.Decimal(0));

  const totalPaid = student.paymentGroups
    .filter((pg) => !pg.isVoided)
    .reduce((sum, pg) => sum.add(pg.totalAmount), new Prisma.Decimal(0));

  const currentLevel = student.level;
  const currentEnrollments = student.subjectEnrollments.filter(
    (enrollment) => enrollment.isActive && !enrollment.endedMonth
  );
  const currentSubjects = currentEnrollments.map((enrollment) => ({
    id: enrollment.subject.id,
    name: enrollment.subject.name,
    subjectId: enrollment.subjectId,
    subjectStudentNumber: enrollment.subjectStudentNumber,
    enrollmentId: enrollment.id,
    levelId: enrollment.levelId,
    levelName: enrollment.level.name,
  }));
  const currentCombination = currentLevel
    ? `${currentLevel.name}${currentSubjects.length ? ` - ${currentSubjects.map((s) => s.name).join(' / ')}` : ''}`
    : null;

  const formattedPaymentGroups = student.paymentGroups.map((pg) => ({
    ...pg,
    user: pg.recordedBy,
  }));
  const formattedCharges = student.charges.map((charge) => ({
    ...charge,
    month: charge.billedMonth,
    subjectName: charge.subject?.name ?? null,
    levelName: charge.level?.name ?? null,
  }));

  return {
    ...student,
    charges: formattedCharges,
    paymentGroups: formattedPaymentGroups,
    currentLevel,
    currentCombination,
    currentSubjects,
    enrollments: student.subjectEnrollments,
    levelHistories: student.levelHistories,
    totalCharged: totalCharged.toString(),
    totalPaid: totalPaid.toString(),
    totalWaived: totalWaived.toString(),
    outstandingBalance: outstandingBalance.toString(),
    totals: {
      charged: totalCharged.toString(),
      paid: totalPaid.toString(),
      waived: totalWaived.toString(),
      outstanding: outstandingBalance.toString(),
    },
  };
}

// ---------------------------------------------------------------------------
// updateStudent
// ---------------------------------------------------------------------------

export async function updateStudent(id: string, data: UpdateStudentData, _userId: string) {
  const student = await prisma.student.findUnique({ where: { id } });
  if (!student || student.deletedAt) {
    throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  }

  if (data.enrollmentDate && data.enrollmentDate !== student.enrollmentDate) {
    const hasAttendance = await prisma.attendance.count({
      where: { studentId: id, isVoided: false },
    });
    const hasCharges = await prisma.charge.count({
      where: {
        studentId: id,
        status: { notIn: ['VOIDED'] },
      },
    });

    if (hasAttendance > 0 || hasCharges > 0) {
      throw new AppError(
        400,
        'ENROLLMENT_DATE_LOCKED',
        'Enrollment date cannot be changed because the student has non-voided attendance or charges'
      );
    }

    const oldMonth = getMonthFromDate(student.enrollmentDate);
    const newMonth = getMonthFromDate(data.enrollmentDate);

    if (oldMonth !== newMonth) {
      await prisma.$transaction(async (tx) => {
        await tx.monthlyBillingState.deleteMany({
          where: { studentId: id, month: oldMonth },
        });

        const currentLevelId = await getStudentLevelForMonth(id, oldMonth, tx);
        if (currentLevelId) {
          const enrollments = await tx.studentSubjectEnrollment.findMany({
            where: { studentId: id },
            select: { subjectId: true },
          });
          for (const subjectId of [...new Set(enrollments.map((e) => e.subjectId))]) {
            await tx.monthlyBillingState.upsert({
              where: {
                studentId_subjectId_month: { studentId: id, subjectId, month: newMonth },
              },
              update: {
                method: 'PER_LESSON',
                isConfirmed: true,
                confirmedAt: new Date(),
              },
              create: {
                studentId: id,
                subjectId,
                month: newMonth,
                method: 'PER_LESSON',
                isConfirmed: true,
                confirmedAt: new Date(),
              },
            });
          }
        }

        await tx.studentLevelHistory.updateMany({
          where: { studentId: id, month: oldMonth },
          data: { month: newMonth },
        });

        await tx.studentSubjectEnrollment.updateMany({
          where: { studentId: id, month: oldMonth },
          data: { month: newMonth },
        });

        await tx.studentStatusHistory.updateMany({
          where: {
            studentId: id,
            effectiveDate: student.enrollmentDate,
          },
          data: { effectiveDate: data.enrollmentDate },
        });
      });
    }
  }

  const updated = await prisma.student.update({
    where: { id },
    data: {
      ...(data.fullName !== undefined && {
        fullName: data.fullName,
        normalizedName: normalizeArabic(data.fullName),
      }),
      ...(data.enrollmentDate !== undefined && { enrollmentDate: data.enrollmentDate }),
      ...(data.studentPhone !== undefined && { studentPhone: data.studentPhone }),
      ...(data.guardianName !== undefined && { guardianName: data.guardianName }),
      ...(data.guardianPhone !== undefined && { guardianPhone: data.guardianPhone }),
      ...(data.school !== undefined && { school: data.school }),
      ...(data.notes !== undefined && { notes: data.notes }),
    },
  });

  return updated;
}

// ---------------------------------------------------------------------------
// changeStudentStatus
// ---------------------------------------------------------------------------

export async function changeStudentStatus(
  id: string,
  newStatus: StudentStatus,
  _userId: string
) {
  const student = await prisma.student.findUnique({
    where: { id },
    include: {
      statusHistories: {
        orderBy: { effectiveDate: 'desc' },
      },
    },
  });

  if (!student || student.deletedAt) {
    throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  }

  if (student.status === newStatus) {
    throw new AppError(400, 'STATUS_UNCHANGED', `Student is already ${newStatus}`);
  }

  const today = getCairoToday();
  const currentMonth = getCurrentMonth();

  await prisma.$transaction(async (tx) => {
    await tx.studentStatusHistory.create({
      data: {
        studentId: id,
        status: newStatus,
        effectiveDate: today,
      },
    });

    if (student.status === StudentStatus.INACTIVE && newStatus === StudentStatus.ACTIVE) {
      const monthStart = `${currentMonth}-01`;

      const statusAtMonthStart = await tx.studentStatusHistory.findFirst({
        where: {
          studentId: id,
          effectiveDate: { lt: monthStart },
        },
        orderBy: { effectiveDate: 'desc' },
      });

      const wasInactiveAtMonthStart =
        !statusAtMonthStart || statusAtMonthStart.status === StudentStatus.INACTIVE;

      if (wasInactiveAtMonthStart) {
        const enrollments = await tx.studentSubjectEnrollment.findMany({
          where: { studentId: id, isActive: true, endedMonth: null },
          select: { subjectId: true },
        });

        for (const subjectId of [...new Set(enrollments.map((e) => e.subjectId))]) {
          const existing = await tx.monthlyBillingState.findUnique({
            where: {
              studentId_subjectId_month: { studentId: id, subjectId, month: currentMonth },
            },
          });

          if (!existing) {
            await tx.monthlyBillingState.create({
              data: {
                studentId: id,
                subjectId,
                month: currentMonth,
                method: 'PER_LESSON',
                isConfirmed: true,
                confirmedAt: new Date(),
              },
            });
          }
        }
      }
    }

    await tx.student.update({
      where: { id },
      data: { status: newStatus },
    });
  });

  return prisma.student.findUnique({ where: { id } });
}

// ---------------------------------------------------------------------------
// Mid-month subject enrollment changes
// ---------------------------------------------------------------------------

export async function addStudentSubject(
  studentId: string,
  subjectId: string,
  month?: string
) {
  const student = await prisma.student.findUnique({ where: { id: studentId } });
  if (!student || student.deletedAt) {
    throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  }
  if (!student.levelId) {
    throw new AppError(400, 'NO_COMBINATION', 'لا يوجد مستوى دراسي مسجل للطالب');
  }

  const targetMonth = month ?? getCurrentMonth();
  const enrollment = await addSubjectEnrollment(prisma, {
    studentId,
    levelId: student.levelId,
    subjectId,
    month: targetMonth,
  });

  return enrollment;
}

export async function removeStudentSubject(
  studentId: string,
  subjectId: string,
  month?: string
) {
  const student = await prisma.student.findUnique({ where: { id: studentId } });
  if (!student || student.deletedAt) {
    throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  }

  const targetMonth = month ?? getCurrentMonth();

  return prisma.$transaction(async (tx) => {
    const enrollment = await removeSubjectEnrollment(tx, {
      studentId,
      subjectId,
      month: targetMonth,
    });

    const activeCharges = await tx.charge.findMany({
      where: {
        studentId,
        subjectId,
        billedMonth: targetMonth,
        status: { not: 'VOIDED' },
      },
      include: {
        payments: { where: { isVoided: false } },
      },
    });

    if (
      activeCharges.some(
        (charge) => charge.status === 'PAID' || charge.payments.length > 0
      )
    ) {
      throw new AppError(
        400,
        'CHARGE_PAID',
        'لا يمكن إلغاء تسجيل المادة لوجود رسوم مسددة لهذا الشهر. يرجى إلغاء الدفعة أولاً.'
      );
    }

    const voidableIds = activeCharges
      .filter((charge) => charge.status === 'UNPAID' || charge.status === 'WAIVED')
      .map((charge) => charge.id);

    if (voidableIds.length > 0) {
      await tx.charge.updateMany({
        where: { id: { in: voidableIds } },
        data: { status: 'VOIDED', voidedAt: new Date() },
      });
    }

    const billingState = await tx.monthlyBillingState.findUnique({
      where: {
        studentId_subjectId_month: { studentId, subjectId, month: targetMonth },
      },
    });
    if (billingState && !billingState.isConfirmed) {
      await tx.monthlyBillingState.delete({ where: { id: billingState.id } });
    }

    return enrollment;
  });
}

// ---------------------------------------------------------------------------
// deleteStudent
// ---------------------------------------------------------------------------

export async function deleteStudent(id: string) {
  const student = await prisma.student.findUnique({ where: { id } });
  if (!student) {
    throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  }
  if (student.deletedAt) {
    throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
  }

  const deletedAt = new Date();
  await prisma.student.update({
    where: { id },
    data: { deletedAt },
  });

  return { deleted: true, deletedAt };
}
