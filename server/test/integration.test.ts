/**
 * Route-level integration tests — exercise the real Express app + a throwaway
 * SQLite database over HTTP. Dependency-free (Node's built-in fetch + a tiny
 * runner), so no vitest/supertest needed.
 *
 * Run with: npm test   (from /server)
 *
 * It spins up a dedicated test DB (test-integration.db), applies the schema with
 * `prisma db push --force-reset`, seeds a small fixture, starts the app on an
 * ephemeral port, runs the cases, then tears everything down.
 */
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DB_FILE = join(SERVER_DIR, 'prisma', 'test-integration.db');

// Point the app at the throwaway DB BEFORE anything imports prisma/config.
// (dotenv does not override already-set vars, so server/.env is ignored here.)
process.env.DATABASE_URL = 'file:./test-integration.db';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'integration-test-secret-please-ignore-1234567890';
process.env.JWT_ACCESS_EXPIRES_IN = '15m';
process.env.JWT_REFRESH_EXPIRES_IN = '7d';

/* --------------------------------- runner --------------------------------- */
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.error('  ✗ ' + name + '\n     ' + (e as Error).message);
  }
}

function cleanupDbFiles() {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    rmSync(TEST_DB_FILE + suffix, { force: true });
  }
}

async function main() {
  // Delete any stale test DB first, so `db push` creates a fresh schema on an
  // empty file — non-destructive (no --force-reset needed, nothing to lose).
  cleanupDbFiles();
  execSync('npx prisma db push --skip-generate', {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_URL: 'file:./test-integration.db' },
    stdio: 'pipe',
  });

  // Import app/prisma only AFTER env + schema are ready.
  const { prisma } = await import('../src/lib/prisma');
  const { createApp } = await import('../src/app');
  const { hashPassword } = await import('../src/lib/password');

  /* ------------------------------- fixtures ------------------------------- */
  const pw = await hashPassword('testpass123');
  const dept = await prisma.department.create({ data: { name: 'Engineering' } });
  const manager = await prisma.employee.create({
    data: { employeeCode: 'M1', firstName: 'Mary', lastName: 'Manager', email: 'mary@test.com', hireDate: new Date('2020-01-01'), jobTitle: 'Engineering Manager', departmentId: dept.id },
  });
  const report = await prisma.employee.create({
    data: { employeeCode: 'R1', firstName: 'Rita', lastName: 'Report', email: 'rita@test.com', hireDate: new Date('2021-06-01'), jobTitle: 'Software Engineer', departmentId: dept.id, managerId: manager.id },
  });
  const other = await prisma.employee.create({
    data: { employeeCode: 'O1', firstName: 'Otto', lastName: 'Other', email: 'otto@test.com', hireDate: new Date('2021-06-01'), jobTitle: 'Software Engineer', departmentId: dept.id },
  });
  await prisma.user.create({ data: { email: 'admin@test.com', passwordHash: pw, role: 'ADMIN' } });
  await prisma.user.create({ data: { email: 'mgr@test.com', passwordHash: pw, role: 'MANAGER', employeeId: manager.id } });
  await prisma.user.create({ data: { email: 'emp@test.com', passwordHash: pw, role: 'EMPLOYEE', employeeId: report.id } });

  /* ------------------------------- harness -------------------------------- */
  const app = createApp();
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}/api`;

    // Node's fetch has no cookie jar, so we capture the refresh cookie (pms_rt) from
    // Set-Cookie and let callers send it back via opts.cookie — mirroring a browser.
  async function req(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; cookie?: string } = {},
  ): Promise<{ status: number; data: any; cookie: string | null }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.cookie) headers.Cookie = `pms_rt=${opts.cookie}`;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    const m = setCookie ? /pms_rt=([^;]*)/.exec(setCookie) : null;
    const text = await res.text();
    let data: any = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: res.status, data, cookie: m ? m[1] : null };
  }

  // Merge the captured refresh cookie into .data so callers get token + cookie together.
  const login = async (email: string) => {
    const r = await req('POST', '/auth/login', { body: { email, password: 'testpass123' } });
    return { status: r.status, data: { ...r.data, cookie: r.cookie } };
  };

  try {
    /* -------------------------------- auth -------------------------------- */
    await test('login returns an access token in the body and the refresh token as a cookie', async () => {
      const r = await login('admin@test.com');
      assert.equal(r.status, 200);
      assert.ok(typeof r.data.token === 'string' && r.data.token.length > 0);
      assert.equal(r.data.refreshToken, undefined); // refresh token must NOT be in the body
      assert.ok(typeof r.data.cookie === 'string' && r.data.cookie.length > 0); // it's the httpOnly cookie
    });

    await test('login with a wrong password is rejected (401)', async () => {
      const r = await req('POST', '/auth/login', { body: { email: 'admin@test.com', password: 'nope' } });
      assert.equal(r.status, 401);
    });

    await test('protected route requires a token (401)', async () => {
      const r = await req('GET', '/employees');
      assert.equal(r.status, 401);
    });

    /* ------------------------------ RBAC over HTTP ------------------------ */
    const admin = (await login('admin@test.com')).data;
    const mgr = (await login('mgr@test.com')).data;
    const emp = (await login('emp@test.com')).data;

    await test('admin can list the directory (200)', async () => {
      const r = await req('GET', '/employees', { token: admin.token });
      assert.equal(r.status, 200);
      assert.ok(Array.isArray(r.data.data));
    });

    await test('employee can view self but not others (403)', async () => {
      const self = await req('GET', `/employees/${report.id}`, { token: emp.token });
      assert.equal(self.status, 200);
      const forbidden = await req('GET', `/employees/${other.id}`, { token: emp.token });
      assert.equal(forbidden.status, 403);
    });

    await test('manager can view a direct report but not an unrelated employee', async () => {
      const ok = await req('GET', `/employees/${report.id}`, { token: mgr.token });
      assert.equal(ok.status, 200);
      const forbidden = await req('GET', `/employees/${other.id}`, { token: mgr.token });
      assert.equal(forbidden.status, 403);
    });

    await test('manager PATCH cannot change status / email / employeeCode (manager-strip)', async () => {
      const r = await req('PATCH', `/employees/${report.id}`, {
        token: mgr.token,
        body: {
          jobTitle: 'Senior Software Engineer',
          status: 'TERMINATED',
          email: 'hijacked@evil.com',
          employeeCode: 'HACK1',
        },
      });
      assert.equal(r.status, 200);
      const after = await req('GET', `/employees/${report.id}`, { token: admin.token });
      assert.equal(after.data.data.jobTitle, 'Senior Software Engineer'); // allowed field applied
      assert.equal(after.data.data.status, 'ACTIVE'); // privileged field stripped
      assert.equal(after.data.data.email, 'rita@test.com'); // login identity NOT changeable by a manager
      assert.equal(after.data.data.employeeCode, 'R1'); // identity field stripped
    });

    /* --------------------------- review acknowledge ---------------------- */
    let reviewId = '';
    await test('manager can create a review for a report (201)', async () => {
      const r = await req('POST', `/employees/${report.id}/reviews`, {
        token: mgr.token,
        body: {
          periodStart: '2024-01-01',
          periodEnd: '2024-12-31',
          overallRating: 4,
          status: 'SUBMITTED',
          competencies: [{ name: 'Communication', rating: 4 }],
        },
      });
      assert.equal(r.status, 201);
      reviewId = r.data.data.id;
      assert.ok(reviewId);
      // /reviews must return competencies parsed (array), not the raw JSON string.
      assert.ok(Array.isArray(r.data.data.competencies), 'create should echo competencies as an array');
    });

    await test('overview returns review competencies as a parsed array, not a JSON string', async () => {
      const r = await req('GET', `/employees/${report.id}/overview`, { token: admin.token });
      assert.equal(r.status, 200);
      const withComp = r.data.data.reviews.find(
        (rv: { competencies: unknown }) => Array.isArray(rv.competencies) && (rv.competencies as unknown[]).length,
      );
      assert.ok(withComp, 'overview should expose competencies as a non-empty array (regression: was a raw string)');
      assert.equal(withComp.competencies[0].name, 'Communication');
    });

    await test('employee may acknowledge their own review (200)', async () => {
      const r = await req('PATCH', `/reviews/${reviewId}`, {
        token: emp.token,
        body: { status: 'ACKNOWLEDGED' },
      });
      assert.equal(r.status, 200);
      assert.equal(r.data.data.status, 'ACKNOWLEDGED');
    });

    await test('employee may NOT edit other fields of their review (403)', async () => {
      const r = await req('PATCH', `/reviews/${reviewId}`, {
        token: emp.token,
        body: { overallRating: 1 },
      });
      assert.equal(r.status, 403);
    });

    await test('employee CANNOT acknowledge a DRAFT (unsubmitted) review (403)', async () => {
      const draft = await req('POST', `/employees/${report.id}/reviews`, {
        token: mgr.token,
        body: { periodStart: '2023-01-01', periodEnd: '2023-12-31', overallRating: 3, status: 'DRAFT' },
      });
      assert.equal(draft.status, 201);
      const ack = await req('PATCH', `/reviews/${draft.data.data.id}`, {
        token: emp.token,
        body: { status: 'ACKNOWLEDGED' },
      });
      assert.equal(ack.status, 403); // can only acknowledge a SUBMITTED review
    });

    /* --------------------- deep-check regressions (security) ------------- */
    await test('directory search is case-insensitive (Postgres regression)', async () => {
      const r = await req('GET', '/employees?search=mary', { token: admin.token });
      assert.equal(r.status, 200);
      assert.ok(
        r.data.data.some((e: { firstName: string }) => e.firstName === 'Mary'),
        'lowercase "mary" should match "Mary"',
      );
    });

    await test('MANAGER does not receive org salary aggregates; ADMIN/HR do', async () => {
      const asMgr = await req('GET', '/dashboard/overview', { token: mgr.token });
      assert.equal(asMgr.status, 200);
      assert.equal(asMgr.data.data.compensation, null); // comp hidden from managers
      // Per-dept avg salary was removed for EVERYONE (it mixed currencies → meaningless),
      // so byDepartment must carry headcount only — no avgSalary field at all.
      assert.ok(asMgr.data.data.byDepartment.every((d: object) => !('avgSalary' in d)));
      const asAdmin = await req('GET', '/dashboard/overview', { token: admin.token });
      assert.equal(typeof asAdmin.data.data.compensation.avgSalary, 'number'); // ADMIN sees comp
      assert.ok(asAdmin.data.data.byDepartment.every((d: object) => !('avgSalary' in d)));
    });

    await test('financial-growth edit is written to the audit timeline', async () => {
      const post = await req('POST', `/employees/${report.id}/financial-growth`, {
        token: mgr.token,
        body: { periodDate: '2025-01-01', baseSalary: 1_200_000, bonus: 100_000, equity: 50_000 },
      });
      assert.equal(post.status, 200);
      const hist = await req('GET', `/employees/${report.id}/history`, { token: admin.token });
      assert.equal(hist.status, 200);
      assert.ok(
        hist.data.data.some((e: { title: string }) => e.title.includes('Total compensation')),
        'financial-growth POST should append a timeline event',
      );
    });

    await test('mustChangePassword is enforced server-side, not just in the UI', async () => {
      // Create an account stuck on a temp password (as admin-provisioned accounts are).
      await prisma.user.create({
        data: { email: 'mustchange@test.com', passwordHash: pw, role: 'EMPLOYEE', mustChangePassword: true },
      });
      const sess = (await login('mustchange@test.com')).data;
      // Blocked from data routes with a machine-readable code…
      const blocked = await req('GET', '/employees', { token: sess.token });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.data.details?.code, 'PASSWORD_CHANGE_REQUIRED');
      // …but /auth/me still works so the app can route them to the change-password screen…
      assert.equal((await req('GET', '/auth/me', { token: sess.token })).status, 200);
      // …and after changing it, full access is restored.
      const changed = await req('POST', '/auth/change-password', {
        token: sess.token,
        body: { currentPassword: 'testpass123', newPassword: 'brand-new-pass-1' },
      });
      assert.equal(changed.status, 200);
      assert.equal((await req('GET', '/employees', { token: changed.data.token })).status, 200);
    });

    /* ------------------------------- refresh ----------------------------- */
    await test('the refresh cookie mints a working new access token', async () => {
      const r = await req('POST', '/auth/refresh', { cookie: admin.cookie });
      assert.equal(r.status, 200);
      assert.ok(r.data.token);
      assert.ok(r.cookie, 'refresh should rotate the cookie'); // a fresh cookie is set
      const check = await req('GET', '/employees', { token: r.data.token });
      assert.equal(check.status, 200);
    });

    await test('a garbage refresh cookie is rejected (401)', async () => {
      const r = await req('POST', '/auth/refresh', { cookie: 'not-a-real-token' });
      assert.equal(r.status, 401);
    });

    await test('refresh with no token at all is rejected (401)', async () => {
      const r = await req('POST', '/auth/refresh', {});
      assert.equal(r.status, 401);
    });

    /* --------------------------- token revocation ------------------------ */
    await test('logout revokes BOTH the access token and the refresh cookie', async () => {
      const session = (await login('emp@test.com')).data;
      // tokens work before logout
      assert.equal((await req('GET', `/employees/${report.id}`, { token: session.token })).status, 200);
      // logout bumps tokenVersion
      assert.equal((await req('POST', '/auth/logout', { token: session.token })).status, 200);
      // old access token no longer valid
      assert.equal((await req('GET', `/employees/${report.id}`, { token: session.token })).status, 401);
      // old refresh cookie no longer valid
      assert.equal((await req('POST', '/auth/refresh', { cookie: session.cookie })).status, 401);
    });

    /* ------------------------- salary change CRUD ------------------------ */
    let salaryChangeId = '';
    await test('manager can record a salary change for a report (201) and it applies', async () => {
      const r = await req('POST', `/employees/${report.id}/salary-changes`, {
        token: mgr.token,
        body: { newSalary: 1_500_000, changeType: 'RAISE', effectiveDate: '2025-04-01', reason: 'Annual raise' },
      });
      assert.equal(r.status, 201);
      salaryChangeId = r.data.data.id;
      const after = await req('GET', `/employees/${report.id}`, { token: admin.token });
      assert.equal(after.data.data.currentSalary, 1_500_000);
    });

    await test('salary above the 1B cap is rejected (400)', async () => {
      const r = await req('POST', `/employees/${report.id}/salary-changes`, {
        token: admin.token,
        body: { newSalary: 2_000_000_000, changeType: 'RAISE', effectiveDate: '2025-04-01' },
      });
      assert.equal(r.status, 400);
    });

    // The revocation test above logged the employee out (tokenVersion bump), so
    // these later employee-role checks need a fresh session.
    const emp2 = (await login('emp@test.com')).data;

    await test('employee cannot record a salary change for themselves (403)', async () => {
      const r = await req('POST', `/employees/${report.id}/salary-changes`, {
        token: emp2.token,
        body: { newSalary: 9_999_999, changeType: 'RAISE', effectiveDate: '2025-04-01' },
      });
      assert.equal(r.status, 403);
    });

    await test('deleting a salary change recomputes currentSalary (204)', async () => {
      const r = await req('DELETE', `/salary-changes/${salaryChangeId}`, { token: mgr.token });
      assert.equal(r.status, 204);
      const after = await req('GET', `/employees/${report.id}`, { token: admin.token });
      assert.notEqual(after.data.data.currentSalary, 1_500_000);
    });

    await test('deleting a nonexistent salary change is a 404', async () => {
      const r = await req('DELETE', '/salary-changes/nope-not-real', { token: admin.token });
      assert.equal(r.status, 404);
    });

    await test('salary recompute: back-dated + non-applied changes never corrupt currentSalary', async () => {
      const cur = async () => (await req('GET', `/employees/${other.id}`, { token: admin.token })).data.data.currentSalary;
      // newest applied base change sets it
      await req('POST', `/employees/${other.id}/salary-changes`, {
        token: admin.token,
        body: { newSalary: 2_000_000, changeType: 'RAISE', effectiveDate: '2025-06-01' },
      });
      assert.equal(await cur(), 2_000_000);
      // a BACK-DATED change must NOT overwrite the newer current salary
      await req('POST', `/employees/${other.id}/salary-changes`, {
        token: admin.token,
        body: { newSalary: 800_000, changeType: 'ADJUSTMENT', effectiveDate: '2024-01-01' },
      });
      assert.equal(await cur(), 2_000_000);
      // an explicitly non-applied change must NOT move current salary either
      await req('POST', `/employees/${other.id}/salary-changes`, {
        token: admin.token,
        body: { newSalary: 5_000_000, changeType: 'RAISE', effectiveDate: '2027-01-01', applyToEmployee: false },
      });
      assert.equal(await cur(), 2_000_000);
    });

    await test('logout revokes via the refresh cookie even without a live access token', async () => {
      await prisma.user.create({ data: { email: 'logout-test@test.com', passwordHash: pw, role: 'EMPLOYEE' } });
      const sess = (await login('logout-test@test.com')).data;
      // Log out sending ONLY the refresh cookie (no Authorization header) — simulates
      // an expired access token. Must still 200 and revoke server-side.
      const out = await req('POST', '/auth/logout', { cookie: sess.cookie });
      assert.equal(out.status, 200);
      assert.equal((await req('POST', '/auth/refresh', { cookie: sess.cookie })).status, 401);
      assert.equal((await req('GET', '/employees', { token: sess.token })).status, 401);
    });

    await test('register validates the employee link (400 missing / 409 already linked)', async () => {
      const missing = await req('POST', '/auth/register', {
        token: admin.token,
        body: { email: 'x1@test.com', password: 'password123', role: 'EMPLOYEE', employeeId: 'does-not-exist' },
      });
      assert.equal(missing.status, 400);
      const dup = await req('POST', '/auth/register', {
        token: admin.token,
        body: { email: 'x2@test.com', password: 'password123', role: 'EMPLOYEE', employeeId: report.id },
      });
      assert.equal(dup.status, 409); // report is already linked to emp@test.com
    });

    /* ---------------------------- departments ---------------------------- */
    let emptyDeptId = '';
    await test('admin can create a department (201); employee cannot (403)', async () => {
      const ok = await req('POST', '/departments', { token: admin.token, body: { name: 'Temp Dept' } });
      assert.equal(ok.status, 201);
      emptyDeptId = ok.data.data.id;
      const forbidden = await req('POST', '/departments', { token: emp2.token, body: { name: 'Nope Dept' } });
      assert.equal(forbidden.status, 403);
    });

    await test('deleting a department with members is blocked (400)', async () => {
      const r = await req('DELETE', `/departments/${dept.id}`, { token: admin.token });
      assert.equal(r.status, 400);
    });

    await test('deleting an empty department succeeds (204)', async () => {
      const r = await req('DELETE', `/departments/${emptyDeptId}`, { token: admin.token });
      assert.equal(r.status, 204);
    });

    /* ----------------------- query param validation ---------------------- */
    await test('invalid enum query params are rejected (400)', async () => {
      assert.equal((await req('GET', '/employees?status=BOGUS', { token: admin.token })).status, 400);
      assert.equal(
        (await req('GET', `/employees/${report.id}/performance-metrics?metricType=BOGUS`, { token: admin.token })).status,
        400,
      );
      assert.equal(
        (await req('GET', `/employees/${report.id}/learning-goals?status=BOGUS`, { token: admin.token })).status,
        400,
      );
      assert.equal(
        (await req('GET', `/employees/${report.id}/history?eventType=BOGUS`, { token: admin.token })).status,
        400,
      );
    });

    await test('unknown employee id is a 404, not a 500', async () => {
      const r = await req('GET', '/employees/totally-missing-id', { token: admin.token });
      assert.equal(r.status, 404);
    });

    /* ----------------------------- persistence --------------------------- */
    await test('writes are persisted to the database', async () => {
      const count = await prisma.employee.count();
      assert.equal(count, 3);
    });

    await test('CSV import enforces the 1B salary cap (valid row imports, over-cap row rejected)', async () => {
      const csv = [
        'employeeCode,firstName,lastName,email,jobTitle,currentSalary',
        'IMP1,Ima,Port,ima.port@test.com,Engineer,500000',
        'IMP2,Over,Cap,over.cap@test.com,Engineer,99999999999',
      ].join('\n');
      const r = await req('POST', '/employees/import', { token: admin.token, body: { csv } });
      assert.equal(r.status, 201);
      assert.equal(r.data.data.created, 1); // the in-bounds row imported
      assert.equal(r.data.data.failed, 1); // the >1B row rejected, not clamped/swallowed
      assert.ok(
        r.data.data.errors.some((e: { error: string }) => /cap/i.test(e.error)),
        'the over-cap row should report the cap error',
      );
    });

    /* ------------------- deep-logic audit regressions -------------------- */
    await test('financial-growth rejects a component above the 1B cap (400)', async () => {
      const r = await req('POST', `/employees/${report.id}/financial-growth`, {
        token: admin.token,
        body: { periodDate: '2025-03-01', baseSalary: 2_000_000_000 },
      });
      assert.equal(r.status, 400); // .max(1B) on baseSalary — no uncapped comp can slip in
    });

    await test('salary change honors the supplied currency (not a hardcoded one)', async () => {
      const r = await req('POST', `/employees/${report.id}/salary-changes`, {
        token: admin.token,
        body: { newSalary: 2_000_000, changeType: 'RAISE', effectiveDate: '2026-07-01', currency: 'USD', applyToEmployee: false },
      });
      assert.equal(r.status, 201);
      assert.equal(r.data.data.currency, 'USD'); // stored currency = caller's, not employee default
      const hist = await req('GET', `/employees/${report.id}/history`, { token: admin.token });
      assert.ok(
        hist.data.data.some((e: { eventType: string; title: string }) => e.eventType === 'SALARY_CHANGE' && e.title.includes('USD')),
        'the salary timeline event should be labelled in the supplied currency',
      );
    });

    await test('deleting a title-only promotion reverts level to the last LEVELED promotion', async () => {
      // A → leveled, B → title-only (null level), C → leveled; deleting C must revert
      // jobTitle to B but level to A (skipping B's null level), never to null.
      const mk = (toTitle: string, toLevel: string | undefined, effectiveDate: string) =>
        req('POST', `/employees/${report.id}/promotions`, { token: admin.token, body: { toTitle, toLevel, effectiveDate } });
      await mk('Staff Engineer', 'L5', '2025-01-01');
      await mk('Senior Staff', undefined, '2025-06-01'); // null toLevel = "no level change"
      const c = await mk('Principal Engineer', 'L7', '2025-09-01');
      assert.equal(c.status, 201);
      const before = await req('GET', `/employees/${report.id}`, { token: admin.token });
      assert.equal(before.data.data.level, 'L7');
      const del = await req('DELETE', `/promotions/${c.data.data.id}`, { token: admin.token });
      assert.equal(del.status, 204);
      const after = await req('GET', `/employees/${report.id}`, { token: admin.token });
      assert.equal(after.data.data.jobTitle, 'Senior Staff'); // reverts to newest remaining promotion
      assert.equal(after.data.data.level, 'L5'); // …but level to the newest LEVELED one (not null)
    });

    await test('MANAGER recent-activity hides salary figures; ADMIN sees them', async () => {
      // A far-future salary change guarantees a figure-bearing SALARY_CHANGE event at
      // the top of the (occurredAt-desc) activity feed.
      await req('POST', `/employees/${other.id}/salary-changes`, {
        token: admin.token,
        body: { newSalary: 7_000_000, changeType: 'RAISE', effectiveDate: '2030-01-01' },
      });
      const asMgr = (await req('GET', '/dashboard/overview', { token: mgr.token })).data.data.recentActivity;
      const mgrSalary = asMgr.filter((e: { eventType: string }) => e.eventType === 'SALARY_CHANGE');
      assert.ok(mgrSalary.length > 0, 'fixture should put a SALARY_CHANGE in the feed');
      assert.ok(
        mgrSalary.every((e: { title: string }) => e.title === 'Compensation updated'),
        'a MANAGER must never see a salary figure in the activity feed',
      );
      const asAdmin = (await req('GET', '/dashboard/overview', { token: admin.token })).data.data.recentActivity;
      assert.ok(
        asAdmin.some((e: { eventType: string; title: string }) => e.eventType === 'SALARY_CHANGE' && /\d/.test(e.title)),
        'an ADMIN still sees the actual figure',
      );
    });

    /* ------------------- pass-3 adversarial audit regressions ------------ */
    await test('financial-growth caps the DERIVED total (base+bonus+equity) at 1B', async () => {
      const r = await req('POST', `/employees/${report.id}/financial-growth`, {
        token: admin.token,
        // Each component is exactly the 1B cap, but the 3B sum must be rejected
        // (int4 overflow + the comp invariant) — the gap the prior audit missed.
        body: { periodDate: '2025-09-01', baseSalary: 1_000_000_000, bonus: 1_000_000_000, equity: 1_000_000_000 },
      });
      assert.equal(r.status, 400);
    });

    await test('change-password rejects reusing the current password (no forced-rotation bypass)', async () => {
      await prisma.user.create({ data: { email: 'samepw@test.com', passwordHash: pw, role: 'EMPLOYEE', mustChangePassword: true } });
      const sess = (await login('samepw@test.com')).data;
      const r = await req('POST', '/auth/change-password', {
        token: sess.token,
        body: { currentPassword: 'testpass123', newPassword: 'testpass123' },
      });
      assert.equal(r.status, 400); // can't clear the mustChange gate by "changing" to the same temp password
    });

    await test('a back-dated promotion does NOT clobber the current title/level (newest-change guard)', async () => {
      // report is 'Senior Staff' / L5 from the revert test above.
      const before = await req('GET', `/employees/${report.id}`, { token: admin.token });
      assert.equal(before.data.data.jobTitle, 'Senior Staff');
      assert.equal(before.data.data.level, 'L5');
      const r = await req('POST', `/employees/${report.id}/promotions`, {
        token: admin.token,
        body: { toTitle: 'Junior Engineer', toLevel: 'L1', effectiveDate: '2020-01-01' }, // back-dated
      });
      assert.equal(r.status, 201); // the promotion is still recorded…
      const after = await req('GET', `/employees/${report.id}`, { token: admin.token });
      assert.equal(after.data.data.jobTitle, 'Senior Staff'); // …but the live title/level are untouched
      assert.equal(after.data.data.level, 'L5');
    });

    await test('top performers: DRAFT excluded; MANAGER sees only reports, ADMIN sees org-wide', async () => {
      // Give a NON-report (other) a finalized review to prove manager scoping.
      const rev = await req('POST', `/employees/${other.id}/reviews`, {
        token: admin.token,
        body: { periodStart: '2025-01-01', periodEnd: '2025-12-31', overallRating: 5, status: 'SUBMITTED', competencies: [] },
      });
      assert.equal(rev.status, 201);

      const adminPerf = (await req('GET', '/dashboard/performance', { token: admin.token })).data.data;
      const reportRow = adminPerf.topPerformers.find((p: { id: string }) => p.id === report.id);
      assert.ok(reportRow, 'ADMIN sees the report in top performers');
      assert.equal(reportRow.avgRating, 4, 'DRAFT rating (3) excluded — only the finalized 4 counts');
      assert.ok(adminPerf.topPerformers.some((p: { id: string }) => p.id === other.id), 'ADMIN sees the non-report');

      const mgrPerf = (await req('GET', '/dashboard/performance', { token: mgr.token })).data.data;
      assert.ok(mgrPerf.topPerformers.some((p: { id: string }) => p.id === report.id), 'MANAGER sees their own report');
      assert.ok(
        !mgrPerf.topPerformers.some((p: { id: string }) => p.id === other.id),
        'MANAGER must NOT see a non-report individual rating (RBAC)',
      );
    });

    await test('malformed JSON body is a 400, not a 500', async () => {
      const res = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{ this is not valid json ]',
      });
      assert.equal(res.status, 400); // body-parser SyntaxError honored, not mislabeled as a server error
    });

    await test('byEmploymentType counts ACTIVE only (sum never exceeds active headcount)', async () => {
      // Terminate one employee, then the employment-type breakdown must still sum to
      // exactly the ACTIVE headcount — never counting the terminated row.
      await prisma.employee.update({ where: { id: other.id }, data: { status: 'TERMINATED' } });
      const ov = (await req('GET', '/dashboard/overview', { token: admin.token })).data.data;
      assert.ok(ov.headcount.terminated >= 1, 'fixture should have a terminated employee');
      const typeSum = ov.byEmploymentType.reduce((a: number, t: { count: number }) => a + t.count, 0);
      assert.equal(typeSum, ov.headcount.active); // pie total === active KPI, not all-status
    });

    /* ------------------- pass-4 adversarial audit regressions ------------ */
    await test('avatarUrl rejects non-http(s) schemes (javascript:/data:), accepts https', async () => {
      const bad = await req('PATCH', `/employees/${report.id}`, { token: admin.token, body: { avatarUrl: 'javascript:alert(1)' } });
      assert.equal(bad.status, 400); // zod url protocol filter blocks the XSS-y scheme
      const data = await req('PATCH', `/employees/${report.id}`, { token: admin.token, body: { avatarUrl: 'data:text/html,<script>1</script>' } });
      assert.equal(data.status, 400);
      const ok = await req('PATCH', `/employees/${report.id}`, { token: admin.token, body: { avatarUrl: 'https://example.com/a.png' } });
      assert.equal(ok.status, 200);
    });

    await test('employee email is normalized to lowercase on create', async () => {
      const r = await req('POST', '/employees', {
        token: admin.token,
        body: { employeeCode: 'CASE1', firstName: 'Mixed', lastName: 'Case', email: 'Mixed.Case@Example.COM', hireDate: '2025-01-01', jobTitle: 'Engineer' },
      });
      assert.equal(r.status, 201);
      assert.equal(r.data.data.email, 'mixed.case@example.com');
    });

    await test('terminating an employee stamps terminationDate AND revokes their login', async () => {
      // Fresh employee + linked login so we don't disturb the shared fixtures.
      const e = await prisma.employee.create({
        data: { employeeCode: 'TERM1', firstName: 'Tia', lastName: 'Term', email: 'tia.term@test.com', hireDate: new Date('2022-01-01'), jobTitle: 'Engineer', departmentId: dept.id },
      });
      await prisma.user.create({ data: { email: 'tia@test.com', passwordHash: pw, role: 'EMPLOYEE', employeeId: e.id } });
      assert.equal((await login('tia@test.com')).status, 200); // can log in before

      const term = await req('PATCH', `/employees/${e.id}`, { token: admin.token, body: { status: 'TERMINATED' } });
      assert.equal(term.status, 200);
      assert.ok(term.data.data.terminationDate, 'terminationDate is stamped on termination'); // (h)
      assert.equal((await login('tia@test.com')).status, 401); // login revoked (isActive=false) — (g)

      // Reinstating restores access and clears the date.
      const back = await req('PATCH', `/employees/${e.id}`, { token: admin.token, body: { status: 'ACTIVE' } });
      assert.equal(back.status, 200);
      assert.equal(back.data.data.terminationDate, null);
      assert.equal((await login('tia@test.com')).status, 200);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
    cleanupDbFiles();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  cleanupDbFiles();
  process.exit(1);
});
