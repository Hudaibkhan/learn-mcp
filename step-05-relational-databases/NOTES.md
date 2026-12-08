# Step 05: Relational Databases and Normal Forms with Neon

**Live MCP endpoint:** `https://learn-mcp-step-05.hudaib.workers.dev/mcp`

---

## The problem: one spreadsheet, three normal forms

Stockroom's sales data arrived as one flat sheet — `staging.flat_sales`, 2,672 rows,
one row per spreadsheet line. Two things are wrong with it on purpose:

1. **Repeated facts.** Every line repeats the customer's name, email and city, and the
   product's name, category and price. A customer who moves gets half-updated rows; a
   renamed product shows up as two products.
2. **Repeating groups in one cell.** Some lines pack several products into a single
   `bundle` cell: `'A-100:2,D-400:1'` means A-100 twice and D-400 once.

Everything below is the journey from that sheet to five normalized tables, one
migration at a time (`db/migrations/0001` → `0004`). Each migration is a new numbered
file applied once and recorded in `schema_migrations` — editing an old file would make
every database that already ran it drift from the ones that haven't.

---

## First normal form (1NF): one value per cell

**Rule:** every cell holds a single atomic value. No lists, no repeating groups.

**What breaks it:** exactly one column — `staging.flat_sales.bundle`, holding
`'A-100:2,D-400:1'`: two products, two quantities, one cell. (`quantity` was left empty
on those rows; the CHECK constraint guarantees exactly one of the two shapes per row.)

**Migration `0002_first_normal_form.sql`:** creates `staging.flat_sales_1nf` and splits
every bundle cell into one row per product (`item_no` records where the product sat
inside the cell), filling every other cell that was left empty. Ordinary single-product
rows copy across unchanged — their violation is a 2NF/3NF problem, and each form gets
its own migration so you can see exactly what each rule removes.

Result: 2,672 spreadsheet lines → **2,750 rows** (the78 bundle pieces became real rows).

---

## Second normal form (2NF): no fact may depend on only part of the key

**Rule:** with a composite key, every other column must depend on the **whole** key.
A column that depends on part of it duplicates facts and causes update anomalies.

**What breaks it:** in `staging.flat_sales_1nf` (key = `org_id, order_id, line_no,
item_no`), these depend only on `(org_id, order_id)` — part of the key:

- `order_date`
- `customer_name`, `customer_email`, `customer_city`

Update a customer's city on one line and the other lines of the same order still
disagree — the update anomaly, live.

**Migration `0003_second_normal_form.sql`:** moves the order/customer facts to ONE row
per order (`staging.orders_2nf`, PK `(org_id, order_id)`) and keeps the line facts in
`staging.lines_2nf` (PK `(org_id, order_id, line_no, item_no)`), with a foreign key
`(org_id, order_id)` → `orders_2nf` so a line can only point at its own company's order.

What **remains** in `lines_2nf` — `product_name` depending on `product_sku`, which is
not the key — is a **third** normal form violation. Next migration.

---

## Third normal form (3NF): no fact may depend on another non-key column

**Rule:** each fact is stored once, in the table it describes. A column hanging off
another non-key column means a rename or price change must be repeated in many rows —
and reaching only some of them is the update anomaly.

**What breaks it:** in `staging.lines_2nf` and `staging.orders_2nf`:

- `product_name`, `category_name` depend on `product_sku` (not the key)
- `customer_city` depends on `customer_email` (not the key)

**Migration `0004_third_normal_form.sql`:** the facts move to the tables they describe:

| Table | One row per | Holds |
|---|---|---|
| `customers` | customer | name, email, city — stored once |
| `categories` | category | the category name |
| `products` | product | current name, category, **current** list price |
| `orders` | order | date + `customer_id` pointer |
| `order_items` | product-on-order | quantity + **the price charged** |

### The copy on purpose: `order_items.unit_price`

`unit_price` "belongs" to the product, yet `order_items` keeps its own copy — and this
is deliberate, not a violation. When `products.list_price` changes (B-200 rose
600 → 680 on 2026-07-01), yesterday's invoices must **not** change with it. The copy is
the historical truth of that sale; the product row is the truth of today's catalogue.
Both are true at once — the `price_changes` question shows `current_list_price = 680`
while `lowest_price_charged = 600` still sits on the old order lines.

### The company is in every key

Book lesson 19.7: every primary key and every foreign key carries `org_id` (the company
from the verified token, step 4).

- PKs: `(org_id, order_id)`, `(org_id, sku)`, `(org_id, customer_id)`,
  `(org_id, order_id, line_no, item_no)`
- FKs **include** `org_id`: `order_items (org_id, sku) → products (org_id, sku)`,
  `order_items (org_id, order_id) → orders (org_id, order_id)`,
  `orders (org_id, customer_id) → customers (org_id, customer_id)`,
  `products (org_id, category_name) → categories (org_id, name)`

So a row can **never** point at another company's row — the schema itself makes the
cross-company insert impossible, no application code needed. The test suite proves it:
an `order_items` row for company A referencing company B's product is rejected by the
foreign key, and the same `(order_id, line_no)` fits happily under two different
`org_id`s because the company is part of the key.

