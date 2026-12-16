-- The price table version a timer's stored cost was computed with (null:
-- before versions existed, so it's re-priced on read and by the repricer).
ALTER TABLE "timers" ADD COLUMN "cost_priced_as" TEXT;
