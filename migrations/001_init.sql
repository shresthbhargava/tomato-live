CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role        text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id   uuid PRIMARY KEY REFERENCES users(id),
  lat  double precision NOT NULL,
  lng  double precision NOT NULL,
  avg_prep_minutes int NOT NULL DEFAULT 12
);

-- active_orders is maintained in the same transaction that assigns / releases an order.
-- The CHECK makes "more than capacity" impossible even if application code has a bug.
CREATE TABLE IF NOT EXISTS riders (
  id             uuid PRIMARY KEY REFERENCES users(id),
  capacity       int  NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 5),
  active_orders  int  NOT NULL DEFAULT 0,
  online         boolean NOT NULL DEFAULT false,
  last_seen_at   timestamptz,
  CONSTRAINT riders_capacity_ck CHECK (active_orders >= 0 AND active_orders <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES restaurants(id),
  rider_id        uuid REFERENCES riders(id),
  status          text NOT NULL CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','REFUND_PENDING')),
  items           jsonb NOT NULL,
  total           numeric(10,2) NOT NULL CHECK (total >= 0),
  pickup_lat      double precision NOT NULL,
  pickup_lng      double precision NOT NULL,
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  dispatch_attempts int NOT NULL DEFAULT 0,
  cancel_reason   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  paid_at         timestamptz,
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  promised_at     timestamptz NOT NULL DEFAULT now() + interval '35 minutes',
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status);
CREATE INDEX IF NOT EXISTS orders_rider_idx ON orders(rider_id) WHERE rider_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id  uuid NOT NULL REFERENCES users(id),
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid REFERENCES orders(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_role  text,
  actor_id    uuid,
  data        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events(order_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  attempt      int  NOT NULL,
  distance_km  double precision,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- At most one live offer per order, and at most one accepted offer per order: DB-level guarantees.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_order ON offers(order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted_per_order ON offers(order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers(rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_pending_expiry ON offers(expires_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,           -- provider event id: replay of the same id is a no-op
  type        text NOT NULL,
  order_id    uuid,
  amount      numeric(10,2),
  result      text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
