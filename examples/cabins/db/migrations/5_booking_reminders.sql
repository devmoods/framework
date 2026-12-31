-- Leave reminder_sent_at out so marking a reminder can use a heap-only update.
CREATE INDEX bookings_confirmed_check_in ON bookings (check_in)
  WHERE status = 'confirmed';

-- ROLLBACK --

DROP INDEX bookings_confirmed_check_in;
