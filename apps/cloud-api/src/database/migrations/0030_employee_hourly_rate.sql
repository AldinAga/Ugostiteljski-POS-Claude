-- Phase C2 (labor/shift reports): optional hourly wage per employee, so the
-- shift labor report can show a cost figure (hours * rate) alongside hours,
-- lateness and overtime. Nullable and no default -- an employee with no rate
-- on file must show as "unknown cost" in the report, never as free labor.

ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "hourly_rate_minor" integer;