Constraints on top: `NOT NULL` everywhere it matters, `CHECK (quantity > 0)`,
`CHECK (list_price > 0)`, `UNIQUE (org_id, email)` on customers (the anomaly creeping
back if a second row with the same email appeared), `UNIQUE (org_id, name)` on products,
and a regex `CHECK` on the flat sheet's `bundle` cell.

---

## What the numbers prove

Verified against the live Neon `step-05` branch:

| Check | Flat sheet | Normalized | Verdict |
|---|---|---|---|
| Revenue (`monthly_revenue`) | 25,36,780 | **26,13,740** | flat sheet silently drops **₹76,960** — bundle lines have no single `unit_price`, so `SUM(unit_price * quantity)` skips them |
| Order count (`order_count`) | 1,336 | 1,336 | **control: exact match** — `order_id` repeats on every line, so the flat sheet CAN count orders. Normalization changes nothing the old design already got right |
| B-200 price | 600 and 680 spread across rows | `list_price = 680`, history kept on `order_items` | copy on purpose works |
| C-300 rename | two names, split revenue | one row: `Classic Cola Zero 1.5L` | one truth per product |

Run it yourself with `compare_designs` — same question, both designs, both totals, the
difference, and the anomaly that explains it.

---

## The three tools (all read-only)

| Tool | What it does | Why it never runs the model's SQL |
|---|---|---|
| `describe_schema` | tables, columns, PK/FK/CHECK from the catalog — no data rows | two fixed catalog queries, zero parameters |
| `answer_business_question` | one of **ten named questions**, fixed query | input is an `enum`; the only parameter is `org_id` from the verified token |
| `compare_designs` | same question against flat + normalized, totals + difference + anomaly | four fixed query pairs, same single parameter |

The model picks *which* question, never *what SQL* and never *whose rows* — an injected
`DROP TABLE customers; --` is rejected by the enum before any SQL exists. Every tool
carries `readOnlyHint: true`.

---

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : "org_id customer_id"
    orders ||--o{ order_items : "org_id order_id"
    products ||--o{ order_items : "org_id sku"
    categories ||--o{ products : "org_id name"

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email UK
        text city
    }
    categories {
        text org_id PK
        text name PK
    }
    products {
        text org_id PK
        text sku PK
        text name UK
        text category_name FK
        numeric list_price
    }
    orders {
        text org_id PK
        int order_id PK
        date order_date
        bigint customer_id FK
    }
    order_items {
        text org_id PK
        int order_id PK
        int line_no PK
        int item_no PK
        text sku FK
        int quantity
        numeric unit_price
    }
```

Every key starts with `org_id`, every foreign key carries it: the company is part of
the shape of the data, not a filter applied afterwards.

---

## How I run it

```bash
npm run db:status        # which migrations are applied / pending
npm run db:migrate       # apply what is missing, in order, recorded
npm run db:migrate:fresh # DROP everything + re-apply — TEST database only
npm test                 # rebuilds the test branch schema, then 46 tests on real Neon
npm run db:seed -- --org <your-company-id>   # copy the demo year into YOUR company
```

- `DATABASE_URL` → the `step-05` branch (permanent data; `--fresh` refuses to touch it)
- `TEST_DATABASE_URL` → the `step-05-dev` branch (every `npm test` drops and rebuilds it)
- Both live in `.dev.vars` (git-ignored). Never in `.dev.vars.example`.

---

## Practice

`Practice: (apne answers yahan ek line me likhein — 1 B, 2 D, …)`

---

## Submission checklist (this step)

- [x] `claude.png` — Claude: schema explained (`describe_schema`)
- [x] `chatgpt.png` — ChatGPT: revenue compared (`compare_designs`)
- [x] NOTES.md has the 1NF, 2NF and 3NF walkthrough and the ER diagram
- [x] NOTES.md starts with this step's live `/mcp` URL
- [ ] Practice line filled with your own answers
- [ ] **[Reflection](../docs/take-charge-of-your-own-learning.md#after-each-step-reflect)**
      filled in — the three lines at the very end of this file, in your own words

---

## References

- Step README: [`README.md`](./README.md)
- Migrations: [`db/migrations/`](./db/migrations/)
- Tools: [`src/sales.ts`](./src/sales.ts) · connection: [`src/db.ts`](./src/db.ts)
- Migration runner: [`scripts/migrate.ts`](./scripts/migrate.ts) · seed: [`scripts/seed.ts`](./scripts/seed.ts)

---

## Reflection

_What I learned:_ I learned how to take a messy spreadsheet through 1NF, 2NF and 3NF so every fact lives in one place, and how to connect an MCP server to a real Neon Postgres database with org_id in every key so one company can never read another company's rows.

_What was hard and how I got past it:_ The hardest part was getting `pg` to load inside Cloudflare's test runtime — the documented fix failed on Node builtins, so I tried the optimizer, then solved it with `node:` aliases and externals in the vitest config. Reading the actual error and the official known-issues page got me there instead of guessing.

_What I will learn next on my own:_ I want to learn Hyperdrive and row-level security, which step 6 adds, so I understand how the same database design scales to production traffic and enforced tenant isolation at the database level.
