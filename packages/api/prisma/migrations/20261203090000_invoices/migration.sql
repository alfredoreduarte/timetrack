-- Invoices: who they're from (per account) and to (per project), and the
-- issued invoices themselves. Additive only: nullable columns, a new table.
ALTER TABLE "users" ADD COLUMN "invoice_details" TEXT;
ALTER TABLE "projects" ADD COLUMN "bill_to" TEXT;

CREATE TABLE "invoices" (
    "id" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "number" TEXT NOT NULL,
    "issue_date" TEXT NOT NULL,
    "due_date" TEXT,
    "period_start" TIMESTAMP(3) NOT NULL,
    "period_end" TIMESTAMP(3) NOT NULL,
    "timezone" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "project_name" TEXT NOT NULL,
    "from_details" TEXT NOT NULL,
    "bill_to" TEXT NOT NULL,
    "notes" TEXT,
    "lines" JSONB NOT NULL,
    "ai_usage" JSONB,
    "disclosure" JSONB NOT NULL DEFAULT '[]',
    "billed_seconds" INTEGER NOT NULL,
    "total" DOUBLE PRECISION NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'issued',
    "paid_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "user_id" TEXT NOT NULL,
    "project_id" TEXT,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "invoices_user_id_sequence_key" ON "invoices"("user_id", "sequence");
CREATE UNIQUE INDEX "invoices_user_id_number_key" ON "invoices"("user_id", "number");
CREATE INDEX "invoices_project_id_idx" ON "invoices"("project_id");

ALTER TABLE "invoices" ADD CONSTRAINT "invoices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;
