-- Migração EXCLUSIVAMENTE ADITIVA para os lembretes da Pesquisa de Feedback.
-- Não altera nem remove convites, respostas, campanhas ou qualquer outra
-- tabela existente. Não executar com `prisma migrate deploy` sem revisão: o
-- histórico de migrations do banco possui divergências antigas. Aplique
-- manualmente após aprovação e registre com `prisma migrate resolve --applied`.
-- Enquanto não for aplicada, o painel degrada com aviso e a fila original
-- continua funcionando normalmente.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FeedbackReminderBatchStatus' AND typnamespace = 'public'::regnamespace) THEN
    CREATE TYPE "public"."FeedbackReminderBatchStatus" AS ENUM ('DRAFT', 'READY', 'SENDING', 'PAUSED', 'COMPLETED', 'CANCELLED');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FeedbackReminderStatus' AND typnamespace = 'public'::regnamespace) THEN
    CREATE TYPE "public"."FeedbackReminderStatus" AS ENUM ('PENDING', 'PROCESSING', 'SENT', 'FAILED_TEMPORARY', 'FAILED_PERMANENT', 'CANCELLED', 'SKIPPED_ANSWERED');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS "public"."FeedbackReminderBatch" (
    "id" SERIAL NOT NULL,
    "campaignId" INTEGER NOT NULL,
    "status" "public"."FeedbackReminderBatchStatus" NOT NULL DEFAULT 'DRAFT',
    "subject" TEXT NOT NULL,
    "introText" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdByName" TEXT,
    "preparedAt" TIMESTAMP(3),
    "authorizedAt" TIMESTAMP(3),
    "authorizedBy" TEXT,
    "sentAt" TIMESTAMP(3),
    "pausedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FeedbackReminderBatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "public"."FeedbackReminder" (
    "id" SERIAL NOT NULL,
    "batchId" INTEGER NOT NULL,
    "campaignId" INTEGER NOT NULL,
    "inviteId" INTEGER NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenCipher" TEXT,
    "tokenHint" TEXT,
    "recipientEmail" TEXT NOT NULL,
    "recipientEmailNormalized" TEXT NOT NULL,
    "groupKey" TEXT,
    "isPrimaryForEmail" BOOLEAN NOT NULL DEFAULT true,
    "status" "public"."FeedbackReminderStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 4,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "messageId" TEXT,
    "smtpResponse" TEXT,
    "lastError" TEXT,
    "ccStatus" TEXT,
    "ccError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FeedbackReminder_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "FeedbackReminderBatch_campaignId_status_idx" ON "public"."FeedbackReminderBatch"("campaignId", "status");
CREATE INDEX IF NOT EXISTS "FeedbackReminderBatch_campaignId_createdAt_idx" ON "public"."FeedbackReminderBatch"("campaignId", "createdAt");

-- Garante no banco que exista no máximo um lote ativo por campanha, mesmo com
-- cliques repetidos ou requisições concorrentes. Lotes COMPLETED/CANCELLED
-- saem do índice e liberam a campanha para um novo lembrete futuro.
CREATE UNIQUE INDEX IF NOT EXISTS "FeedbackReminderBatch_one_active_per_campaign"
    ON "public"."FeedbackReminderBatch"("campaignId")
    WHERE "status" IN ('DRAFT', 'READY', 'SENDING', 'PAUSED');
CREATE UNIQUE INDEX IF NOT EXISTS "FeedbackReminder_tokenHash_key" ON "public"."FeedbackReminder"("tokenHash");
CREATE UNIQUE INDEX IF NOT EXISTS "FeedbackReminder_batchId_inviteId_key" ON "public"."FeedbackReminder"("batchId", "inviteId");
CREATE INDEX IF NOT EXISTS "FeedbackReminder_status_nextAttemptAt_idx" ON "public"."FeedbackReminder"("status", "nextAttemptAt");
CREATE INDEX IF NOT EXISTS "FeedbackReminder_status_claimedAt_idx" ON "public"."FeedbackReminder"("status", "claimedAt");
CREATE INDEX IF NOT EXISTS "FeedbackReminder_batchId_status_idx" ON "public"."FeedbackReminder"("batchId", "status");
CREATE INDEX IF NOT EXISTS "FeedbackReminder_campaignId_status_idx" ON "public"."FeedbackReminder"("campaignId", "status");
CREATE INDEX IF NOT EXISTS "FeedbackReminder_recipientEmailNormalized_idx" ON "public"."FeedbackReminder"("recipientEmailNormalized");
CREATE INDEX IF NOT EXISTS "FeedbackReminder_batchId_recipientEmailNormalized_idx" ON "public"."FeedbackReminder"("batchId", "recipientEmailNormalized");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FeedbackReminderBatch_campaignId_fkey') THEN
    ALTER TABLE "public"."FeedbackReminderBatch"
      ADD CONSTRAINT "FeedbackReminderBatch_campaignId_fkey"
      FOREIGN KEY ("campaignId") REFERENCES "public"."FeedbackCampaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FeedbackReminder_batchId_fkey') THEN
    ALTER TABLE "public"."FeedbackReminder"
      ADD CONSTRAINT "FeedbackReminder_batchId_fkey"
      FOREIGN KEY ("batchId") REFERENCES "public"."FeedbackReminderBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FeedbackReminder_campaignId_fkey') THEN
    ALTER TABLE "public"."FeedbackReminder"
      ADD CONSTRAINT "FeedbackReminder_campaignId_fkey"
      FOREIGN KEY ("campaignId") REFERENCES "public"."FeedbackCampaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FeedbackReminder_inviteId_fkey') THEN
    ALTER TABLE "public"."FeedbackReminder"
      ADD CONSTRAINT "FeedbackReminder_inviteId_fkey"
      FOREIGN KEY ("inviteId") REFERENCES "public"."FeedbackInvite"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END
$$;

-- RLS habilitado sem policies: o cliente Supabase (anon/authenticated) não
-- acessa as novas tabelas. O Prisma usa a conexão do owner (postgres), que
-- continua funcionando. Não usar FORCE RLS: isso bloquearia o próprio servidor.
ALTER TABLE "public"."FeedbackReminderBatch" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."FeedbackReminder" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE "public"."FeedbackReminderBatch" FROM anon';
    EXECUTE 'REVOKE ALL ON TABLE "public"."FeedbackReminder" FROM anon';
    EXECUTE 'REVOKE ALL ON SEQUENCE "public"."FeedbackReminderBatch_id_seq" FROM anon';
    EXECUTE 'REVOKE ALL ON SEQUENCE "public"."FeedbackReminder_id_seq" FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE "public"."FeedbackReminderBatch" FROM authenticated';
    EXECUTE 'REVOKE ALL ON TABLE "public"."FeedbackReminder" FROM authenticated';
    EXECUTE 'REVOKE ALL ON SEQUENCE "public"."FeedbackReminderBatch_id_seq" FROM authenticated';
    EXECUTE 'REVOKE ALL ON SEQUENCE "public"."FeedbackReminder_id_seq" FROM authenticated';
  END IF;
END
$$;
