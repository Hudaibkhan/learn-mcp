-- 0003: SECOND NORMAL FORM — no fact may depend on only PART of the key.
--
-- Rule: in a table with a composite key, every other column must depend on
-- the WHOLE key. A column that depends on part of it duplicates facts and
-- causes update anomalies.
--
-- The exact columns that break it, in staging.flat_sales_1nf (key =
-- org_id, order_id, line_no, item_no):
--   * order_date, customer_name, customer_email, customer_city depend on
--     (org_id, order_id) ONLY — part of the key. Update a customer's city
--     on one line and the other lines of the same order still disagree.
--
-- So the customer/order facts move to ONE row per order (orders_2nf), and
-- the line facts stay in the line table (lines_2nf). What REMAINS in
-- lines_2nf — product_name depending on product_sku, which is not the key —
-- is a THIRD normal form violation, fixed by the next migration.

CREATE TABLE staging.orders_2nf (
  org_id         text   NOT NULL,
  order_id       int    NOT NULL,
  order_date     date   NOT NULL,
  customer_name  text   NOT NULL,
  customer_email text   NOT NULL,
  customer_city  text   NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE staging.lines_2nf (
  org_id         text           NOT NULL,
  order_id       int            NOT NULL,
  line_no        int            NOT NULL,
  item_no        int            NOT NULL,
  product_sku    text           NOT NULL,
  product_name   text           NOT NULL,
  category_name  text           NOT NULL,
  unit_price     numeric(10, 2) NOT NULL,
  quantity       int            NOT NULL,
  PRIMARY KEY (org_id, order_id, line_no, item_no),
  -- A line can only point at an order that exists — and the key INCLUDES
  -- org_id, so a line can never point at another company's order.
  FOREIGN KEY (org_id, order_id)
    REFERENCES staging.orders_2nf (org_id, order_id)
);

-- One row per order: all lines of an order agree on these facts (they were
-- generated from one order row), so any line answers for the order.
INSERT INTO staging.orders_2nf (
  org_id, order_id, order_date,
  customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_date,
  customer_name, customer_email, customer_city
FROM staging.flat_sales_1nf
ORDER BY org_id, order_id;

-- The line facts move across unchanged — only WHERE they live changes.
INSERT INTO staging.lines_2nf (
  org_id, order_id, line_no, item_no,
  product_sku, product_name, category_name, unit_price, quantity
)
SELECT
  org_id, order_id, line_no, item_no,
  product_sku, product_name, category_name, unit_price, quantity
FROM staging.flat_sales_1nf;
