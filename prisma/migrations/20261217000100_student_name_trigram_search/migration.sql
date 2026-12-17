-- Support token substring search on the already-normalized Arabic name while
-- retaining the tenant B-tree index for tenant scoping and bitmap index plans.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "students_normalizedName_trgm_idx"
  ON "students" USING GIN ("normalizedName" gin_trgm_ops);
