-- The highest invoice number ever issued per account, so deleting the newest
-- invoice never frees its number. Additive: a column with a default.
ALTER TABLE "users" ADD COLUMN "last_invoice_sequence" INTEGER NOT NULL DEFAULT 0;
