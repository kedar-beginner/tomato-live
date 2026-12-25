-- Run through the migration runner. PostGIS is already available in the local image.
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE actors (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
    home geography(Point, 4326),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (role <> 'restaurant' OR home IS NOT NULL),
    UNIQUE (id, role)
);

-- A rider's capacity equals the number of provisioned rows.
-- Create these once during registration, never during dispatch.
CREATE TABLE rider_slots (
    rider_id uuid NOT NULL,
    slot_no integer CHECK (slot_no > 0),
    rider_role text GENERATED ALWAYS AS ('rider'::text) STORED,
    PRIMARY KEY (rider_id, slot_no),
    FOREIGN KEY (rider_id, rider_role) REFERENCES actors (id, role)
);

CREATE TABLE positions (
    rider_id uuid PRIMARY KEY,
    point geography(Point, 4326) NOT NULL,
    seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    rider_role text GENERATED ALWAYS AS ('rider'::text) STORED,
    FOREIGN KEY (rider_id, rider_role) REFERENCES actors (id, role)
);
CREATE INDEX positions_geo ON positions USING gist (point);

CREATE TABLE orders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id uuid NOT NULL,
    restaurant_id uuid NOT NULL,
    customer_role text GENERATED ALWAYS AS ('customer'::text) STORED,
    restaurant_role text GENERATED ALWAYS AS ('restaurant'::text) STORED,
    destination geography(Point, 4326) NOT NULL,
    total integer NOT NULL CHECK (total > 0), -- minor currency units
    status text NOT NULL DEFAULT 'PLACED' CHECK (status IN
        ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
    idem_key text NOT NULL CHECK (length(btrim(idem_key)) BETWEEN 1 AND 200),
    original_body jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (customer_id, customer_role) REFERENCES actors (id, role),
    FOREIGN KEY (restaurant_id, restaurant_role) REFERENCES actors (id, role),
    CONSTRAINT one_creation_per_key UNIQUE (customer_id, idem_key),
    UNIQUE (id, total)
);
CREATE INDEX orders_by_restaurant ON orders (restaurant_id, status, created_at);

-- Mock provider supports one full successful payment per order.
CREATE TABLE payments (
    event_id text PRIMARY KEY,
    order_id uuid NOT NULL UNIQUE,
    amount integer NOT NULL,
    paid_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT payment_matches_total FOREIGN KEY (order_id, amount) REFERENCES orders (id, total)
);

-- One durable wakeup per order, used for matching, retry or expiry.
CREATE TABLE jobs (
    order_id uuid PRIMARY KEY REFERENCES orders,
    due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);
CREATE INDEX jobs_due ON jobs (due_at, order_id);

CREATE TABLE offers (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL REFERENCES orders,
    rider_id uuid NOT NULL,
    slot_no integer NOT NULL,
    state text NOT NULL DEFAULT 'PENDING' CHECK (state IN
        ('PENDING','ASSIGNED','EXPIRED','CANCELLED','COMPLETED')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 seconds',
    CONSTRAINT existing_slot FOREIGN KEY (rider_id, slot_no) REFERENCES rider_slots
);

-- The expiry worker explicitly transitions PENDING to EXPIRED to release the slot.
-- Acceptance must also check the clock under the order lock.
CREATE UNIQUE INDEX one_live_offer_per_order ON offers (order_id)
    WHERE state IN ('PENDING','ASSIGNED');
CREATE UNIQUE INDEX one_live_offer_per_slot ON offers (rider_id, slot_no)
    WHERE state IN ('PENDING','ASSIGNED');
CREATE INDEX offer_history ON offers (order_id, rider_id, expires_at);

CREATE TABLE order_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES orders,
    kind text NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX event_timeline ON order_events (order_id, id);
