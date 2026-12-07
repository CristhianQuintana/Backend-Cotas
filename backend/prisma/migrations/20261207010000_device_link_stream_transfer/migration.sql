-- Transferencia sellada Stream Code en device-link (el backend solo almacena/relaya el sobre).
ALTER TABLE "device_link_challenges"
  ADD COLUMN "transfer_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "device_public_key" VARCHAR(512),
  ADD COLUMN "seal_alg" VARCHAR(64),
  ADD COLUMN "sealed_connection_ciphertext" TEXT,
  ADD COLUMN "sealed_nonce" VARCHAR(128),
  ADD COLUMN "sealed_delivered_at" TIMESTAMPTZ(3);
