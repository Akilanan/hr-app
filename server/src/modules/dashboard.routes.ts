import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { asyncHandler } from '../lib/http';
import { requireAuth, requireRole } from '../middleware/auth';
import { isFullAccess } from '../lib/permissions';

const router = Router();
router.use(requireAuth, requireRole('ADMIN', 'HR', 'MANAGER'));

// All date bucketing is done in UTC so months don't shift by a day at boundaries
// depending on the server timezone (DB timestamps are UTC).
function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Build a continuous list of the last `count` months (oldest first). */
function lastMonths(count: number): { key: string; label: string }[] {
  const out: { key: string; label: string }[] = [];
  const now = new Date();
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push({
      key: monthKey(d),
      label: d.toLocaleString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' }),
    });
  }
  return out;
}

/** GET /dashboard/overview — org-wide headline stats for the dashboard. */
router.get(
  '/overview',
  asyncHandler(async (req, res) => {
    // Salary aggregates (org totals/averages, per-dept averages) are confidential:
    // only ADMIN/HR receive them. A MANAGER gets the same dashboard minus comp.
    const fullAccess = isFullAccess(req.user!);
    const now = new Date();
    const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    const twelveMonthsAgo = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));

    const [
      total,
      active,
      onLeave,
      terminated,
      byCurrency,
      byDeptRaw,
      byType,
      departments,
      promotionsThisYear,
      salaryChangesThisYear,
      reviewAgg,
      pendingAck,
      goalAgg,
      recentHires,
      recentActivity,
      hires,
    ] = await Promise.all([
      prisma.employee.count(),
      prisma.employee.count({ where: { status: 'ACTIVE' } }),
      prisma.employee.count({ where: { status: 'ON_LEAVE' } }),
      prisma.employee.count({ where: { status: 'TERMINATED' } }),
      // Aggregate per currency so totals never sum mixed currencies into a nonsense number.
      prisma.employee.groupBy({
        by: ['currency'],
        where: { status: 'ACTIVE' },
        _sum: { currentSalary: true },
        _avg: { currentSalary: true },
        _count: { _all: true },
      }),
      prisma.employee.groupBy({
        by: ['departmentId'],
        where: { status: 'ACTIVE' },
        _count: { _all: true },
      }),
      // ACTIVE only, to match byDepartment/byCurrency — otherwise the employment-type
      // pie total could exceed the Active headcount KPI.
      prisma.employee.groupBy({ by: ['employmentType'], where: { status: 'ACTIVE' }, _count: { _all: true } }),
      prisma.department.findMany({ select: { id: true, name: true } }),
      prisma.promotion.count({ where: { effectiveDate: { gte: yearStart } } }),
      prisma.salaryChange.count({ where: { effectiveDate: { gte: yearStart } } }),
      // Org avg rating reflects FINALIZED reviews of ACTIVE staff only — DRAFTs aren't
      // submitted yet, and terminated employees aren't "current" performance.
      prisma.performanceReview.aggregate({
        where: { status: { in: ['SUBMITTED', 'ACKNOWLEDGED'] }, employee: { status: 'ACTIVE' } },
        _avg: { overallRating: true },
        _count: { _all: true },
      }),
      prisma.performanceReview.count({ where: { status: 'SUBMITTED' } }),
      prisma.learningGoal.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.employee.findMany({
        orderBy: { hireDate: 'desc' },
        take: 5,
        select: { id: true, firstName: true, lastName: true, jobTitle: true, hireDate: true, avatarUrl: true },
      }),
      prisma.historyEvent.findMany({
        orderBy: { occurredAt: 'desc' },
        take: 12,
        include: { employee: { select: { id: true, firstName: true, lastName: true } } },
      }),
      prisma.employee.findMany({
        where: { hireDate: { gte: twelveMonthsAgo } },
        select: { hireDate: true },
      }),
    ]);

    const deptName = new Map(departments.map((d) => [d.id, d.name]));
    // Per-department headcount only. (A per-dept avg salary was removed: it was never
    // rendered and mixed currencies within a department, producing a meaningless number.)
    const byDepartment = byDeptRaw.map((d) => ({
      departmentId: d.departmentId,
      department: d.departmentId ? deptName.get(d.departmentId) ?? 'Unknown' : 'Unassigned',
      headcount: d._count._all,
    }));

    const goalCounts = goalAgg.reduce<Record<string, number>>((acc, g) => {
      acc[g.status] = g._count._all;
      return acc;
    }, {});
    const totalGoals = Object.values(goalCounts).reduce((a, b) => a + b, 0);

    // Compensation totals are reported for the org's primary (most common) currency
    // only; a `mixedCurrencies` flag tells the client when other currencies exist.
    const primaryCcy = [...byCurrency].sort((a, b) => b._count._all - a._count._all)[0];

    // hires per month (continuous 12-month window)
    const hireBuckets = new Map<string, number>();
    for (const h of hires) hireBuckets.set(monthKey(h.hireDate), (hireBuckets.get(monthKey(h.hireDate)) ?? 0) + 1);
    const hireTrend = lastMonths(12).map((m) => ({ period: m.label, hires: hireBuckets.get(m.key) ?? 0 }));

    res.json({
      data: {
        headcount: { total, active, onLeave, terminated },
        compensation: fullAccess
          ? {
              currency: primaryCcy?.currency ?? 'INR',
              totalSpend: primaryCcy?._sum.currentSalary ?? 0,
              avgSalary: Math.round(primaryCcy?._avg.currentSalary ?? 0),
              mixedCurrencies: byCurrency.length > 1,
            }
          : null,
        byDepartment,
        byEmploymentType: byType.map((t) => ({ type: t.employmentType, count: t._count._all })),
        promotionsThisYear,
        salaryChangesThisYear,
        reviews: {
          total: reviewAgg._count._all,
          avgRating: reviewAgg._avg.overallRating
            ? Math.round(reviewAgg._avg.overallRating * 100) / 100
            : null,
          pendingAcknowledgement: pendingAck,
        },
        learning: {
          total: totalGoals,
          completed: goalCounts.COMPLETED ?? 0,
          inProgress: goalCounts.IN_PROGRESS ?? 0,
          notStarted: goalCounts.NOT_STARTED ?? 0,
          onHold: goalCounts.ON_HOLD ?? 0,
          completionRate: totalGoals ? Math.round(((goalCounts.COMPLETED ?? 0) / totalGoals) * 100) : 0,
        },
        hireTrend,
        recentHires,
        recentActivity: recentActivity.map((e) => ({
          id: e.id,
          employeeId: e.employeeId,
          employeeName: `${e.employee.firstName} ${e.employee.lastName}`,
          eventType: e.eventType,
          // SALARY_CHANGE titles embed the actual figure (e.g. "Salary increased to
          // INR 5,00,000" / "Total compensation recorded (...)"). Compensation is
          // ADMIN/HR-only, so a MANAGER gets a figure-free generic label — the same
          // "dashboard minus comp" rule applied to the totals above. The eventType is
          // still sent so the client can render the right icon.
          title: !fullAccess && e.eventType === 'SALARY_CHANGE' ? 'Compensation updated' : e.title,
          occurredAt: e.occurredAt,
        })),
      },
    });
  }),
);

