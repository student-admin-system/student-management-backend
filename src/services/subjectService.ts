import prisma from '../prisma';
import { getTenantId } from '../prisma';
import { AppError } from '../middleware/errorHandler';

// ---------------------------------------------------------------------------
// Subjects
// ---------------------------------------------------------------------------

export async function listSubjects() {
  const subjects = await prisma.subject.findMany({
    include: {
      levelSubjects: {
        include: {
          level: true,
          subject: true,
        },
        orderBy: { level: { name: 'asc' } },
      },
    },
    orderBy: { name: 'asc' },
  });

  return subjects.map((subject) => ({
    ...subject,
    // Levels where this subject is offered (kept as `levels` for the existing UI).
    levels: subject.levelSubjects.map((offer) => ({
      ...offer.level,
      subject: subject,
      subjectId: subject.id,
      levelSubjectId: offer.id,
      isOffered: offer.isActive,
    })),
  }));
}

export async function getSubject(id: string) {
  const subject = await prisma.subject.findUnique({
    where: { id },
    include: {
      levelSubjects: {
        include: { level: true, subject: true },
      },
    },
  });
  if (!subject) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found');

  return {
    ...subject,
    levels: subject.levelSubjects.map((offer) => ({
      ...offer.level,
      subject,
      subjectId: subject.id,
      levelSubjectId: offer.id,
      isOffered: offer.isActive,
    })),
  };
}

export async function createSubject(data: { name: string }) {
  const existing = await prisma.subject.findFirst({ where: { name: data.name } });
  if (existing) throw new AppError(409, 'SUBJECT_EXISTS', 'A subject with this name already exists');

  return prisma.subject.create({ data: { name: data.name } });
}

export async function updateSubject(id: string, data: { name?: string; isActive?: boolean }) {
  const subject = await prisma.subject.findUnique({ where: { id } });
  if (!subject) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found');

  // FR-ACA-01: Cannot deactivate subject with active students
  if (data.isActive === false && subject.isActive) {
    const activeStudentCount = await prisma.student.count({
      where: {
        status: 'ACTIVE',
        deletedAt: null,
        subjectEnrollments: {
          some: {
            subjectId: id,
            isActive: true,
            endedMonth: null,
          },
        },
      },
    });
    if (activeStudentCount > 0) {
      throw new AppError(
        400,
        'SUBJECT_HAS_ACTIVE_STUDENTS',
        'Cannot deactivate a subject with active students'
      );
    }
  }

  if (data.name && data.name !== subject.name) {
    const existing = await prisma.subject.findFirst({ where: { name: data.name } });
    if (existing) throw new AppError(409, 'SUBJECT_EXISTS', 'A subject with this name already exists');
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.subject.update({
      where: { id },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.isActive !== undefined && { isActive: data.isActive }),
      },
    });

    if (data.isActive !== undefined) {
      await tx.levelSubject.updateMany({
        where: { subjectId: id },
        data: { isActive: data.isActive },
      });
    }

    return updated;
  });
}

// ---------------------------------------------------------------------------
// Levels (shared stages)
// ---------------------------------------------------------------------------

function shapeLevel(
  level: {
    id: string;
    name: string;
    isActive: boolean;
    createdAt: Date;
    updatedAt: Date;
  },
  offers: Array<{
    id: string;
    levelId: string;
    subjectId: string;
    isActive: boolean;
    subject: { id: string; name: string; isActive: boolean };
  }>
) {
  return {
    ...level,
    subjects: offers.map((offer) => ({
      id: offer.subject.id,
      name: offer.subject.name,
      isActive: offer.subject.isActive,
      levelSubjectId: offer.id,
      isOffered: offer.isActive,
    })),
    subject: offers[0]?.subject ?? undefined,
    subjectId: offers[0]?.subjectId ?? undefined,
  };
}

export async function listLevels(subjectId?: string) {
  const levels = await prisma.level.findMany({
    where: subjectId
      ? {
          levelSubjects: {
            some: { subjectId },
          },
        }
      : undefined,
    include: {
      levelSubjects: {
        include: { subject: true },
        orderBy: { subject: { name: 'asc' } },
      },
    },
    orderBy: { name: 'asc' },
  });

  return levels.map((level) => {
    const offers = level.levelSubjects.filter(
      (offer) => !subjectId || offer.subjectId === subjectId
    );
    const shaped = shapeLevel(level, offers);
    if (subjectId && offers.length > 0) {
      shaped.subjectId = subjectId;
    }
    return shaped;
  });
}

