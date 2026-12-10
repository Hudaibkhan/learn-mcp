-- 0001: the sales spreadsheet exactly as a customer sends it.
--
-- One row per spreadsheet line. This table is DELIBERATELY badly designed —
-- it is the "before" picture the whole step exists to fix:
--
--   * the customer's name, email and city are repeated on every line they
--     appear on (a customer who moves gets half-updated rows),
--   * the product's name, category and price are repeated on every line
--     (a rename or price change reaches only some rows),
--   * a few lines put SEVERAL products into one cell (`bundle`), which
--     breaks first normal form outright.
--
-- The data is deterministic on purpose: same file, same rows, on every
-- database. Predict a query's answer before you run it (step prompt).
--
-- Dates: 2026-01-01 .. 2026-11-30, 4 orders a day. Two planted mid-year
-- facts, both realistic spreadsheet events that normalization must survive:
--   * B-200 rose 600 → 680 on 2026-07-01 (old orders keep the old price),
--   * C-300 was renamed on 2026-06-01 (the flat table keeps BOTH names).

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  org_id         text        NOT NULL,
  order_id       int         NOT NULL,
  line_no        int         NOT NULL,
  order_date     date        NOT NULL,
  -- Repeated facts: these belong to the CUSTOMER, not to this line.
  customer_name  text        NOT NULL,
  customer_email text        NOT NULL,
  customer_city  text        NOT NULL,
  -- Repeated facts: these belong to the PRODUCT, not to this line.
  product_sku    text,
  product_name   text,
  category_name  text,
  unit_price     numeric(10, 2),
  quantity       int,
  -- Several products in ONE cell — the first-normal-form violation:
  -- 'A-100:2,D-400:1' means A-100 twice and D-400 once.
  bundle         text,

  PRIMARY KEY (org_id, order_id, line_no),

  -- Exactly ONE of the two shapes on every row: either a single product in
  -- its own columns, or several products packed into `bundle` (with the
  -- quantities inside the cell, so `quantity` is empty for those rows).
  CHECK ((bundle IS NULL) <> (product_sku IS NULL)),
  CHECK ((product_sku IS NULL) = (product_name IS NULL)),
  CHECK ((product_sku IS NULL) = (category_name IS NULL)),
  CHECK ((product_sku IS NULL) = (unit_price IS NULL)),
  CHECK ((bundle IS NULL) = (quantity IS NOT NULL)),
  -- The cell must look like 'SKU:qty,SKU:qty' — garbage in one cell is
  -- exactly the kind of mess a spreadsheet allows and a database refuses.
  CHECK (
    bundle IS NULL
    OR bundle ~ '^[A-Z]-[0-9]{3}:[0-9]+(,[A-Z]-[0-9]{3}:[0-9]+)*$'
  ),
  CHECK (quantity IS NULL OR quantity > 0),
  CHECK (unit_price IS NULL OR unit_price >= 0)
);

-- Scoped reads ("this company's orders", "this customer's lines") are what
-- every tool runs; index the columns they filter on, from the company out.
CREATE INDEX flat_sales_org_date
  ON staging.flat_sales (org_id, order_date);
CREATE INDEX flat_sales_org_customer
  ON staging.flat_sales (org_id, customer_email);

