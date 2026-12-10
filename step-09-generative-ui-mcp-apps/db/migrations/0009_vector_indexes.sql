-- 0009: vector indexes for search by meaning.
--
-- WHEN AN INDEX EARNS ITS PLACE (the EXPLAIN lesson of this step): at
-- the handful of rows a fresh branch has, the planner is RIGHT to scan
-- the heap — it must visit every candidate row anyway, and an index
-- would only add hops. Run EXPLAIN on the search query before this
-- migration and you see that plan; the day the table grows large that
-- visiting every row costs more than a graph walk, this index is what
-- keeps top-3 searches from reading the whole table.
--
-- HNSW (Hierarchical Navigable Small World) walks a graph of the
-- vectors to return the nearest rows APPROXIMATELY, nearly sorted, so
-- the distance sort stops touching every row. 1,024 dimensions sit
-- well under HNSW's 2,000-dimension limit (pgvector's ceiling).
--
-- vector_cosine_ops because the tools order by <=> (cosine distance):
-- an index built for another operator class would simply never be
-- chosen for these queries.
--
-- The org filter and row-level security are UNAFFECTED — they still
-- decide WHICH rows are visible; the index only changes the order in
-- which the visible rows are found. Two indexes: one per search table
-- (policy_passages for search_sales_policy, product descriptions for
-- find_products).

CREATE INDEX policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);
