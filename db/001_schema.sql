CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  home geography(Point,4326) NOT NULL,
  capacity int NOT NULL DEFAULT 0 CHECK (capacity BETWEEN 0 AND 10),
  CHECK ((role = 'rider') = (capacity > 0))
);

-- A ping only replaces this small row. Never lock or update an order for a ping.
CREATE TABLE positions (
  rider_id uuid PRIMARY KEY REFERENCES actors,
  point geography(Point,4326) NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp()
) WITH (fillfactor=75);
CREATE INDEX positions_geo ON positions USING gist(point);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market uuid NOT NULL,
  customer_id uuid NOT NULL REFERENCES actors,
  restaurant_id uuid NOT NULL REFERENCES actors,
  rider_id uuid REFERENCES actors,
  idempotency_key text NOT NULL,
  fingerprint text NOT NULL,
  items jsonb NOT NULL,
  total numeric(12,2) NOT NULL CHECK (total > 0),
  pickup geography(Point,4326) NOT NULL,
  dropoff geography(Point,4326) NOT NULL,
  status text NOT NULL DEFAULT 'PLACED' CHECK (status IN
    ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz,
  UNIQUE (customer_id, idempotency_key),
  CHECK (paid_at IS NOT NULL OR status IN ('PLACED','CANCELLED')),
  CHECK (rider_id IS NOT NULL OR status NOT IN ('PICKED_UP','DELIVERED'))
);
CREATE INDEX by_rider ON orders(rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX by_customer ON orders(customer_id, created_at DESC);
CREATE TABLE payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES orders,
  amount numeric(12,2) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Each row represents one physical slot. Minted once when provisioning a rider.
-- Both offers and active deliveries occupy a slot. The order is globally unique.
CREATE TABLE slots (
  rider_id uuid NOT NULL REFERENCES actors,
  slot_no int NOT NULL CHECK (slot_no > 0),
  order_id uuid UNIQUE REFERENCES orders,
  PRIMARY KEY (rider_id, slot_no)
);
CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES actors,
  order_id uuid NOT NULL REFERENCES orders,
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','ACCEPTED','EXPIRED','CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 seconds'
);
CREATE UNIQUE INDEX one_live_offer ON offers(order_id) WHERE state IN ('OPEN','ACCEPTED');
CREATE INDEX inbox ON offers(rider_id,expires_at) WHERE state='OPEN';
CREATE INDEX attempt_history ON offers(order_id,rider_id,expires_at DESC);

-- Transactional queue. The hosted broker is a wake-up signal, not the lock.
CREATE TABLE dispatch_jobs (
  order_id uuid PRIMARY KEY REFERENCES orders,
  market uuid NOT NULL,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  misses int NOT NULL DEFAULT 0,
  waiting boolean NOT NULL DEFAULT true
);
CREATE INDEX jobs_due ON dispatch_jobs(due_at);
CREATE INDEX jobs_market ON dispatch_jobs(market,due_at);

CREATE TABLE order_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders,
  status text NOT NULL,
  rider_id uuid,
  paid boolean NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_timeline ON order_events(order_id,seq);
CREATE FUNCTION record_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO order_events(order_id,status,rider_id,paid)
    VALUES (NEW.id,NEW.status,NEW.rider_id,NEW.paid_at IS NOT NULL);
  RETURN NEW;
END $$;
CREATE TRIGGER order_change AFTER INSERT OR UPDATE OF status, paid_at, rider_id
  ON orders FOR EACH ROW EXECUTE FUNCTION record_change();

CREATE TABLE rate_limits (
  key text PRIMARY KEY,
  bucket bigint NOT NULL,
  hits int NOT NULL
);
