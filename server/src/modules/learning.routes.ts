import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { ApiError, asyncHandler } from '../lib/http';
import { validateBody } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import { canView, canManageGoals, assertPermission } from '../lib/permissions';
import { getEmployeeOr404 } from '../lib/loadEmployee';
import { recordHistoryTx } from '../lib/history';
import { LEARNING_CATEGORIES, LEARNING_STATUSES, PRIORITIES } from '../lib/enums';

const router = Router();
router.use(requireAuth);

router.get(
  '/employees/:employeeId/learning-goals',
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canView(req.user!, employee));
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    if (status && !(LEARNING_STATUSES as readonly string[]).includes(status)) {
      throw new ApiError(400, `Invalid status. Expected one of: ${LEARNING_STATUSES.join(', ')}`);
    }
    const data = await prisma.learningGoal.findMany({
      where: { employeeId: employee.id, ...(status ? { status } : {}) },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    });
    res.json({ data });
  }),
);

const createSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional().nullable(),
  category: z.enum(LEARNING_CATEGORIES).optional(),
  status: z.enum(LEARNING_STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  progress: z.number().int().min(0).max(100).optional(),
  targetDate: z.coerce.date().optional().nullable(),
});

router.post(
  '/employees/:employeeId/learning-goals',
  validateBody(createSchema),
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canManageGoals(req.user!, employee));
    const data = req.body as z.infer<typeof createSchema>;

    const goal = await prisma.$transaction(async (tx) => {
      const created = await tx.learningGoal.create({
        data: {
          employeeId: employee.id,
          title: data.title,
          description: data.description ?? null,
          category: data.category ?? 'TECHNICAL',
          status: data.status ?? 'NOT_STARTED',
          priority: data.priority ?? 'MEDIUM',
          progress: data.progress ?? 0,
          targetDate: data.targetDate ?? null,
        },
      });
      await recordHistoryTx(tx, {
        employeeId: employee.id,
        eventType: 'GOAL_CREATED',
        title: `Learning goal: ${data.title}`,
        metadata: { category: created.category, priority: created.priority },
        createdBy: req.user!.email,
      });
      return created;
    });

    res.status(201).json({ data: goal });
  }),
);

const updateSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional().nullable(),
  category: z.enum(LEARNING_CATEGORIES).optional(),
  status: z.enum(LEARNING_STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  progress: z.number().int().min(0).max(100).optional(),
  targetDate: z.coerce.date().optional().nullable(),
});

router.patch(
  '/learning-goals/:id',
  validateBody(updateSchema),
  asyncHandler(async (req, res) => {
    const goal = await prisma.learningGoal.findUnique({ where: { id: req.params.id } });
    if (!goal) throw new ApiError(404, 'Learning goal not found');
    const employee = await getEmployeeOr404(goal.employeeId);
    assertPermission(canManageGoals(req.user!, employee));
    const data = req.body as z.infer<typeof updateSchema>;

    const becomingCompleted = data.status === 'COMPLETED' && goal.status !== 'COMPLETED';

    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.learningGoal.update({
        where: { id: goal.id },
        data: {
          ...data,
          progress: becomingCompleted ? (data.progress ?? 100) : data.progress,
          // completedDate reflects the goal's CURRENT completion: set it when the goal
          // becomes COMPLETED, clear it when the status moves AWAY from COMPLETED (so an
          // on-hold/in-progress goal never shows a stale "completed on" date), and leave
          // it untouched for non-status edits. The permanent audit of when it was first
          // completed is the GOAL_COMPLETED history event recorded below.
          completedDate: becomingCompleted ? new Date() : data.status && data.status !== 'COMPLETED' ? null : undefined,
        },
      });
      if (becomingCompleted) {
        await recordHistoryTx(tx, {
          employeeId: employee.id,
          eventType: 'GOAL_COMPLETED',
          title: `Completed goal: ${u.title}`,
          metadata: { category: u.category },
          createdBy: req.user!.email,
        });
      }
      return u;
    });

    res.json({ data: updated });
  }),
);

router.delete(
  '/learning-goals/:id',
  asyncHandler(async (req, res) => {
    // Fetch + permission check + delete in one transaction (no TOCTOU window).
    await prisma.$transaction(async (tx) => {
      const goal = await tx.learningGoal.findUnique({ where: { id: req.params.id } });
      if (!goal) throw new ApiError(404, 'Learning goal not found');
      const employee = await tx.employee.findUnique({ where: { id: goal.employeeId } });
      if (!employee) throw new ApiError(404, 'Employee not found');
      assertPermission(canManageGoals(req.user!, employee));
      await tx.learningGoal.delete({ where: { id: goal.id } });
    });
    res.status(204).end();
  }),
);

export default router;
