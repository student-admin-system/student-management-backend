import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import prisma from '../prisma';
import { getCairoToday, getCurrentMonth, getPreviousMonth } from '../utils/date';
import {
  createExam,
  getExamStudents,
  getStudentExamResults,
  listExams,
  saveExamResults,
} from './examService';

describe('Exam grading and absent-by-default behavior', () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let subjectId = '';
  let levelId = '';
  let studentId = '';
  let examId = '';

  beforeAll(async () => {
    const subject = await prisma.subject.create({
      data: { name: `Exam Test Subject ${suffix}` },
    });
    subjectId = subject.id;

    const level = await prisma.level.create({
      data: { name: `Exam Test Level ${suffix}` },
    });
    levelId = level.id;
    await prisma.levelSubject.create({ data: { levelId, subjectId } });

    const student = await prisma.student.create({
      data: {
        fullName: `Exam Test Student ${suffix}`,
        enrollmentDate: '2020-01-01',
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
      },
    });
    studentId = student.id;

    const exam = await createExam({
      subjectId,
      levelId,
      title: 'اختبار الغياب الافتراضي',
      date: getCairoToday(),
      maxScore: 100,
    });
    examId = exam.id;
  });

  afterAll(async () => {
    if (examId) await prisma.exam.deleteMany({ where: { id: examId } });
    if (studentId) await prisma.student.deleteMany({ where: { id: studentId } });
    if (levelId) {
      await prisma.levelSubject.deleteMany({ where: { levelId } });
      await prisma.level.deleteMany({ where: { id: levelId } });
    }
    if (subjectId) await prisma.subject.deleteMany({ where: { id: subjectId } });
    await prisma.$disconnect();
  });

  it('returns an eligible student without a score as absent in both exam and student results', async () => {
    const roster = await getExamStudents(examId);
    expect(roster.students).toEqual([
      expect.objectContaining({
        id: studentId,
        score: null,
        status: 'ABSENT',
      }),
    ]);

    const monthlyResults = await getStudentExamResults(studentId, getCurrentMonth());
    expect(monthlyResults.results).toEqual([
      expect.objectContaining({
        id: examId,
        score: null,
        status: 'ABSENT',
      }),
    ]);
  });

  it('records, updates, and clears a grade while preserving absent status when cleared', async () => {
    await saveExamResults(examId, [{ studentId, score: 87.5 }]);
    let roster = await getExamStudents(examId);
    expect(roster.students[0]).toMatchObject({ score: '87.5', status: 'GRADED' });

    await saveExamResults(examId, [{ studentId, score: 92 }]);
    roster = await getExamStudents(examId);
    expect(roster.students[0]).toMatchObject({ score: '92', status: 'GRADED' });

    await saveExamResults(examId, [{ studentId, score: null }]);
    roster = await getExamStudents(examId);
    expect(roster.students[0]).toMatchObject({ score: null, status: 'ABSENT' });
  });

  it('filters exams by both selected subject and month', async () => {
    const otherSubject = await prisma.subject.create({
      data: { name: `Exam Filter Subject ${suffix}` },
    });
    const otherLevel = await prisma.level.create({
      data: { name: `Exam Filter Level ${suffix}` },
    });
    await prisma.levelSubject.create({
      data: { levelId: otherLevel.id, subjectId: otherSubject.id },
    });
    const extraExamIds: string[] = [];

    try {
      const anotherSubjectExam = await createExam({
        subjectId: otherSubject.id,
        levelId: otherLevel.id,
        title: 'اختبار مادة أخرى',
        date: getCairoToday(),
        maxScore: 100,
      });
      extraExamIds.push(anotherSubjectExam.id);

      const previousMonth = getPreviousMonth(getCurrentMonth());
      const previousMonthExam = await createExam({
        subjectId,
        levelId,
        title: 'اختبار الشهر السابق',
        date: `${previousMonth}-15`,
        maxScore: 100,
      });
      extraExamIds.push(previousMonthExam.id);

      const exams = await listExams({ subjectId, month: getCurrentMonth() });
      expect(exams.map((exam) => exam.id)).toEqual([examId]);
    } finally {
      await prisma.exam.deleteMany({ where: { id: { in: extraExamIds } } });
      await prisma.levelSubject.deleteMany({ where: { levelId: otherLevel.id } });
      await prisma.level.delete({ where: { id: otherLevel.id } });
      await prisma.subject.delete({ where: { id: otherSubject.id } });
    }
  });
});
