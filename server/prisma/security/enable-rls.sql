-- Optional defense-in-depth hardening: enable Row Level Security on every app table.
--
-- WHY IT'S SAFE: these tables are owned by the `peoplehub` role, which the Express
-- API connects as. A table owner BYPASSES its own RLS (we do NOT use FORCE), so the
-- app keeps full access. With RLS enabled and no policies, the public `anon` /
-- `authenticated` roles are denied — so even a future accidental
-- `GRANT ... TO anon` could not leak salary/PII through Supabase's auto REST API.
--
-- Today the data is already protected because anon has no table grants (a probe of
-- /rest/v1/Employee returns 401). This is the second lock.
--
-- HOW TO APPLY (one of):
--   • Supabase dashboard → SQL Editor → paste this file → Run
--   • psql "<SUPABASE_DB_URL>" -f server/prisma/security/enable-rls.sql
--
-- Prisma `db push` does not manage RLS, so it will neither apply nor revert this.

ALTER TABLE "User"                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Employee"              ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Department"            ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SalaryChange"          ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PerformanceReview"     ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PerformanceMetric"     ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Promotion"             ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FinancialGrowthMetric" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CareerGrowthMilestone" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LearningGoal"          ENABLE ROW LEVEL SECURITY;
ALTER TABLE "HistoryEvent"          ENABLE ROW LEVEL SECURITY;

-- Verify afterward:
--   SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname='public' ORDER BY 1;
