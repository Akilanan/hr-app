import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { ApiError, asyncHandler } from '../lib/http';
import { validateBody } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import { canView, canManage, assertPermission } from '../lib/permissions';
import { getEmployeeOr404 } from '../lib/loadEmployee';
import { recordHistoryTx } from '../lib/history';
import { SALARY_CHANGE_TYPES } from '../lib/enums';

const router = Router();
router.use(requireAuth);

router.get(
  '/employees/:employeeId/salary-changes',
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canView(req.user!, employee));
    const data = await prisma.salaryChange.findMany({
      where: { employeeId: employee.id },
      orderBy: { effectiveDate: 'desc' },
    });
    res.json({ data });
  }),
);

// Same 1B cap as Employee.currentSalary (employees.routes.ts) — keep the salary
// audit trail under the one business-wide bound.
const createSchema = z.object({
  newSalary: z.number().int().positive().max(1_000_000_000),
  previousSalary: z.number().int().nonnegative().max(1_000_000_000).optional(),
  changeType: z.enum(SALARY_CHANGE_TYPES),
  effectiveDate: z.coerce.date(),
  reason: z.string().max(2000).optional().nullable(),
  approvedBy: z.string().max(255).optional().nullable(),
  currency: z.string().max(8).optional(),
  applyToEmployee: z.boolean().optional().default(true),
});

router.post(
  '/employees/:employeeId/salary-changes',
  validateBody(createSchema),
  asyncHandler(async (req, res) => {
    const employee = await getEmployeeOr404(req.params.employeeId);
    assertPermission(canManage(req.user!, employee));
    const data = req.body as z.infer<typeof createSchema>;

    const isBonus = data.changeType === 'BONUS';
    // A bonus is a one-off and does not represent a base-salary delta — record it
    // as previous = new = amount with 0% change instead of a misleading "pay cut".
    const previousSalary = isBonus ? data.newSalary : data.previousSalary ?? employee.currentSalary;
    const percentChange =
      isBonus || previousSalary <= 0
        ? 0
        : Math.round(((data.newSalary - previousSalary) / previousSalary) * 10000) / 100;

    // A bonus never moves base salary; otherwise honor the caller's applyToEmployee.
    const applied = !isBonus && data.applyToEmployee;
    const currency = data.currency ?? employee.currency;

    const change = await prisma.$transaction(async (tx) => {
      // Lock the employee row up-front so concurrent salary writes serialize: under
      // Postgres READ COMMITTED the newest-change guard below can't see a sibling
      // transaction's uncommitted row, so two concurrent writes could both pass it
      // and leave currentSalary at the older value (lost update). SQLite serializes
      // writers already and has no FOR UPDATE, so it's skipped there (and in tests).
      if (!process.env.DATABASE_URL?.startsWith('file:')) {
        await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${employee.id} FOR UPDATE`;
      }
      const created = await tx.salaryChange.create({
        data: {
          employeeId: employee.id,
          previousSalary,
          newSalary: data.newSalary,
          currency,
          changeType: data.changeType,
          percentChange,
          effectiveDate: data.effectiveDate,
          reason: data.reason ?? null,
          approvedBy: data.approvedBy ?? req.user!.email,
          appliedToEmployee: applied,
        },
      });

      // Only move currentSalary if this is the NEWEST applied base change — a
      // back-dated correction must not overwrite a more recent salary.
      if (applied) {
        const newer = await tx.salaryChange.findFirst({
          where: {
            employeeId: employee.id,
            changeType: { not: 'BONUS' },
            appliedToEmployee: true,
            id: { not: created.id },
            effectiveDate: { gt: data.effectiveDate },
          },
          select: { id: true },
        });
        if (!newer) {
          await tx.employee.update({ where: { id: employee.id }, data: { currentSalary: data.newSalary } });
        }
      }

      await recordHistoryTx(tx, {
        employeeId: employee.id,
        eventType: 'SALARY_CHANGE',
        title:
          data.changeType === 'BONUS'
            ? `Bonus awarded`
            : `Salary ${data.newSalary >= previousSalary ? 'increased' : 'decreased'} to ${currency} ${data.newSalary.toLocaleString('en-IN')}`,
        description: data.reason,
        metadata: {
          previousSalary,
          newSalary: data.newSalary,
          percentChange,
          changeType: data.changeType,
        },
        occurredAt: data.effectiveDate,
        createdBy: req.user!.email,
      });

      return created;
    });

    res.status(201).json({ data: change });
  }),
);

router.delete(
  '/salary-changes/:id',
  asyncHandler(async (req, res) => {
    // Fetch + permission check + delete share one transaction so a concurrent
    // delete can't slip between the check and the write (TOCTOU).
    await prisma.$transaction(async (tx) => {
      const change = await tx.salaryChange.findUnique({ where: { id: req.params.id } });
      if (!change) throw new ApiError(404, 'Salary change not found');
      const employee = await tx.employee.findUnique({ where: { id: change.employeeId } });
      if (!employee) throw new ApiError(404, 'Employee not found');
      assertPermission(canManage(req.user!, employee));
      // Serialize with concurrent salary writers before recomputing currentSalary
      // (same lost-update race as the create path). No-op on SQLite/tests.
      if (!process.env.DATABASE_URL?.startsWith('file:')) {
        await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${employee.id} FOR UPDATE`;
      }

      await tx.salaryChange.delete({ where: { id: change.id } });
      // Recompute the denormalized Employee.currentSalary only when the deleted row
      // actually drove it (a non-bonus change that was applied). currentSalary then
      // becomes the newest *applied* base change that survives, or this row's
      // previousSalary baseline when none remain.
      if (change.changeType !== 'BONUS' && change.appliedToEmployee) {
        const latest = await tx.salaryChange.findFirst({
          where: { employeeId: employee.id, changeType: { not: 'BONUS' }, appliedToEmployee: true },
          orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }],
        });
        await tx.employee.update({
          where: { id: employee.id },
          data: { currentSalary: latest ? latest.newSalary : change.previousSalary },
        });
      }
    });
    res.status(204).end();
  }),
);

export default router;
