-- Validation only establishes that existing rows satisfy already-enforced constraints.
-- Retain that proof until rolling back the expand migration drops the constraints.
select 1;
