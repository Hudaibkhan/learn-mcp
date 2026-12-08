-- 0002: FIRST NORMAL FORM — one value per cell, no repeating groups.
--
-- Rule: every cell holds a single value; a group of values packed into one
-- cell ("product1, product2") is not allowed.
--
-- The exact columns that break it: staging.flat_sales.bundle, which holds
-- 'A-100:2,D-400:1' — two products, two quantities, ONE cell.
--
-- This migration splits every bundle cell into one row per product (item_no
-- records where the product sat inside the cell) and fills every other cell
-- that was left empty. Everything ELSE (the repeated customer and product
-- facts) is copied unchanged: those violations belong to 2NF and 3NF, and
-- each form gets its own migration so you can see exactly what each rule
-- removes.

CREATE TABLE staging.flat_sales_1nf (
  org_id         text        NOT NULL,
  order_id       int         NOT NULL,
  line_no        int         NOT NULL,
  -- Position of this product inside the original line: 1 for an ordinary
  -- single-product row, 1..n for the pieces of a split bundle cell.
  item_no        int         NOT NULL,
  order_date     date        NOT NULL,
  customer_name  text        NOT NULL,
  customer_email text        NOT NULL,
  customer_city  text        NOT NULL,
  product_sku    text        NOT NULL,
  product_name   text        NOT NULL,
  category_name  text        NOT NULL,
  unit_price     numeric(10, 2) NOT NULL,
  quantity       int         NOT NULL,
  PRIMARY KEY (org_id, order_id, line_no, item_no)
);

-- Shape 1: ordinary rows — one product already in its own columns.
INSERT INTO staging.flat_sales_1nf (
  org_id, order_id, line_no, item_no, order_date,
  customer_name, customer_email, customer_city,
  product_sku, product_name, category_name, unit_price, quantity
)
SELECT
  org_id, order_id, line_no, 1, order_date,
  customer_name, customer_email, customer_city,
  product_sku, product_name, category_name, unit_price, quantity
FROM staging.flat_sales
WHERE bundle IS NULL;

-- Shape 2: bundle rows — unnest the cell into real rows.
--
-- The product's name/category come from the same product's most recent
-- single-product row on or before this order's date: the spreadsheet only
-- ever recorded product facts beside a single-product line, so that is the
-- only place they exist. (Price uses the same "as of that date" rule, so a
-- bundle ordered before the 2026-07-01 rise keeps the old price.)
INSERT INTO staging.flat_sales_1nf (
  org_id, order_id, line_no, item_no, order_date,
  customer_name, customer_email, customer_city,
  product_sku, product_name, category_name, unit_price, quantity
)
SELECT
  f.org_id, f.order_id, f.line_no, piece.item_no, f.order_date,
  f.customer_name, f.customer_email, f.customer_city,
  piece.sku, facts.product_name, facts.category_name, facts.unit_price, piece.qty
FROM staging.flat_sales f
-- 'A-100:2,D-400:1' → rows ('A-100', 2, 1) and ('D-400', 1, 2).
CROSS JOIN LATERAL (
  SELECT
    ordinality::int AS item_no,
    split_part(piece_text, ':', 1) AS sku,
    split_part(piece_text, ':', 2)::int AS qty
  FROM unnest(string_to_array(f.bundle, ',')) WITH ORDINALITY AS p(piece_text, ordinality)
) piece
JOIN LATERAL (
  SELECT ref.product_name, ref.category_name, ref.unit_price
  FROM staging.flat_sales ref
  WHERE ref.org_id = f.org_id
    AND ref.product_sku = piece.sku
    AND ref.bundle IS NULL
    AND ref.order_date <= f.order_date
  ORDER BY ref.order_date DESC, ref.order_id DESC
  LIMIT 1
) facts ON TRUE
WHERE f.bundle IS NOT NULL;
