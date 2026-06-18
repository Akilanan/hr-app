import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { ApiError, asyncHandler } from '../lib/http';
import { validateBody } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import { canView, canManage, assertPermission } from '../lib/permissions';
import { getEmployeeOr404 } from '../lib/loadEmployee';
import { recordHistoryTx } from '../lib/history';
import { CAREER_MILESTONE_TYPES } from '../lib/enums';

const router = Router();
router.use(requireAuth);

/* ----------------------------- Financial growth ---------------------------- */

router.get(
  '/employees/:employeeId/financial-growth',
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canView(req.user!, employee));
    const data = await prisma.financialGrowthMetric.findMany({
      where: { employeeId: employee.id },
      orderBy: { periodDate: 'asc' },
    });
    res.json({ data });
  }),
);

// 1B cap on every component matches Employee.currentSalary + salary-change routes.
const COMP_CAP = 1_000_000_000;
const financialSchema = z.object({
  periodDate: z.coerce.date(),
  baseSalary: z.number().int().nonnegative().max(COMP_CAP),
  bonus: z.number().int().nonnegative().max(COMP_CAP).optional().default(0),
  equity: z.number().int().nonnegative().max(COMP_CAP).optional().default(0),
  totalCompensation: z.number().int().nonnegative().max(COMP_CAP).optional(),
  currency: z.string().max(8).optional(),
});

router.post(
  '/employees/:employeeId/financial-growth',
  validateBody(financialSchema),
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canManage(req.user!, employee));
    const data = req.body as z.infer<typeof financialSchema>;
    // Total comp is always derived from its components; reject an inconsistent
    // client-supplied total rather than persisting a contradictory figure.
    const total = data.baseSalary + data.bonus + data.equity;
    if (data.totalCompensation != null && data.totalCompensation !== total) {
      throw new ApiError(400, 'Total compensation must equal base + bonus + equity.');
    }
    // The 1B cap is per-component, but the SUM is the figure persisted into the
    // `totalCompensation Int` column (Postgres int4, max ~2.147B) and the comp
    // invariant. Three capped components sum to 3B — both overflows the column
    // (→ 500) and breaks the 1B comp bound. Cap the derived total too.
    if (total > COMP_CAP) {
      throw new ApiError(400, 'Total compensation (base + bonus + equity) must not exceed 1,000,000,000.');
    }

    // Idempotent "set this period's metric" — a single atomic upsert. (A prior
    // findUnique pre-check used only to pick 200-vs-201 had a TOCTOU race under
    // concurrent writes; the upsert is the atomic source of truth, so we always 200.)
    // Compensation edits are audited on the timeline, like base-salary changes.
    const currency = data.currency ?? employee.currency;
    const metric = await prisma.$transaction(async (tx) => {
      const m = await tx.financialGrowthMetric.upsert({
        where: { employeeId_periodDate: { employeeId: employee.id, periodDate: data.periodDate } },
        update: { baseSalary: data.baseSalary, bonus: data.bonus, equity: data.equity, totalCompensation: total, currency },
        create: {
          employeeId: employee.id,
          periodDate: data.periodDate,
          baseSalary: data.baseSalary,
          bonus: data.bonus,
          equity: data.equity,
          totalCompensation: total,
          currency,
        },
      });
      await recordHistoryTx(tx, {
        employeeId: employee.id,
        eventType: 'SALARY_CHANGE',
        title: `Total compensation recorded (${currency} ${total.toLocaleString()})`,
        metadata: { totalCompensation: total, baseSalary: data.baseSalary, bonus: data.bonus, equity: data.equity, currency },
        occurredAt: data.periodDate,
        createdBy: req.user!.email,
      });
      return m;
    });
    res.status(200).json({ data: metric });
  }),
);

router.delete(
  '/financial-growth/:id',
  asyncHandler(async (req, res) => {
    // Fetch + permission check + delete in one transaction (no TOCTOU window).
    await prisma.$transaction(async (tx) => {
      const metric = await tx.financialGrowthMetric.findUnique({ where: { id: req.params.id } });
      if (!metric) throw new ApiError(404, 'Financial metric not found');
      const employee = await tx.employee.findUnique({ where: { id: metric.employeeId } });
      if (!employee) throw new ApiError(404, 'Employee not found');
      assertPermission(canManage(req.user!, employee));
      await tx.financialGrowthMetric.delete({ where: { id: metric.id } });
    });
    res.status(204).end();
  }),
);

/* ------------------------------ Career growth ------------------------------ */

router.get(
  '/employees/:employeeId/career-growth',
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canView(req.user!, employee));
    const data = await prisma.careerGrowthMilestone.findMany({
      where: { employeeId: employee.id },
      orderBy: { date: 'desc' },
    });
    res.json({ data });
  }),
);

const milestoneSchema = z.object({
  date: z.coerce.date(),
  type: z.enum(CAREER_MILESTONE_TYPES),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional().nullable(),
  levelAtTime: z.string().max(40).optional().nullable(),
});

router.post(
  '/employees/:employeeId/career-growth',
  validateBody(milestoneSchema),
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canManage(req.user!, employee));
    const data = req.body as z.infer<typeof milestoneSchema>;

    const milestone = await prisma.$transaction(async (tx) => {
      const created = await tx.careerGrowthMilestone.create({
        data: {
          employeeId: employee.id,
          date: data.date,
          type: data.type,
          title: data.title,
          description: data.description ?? null,
          levelAtTime: data.levelAtTime ?? null,
        },
      });
      await recordHistoryTx(tx, {
        employeeId: employee.id,
        eventType: 'MILESTONE',
        title: data.title,
        description: data.description,
        metadata: { type: data.type },
        occurredAt: data.date,
        createdBy: req.user!.email,
      });
      return created;
    });

    res.status(201).json({ data: milestone });
  }),
);

router.delete(
  '/career-growth/:id',
  asyncHandler(async (req, res) => {
    // Fetch + permission check + delete in one transaction (no TOCTOU window).
    await prisma.$transaction(async (tx) => {
      const milestone = await tx.careerGrowthMilestone.findUnique({ where: { id: req.params.id } });
      if (!milestone) throw new ApiError(404, 'Milestone not found');
      const employee = await tx.employee.findUnique({ where: { id: milestone.employeeId } });
      if (!employee) throw new ApiError(404, 'Employee not found');
      assertPermission(canManage(req.user!, employee));
      await tx.careerGrowthMilestone.delete({ where: { id: milestone.id } });
    });
    res.status(204).end();
  }),
);

export default router;
