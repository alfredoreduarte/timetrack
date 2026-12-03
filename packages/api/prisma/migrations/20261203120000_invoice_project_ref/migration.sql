-- Which client's work an invoice bills, kept through project renames and
-- deletion (project_id is set to NULL when the project is deleted).
ALTER TABLE "invoices" ADD COLUMN "project_ref" TEXT;
UPDATE "invoices" SET "project_ref" = COALESCE("project_id", "id");
ALTER TABLE "invoices" ALTER COLUMN "project_ref" SET NOT NULL;
CREATE INDEX "invoices_user_id_project_ref_idx" ON "invoices"("user_id", "project_ref");
