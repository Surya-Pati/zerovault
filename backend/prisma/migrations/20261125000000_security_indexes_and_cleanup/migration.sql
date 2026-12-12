-- Drop unused DisclosureProof table and User.password_hash
DROP TABLE IF EXISTS "DisclosureProof";
ALTER TABLE "User" DROP COLUMN IF EXISTS "password_hash";

-- Add seller-bound escrow_id and payload_migrated flag to VulnerabilityListing
ALTER TABLE "VulnerabilityListing" ADD COLUMN IF NOT EXISTS "escrow_id" TEXT;
ALTER TABLE "VulnerabilityListing" ADD COLUMN IF NOT EXISTS "payload_migrated" BOOLEAN NOT NULL DEFAULT false;

-- Unique constraints for replay & seller-bound duplicate-listing prevention
DROP INDEX IF EXISTS "VulnerabilityListing_merkle_root_key";
CREATE INDEX IF NOT EXISTS "VulnerabilityListing_merkle_root_idx" ON "VulnerabilityListing"("merkle_root");
CREATE UNIQUE INDEX IF NOT EXISTS "VulnerabilityListing_seller_id_merkle_root_key" ON "VulnerabilityListing"("seller_id", "merkle_root");
CREATE UNIQUE INDEX IF NOT EXISTS "VulnerabilityListing_escrow_id_key" ON "VulnerabilityListing"("escrow_id");
CREATE UNIQUE INDEX IF NOT EXISTS "EscrowTransaction_tx_hash_fund_key" ON "EscrowTransaction"("tx_hash_fund");
CREATE UNIQUE INDEX IF NOT EXISTS "EscrowTransaction_tx_hash_settle_key" ON "EscrowTransaction"("tx_hash_settle");

-- Query performance indexes
CREATE INDEX IF NOT EXISTS "User_role_idx" ON "User"("role");
CREATE INDEX IF NOT EXISTS "VulnerabilityListing_status_created_at_idx" ON "VulnerabilityListing"("status", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "VulnerabilityListing_created_at_idx" ON "VulnerabilityListing"("created_at" DESC);
CREATE INDEX IF NOT EXISTS "VulnerabilityListing_seller_id_idx" ON "VulnerabilityListing"("seller_id");
CREATE INDEX IF NOT EXISTS "VulnerabilityListing_vendor_address_idx" ON "VulnerabilityListing"("vendor_address");
CREATE INDEX IF NOT EXISTS "EscrowTransaction_buyer_id_idx" ON "EscrowTransaction"("buyer_id");
CREATE INDEX IF NOT EXISTS "EscrowTransaction_status_idx" ON "EscrowTransaction"("status");
CREATE INDEX IF NOT EXISTS "AuditLog_admin_id_created_at_idx" ON "AuditLog"("admin_id", "created_at" DESC);