export async function getLevel(id: string) {
  const level = await prisma.level.findUnique({
    where: { id },
    include: {
      levelSubjects: {
        include: { subject: true },
        orderBy: { subject: { name: 'asc' } },
      },
    },
  });
  if (!level) throw new AppError(404, 'LEVEL_NOT_FOUND', 'Level not found');
  return shapeLevel(level, level.levelSubjects);
}

/**
 * Create a shared level (or attach subjects to an existing same-named level).
 * Accepts `subjectId` (legacy single subject) or `subjectIds` (multi).
 */
export async function createLevel(data: {
  name: string;
  subjectId?: string;
  subjectIds?: string[];
}) {
  const subjectIds = [
    ...new Set(data.subjectIds?.length ? data.subjectIds : data.subjectId ? [data.subjectId] : []),
  ];
  if (subjectIds.length === 0) {
    throw new AppError(400, 'SUBJECT_REQUIRED', 'At least one subject is required');
  }

  const subjects = await prisma.subject.findMany({
    where: { id: { in: subjectIds } },
  });
  if (subjects.length !== subjectIds.length) {
    throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found');
  }
  const inactive = subjects.find((subject) => !subject.isActive);
  if (inactive) throw new AppError(400, 'SUBJECT_INACTIVE', 'Subject is not active');

  return prisma.$transaction(async (tx) => {
    const tenantId = getTenantId();
    const level = await tx.level.upsert({
      where: { tenantId_name: { tenantId: tenantId!, name: data.name } },
      update: {},
      create: { name: data.name },
    });

    for (const subjectId of subjectIds) {
      await tx.levelSubject.upsert({
        where: {
          levelId_subjectId: { levelId: level.id, subjectId },
        },
        update: { isActive: true },
        create: { levelId: level.id, subjectId },
      });
    }

    const offers = await tx.levelSubject.findMany({
      where: { levelId: level.id },
      include: { subject: true },
      orderBy: { subject: { name: 'asc' } },
    });

    return shapeLevel(level, offers);
  });
}

export async function updateLevel(id: string, data: { name?: string; isActive?: boolean }) {
  const level = await prisma.level.findUnique({
    where: { id },
    include: { levelSubjects: { include: { subject: true } } },
  });
  if (!level) throw new AppError(404, 'LEVEL_NOT_FOUND', 'Level not found');

  // FR-ACA-01: Cannot deactivate level with active students
  if (data.isActive === false && level.isActive) {
    const activeStudentCount = await prisma.student.count({
      where: {
        status: 'ACTIVE',
        deletedAt: null,
        levelId: id,
      },
    });
    if (activeStudentCount > 0) {
      throw new AppError(
        400,
        'LEVEL_HAS_ACTIVE_STUDENTS',
        'Cannot deactivate a level with active students'
      );
    }
  }

  if (data.name && data.name !== level.name) {
    const existing = await prisma.level.findFirst({ where: { name: data.name } });
    if (existing) throw new AppError(409, 'LEVEL_EXISTS', 'A level with this name already exists');
  }

  const updated = await prisma.level.update({
    where: { id },
    data: {
      ...(data.name !== undefined && { name: data.name }),
      ...(data.isActive !== undefined && { isActive: data.isActive }),
    },
  });

  return shapeLevel(updated, level.levelSubjects);
}

export async function addLevelSubject(levelId: string, subjectId: string) {
  const [level, subject] = await Promise.all([
    prisma.level.findUnique({ where: { id: levelId } }),
    prisma.subject.findUnique({ where: { id: subjectId } }),
  ]);
  if (!level) throw new AppError(404, 'LEVEL_NOT_FOUND', 'Level not found');
  if (!subject) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found');
  if (!subject.isActive) throw new AppError(400, 'SUBJECT_INACTIVE', 'Subject is not active');

  return prisma.levelSubject.upsert({
    where: { levelId_subjectId: { levelId, subjectId } },
    update: { isActive: true },
    create: { levelId, subjectId },
    include: { subject: true, level: true },
  });
}

