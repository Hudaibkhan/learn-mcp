-- 0004: THIRD NORMAL FORM — no fact may depend on another NON-KEY column.
--
-- Rule: each fact is stored once, in the table it describes. A column that
-- hangs off another non-key column (product_name hanging off product_sku)
-- means a rename or a price change must be repeated in many rows — and
-- reaching only some of them is the update anomaly.
--
-- The exact columns that break it, in staging.lines_2nf and
-- staging.orders_2nf:
--   * product_name, category_name depend on product_sku (not the key),
--   * customer_city depends on customer_email (not the key).
--
-- So the facts move to the tables they describe: customers, categories,
-- products — and orders/order_items point at them BY KEY. Every key and
-- every foreign key carries org_id (the company from the verified token),
-- so no row can ever point at another company's row (book lesson 19.7).
--
-- ONE DELIBERATE EXCEPTION: order_items.unit_price keeps the price agreed
-- at sale time even though the price "belongs" to the product — the copy
-- on purpose. When products.list_price changes, yesterday's invoices must
-- not change with it.

-- ── customers: one row per customer, city stored once ────────────────────
CREATE TABLE customers (
  org_id      text   NOT NULL,
  customer_id bigint NOT NULL,
  name        text   NOT NULL,
  email       text   NOT NULL,
  city        text   NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  -- One row per customer per company; a second row with the same email
  -- would be the update anomaly creeping back in.
  UNIQUE (org_id, email),
  CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  CHECK (name <> '' AND city <> '' AND org_id <> '')
);

-- The customer's facts as of their MOST RECENT order: if the flat sheet
-- disagreed with itself (a moved customer whose rows were half-updated),
-- normalization forces a decision — the newest fact wins. The window
-- assigns each distinct customer a per-company id.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT
  org_id,
  dense_rank() OVER (PARTITION BY org_id ORDER BY email)::bigint AS customer_id,
  name, email, city
FROM (
  SELECT DISTINCT ON (org_id, customer_email)
    org_id,
    customer_name  AS name,
    customer_email AS email,
    customer_city  AS city
  FROM staging.orders_2nf
  ORDER BY org_id, customer_email, order_date DESC, order_id DESC
) latest_fact_per_customer;

-- ── categories: one row per product category ─────────────────────────────
CREATE TABLE categories (
  org_id text NOT NULL,
  name   text NOT NULL,
  PRIMARY KEY (org_id, name),
  CHECK (name <> '' AND org_id <> '')
);

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category_name
FROM staging.lines_2nf;

-- ── products: one row per product, current name/price stored once ────────
CREATE TABLE products (
  org_id        text           NOT NULL,
  sku           text           NOT NULL,
  name          text           NOT NULL,
  category_name text           NOT NULL,
  -- The CURRENT catalog price. Historical prices live on order_items.
  list_price    numeric(10, 2) NOT NULL,
  PRIMARY KEY (org_id, sku),
  UNIQUE (org_id, name),
  CHECK (list_price > 0 AND name <> '' AND sku <> ''),
  -- A product always sits in a category of the SAME company: org_id is in
  -- the foreign key, so cross-company pointers are impossible by shape.
  FOREIGN KEY (org_id, category_name)
    REFERENCES categories (org_id, name)
);

-- The product's facts as of its most recent sale: that row carries the
-- post-rename name ('Classic Cola Zero 1.5L') and the post-increase price
-- (680.00) — one current truth per product, instead of two names spread
-- across the year. order_date lives on orders_2nf, so the line table joins
-- it: "most recent sale" means the ORDER's date, not the line's own.
INSERT INTO products (org_id, sku, name, category_name, list_price)
SELECT org_id, product_sku, product_name, category_name, unit_price
FROM (
  SELECT
    l.org_id, l.product_sku, l.product_name, l.category_name, l.unit_price,
    row_number() OVER (
      PARTITION BY l.org_id, l.product_sku
      ORDER BY o.order_date DESC, l.order_id DESC, l.line_no DESC, l.item_no DESC
    ) AS newest
  FROM staging.lines_2nf l
  JOIN staging.orders_2nf o
    ON o.org_id = l.org_id AND o.order_id = l.order_id
) latest_sale_per_product
WHERE newest = 1;

-- ── orders: one row per order, pointing at its customer by key ───────────
CREATE TABLE orders (
  org_id      text   NOT NULL,
  order_id    int    NOT NULL,
  order_date  date   NOT NULL,
  customer_id bigint NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES customers (org_id, customer_id),
  CHECK (org_id <> '')
);

INSERT INTO orders (org_id, order_id, order_date, customer_id)
SELECT o.org_id, o.order_id, o.order_date, c.customer_id
FROM staging.orders_2nf o
JOIN customers c
  ON c.org_id = o.org_id
 AND c.email = o.customer_email;

-- ── order_items: one row per product on an order ─────────────────────────
CREATE TABLE order_items (
  org_id     text           NOT NULL,
  order_id   int            NOT NULL,
  line_no    int            NOT NULL,
  item_no    int            NOT NULL,
  sku        text           NOT NULL,
  quantity   int            NOT NULL,
  -- THE COPY ON PURPOSE: what was actually charged for this line, frozen.
  -- products.list_price will move with the catalog; this never does.
  unit_price numeric(10, 2) NOT NULL,
  PRIMARY KEY (org_id, order_id, line_no, item_no),
  -- Both foreign keys carry org_id: a line can reference only its own
  -- company's order and its own company's product.
  FOREIGN KEY (org_id, order_id)
    REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, sku)
    REFERENCES products (org_id, sku),
  CHECK (quantity > 0 AND unit_price >= 0 AND org_id <> '')
);

INSERT INTO order_items (
  org_id, order_id, line_no, item_no, sku, quantity, unit_price
)
SELECT
  org_id, order_id, line_no, item_no, product_sku, quantity, unit_price
FROM staging.lines_2nf;

-- Scoped reads, from the company out — the same access pattern every tool
-- uses: "this company's orders in this month", "this company's lines for
-- this product".
CREATE INDEX orders_org_date ON orders (org_id, order_date);
CREATE INDEX order_items_org_sku ON order_items (org_id, sku);
CREATE INDEX order_items_org_order ON order_items (org_id, order_id);
