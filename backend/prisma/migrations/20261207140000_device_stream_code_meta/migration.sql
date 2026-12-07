-- Metadatos de Stream Code en dispositivos COTAS (sin secretos).
ALTER TABLE "devices"
  ADD COLUMN "stream_code_active" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "stream_code_source" VARCHAR(32),
  ADD COLUMN "stream_code_host" VARCHAR(256),
  ADD COLUMN "stream_code_username_masked" VARCHAR(80),
  ADD COLUMN "stream_code_updated_at" TIMESTAMPTZ(3);