/** GET /dashboard/performance — performance-monitoring aggregates & trends. */
router.get(
  '/performance',
  asyncHandler(async (req, res) => {
    const fullAccess = isFullAccess(req.user!);
    const now = new Date();
    const trendSince = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
    const ratingsSince = new Date(Date.UTC(now.getUTCFullYear() - 2, now.getUTCMonth(), 1));

    // Only FINALIZED reviews of ACTIVE staff count toward performance stats.
    const finalizedActive = { status: { in: ['SUBMITTED', 'ACKNOWLEDGED'] }, employee: { status: 'ACTIVE' } };
    // "Top performers" names individuals + their ratings. A MANAGER may only rank
    // their OWN active reports (individual ratings of non-reports are confidential,
    // like comp); ADMIN/HR rank the whole active org. The aggregate distribution /
    // metric averages below stay org-wide — they expose counts, not identities.
    const topPerformerWhere = fullAccess
      ? finalizedActive
      : {
          status: { in: ['SUBMITTED', 'ACKNOWLEDGED'] },
          // ' ' can never be a real cuid, so a manager with no linked employee
          // record safely ranks nobody rather than matching managerId: null rows.
          employee: { status: 'ACTIVE', managerId: req.user!.employeeId ?? ' ' },
        };

    const [metricAvgRaw, metricUnits, metrics, ratings, topAggRaw, goalAgg] = await Promise.all([
      prisma.performanceMetric.groupBy({
        by: ['metricType'],
        _avg: { value: true },
        _count: { _all: true },
      }),
      // One representative unit per metricType so the client can label/scale correctly
      // instead of hard-coding '%' for every metric.
      prisma.performanceMetric.findMany({ distinct: ['metricType'], select: { metricType: true, unit: true } }),
      prisma.performanceMetric.findMany({
        where: { periodDate: { gte: trendSince } },
        select: { periodDate: true, metricType: true, value: true },
      }),
      prisma.performanceReview.findMany({
        where: { reviewDate: { gte: ratingsSince }, ...finalizedActive },
        select: { overallRating: true },
      }),
      // NOTE: order/slice in JS below — groupBy orderBy on aggregates isn't supported on SQLite.
      prisma.performanceReview.groupBy({
        by: ['employeeId'],
        where: topPerformerWhere,
        _avg: { overallRating: true },
        _count: { _all: true },
      }),
      prisma.learningGoal.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    const unitByType = new Map(metricUnits.map((m) => [m.metricType, m.unit]));

    // Performance metric trend by month & type
    const buckets = new Map<string, Map<string, { sum: number; n: number }>>();
    const typesSeen = new Set<string>();
    for (const m of metrics) {
      const k = monthKey(m.periodDate);
      typesSeen.add(m.metricType);
      if (!buckets.has(k)) buckets.set(k, new Map());
      const inner = buckets.get(k)!;
      const cur = inner.get(m.metricType) ?? { sum: 0, n: 0 };
      cur.sum += m.value;
      cur.n += 1;
      inner.set(m.metricType, cur);
    }
    const trend = lastMonths(12).map((mo) => {
      const row: Record<string, number | string> = { period: mo.label };
      const inner = buckets.get(mo.key);
      for (const type of typesSeen) {
        const cell = inner?.get(type);
        if (cell) row[type] = Math.round((cell.sum / cell.n) * 10) / 10;
      }
      return row;
    });

    // Rating distribution
    // Half-open bands [min, max) so each rating lands in exactly one bucket that
    // matches its label (a 4.5 is "Outstanding", a 3.5 is "Exceeds", etc.).
    const dist = [
      { band: 'Outstanding (4.5–5)', min: 4.5, max: Infinity, count: 0 },
      { band: 'Exceeds (3.5–4.4)', min: 3.5, max: 4.5, count: 0 },
      { band: 'Meets (2.5–3.4)', min: 2.5, max: 3.5, count: 0 },
      { band: 'Below (1.5–2.4)', min: 1.5, max: 2.5, count: 0 },
      { band: 'Poor (1–1.4)', min: 0, max: 1.5, count: 0 },
    ];
    for (const r of ratings) {
      const band = dist.find((b) => r.overallRating >= b.min && r.overallRating < b.max);
      if (band) band.count += 1;
    }

    // Top performers (sorted in JS for SQLite compatibility)
    const topAgg = [...topAggRaw]
      .sort((a, b) => (b._avg.overallRating ?? 0) - (a._avg.overallRating ?? 0))
      .slice(0, 5);
    const topIds = topAgg.map((t) => t.employeeId);
    const topEmployees = await prisma.employee.findMany({
      where: { id: { in: topIds } },
      select: { id: true, firstName: true, lastName: true, jobTitle: true, avatarUrl: true },
    });
    const topMap = new Map(topEmployees.map((e) => [e.id, e]));
    const topPerformers = topAgg
      .map((t) => {
        const emp = topMap.get(t.employeeId);
        if (!emp) return null;
        return {
          id: emp.id,
          name: `${emp.firstName} ${emp.lastName}`,
          jobTitle: emp.jobTitle,
          avgRating: Math.round((t._avg.overallRating ?? 0) * 100) / 100,
          reviewCount: t._count._all,
        };
      })
      .filter((p): p is NonNullable<typeof p> => p !== null);

    const goalCounts = goalAgg.reduce<Record<string, number>>((acc, g) => {
      acc[g.status] = g._count._all;
      return acc;
    }, {});
    const totalGoals = Object.values(goalCounts).reduce((a, b) => a + b, 0);

    res.json({
      data: {
        metricAverages: metricAvgRaw.map((m) => ({
          metricType: m.metricType,
          avg: Math.round((m._avg.value ?? 0) * 10) / 10,
          samples: m._count._all,
          unit: unitByType.get(m.metricType) ?? null,
        })),
        metricTrend: trend,
        metricTypes: Array.from(typesSeen),
        ratingDistribution: dist.map(({ band, count }) => ({ band, count })),
        topPerformers,
        goals: {
          total: totalGoals,
          completed: goalCounts.COMPLETED ?? 0,
          inProgress: goalCounts.IN_PROGRESS ?? 0,
          completionRate: totalGoals ? Math.round(((goalCounts.COMPLETED ?? 0) / totalGoals) * 100) : 0,
        },
      },
    });
  }),
);

export default router;
