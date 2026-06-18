import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { ApiError, asyncHandler } from '../lib/http';
import { validateBody } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import { canView, canManage, assertPermission } from '../lib/permissions';
import { getEmployeeOr404 } from '../lib/loadEmployee';
import { recordHistoryTx } from '../lib/history';

const router = Router();
router.use(requireAuth);

router.get(
  '/employees/:employeeId/promotions',
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canView(req.user!, employee));
    const data = await prisma.promotion.findMany({
      where: { employeeId: employee.id },
      orderBy: { effectiveDate: 'desc' },
    });
    res.json({ data });
  }),
);

const createSchema = z.object({
  toTitle: z.string().min(1).max(120),
  fromTitle: z.string().max(120).optional().nullable(),
  fromLevel: z.string().max(40).optional().nullable(),
  toLevel: z.string().max(40).optional().nullable(),
  effectiveDate: z.coerce.date(),
  reason: z.string().max(2000).optional().nullable(),
  approvedBy: z.string().max(255).optional().nullable(),
  applyToEmployee: z.boolean().optional().default(true),
});

router.post(
  '/employees/:employeeId/promotions',
  validateBody(createSchema),
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canManage(req.user!, employee));
    const data = req.body as z.infer<typeof createSchema>;

    const fromTitle = data.fromTitle ?? employee.jobTitle;
    const fromLevel = data.fromLevel ?? employee.level;

    const promotion = await prisma.$transaction(async (tx) => {
      // Lock the employee row so concurrent promotion writes serialize on the
      // newest-change guard below (same lost-update race as the salary route).
      // No-op on SQLite/tests (serialized writers, no FOR UPDATE).
      if (!process.env.DATABASE_URL?.startsWith('file:')) {
        await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${employee.id} FOR UPDATE`;
      }
      const created = await tx.promotion.create({
        data: {
          employeeId: employee.id,
          fromTitle,
          toTitle: data.toTitle,
          fromLevel,
          toLevel: data.toLevel ?? null,
          effectiveDate: data.effectiveDate,
          reason: data.reason ?? null,
          approvedBy: data.approvedBy ?? req.user!.email,
        },
      });

      if (data.applyToEmployee) {
        // Only move the employee's live title/level if this is the NEWEST promotion —
        // a back-dated correction must not overwrite a more recent promotion (mirrors
        // the salary-change route's newest-applied guard).
        const newer = await tx.promotion.findFirst({
          where: { employeeId: employee.id, id: { not: created.id }, effectiveDate: { gt: data.effectiveDate } },
          select: { id: true },
        });
        if (!newer) {
          await tx.employee.update({
            where: { id: employee.id },
            data: { jobTitle: data.toTitle, level: data.toLevel ?? employee.level },
          });
        }
      }

      await tx.careerGrowthMilestone.create({
        data: {
          employeeId: employee.id,
          date: data.effectiveDate,
          type: 'PROMOTION',
          title: `Promoted to ${data.toTitle}`,
          description: data.reason ?? null,
          levelAtTime: data.toLevel ?? null,
        },
      });

      await recordHistoryTx(tx, {
        employeeId: employee.id,
        eventType: 'PROMOTION',
        title: `Promoted to ${data.toTitle}`,
        description: data.reason,
        metadata: { fromTitle, toTitle: data.toTitle, fromLevel, toLevel: data.toLevel },
        occurredAt: data.effectiveDate,
        createdBy: req.user!.email,
      });

      return created;
    });

    res.status(201).json({ data: promotion });
  }),
);

router.delete(
  '/promotions/:id',
  asyncHandler(async (req, res) => {
    // Fetch + permission check + delete in one transaction (no TOCTOU window).
    await prisma.$transaction(async (tx) => {
      const promotion = await tx.promotion.findUnique({ where: { id: req.params.id } });
      if (!promotion) throw new ApiError(404, 'Promotion not found');
      const employee = await tx.employee.findUnique({ where: { id: promotion.employeeId } });
      if (!employee) throw new ApiError(404, 'Employee not found');
      assertPermission(canManage(req.user!, employee));

      await tx.promotion.delete({ where: { id: promotion.id } });
      // Revert title/level only if THIS promotion is what set the current title,
      // so we don't clobber a title changed through other means.
      if (employee.jobTitle === promotion.toTitle) {
        const remaining = await tx.promotion.findMany({
          where: { employeeId: employee.id },
          orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }],
        });
        const latest = remaining[0];
        // jobTitle reverts to the newest remaining promotion. Level is independent:
        // revert to the newest remaining promotion that actually SET a level (a null
        // toLevel = "no level change", so it must not be treated as the level), then
        // the deleted promotion's fromLevel baseline, then the current level as a last
        // resort so we never wipe a level we can't recompute.
        const latestWithLevel = remaining.find((p) => p.toLevel != null);
        await tx.employee.update({
          where: { id: employee.id },
          data: latest
            ? { jobTitle: latest.toTitle, level: latestWithLevel?.toLevel ?? promotion.fromLevel ?? employee.level }
            : { jobTitle: promotion.fromTitle ?? employee.jobTitle, level: promotion.fromLevel ?? employee.level },
        });
      }
    });
    res.status(204).end();
  }),
);

export default router;