export async function updateLevelSubject(
  levelId: string,
  subjectId: string,
  data: { isActive: boolean }
) {
  const offer = await prisma.levelSubject.findUnique({
    where: { levelId_subjectId: { levelId, subjectId } },
  });
  if (!offer) throw new AppError(404, 'LEVEL_SUBJECT_NOT_FOUND', 'Subject is not offered in this level');

  if (data.isActive === false) {
    const activeEnrollments = await prisma.studentSubjectEnrollment.count({
      where: {
        levelId,
        subjectId,
        isActive: true,
        endedMonth: null,
        student: { status: 'ACTIVE', deletedAt: null },
      },
    });
    if (activeEnrollments > 0) {
      throw new AppError(
        400,
        'LEVEL_SUBJECT_HAS_ACTIVE_STUDENTS',
        'Cannot deactivate a subject in this level while students are enrolled'
      );
    }
  }

  return prisma.levelSubject.update({
    where: { id: offer.id },
    data: { isActive: data.isActive },
    include: { subject: true, level: true },
  });
}

/** Unlink a subject from a level without deleting the shared level. */
export async function removeLevelSubject(levelId: string, subjectId: string) {
  const offer = await prisma.levelSubject.findUnique({
    where: { levelId_subjectId: { levelId, subjectId } },
  });
  if (!offer) throw new AppError(404, 'LEVEL_SUBJECT_NOT_FOUND', 'Subject is not offered in this level');

  const enrollmentCount = await prisma.studentSubjectEnrollment.count({
    where: { levelId, subjectId },
  });
  if (enrollmentCount > 0) {
    throw new AppError(
      400,
      'LEVEL_SUBJECT_IN_USE',
      'Cannot remove a subject from this level while enrollment history exists'
    );
  }

  await prisma.levelSubject.delete({ where: { id: offer.id } });
  return { deleted: true, levelId, subjectId };
}

// ---------------------------------------------------------------------------
// Permanent Subject Deletion (Admin only - BR-27)
// Never deletes a shared Level that may still be used by other subjects.
// ---------------------------------------------------------------------------

export async function deleteSubjectPermanently(id: string) {
  const subject = await prisma.subject.findUnique({ where: { id } });
  if (!subject) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found');

  await prisma.$transaction(async (tx) => {
    const lessons = await tx.lesson.findMany({
      where: { subjectId: id },
      select: { id: true },
    });
    const lessonIds = lessons.map((lesson) => lesson.id);

    if (lessonIds.length > 0) {
      const attendances = await tx.attendance.findMany({
        where: { lessonId: { in: lessonIds } },
        select: { id: true },
      });
      const attendanceIds = attendances.map((attendance) => attendance.id);

      if (attendanceIds.length > 0) {
        const charges = await tx.charge.findMany({
          where: { attendanceId: { in: attendanceIds } },
          select: { id: true },
        });
        const chargeIds = charges.map((charge) => charge.id);
        if (chargeIds.length > 0) {
          await tx.payment.deleteMany({ where: { chargeId: { in: chargeIds } } });
          await tx.charge.deleteMany({ where: { id: { in: chargeIds } } });
        }
        await tx.attendance.deleteMany({ where: { id: { in: attendanceIds } } });
      }

      await tx.lesson.deleteMany({ where: { id: { in: lessonIds } } });
    }

    // Remaining charges for the subject (subscriptions, etc.)
    const subjectCharges = await tx.charge.findMany({
      where: { subjectId: id },
      select: { id: true },
    });
    const subjectChargeIds = subjectCharges.map((charge) => charge.id);
    if (subjectChargeIds.length > 0) {
      await tx.payment.deleteMany({ where: { chargeId: { in: subjectChargeIds } } });
      await tx.charge.deleteMany({ where: { id: { in: subjectChargeIds } } });
    }

    await tx.fee.deleteMany({ where: { subjectId: id } });
    await tx.exam.deleteMany({ where: { subjectId: id } });
    await tx.monthlyBillingState.deleteMany({ where: { subjectId: id } });
    await tx.studentSubjectEnrollment.deleteMany({ where: { subjectId: id } });
    await tx.paymentGroup.deleteMany({ where: { subjectId: id } });
    await tx.levelSubject.deleteMany({ where: { subjectId: id } });

    await tx.subject.delete({ where: { id } });
  });

  return { deleted: true, subjectId: id };
}
