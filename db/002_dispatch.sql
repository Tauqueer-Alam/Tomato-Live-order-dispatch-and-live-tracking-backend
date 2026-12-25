-- Both the managed queue consumer and the standalone worker invoke this routine.
-- Lock order first everywhere (offer acceptance, cancellation and expiry included).
CREATE FUNCTION dispatch_one(target uuid) RETURNS timestamptz LANGUAGE plpgsql AS $$
DECLARE
  o orders;
  job dispatch_jobs;
  candidate slots;
  deadline timestamptz;
  radius_m integer := 5000;
BEGIN
  SELECT * INTO o FROM orders WHERE id=target FOR UPDATE;
  SELECT * INTO job FROM dispatch_jobs WHERE order_id=target FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF o.status <> 'READY' OR o.rider_id IS NOT NULL THEN
    DELETE FROM dispatch_jobs WHERE order_id=target;
    RETURN NULL;
  END IF;
  IF job.due_at > clock_timestamp() THEN RETURN job.due_at; END IF;

  UPDATE offers SET state='EXPIRED'
    WHERE order_id=target AND state='OPEN' AND expires_at <= clock_timestamp();
  IF FOUND THEN UPDATE slots SET order_id=NULL WHERE order_id=target; END IF;

  SELECT expires_at INTO deadline FROM offers WHERE order_id=target AND state='OPEN';
  IF NOT FOUND THEN
    -- Widen the pickup radius when 10+ orders are waiting or this one aged.
    IF o.ready_at < now() - interval '45 seconds' OR EXISTS (
      SELECT 1 FROM dispatch_jobs WHERE market=o.market AND waiting OFFSET 9
    ) THEN radius_m := 10000; END IF;

    SELECT s.* INTO candidate
    FROM positions p JOIN slots s ON s.rider_id=p.rider_id
    JOIN actors a ON a.id=p.rider_id
    WHERE a.market=o.market AND s.order_id IS NULL
      AND p.seen_at > clock_timestamp() - interval '60 seconds'
      AND ST_DWithin(p.point,o.pickup,radius_m)
      AND NOT EXISTS (
        SELECT 1 FROM offers h WHERE h.order_id=target AND h.rider_id=s.rider_id
          AND h.state='EXPIRED' AND h.expires_at > now() - interval '90 seconds'
      )
    ORDER BY p.point <-> o.pickup, s.slot_no, s.rider_id
    LIMIT 1 FOR UPDATE OF s SKIP LOCKED;

    IF FOUND THEN
      UPDATE slots SET order_id=target
        WHERE rider_id=candidate.rider_id AND slot_no=candidate.slot_no;
      INSERT INTO offers (order_id,rider_id) VALUES (target,candidate.rider_id)
        RETURNING expires_at INTO deadline;
    END IF;
  END IF;

  UPDATE dispatch_jobs SET
    waiting = deadline IS NULL,
    misses = CASE WHEN deadline IS NULL THEN misses+1 ELSE 0 END,
    due_at = coalesce(deadline,clock_timestamp() +
      CASE WHEN misses < 5 THEN interval '2 seconds'
           WHEN misses < 15 THEN interval '5 seconds'
           WHEN misses < 30 THEN interval '15 seconds'
           ELSE interval '2 minutes' END)
    WHERE order_id=target RETURNING due_at INTO deadline;
  RETURN deadline;
END $$;