INSERT INTO staging.flat_sales (
  org_id, order_id, line_no, order_date,
  customer_name, customer_email, customer_city,
  product_sku, product_name, category_name, unit_price, quantity, bundle
)
WITH products (idx, sku, name, category, price) AS (
  VALUES
    (0, 'A-100', 'Chai Leaf 500g',        'Beverages', 450.00),
    (1, 'A-101', 'Ketta Green Tea 250g',  'Beverages', 380.00),
    (2, 'B-200', 'Nimbus Cola 1.5L',      'Beverages', 600.00),
    (3, 'B-201', 'Fresh Lime Soda 500ml', 'Beverages', 220.00),
    (4, 'C-300', 'Classic Cola 1.5L',     'Beverages', 620.00),
    (5, 'D-400', 'Namkeen Mix 200g',      'Snacks',    180.00),
    (6, 'D-401', 'Chilli Chips 120g',     'Snacks',    150.00),
    (7, 'E-500', 'Dishwash Liquid 750ml', 'Household', 540.00)
),
customers (idx, name, email, city) AS (
  VALUES
    (0, 'Karachi Foods',         'orders@karachifoods.pk',     'Karachi'),
    (1, 'Lahore Bazaar',         'sales@lahorebazaar.pk',      'Lahore'),
    (2, 'Islamabad Mart',        'hello@islamabadmart.pk',     'Islamabad'),
    (3, 'Peshawar Traders',      'buy@peshawartraders.pk',     'Peshawar'),
    (4, 'Quetta Supply Co',      'info@quettasupply.pk',       'Quetta'),
    (5, 'Multan Wholesale',      'contact@multanwholesale.pk', 'Multan'),
    (6, 'Faisalabad Grocers',    'team@faisalabadgrocers.pk',  'Faisalabad'),
    (7, 'Rawalpindi Retail',     'shop@rawalpindiretail.pk',   'Rawalpindi'),
    (8, 'Sialkot Exports',       'orders@sialkotexports.pk',   'Sialkot'),
    (9, 'Hyderabad Distributors','hi@hyderabaddist.pk',        'Hyderabad')
),
orders AS (
  -- order_id counts up across the year: 4 orders every day, unique.
  -- Offsets 0..333 = 2026-01-01 .. 2026-11-30 (334 days), all integer
  -- arithmetic so the types stay obvious.
  SELECT
    (day_offset * 4 + seq + 1) AS order_id,
    DATE '2026-01-01' + day_offset AS order_date,
    mod(day_offset * 4 + seq + 1, 10) AS customer_idx
  FROM generate_series(0, 333) AS day_offset,
       LATERAL generate_series(0, 3) AS seq
),
lines AS (
  -- 1–3 lines per order; line 1 of every 17th order is a bundle below.
  SELECT o.order_id, o.order_date, o.customer_idx, ln AS line_no
  FROM orders o, LATERAL generate_series(1, 1 + mod(o.order_id, 3)) AS ln
)
SELECT
  'demo-stockroom',
  l.order_id,
  l.line_no,
  l.order_date,
  c.name, c.email, c.city,
  -- Bundle rows leave the single-product columns empty (the CHECKs enforce
  -- exactly one shape); normal rows carry the product's repeated facts.
  CASE WHEN b.bundle_cell IS NULL THEN p.sku END,
  CASE
    WHEN b.bundle_cell IS NULL AND p.sku = 'C-300'
         AND l.order_date >= DATE '2026-06-01'
      THEN 'Classic Cola Zero 1.5L'   -- renamed mid-year
    WHEN b.bundle_cell IS NULL THEN p.name
  END,
  CASE WHEN b.bundle_cell IS NULL THEN p.category END,
  CASE
    WHEN b.bundle_cell IS NULL AND p.sku = 'B-200'
         AND l.order_date >= DATE '2026-07-01'
      THEN 680.00                     -- price rose mid-year
    WHEN b.bundle_cell IS NULL THEN p.price
  END,
  CASE WHEN b.bundle_cell IS NULL THEN 1 + mod(l.order_id + l.line_no, 4) END,
  b.bundle_cell
FROM lines l
JOIN customers c ON c.idx = l.customer_idx
JOIN products p ON p.idx = mod(l.order_id * 7 + l.line_no * 13, 8)
CROSS JOIN LATERAL (
  SELECT CASE
    WHEN mod(l.order_id, 17) = 0 AND l.line_no = 1 THEN
      CASE mod(l.order_id, 51)
        WHEN 0  THEN 'A-100:2,D-400:1'
        WHEN 17 THEN 'B-201:3,D-401:2'
        WHEN 34 THEN 'A-101:1,E-500:1'
      END
  END AS bundle_cell
) b;
