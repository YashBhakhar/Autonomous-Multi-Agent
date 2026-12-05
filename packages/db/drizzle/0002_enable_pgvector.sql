-- Custom migration: drizzle-kit does not manage Postgres extensions.
-- pgvector adds the `vector` column type, the <=> / <-> / <#> distance
-- operators and the HNSW / IVFFlat index methods. It must exist before
-- 0003 creates the `chunks.embedding vector(768)` column.
-- IF NOT EXISTS keeps this safe on databases where it was enabled by hand.
CREATE EXTENSION IF NOT EXISTS vector;
