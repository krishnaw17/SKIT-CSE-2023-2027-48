import { getISOWeek, getYear } from 'date-fns';
import { prisma } from '../../config/database';
import { appEmitter, AppEvents } from '../../core/events';
import { logger } from '../../core/logger';

export interface CourseCompletionRewardResult {
  rewarded: boolean;
  xpAwarded: number;
  completedAt: Date | null;
}

export interface StudentGamificationSummary {
  studentId: string;
  totalXP: number;
  enrolledCoursesCount: number;
  completedCoursesCount: number;
  averageCourseProgress: number;
  badgesEarnedCount: number;
  currentStreak: number;
  longestStreak: number;
  weeklyRank: number | null;
  allTimeRank: number | null;
}

export interface RankedScoreEntry {
  studentId: string;
  totalXP: number;
  rank: number;
}

/**
 * Coordinates cross-module state between course progress, XP transactions,
 * badges, streaks, and leaderboard rankings.
 */
export class ProgressGamificationCoordinator {
  /**
   * Formats the ISO week key used for weekly leaderboard snapshots (e.g. "2026-W49").
   */
  static getWeeklyPeriodKey(date: Date = new Date()): string {
    return `${getYear(date)}-W${getISOWeek(date)}`;
  }

  /**
   * Computes deterministic rankings from student XP totals, assigning shared
   * ranks when two students have identical XP.
   */
  static calculateRankings(
    entries: Array<{ studentId: string; totalXP: number }>
  ): RankedScoreEntry[] {
    const sorted = [...entries].sort((a, b) => {
      if (b.totalXP !== a.totalXP) {
        return b.totalXP - a.totalXP;
      }
      return a.studentId.localeCompare(b.studentId);
    });

    let previousXP: number | null = null;
    let currentRank = 0;

    return sorted.map((entry, index) => {
      if (previousXP === null || entry.totalXP < previousXP) {
        currentRank = index + 1;
        previousXP = entry.totalXP;
      }
      return {
        studentId: entry.studentId,
        totalXP: entry.totalXP,
        rank: currentRank,
      };
    });
  }

  /**
   * Marks an enrollment completed once progress reaches 100% and awards the
   * course completion XP reward exactly once.
   */
  static async syncCourseCompletionReward(
    studentId: string,
    courseId: string
  ): Promise<CourseCompletionRewardResult> {
    const enrollment = await prisma.enrollment.findUnique({
      where: { studentId_courseId: { studentId, courseId } },
      include: {
        course: { select: { id: true, title: true, xpReward: true } },
      },
    });

    if (!enrollment || enrollment.progressPercent < 100) {
      return {
        rewarded: false,
        xpAwarded: 0,
        completedAt: enrollment?.completedAt ?? null,
      };
    }

    if (enrollment.completedAt) {
      return {
        rewarded: false,
        xpAwarded: 0,
        completedAt: enrollment.completedAt,
      };
    }

    const completedAt = new Date();
    const xpReward = Math.max(0, enrollment.course.xpReward || 0);
    const description = `Completed course: ${enrollment.course.title}`;

    await prisma.$transaction(async (tx: typeof prisma) => {
      await tx.enrollment.update({
        where: { id: enrollment.id },
        data: {
          completedAt,
          ...(xpReward > 0 ? { xpEarned: { increment: xpReward } } : {}),
        },
      });

      if (xpReward > 0) {
        await tx.xPTransaction.create({
          data: {
            studentId,
            source: 'MANUAL_AWARD',
            amount: xpReward,
            description,
            referenceId: courseId,
          },
        });
      }
    });

    if (xpReward > 0) {
      appEmitter.emit(AppEvents.XP_AWARDED, {
        studentId,
        amount: xpReward,
        source: 'MANUAL_AWARD',
        description,
        referenceId: courseId,
      });
    }

    logger.info(
      `Course completion synced for student ${studentId} on course ${courseId} (+${xpReward} XP)`
    );

    return {
      rewarded: xpReward > 0,
      xpAwarded: xpReward,
      completedAt,
    };
  }

  /**
   * Aggregates a student's course progress, XP, badges, streak, and leaderboard
   * positions into a single coordinated summary.
   */
  static async getStudentGamificationSummary(
    studentId: string,
    referenceDate: Date = new Date()
  ): Promise<StudentGamificationSummary> {
    const weeklyPeriod = this.getWeeklyPeriodKey(referenceDate);

    const [enrollments, xpAggregate, badgesEarnedCount, streak, weeklyEntry, allTimeEntry] =
      await Promise.all([
        prisma.enrollment.findMany({
          where: { studentId },
          select: { progressPercent: true, completedAt: true },
        }),
        prisma.xPTransaction.aggregate({
          where: { studentId },
          _sum: { amount: true },
        }),
        prisma.studentBadge.count({
          where: { studentId },
        }),
        prisma.streak.findUnique({
          where: { studentId },
          select: { currentStreak: true, longestStreak: true },
        }),
        prisma.leaderboardEntry.findFirst({
          where: { studentId, type: 'WEEKLY', period: weeklyPeriod },
          select: { rank: true },
        }),
        prisma.leaderboardEntry.findFirst({
          where: { studentId, type: 'ALL_TIME', period: 'ALL-TIME' },
          select: { rank: true },
        }),
      ]);

    const enrolledCoursesCount = enrollments.length;
    const completedCoursesCount = enrollments.filter(
      (e: { progressPercent: number; completedAt: Date | null }) =>
        e.completedAt !== null || e.progressPercent >= 100
    ).length;
    const averageCourseProgress =
      enrolledCoursesCount > 0
        ? Math.round(
            enrollments.reduce(
              (sum: number, e: { progressPercent: number }) => sum + (e.progressPercent || 0),
              0
            ) / enrolledCoursesCount
          )
        : 0;

    return {
      studentId,
      totalXP: xpAggregate._sum.amount || 0,
      enrolledCoursesCount,
      completedCoursesCount,
      averageCourseProgress,
      badgesEarnedCount,
      currentStreak: streak?.currentStreak ?? 0,
      longestStreak: streak?.longestStreak ?? 0,
      weeklyRank: weeklyEntry?.rank ?? null,
      allTimeRank: allTimeEntry?.rank ?? null,
    };
  }
}
