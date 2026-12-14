import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma";
import {
  FEEDBACK_REMINDER_CONFIRMATION_PHRASE,
  FEEDBACK_REMINDER_DEFAULT_INTRO,
  FEEDBACK_REMINDER_DEFAULT_SUBJECT,
  FEEDBACK_INSTITUTIONAL_CONTACT,
  FEEDBACK_OFFICIAL_CC,
  FEEDBACK_QUEUE_BATCH_SIZE,
  feedbackAppBaseUrl,
  feedbackQueueWorkerEnabled,
  feedbackReminderEmailExclusion,
  feedbackSurveyPath,
} from "./config";
import { buildFeedbackReminderEmail, formatDeadlineLabel } from "./email";
import {
  classifySchoolUnit,
  type SchoolEligibilityRow,
} from "./schoolEligibility";
import {
  isValidSchoolEmail,
  normalizeSchoolEmail,
} from "./recipients";
import {
  decryptFeedbackToken,
  encryptFeedbackToken,
  feedbackTokenHint,
  generateFeedbackToken,
  hashFeedbackToken,
} from "./tokens";
import {
  analyzeMailAcceptance,
  assertOfficialUrlForCampaign,
  FeedbackServiceError,
  logFeedbackAudit,
  type AuditActor,
} from "./service";
import {
  classifySmtpError,
  computeBackoffDelayMs,
  sendMail,
} from "@/utils/mailer";

/** Campos de School usados na classificação de elegibilidade. */
export const REMINDER_SCHOOL_SELECT = {
  id: true,
  name: true,
  district: true,
  inep: true,
  students: true,
  parentSchoolId: true,
  surveyUnitType: true,
  surveyEligible: true,
  surveyAuditReason: true,
} as const;

type ReminderSchool = SchoolEligibilityRow & { name: string };

export interface ReminderInviteRow {
  id: number;
  schoolId: number;
  status: string;
  recipientEmail: string;
  recipientEmailNormalized: string;
  expiresAt: Date;
  reopenedAt: Date | null;
  School: ReminderSchool;
  FeedbackResponse: { id: number } | null;
}

export type ReminderExclusionCode =
  | "ANSWERED"
  | "REOPENED"
  | "STATUS"
  | "EXPIRED"
  | "NOT_SCHOOL"
  | "EMAIL"
  | "PERSONAL_EMAIL";

export interface ReminderExclusion {
  inviteId: number;
  schoolId: number;
  schoolName: string;
  email: string | null;
  code: ReminderExclusionCode;
  reason: string;
}

export interface ReminderCandidate {
  inviteId: number;
  schoolId: number;
  schoolName: string;
  district: string | null;
  email: string;
  emailNormalized: string;
  expiresAt: Date;
  sharedEmail: boolean;
}

export interface ReminderGroup {
  email: string;
  invitations: ReminderCandidate[];
}

export interface ReminderPlan {
  campaignId: number;
  campaignName: string;
  respondedSchools: number;
  unrespondedSchools: number;
  eligibleSchools: number;
  totalMessages: number;
  savedMessages: number;
  included: ReminderCandidate[];
  excluded: ReminderExclusion[];
  groups: ReminderGroup[];
}

/**
 * Monta o plano de reenvio a partir dos convites originais.
 *
 * Regras: só convites já enviados (SENT), sem resposta, sem reabertura, com
 * unidade escolar elegível, e-mail válido e fora da lista de endereços
 * pessoais. O agrupamento por e-mail normalizado preserva uma única mensagem
 * por endereço compartilhado, com um link por escola ainda não respondente.
 */
export function planReminderRecipients(
  campaignId: number,
  campaignName: string,
  invites: ReminderInviteRow[],
  now: Date = new Date(),
): ReminderPlan {
  const respondedInvites = invites.filter((invite) => invite.FeedbackResponse);
  const respondedSchoolIds = new Set(
    respondedInvites.map((invite) => invite.schoolId),
  );
  const allSchoolIds = new Set(invites.map((invite) => invite.schoolId));
  // Escola que respondeu por QUALQUER convite da campanha (inclusive uma
  // reabertura) não entra no reenvio, mesmo que outro convite esteja sem
  // resposta própria.
  const unrespondedSchoolIds = new Set(
    [...allSchoolIds].filter((schoolId) => !respondedSchoolIds.has(schoolId)),
  );

  const included: ReminderCandidate[] = [];
  const excluded: ReminderExclusion[] = [];

  for (const invite of invites) {
    if (invite.FeedbackResponse) continue;

    const pushExclusion = (
      code: ReminderExclusionCode,
      reason: string,
    ): void => {
      excluded.push({
        inviteId: invite.id,
        schoolId: invite.schoolId,
        schoolName: invite.School.name,
        email: invite.recipientEmail || null,
        code,
        reason,
      });
    };

    if (respondedSchoolIds.has(invite.schoolId)) {
      pushExclusion(
        "ANSWERED",
        "Escola já possui resposta válida em outro convite desta campanha.",
      );
      continue;
    }

    if (invite.reopenedAt) {
      pushExclusion(
        "REOPENED",
        "Convite de reabertura administrativa não entra no reenvio em massa.",
      );
      continue;
    }

    if (invite.status !== "SENT") {
      pushExclusion(
        "STATUS",
        `Convite original não está em estado enviado (${invite.status}).`,
      );
      continue;
    }

    if (invite.expiresAt.getTime() <= now.getTime()) {
      pushExclusion("EXPIRED", "Link original expirado.");
      continue;
    }

    if (classifySchoolUnit(invite.School).type !== "SCHOOL") {
      pushExclusion(
        "NOT_SCHOOL",
        "Cadastro não é unidade escolar; excluído do reenvio oficial.",
      );
      continue;
    }

    const email = normalizeSchoolEmail(invite.recipientEmail);
    if (!isValidSchoolEmail(email)) {
      pushExclusion(
        "EMAIL",
        `E-mail inválido no cadastro: ${invite.recipientEmail || "sem e-mail"}`,
      );
      continue;
    }

    const personalReason = feedbackReminderEmailExclusion(email);
    if (personalReason) {
      pushExclusion("PERSONAL_EMAIL", personalReason);
      continue;
    }

    included.push({
      inviteId: invite.id,
      schoolId: invite.schoolId,
      schoolName: invite.School.name,
      district: invite.School.district ?? null,
      email: invite.recipientEmail,
      emailNormalized: email,
      expiresAt: invite.expiresAt,
      sharedEmail: false,
    });
  }

  const byEmail = new Map<string, ReminderCandidate[]>();
  for (const candidate of included) {
    const bucket = byEmail.get(candidate.emailNormalized);
    if (bucket) bucket.push(candidate);
    else byEmail.set(candidate.emailNormalized, [candidate]);
  }

  const groups: ReminderGroup[] = Array.from(byEmail.entries())
    .map(([email, invitations]) => {
      const sorted = [...invitations].sort((a, b) =>
        a.schoolName.localeCompare(b.schoolName, "pt-BR"),
      );
      const shared = sorted.length > 1;
      for (const invitation of sorted) invitation.sharedEmail = shared;
      return { email, invitations: sorted };
    })
    .sort((a, b) => a.email.localeCompare(b.email));

  return {
    campaignId,
    campaignName,
    respondedSchools: respondedSchoolIds.size,
    unrespondedSchools: unrespondedSchoolIds.size,
    eligibleSchools: included.length,
    totalMessages: groups.length,
    savedMessages: included.length - groups.length,
    included,
    excluded,
    groups,
  };
}

/** true quando a migration de lembretes ainda não foi aplicada no banco. */
export function isReminderStorageMissing(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2021" || error.code === "P2022")
  );
}

/**
 * Conflito de lock/transação durante o claim do grupo. Nesse caso outro worker
 * está processando o mesmo e-mail; o correto é ignorar este candidato, não
 * falhar a execução inteira.
 */
export function isReminderClaimContention(error: unknown): boolean {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2028" || error.code === "P2034")
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : "";
  return /lock timeout|could not obtain lock|deadlock detected|transaction.*(closed|timeout)/i.test(
    message,
  );
}

async function loadCampaignForReminder(campaignId: number) {
  const campaign = await prisma.feedbackCampaign.findUnique({
    where: { id: campaignId },
    select: {
      id: true,
      name: true,
      channel: true,
      status: true,
      subject: true,
      introText: true,
      deadline: true,
    },
  });
  if (!campaign) throw new FeedbackServiceError("Campanha não encontrada.", 404);
  return campaign;
}

async function loadReminderInvites(campaignId: number) {
  return prisma.feedbackInvite.findMany({
    where: { campaignId },
    select: {
      id: true,
      schoolId: true,
      status: true,
      recipientEmail: true,
      recipientEmailNormalized: true,
      expiresAt: true,
      reopenedAt: true,
      School: { select: REMINDER_SCHOOL_SELECT },
      FeedbackResponse: { select: { id: true } },
    },
    orderBy: { id: "asc" },
  });
}

export async function loadReminderPlan(
  campaignId: number,
): Promise<{ campaign: Awaited<ReturnType<typeof loadCampaignForReminder>>; plan: ReminderPlan }> {
  const campaign = await loadCampaignForReminder(campaignId);
  if (campaign.channel !== "OFFICIAL") {
    throw new FeedbackServiceError(
      "Lembretes só existem para campanhas oficiais.",
      400,
    );
  }
  const invites = await loadReminderInvites(campaignId);
  return {
    campaign,
    plan: planReminderRecipients(campaignId, campaign.name, invites),
  };
}

export function buildReminderPreview(input: {
  plan: ReminderPlan;
  subject?: string;
  introText?: string;
  baseUrl: string;
  deadline?: Date | null;
}): { subject: string; html: string; text: string } {
  const sampleToken = "TOKEN_DE_EXEMPLO_SERA_GERADO_NO_PREPARO";
  const firstGroup = input.plan.groups[0];
  return buildFeedbackReminderEmail({
    schoolLinks: firstGroup
      ? firstGroup.invitations.map((invitation) => ({
          schoolName: invitation.schoolName,
          url: `${input.baseUrl}${feedbackSurveyPath(sampleToken)}`,
        }))
      : [
          {
            schoolName: "Unidade escolar de exemplo",
            url: `${input.baseUrl}${feedbackSurveyPath(sampleToken)}`,
          },
        ],
    deadlineLabel: formatDeadlineLabel(input.deadline),
    recipientEmail: firstGroup?.email ?? null,
    baseUrl: input.baseUrl,
    subject: input.subject,
    introText: input.introText,
  });
}

export interface ReminderStats {
  available: boolean;
  prepared: number;
  sent: number;
  cancelledAnswered: number;
  cancelled: number;
  failed: number;
  pending: number;
  lastReminderAt: Date | null;
  activeBatch: {
    id: number;
    status: string;
    subject: string;
    introText: string | null;
    createdAt: Date;
    prepared: number;
    sent: number;
    pending: number;
    messages: number;
  } | null;
}

/**
 * Indicadores separados dos envios originais. Se a migration ainda não foi
 * aplicada, devolve `available: false` em vez de derrubar o painel.
 */
export async function getReminderStats(
  campaignId: number,
): Promise<ReminderStats> {
  const empty: ReminderStats = {
    available: false,
    prepared: 0,
    sent: 0,
    cancelledAnswered: 0,
    cancelled: 0,
    failed: 0,
    pending: 0,
    lastReminderAt: null,
    activeBatch: null,
  };

  try {
    const [groups, last, active] = await Promise.all([
      prisma.feedbackReminder.groupBy({
        by: ["status"],
        where: { campaignId },
        _count: { _all: true },
      }),
      prisma.feedbackReminder.findFirst({
        where: { campaignId, sentAt: { not: null } },
        orderBy: { sentAt: "desc" },
        select: { sentAt: true },
      }),
      prisma.feedbackReminderBatch.findFirst({
        where: {
          campaignId,
          status: { in: ["DRAFT", "READY", "SENDING", "PAUSED"] },
        },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          status: true,
          subject: true,
          introText: true,
          createdAt: true,
          _count: { select: { FeedbackReminder: true } },
        },
      }),
    ]);

    const count = (statuses: string[]) =>
      groups
        .filter((group) => statuses.includes(group.status))
        .reduce((acc, group) => acc + group._count._all, 0);

    let activeBatch: ReminderStats["activeBatch"] = null;
    if (active) {
      const [prepared, sent, pending, messages] = await Promise.all([
        prisma.feedbackReminder.count({ where: { batchId: active.id } }),
        prisma.feedbackReminder.count({
          where: { batchId: active.id, status: "SENT" },
        }),
        prisma.feedbackReminder.count({
          where: {
            batchId: active.id,
            status: { in: ["PENDING", "PROCESSING"] },
          },
        }),
        prisma.feedbackReminder.count({
          where: {
            batchId: active.id,
            isPrimaryForEmail: true,
            status: { in: ["PENDING", "PROCESSING"] },
          },
        }),
      ]);
      activeBatch = {
        id: active.id,
        status: active.status,
        subject: active.subject,
        introText: active.introText,
        createdAt: active.createdAt,
        prepared,
        sent,
        pending,
        messages,
      };
    }

    return {
      available: true,
      prepared: groups.reduce((acc, group) => acc + group._count._all, 0),
      sent: count(["SENT"]),
      cancelledAnswered: count(["SKIPPED_ANSWERED"]),
      cancelled: count(["CANCELLED"]),
      failed: count(["FAILED_TEMPORARY", "FAILED_PERMANENT"]),
      pending: count(["PENDING", "PROCESSING"]),
      lastReminderAt: last?.sentAt ?? null,
      activeBatch,
    };
  } catch (error) {
    if (isReminderStorageMissing(error)) return empty;
    throw error;
  }
}

export interface PrepareReminderResult {
  batchId: number;
  prepared: number;
  messages: number;
  skipped: number;
  plan: ReminderPlan;
  preview: { subject: string; html: string; text: string };
}

/**
 * Cria o lote e os tokens de lembrete. NUNCA envia e-mail: o lote fica READY
 * até autorização explícita do ADMTOTAL.
 */
export async function prepareReminderBatch(input: {
  campaignId: number;
  actor: AuditActor;
  subject?: string;
  introText?: string;
  inviteIds?: number[];
  baseUrl?: string;
}): Promise<PrepareReminderResult> {
  const campaign = await loadCampaignForReminder(input.campaignId);
  if (campaign.channel !== "OFFICIAL") {
    throw new FeedbackServiceError(
      "Lembretes só existem para campanhas oficiais.",
      400,
    );
  }
  if (campaign.status !== "SENT") {
    throw new FeedbackServiceError(
      "O reenvio só pode ser preparado para uma campanha oficial já enviada.",
      409,
    );
  }

  const baseUrl = assertOfficialUrlForCampaign(
    input.baseUrl ?? feedbackAppBaseUrl(),
  );

  try {
    const existingBatch = await prisma.feedbackReminderBatch.findFirst({
      where: {
        campaignId: campaign.id,
        status: { in: ["DRAFT", "READY", "SENDING", "PAUSED"] },
      },
      select: { id: true, status: true },
      orderBy: { createdAt: "desc" },
    });
    if (existingBatch) {
      throw new FeedbackServiceError(
        `Já existe um lote de lembretes em andamento (#${existingBatch.id}, ${existingBatch.status}). Conclua, pause ou cancele antes de preparar outro.`,
        409,
      );
    }
  } catch (error) {
    if (isReminderStorageMissing(error)) {
      throw new FeedbackServiceError(
        "A migration de lembretes ainda não foi aplicada no banco.",
        503,
      );
    }
    throw error;
  }

  const invites = await loadReminderInvites(campaign.id);
  const plan = planReminderRecipients(
    campaign.id,
    campaign.name,
    invites,
  );

  const selectedIds = input.inviteIds
    ? new Set(input.inviteIds)
    : null;
  const selectedGroups = plan.groups
    .map((group) => ({
      email: group.email,
      invitations: selectedIds
        ? group.invitations.filter((invitation) =>
            selectedIds.has(invitation.inviteId),
          )
        : group.invitations,
    }))
    .filter((group) => group.invitations.length > 0);

  const selectedCount = selectedGroups.reduce(
    (acc, group) => acc + group.invitations.length,
    0,
  );
  if (selectedCount === 0) {
    throw new FeedbackServiceError(
      "Nenhuma escola não respondente elegível foi selecionada.",
      409,
    );
  }

  const skipped = selectedIds
    ? Math.max(0, selectedIds.size - selectedCount)
    : 0;

  const subject =
    (input.subject ?? "").trim().slice(0, 300) ||
    FEEDBACK_REMINDER_DEFAULT_SUBJECT;
  const introText =
    (input.introText ?? "").trim().slice(0, 2000) ||
    FEEDBACK_REMINDER_DEFAULT_INTRO;

  let batchId = 0;

  try {
    batchId = await prisma.$transaction(async (tx) => {
      const batch = await tx.feedbackReminderBatch.create({
        data: {
          campaignId: campaign.id,
          status: "READY",
          subject,
          introText,
          createdBy: input.actor.userId,
          createdByName: input.actor.name ?? null,
          preparedAt: new Date(),
        },
        select: { id: true },
      });

      for (const group of selectedGroups) {
        for (let index = 0; index < group.invitations.length; index += 1) {
          const invitation = group.invitations[index];
          const rawToken = generateFeedbackToken();
          await tx.feedbackReminder.create({
            data: {
              batchId: batch.id,
              campaignId: campaign.id,
              inviteId: invitation.inviteId,
              tokenHash: hashFeedbackToken(rawToken),
              tokenCipher: encryptFeedbackToken(rawToken),
              tokenHint: feedbackTokenHint(rawToken),
              recipientEmail: invitation.email,
              recipientEmailNormalized: invitation.emailNormalized,
              groupKey: group.email,
              isPrimaryForEmail: index === 0,
              status: "PENDING",
              expiresAt: invitation.expiresAt,
            },
          });
        }
      }

      return batch.id;
    });
  } catch (error) {
    if (isReminderStorageMissing(error)) {
      throw new FeedbackServiceError(
        "A migration de lembretes ainda não foi aplicada no banco.",
        503,
      );
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      // Pode ser o índice parcial de lote ativo (clique duplo concorrente) ou
      // o par único (batchId, inviteId). Diferencia para orientar o operador.
      const active = await prisma.feedbackReminderBatch.findFirst({
        where: {
          campaignId: campaign.id,
          status: { in: ["DRAFT", "READY", "SENDING", "PAUSED"] },
        },
        select: { id: true, status: true },
        orderBy: { createdAt: "desc" },
      });
      if (active) {
        throw new FeedbackServiceError(
          `Já existe um lote de lembretes em andamento (#${active.id}, ${active.status}). Conclua, pause ou cancele antes de preparar outro.`,
          409,
        );
      }
      throw new FeedbackServiceError(
        "Já existe um lembrete preparado para uma das escolas selecionadas. Atualize a lista e tente novamente.",
        409,
      );
    }
    throw error;
  }

  await logFeedbackAudit({
    campaignId: campaign.id,
    actor: input.actor,
    action: "REMINDER_BATCH_PREPARED",
    metadata: {
      batchId,
      prepared: selectedCount,
      messages: selectedGroups.length,
      skipped,
      exclusions: plan.excluded.length,
      subjectLength: subject.length,
    },
  });

  const methodPlan: ReminderPlan = {
    ...plan,
    included: selectedGroups.flatMap((group) => group.invitations),
    groups: selectedGroups,
    eligibleSchools: selectedCount,
    totalMessages: selectedGroups.length,
    savedMessages: selectedCount - selectedGroups.length,
  };

  return {
    batchId,
    prepared: selectedCount,
    messages: selectedGroups.length,
    skipped,
    plan: methodPlan,
    preview: buildReminderPreview({
      plan: methodPlan,
      subject,
      introText,
      baseUrl,
      deadline: campaign.deadline,
    }),
  };
}

interface BatchReminderRow {
  id: number;
  inviteId: number;
  recipientEmail: string;
  recipientEmailNormalized: string;
  isPrimaryForEmail: boolean;
  status: string;
  ccStatus: string | null;
  tokenCipher: string | null;
  attempts: number;
  maxAttempts: number;
  Invite: {
    FeedbackResponse: { id: number } | null;
    School: ReminderSchool;
  };
}

/**
 * Reeleição idempotente da linha primária de cada endereço compartilhado.
 * Escolas que responderam antes do envio viram SKIPPED_ANSWERED; a primeira
 * escola ainda pendente assume o envio daquele e-mail. Retorna quantos e-mails
 * continuam com pelo menos uma escola pendente.
 */
async function reconcileReminderElection(
  tx: Prisma.TransactionClient,
  batchId: number,
): Promise<{ messages: number; cancelledAnswered: number }> {
  const rows = (await tx.feedbackReminder.findMany({
    where: { batchId },
    orderBy: [{ recipientEmailNormalized: "asc" }, { inviteId: "asc" }],
    select: {
      id: true,
      inviteId: true,
      recipientEmail: true,
      recipientEmailNormalized: true,
      isPrimaryForEmail: true,
      status: true,
      ccStatus: true,
      tokenCipher: true,
      attempts: true,
      maxAttempts: true,
      Invite: {
        select: {
          FeedbackResponse: { select: { id: true } },
          School: { select: REMINDER_SCHOOL_SELECT },
        },
      },
    },
  })) as BatchReminderRow[];

  const byEmail = new Map<string, BatchReminderRow[]>();
  for (const row of rows) {
    const bucket = byEmail.get(row.recipientEmailNormalized);
    if (bucket) bucket.push(row);
    else byEmail.set(row.recipientEmailNormalized, [row]);
  }

  let messages = 0;
  let cancelledAnswered = 0;

  for (const group of byEmail.values()) {
    const answered = group.filter((row) => row.Invite.FeedbackResponse);
    const pending = group.filter(
      (row) =>
        !row.Invite.FeedbackResponse &&
        ["PENDING", "PROCESSING"].includes(row.status),
    );

    if (answered.length > 0) {
      const answeredIds = answered
        .filter((row) => ["PENDING", "PROCESSING"].includes(row.status))
        .map((row) => row.id);
      if (answeredIds.length > 0) {
        await tx.feedbackReminder.updateMany({
          where: { id: { in: answeredIds } },
          data: {
            status: "SKIPPED_ANSWERED",
            lastError: "Resposta recebida antes do envio do lembrete.",
          },
        });
        cancelledAnswered += answeredIds.length;
      }
    }

    if (pending.length === 0) continue;

    messages += 1;
    const primary = pending[0];
    if (!primary.isPrimaryForEmail || group.some((row) => row.isPrimaryForEmail && row.id !== primary.id)) {
      await tx.feedbackReminder.updateMany({
        where: { batchId, recipientEmailNormalized: group[0].recipientEmailNormalized },
        data: { isPrimaryForEmail: false },
      });
      await tx.feedbackReminder.update({
        where: { id: primary.id },
        data: { isPrimaryForEmail: true },
      });
    }
  }

  return { messages, cancelledAnswered };
}

export interface AuthorizeReminderResult {
  queued: number;
  total: number;
  cancelledAnswered: number;
}

/**
 * Autoriza o lote. Exige a frase exata e o número esperado de mensagens,
 * revalida a URL oficial e reconsulta as respostas imediatamente antes de
 * liberar a fila. Não envia diretamente.
 */
export async function authorizeReminderBatch(input: {
  campaignId: number;
  batchId: number;
  actor: AuditActor;
  expectedMessages: number;
  confirmationText: string;
}): Promise<AuthorizeReminderResult> {
  if (input.confirmationText !== FEEDBACK_REMINDER_CONFIRMATION_PHRASE) {
    throw new FeedbackServiceError(
      "Confirmação explícita obrigatória: digite a frase exata de autorização.",
      400,
    );
  }

  const batch = await prisma.feedbackReminderBatch.findFirst({
    where: { id: input.batchId, campaignId: input.campaignId },
    include: {
      Campaign: { select: { id: true, channel: true, status: true } },
    },
  });
  if (!batch) {
    throw new FeedbackServiceError("Lote de lembretes não encontrado.", 404);
  }
  if (batch.Campaign.channel !== "OFFICIAL") {
    throw new FeedbackServiceError(
      "Lembretes só existem para campanhas oficiais.",
      400,
    );
  }
  if (!["READY", "PAUSED"].includes(batch.status)) {
    throw new FeedbackServiceError(
      batch.status === "DRAFT"
        ? "Prepare o lote antes de autorizar."
        : "Este lote não está disponível para autorização.",
      409,
    );
  }

  assertOfficialUrlForCampaign();

  const result = await prisma.$transaction(async (tx) => {
    const reconciliation = await reconcileReminderElection(tx, batch.id);

    if (!Number.isFinite(input.expectedMessages)) {
      throw new FeedbackServiceError(
        "Informe o número esperado de mensagens.",
        400,
      );
    }
    if (reconciliation.messages !== input.expectedMessages) {
      throw new FeedbackServiceError(
        "O número de não respondentes mudou desde a pré-visualização. Atualize o lote e confirme novamente.",
        409,
      );
    }
    if (reconciliation.messages === 0) {
      throw new FeedbackServiceError(
        "Todas as escolas selecionadas já responderam ou não há lembretes pendentes para enviar.",
        409,
      );
    }

    await tx.feedbackReminder.updateMany({
      where: { batchId: batch.id, status: "PENDING" },
      data: { nextAttemptAt: new Date(), lastError: null },
    });

    await tx.feedbackReminderBatch.update({
      where: { id: batch.id },
      data: {
        status: "SENDING",
        authorizedAt: new Date(),
        authorizedBy: input.actor.userId,
        pausedAt: null,
      },
    });

    return {
      queued: reconciliation.messages,
      total: reconciliation.messages,
      cancelledAnswered: reconciliation.cancelledAnswered,
    };
  });

  await logFeedbackAudit({
    campaignId: input.campaignId,
    actor: input.actor,
    action: "REMINDER_SEND_AUTHORIZED",
    metadata: {
      batchId: batch.id,
      queued: result.queued,
      cancelledAnswered: result.cancelledAnswered,
    },
  });

  return result;
}

export async function setReminderBatchStatus(
  input: {
    campaignId: number;
    batchId: number;
    actor: AuditActor;
    action: "PAUSE" | "RESUME" | "CANCEL";
  },
): Promise<void> {
  const batch = await prisma.feedbackReminderBatch.findFirst({
    where: { id: input.batchId, campaignId: input.campaignId },
    select: { id: true, status: true },
  });
  if (!batch) {
    throw new FeedbackServiceError("Lote de lembretes não encontrado.", 404);
  }

  if (input.action === "PAUSE") {
    if (batch.status !== "SENDING") {
      throw new FeedbackServiceError(
        "Somente lotes em envio podem ser pausados.",
        409,
      );
    }
    await prisma.feedbackReminderBatch.update({
      where: { id: batch.id },
      data: { status: "PAUSED", pausedAt: new Date() },
    });
  } else if (input.action === "RESUME") {
    if (batch.status !== "PAUSED") {
      throw new FeedbackServiceError(
        "Somente lotes pausados podem ser retomados.",
        409,
      );
    }
    await prisma.$transaction([
      prisma.feedbackReminderBatch.update({
        where: { id: batch.id },
        data: { status: "SENDING", pausedAt: null },
      }),
      prisma.feedbackReminder.updateMany({
        where: { batchId: batch.id, status: "PENDING" },
        data: { nextAttemptAt: new Date() },
      }),
    ]);
  } else {
    if (["COMPLETED", "CANCELLED"].includes(batch.status)) {
      throw new FeedbackServiceError("Este lote já foi encerrado.", 409);
    }
    await prisma.$transaction([
      prisma.feedbackReminderBatch.update({
        where: { id: batch.id },
        data: { status: "CANCELLED", completedAt: new Date() },
      }),
      prisma.feedbackReminder.updateMany({
        where: {
          batchId: batch.id,
          status: { in: ["PENDING", "PROCESSING"] },
        },
        data: { status: "CANCELLED", lastError: "Lote cancelado pelo operador." },
      }),
    ]);
  }

  await logFeedbackAudit({
    campaignId: input.campaignId,
    actor: input.actor,
    action: `REMINDER_BATCH_${input.action}`,
    metadata: { batchId: batch.id },
  });
}

export interface ReminderQueueResult {
  processed: number;
  sent: number;
  failedTemporary: number;
  failedPermanent: number;
  skipped: number;
  cancelledAnswered: number;
}

/**
 * Tempo máximo que uma linha pode permanecer PROCESSING antes de ser
 * considerada abandonada. O limite de execução da fila é de 60s; 10 minutos
 * dão margem para latência do SMTP sem risco de reenvio.
 */
const REMINDER_PROCESSING_TIMEOUT_MS = 10 * 60 * 1000;

export interface ReminderGroupRow {
  id: number;
  inviteId: number;
  status: string;
  recipientEmail: string;
  recipientEmailNormalized: string;
  ccStatus: string | null;
  tokenCipher: string | null;
  expiresAt: Date;
  attempts: number;
  maxAttempts: number;
  Invite: {
    id: number;
    status: string;
    expiresAt: Date;
    FeedbackResponse: { id: number } | null;
    School: ReminderSchool;
  };
}

export interface ReminderInvalidRow {
  id: number;
  reason: string;
}

export type ReminderGroupDecision =
  | {
      kind: "SEND";
      sendable: Array<{ row: ReminderGroupRow; token: string }>;
      cancelledAnswered: number[];
      cancelledInvalid: ReminderInvalidRow[];
    }
  | {
      kind: "CANCEL";
      cancelledAnswered: number[];
      cancelledInvalid: ReminderInvalidRow[];
      reason: string;
    }
  | { kind: "SKIP"; reason: string };

function activeReminderRows(rows: ReminderGroupRow[]): ReminderGroupRow[] {
  return rows.filter((row) => ["PENDING", "PROCESSING"].includes(row.status));
}

/**
 * Decide o destino de um grupo (mesmo e-mail compartilhado) já reivindicado.
 *
 * Função pura e testável: recebe a fotografia das linhas e das condições do
 * lote/campanha e devolve exatamente quais links podem ser enviados, quais
 * escolas já responderam e quais deixaram de ser elegíveis. Ela é executada
 * novamente imediatamente antes do SMTP.
 */
export function planReminderGroupSend(input: {
  rows: ReminderGroupRow[];
  now: Date;
  batchStatus: string;
  campaignStatus: string;
}): ReminderGroupDecision {
  if (input.batchStatus !== "SENDING") {
    return { kind: "SKIP", reason: `Lote ${input.batchStatus}.` };
  }

  const active = activeReminderRows(input.rows);

  if (input.campaignStatus === "CLOSED") {
    return {
      kind: "CANCEL",
      cancelledAnswered: [],
      cancelledInvalid: active.map((row) => ({
        id: row.id,
        reason: "Campanha encerrada antes do envio do lembrete.",
      })),
      reason: "Campanha encerrada.",
    };
  }

  const cancelledAnswered: number[] = [];
  const cancelledInvalid: ReminderInvalidRow[] = [];
  const sendable: Array<{ row: ReminderGroupRow; token: string }> = [];

  for (const row of active) {
    if (row.Invite.FeedbackResponse) {
      cancelledAnswered.push(row.id);
      continue;
    }

    const invalid = (reason: string) =>
      cancelledInvalid.push({ id: row.id, reason });

    if (
      ["FAILED", "EXCLUDED", "EXPIRED", "ANSWERED"].includes(
        row.Invite.status,
      )
    ) {
      invalid(`Convite original em estado ${row.Invite.status}.`);
      continue;
    }

    if (classifySchoolUnit(row.Invite.School).type !== "SCHOOL") {
      invalid("Cadastro não é unidade escolar; reenvio oficial bloqueado.");
      continue;
    }

    const exclusion = feedbackReminderEmailExclusion(row.recipientEmail);
    if (exclusion) {
      invalid(exclusion);
      continue;
    }

    if (!isValidSchoolEmail(row.recipientEmail)) {
      invalid("E-mail institucional inválido para reenvio.");
      continue;
    }

    if (
      row.expiresAt.getTime() <= input.now.getTime() ||
      row.Invite.expiresAt.getTime() <= input.now.getTime()
    ) {
      invalid("Link de lembrete expirado.");
      continue;
    }

    const token = row.tokenCipher
      ? decryptFeedbackToken(row.tokenCipher)
      : null;
    if (!token) {
      invalid("Token do lembrete indisponível ou inválido.");
      continue;
    }

    sendable.push({ row, token });
  }

  if (sendable.length === 0) {
    return {
      kind: "CANCEL",
      cancelledAnswered,
      cancelledInvalid,
      reason:
        cancelledAnswered.length > 0
          ? "Todas as escolas do endereço já responderam."
          : "Nenhuma escola do endereço permanece elegível.",
    };
  }

  return { kind: "SEND", sendable, cancelledAnswered, cancelledInvalid };
}

interface ReminderGroupCandidate {
  batchId: number;
  recipientEmailNormalized: string;
}

/**
 * Reivindica o grupo inteiro de forma atômica. `FOR UPDATE` bloqueia as linhas
 * do mesmo e-mail até o commit; a segunda transação vê PROCESSING e desiste.
 * Isso garante um único worker por grupo, inclusive quando a linha primária
 * muda ou quando todas as linhas são reatribuídas.
 */
export async function claimReminderGroup(input: {
  batchId: number;
  email: string;
  now: Date;
}): Promise<number[] | null> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      Array<{ id: number; status: string; isPrimaryForEmail: boolean }>
    >`
      SELECT "id", "status", "isPrimaryForEmail"
      FROM "public"."FeedbackReminder"
      WHERE "batchId" = ${input.batchId}
        AND "recipientEmailNormalized" = ${input.email}
      FOR UPDATE
    `;

    if (rows.some((row) => row.status === "PROCESSING")) return null;

    const pendingIds = rows
      .filter((row) => row.status === "PENDING")
      .map((row) => row.id);
    if (pendingIds.length === 0) return null;

    // Reconcilia o grupo antes de enviar: se a antiga linha primária já
    // respondeu, promove a primeira escola ainda pendente.
    const hasPendingPrimary = rows.some(
      (row) => row.status === "PENDING" && row.isPrimaryForEmail,
    );
    if (!hasPendingPrimary) {
      await tx.feedbackReminder.updateMany({
        where: {
          batchId: input.batchId,
          recipientEmailNormalized: input.email,
        },
        data: { isPrimaryForEmail: false },
      });
      await tx.feedbackReminder.update({
        where: { id: pendingIds[0] },
        data: { isPrimaryForEmail: true },
      });
    }

    await tx.feedbackReminder.updateMany({
      where: { id: { in: pendingIds } },
      data: {
        status: "PROCESSING",
        claimedAt: input.now,
        attempts: { increment: 1 },
      },
    });

    return pendingIds;
  });
}

/**
 * Linhas PROCESSING antigas indicam queda entre o claim e a gravação do
 * resultado. Como o aceite SMTP pode ter ocorrido, NÃO voltam para PENDING:
 * são encerradas como falha definitiva para nunca duplicar mensagem.
 */
export async function releaseStaleReminderProcessing(
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - REMINDER_PROCESSING_TIMEOUT_MS);

  let stale: Array<{ batchId: number; campaignId: number }>;
  try {
    stale = await prisma.feedbackReminder.findMany({
      where: {
        status: "PROCESSING",
        OR: [{ claimedAt: null }, { claimedAt: { lt: cutoff } }],
      },
      select: { batchId: true, campaignId: true },
      take: 200,
    });
  } catch (error) {
    if (isReminderStorageMissing(error)) return 0;
    throw error;
  }

  if (stale.length === 0) return 0;

  const updated = await prisma.feedbackReminder.updateMany({
    where: {
      status: "PROCESSING",
      OR: [{ claimedAt: null }, { claimedAt: { lt: cutoff } }],
    },
    data: {
      status: "FAILED_PERMANENT",
      lastError:
        "Tempo esgotado durante o envio; aceite SMTP incerto. Não reenviado automaticamente.",
    },
  });

  const batchIds = [...new Set(stale.map((row) => row.batchId))];
  for (const batchId of batchIds) {
    const campaignId =
      stale.find((row) => row.batchId === batchId)?.campaignId ?? null;
    await logFeedbackAudit({
      campaignId,
      actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
      action: "REMINDER_STALE_PROCESSING_FAILED",
      metadata: { batchId },
    });
    await finalizeReminderBatchIfDone(batchId);
  }

  return updated.count;
}

/**
 * Conclui lotes em SENDING que não têm mais linhas pendentes. Cobre o caso em
 * que todas as escolas restantes responderam entre uma execução e outra.
 */
export async function finalizeSendingReminderBatches(
  limit = 25,
): Promise<number> {
  let batches: Array<{ id: number; campaignId: number }>;
  try {
    batches = await prisma.feedbackReminderBatch.findMany({
      where: { status: "SENDING" },
      select: { id: true, campaignId: true },
      orderBy: { updatedAt: "asc" },
      take: Math.min(Math.max(limit, 1), 50),
    });
  } catch (error) {
    if (isReminderStorageMissing(error)) return 0;
    throw error;
  }

  let completed = 0;
  for (const batch of batches) {
    const pending = await prisma.feedbackReminder.count({
      where: {
        batchId: batch.id,
        status: { in: ["PENDING", "PROCESSING"] },
      },
    });
    if (pending > 0) continue;

    const updated = await prisma.feedbackReminderBatch.updateMany({
      where: { id: batch.id, status: "SENDING" },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        sentAt: new Date(),
      },
    });
    if (updated.count === 0) continue;

    completed += 1;
    await logFeedbackAudit({
      campaignId: batch.campaignId,
      actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
      action: "REMINDER_BATCH_COMPLETED",
      metadata: { batchId: batch.id },
    });
  }

  return completed;
}

async function cancelReminderRows(input: {
  batchId: number;
  campaignId: number;
  inviteId: number;
  answeredIds: number[];
  invalid: ReminderInvalidRow[];
  answeredReason?: string;
}): Promise<void> {
  if (input.answeredIds.length > 0) {
    await prisma.feedbackReminder.updateMany({
      where: { id: { in: input.answeredIds } },
      data: {
        status: "SKIPPED_ANSWERED",
        lastError:
          input.answeredReason ||
          "Resposta recebida antes do envio do lembrete.",
      },
    });

    await logFeedbackAudit({
      campaignId: input.campaignId,
      inviteId: input.inviteId,
      actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
      action: "REMINDER_CANCELLED_ANSWERED",
      metadata: { batchId: input.batchId, cancelled: input.answeredIds.length },
    });
  }

  if (input.invalid.length > 0) {
    const byReason = new Map<string, number[]>();
    for (const row of input.invalid) {
      const ids = byReason.get(row.reason);
      if (ids) ids.push(row.id);
      else byReason.set(row.reason, [row.id]);
    }

    for (const [reason, ids] of byReason) {
      await prisma.feedbackReminder.updateMany({
        where: { id: { in: ids } },
        data: { status: "CANCELLED", lastError: reason },
      });
    }

    await logFeedbackAudit({
      campaignId: input.campaignId,
      inviteId: input.inviteId,
      actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
      action: "REMINDER_CANCELLED_INVALID",
      metadata: {
        batchId: input.batchId,
        cancelled: input.invalid.length,
        reasons: [...new Set(input.invalid.map((row) => row.reason))],
      },
    });
  }
}

async function releaseClaimedGroup(input: {
  batchId: number;
  email: string;
  batchStatus: string;
}): Promise<void> {
  const terminal = ["CANCELLED", "COMPLETED"].includes(input.batchStatus);
  await prisma.feedbackReminder.updateMany({
    where: {
      batchId: input.batchId,
      recipientEmailNormalized: input.email,
      status: "PROCESSING",
    },
    data: {
      status: terminal ? "CANCELLED" : "PENDING",
      lastError: terminal
        ? "Lote encerrado antes do envio."
        : "Lote não está em envio; aguardando retomada.",
    },
  });
}

async function loadReminderGroupRows(
  batchId: number,
  email: string,
): Promise<ReminderGroupRow[]> {
  return prisma.feedbackReminder.findMany({
    where: { batchId, recipientEmailNormalized: email },
    orderBy: { inviteId: "asc" },
    select: {
      id: true,
      inviteId: true,
      status: true,
      recipientEmail: true,
      recipientEmailNormalized: true,
      ccStatus: true,
      tokenCipher: true,
      expiresAt: true,
      attempts: true,
      maxAttempts: true,
      Invite: {
        select: {
          id: true,
          status: true,
          expiresAt: true,
          FeedbackResponse: { select: { id: true } },
          School: { select: REMINDER_SCHOOL_SELECT },
        },
      },
    },
  });
}

/**
 * Processa um lote pequeno de lembretes.
 *
 * - A unidade de trabalho é o E-MAIL (grupo), não a linha primária.
 * - O grupo inteiro é reivindicado atomicamente com `FOR UPDATE`, então dois
 *   workers nunca processam o mesmo endereço ao mesmo tempo.
 * - Antes do SMTP, o grupo é relido e revalidado por completo: respostas,
 *   elegibilidade, e-mail institucional, expiração dos tokens, campanha e
 *   estado do lote.
 * - Linhas PROCESSING abandonadas viram falha definitiva e não são reenviadas.
 */
export async function processFeedbackReminderQueue(options?: {
  limit?: number;
  baseUrl?: string;
}): Promise<ReminderQueueResult> {
  if (!feedbackQueueWorkerEnabled()) {
    throw new FeedbackServiceError(
      "Worker de envio desabilitado. Defina FEEDBACK_QUEUE_WORKER_ENABLED=true para habilitar.",
      503,
    );
  }

  const limit = Math.min(
    Math.max(options?.limit ?? FEEDBACK_QUEUE_BATCH_SIZE, 1),
    10,
  );
  let baseUrl = options?.baseUrl ?? feedbackAppBaseUrl();
  const now = new Date();

  const result: ReminderQueueResult = {
    processed: 0,
    sent: 0,
    failedTemporary: 0,
    failedPermanent: 0,
    skipped: 0,
    cancelledAnswered: 0,
  };

  try {
    await releaseStaleReminderProcessing(now);
    await finalizeSendingReminderBatches(limit);

    const due = await prisma.feedbackReminder.findMany({
      where: {
        status: "PENDING",
        nextAttemptAt: { lte: now },
        Batch: { status: "SENDING" },
      },
      orderBy: { nextAttemptAt: "asc" },
      take: Math.min(limit * 20, 200),
      select: { batchId: true, recipientEmailNormalized: true },
    });

    const candidates: ReminderGroupCandidate[] = [];
    const seen = new Set<string>();
    for (const row of due) {
      const key = `${row.batchId}:${row.recipientEmailNormalized}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(row);
      if (candidates.length >= limit) break;
    }

    if (candidates.length === 0) return result;

    // Todos os lembretes pertencem a campanhas oficiais.
    baseUrl = assertOfficialUrlForCampaign(baseUrl);

    for (const candidate of candidates) {
      let claimed: number[] | null = null;
      try {
        claimed = await claimReminderGroup({
          batchId: candidate.batchId,
          email: candidate.recipientEmailNormalized,
          now,
        });
      } catch (error) {
        if (isReminderStorageMissing(error)) return result;
        if (isReminderClaimContention(error)) {
          result.skipped += 1;
          continue;
        }
        throw error;
      }

      if (!claimed) {
        result.skipped += 1;
        continue;
      }

      result.processed += 1;

      try {
        const batch = await prisma.feedbackReminderBatch.findUnique({
          where: { id: candidate.batchId },
          include: {
            Campaign: {
              select: {
                id: true,
                channel: true,
                status: true,
                deadline: true,
              },
            },
          },
        });

        if (!batch) {
          await prisma.feedbackReminder.updateMany({
            where: { id: { in: claimed } },
            data: {
              status: "FAILED_PERMANENT",
              lastError: "Lote de lembretes não encontrado.",
            },
          });
          result.failedPermanent += 1;
          continue;
        }

        const rows = await loadReminderGroupRows(
          candidate.batchId,
          candidate.recipientEmailNormalized,
        );

        const decision = planReminderGroupSend({
          rows,
          now: new Date(),
          batchStatus: batch.status,
          campaignStatus: batch.Campaign.status,
        });

        if (decision.kind === "SKIP") {
          await releaseClaimedGroup({
            batchId: candidate.batchId,
            email: candidate.recipientEmailNormalized,
            batchStatus: batch.status,
          });
          result.skipped += 1;
          await finalizeReminderBatchIfDone(candidate.batchId);
          continue;
        }

        if (decision.kind === "CANCEL") {
          await cancelReminderRows({
            batchId: candidate.batchId,
            campaignId: batch.Campaign.id,
            inviteId: rows[0]?.inviteId ?? 0,
            answeredIds: decision.cancelledAnswered,
            invalid: decision.cancelledInvalid,
            answeredReason: decision.reason,
          });
          result.cancelledAnswered += decision.cancelledAnswered.length;
          result.failedPermanent += decision.cancelledInvalid.length;
          result.skipped += 1;
          await finalizeReminderBatchIfDone(candidate.batchId);
          continue;
        }

        // Cancela respostas/falhas detectadas nesta primeira leitura.
        await cancelReminderRows({
          batchId: candidate.batchId,
          campaignId: batch.Campaign.id,
          inviteId: rows[0]?.inviteId ?? 0,
          answeredIds: decision.cancelledAnswered,
          invalid: decision.cancelledInvalid,
        });
        result.cancelledAnswered += decision.cancelledAnswered.length;
        result.failedPermanent += decision.cancelledInvalid.length;

        // Revalidação imediatamente antes do SMTP: relê lote, campanha e
        // todas as linhas do grupo, inclusive as não primárias.
        const freshBatch = await prisma.feedbackReminderBatch.findUnique({
          where: { id: candidate.batchId },
          include: {
            Campaign: {
              select: {
                id: true,
                channel: true,
                status: true,
                deadline: true,
              },
            },
          },
        });
        const freshRows = await loadReminderGroupRows(
          candidate.batchId,
          candidate.recipientEmailNormalized,
        );
        const freshDecision = planReminderGroupSend({
          rows: freshRows,
          now: new Date(),
          batchStatus: freshBatch?.status ?? "CANCELLED",
          campaignStatus: freshBatch?.Campaign.status ?? "CLOSED",
        });

        if (!freshBatch || freshDecision.kind === "SKIP") {
          await releaseClaimedGroup({
            batchId: candidate.batchId,
            email: candidate.recipientEmailNormalized,
            batchStatus: freshBatch?.status ?? "CANCELLED",
          });
          result.skipped += 1;
          await finalizeReminderBatchIfDone(candidate.batchId);
          continue;
        }

        if (freshDecision.kind === "CANCEL") {
          await cancelReminderRows({
            batchId: candidate.batchId,
            campaignId: freshBatch.Campaign.id,
            inviteId: freshRows[0]?.inviteId ?? 0,
            answeredIds: freshDecision.cancelledAnswered,
            invalid: freshDecision.cancelledInvalid,
            answeredReason: freshDecision.reason,
          });
          result.cancelledAnswered += freshDecision.cancelledAnswered.length;
          result.failedPermanent += freshDecision.cancelledInvalid.length;
          result.skipped += 1;
          await finalizeReminderBatchIfDone(candidate.batchId);
          continue;
        }

        await cancelReminderRows({
          batchId: candidate.batchId,
          campaignId: freshBatch.Campaign.id,
          inviteId: freshRows[0]?.inviteId ?? 0,
          answeredIds: freshDecision.cancelledAnswered,
          invalid: freshDecision.cancelledInvalid,
        });
        result.cancelledAnswered += freshDecision.cancelledAnswered.length;
        result.failedPermanent += freshDecision.cancelledInvalid.length;

        const sendable = freshDecision.sendable;
        const sender = sendable[0].row;
        const recipientEmail = sender.recipientEmail;
        const includeCc = !sendable.every((entry) => entry.row.ccStatus === "ACCEPTED");
        const cc = includeCc ? FEEDBACK_OFFICIAL_CC : undefined;

        const email = buildFeedbackReminderEmail({
          schoolLinks: sendable.map((entry) => ({
            schoolName: entry.row.Invite.School.name,
            url: `${baseUrl}${feedbackSurveyPath(entry.token)}`,
          })),
          deadlineLabel: formatDeadlineLabel(freshBatch.Campaign.deadline),
          recipientEmail,
          baseUrl,
          subject: freshBatch.subject,
          introText: freshBatch.introText ?? undefined,
        });

        const sendResult = await sendMail({
          to: recipientEmail,
          cc,
          replyTo: FEEDBACK_INSTITUTIONAL_CONTACT,
          subject: email.subject,
          html: email.html,
          text: email.text,
        });

        const acceptance = analyzeMailAcceptance({
          primary: recipientEmail,
          cc,
          accepted: sendResult.accepted,
          rejected: sendResult.rejected,
        });

        const sendableIds = sendable.map((entry) => entry.row.id);

        if (acceptance.primaryAccepted) {
          const sentAt = new Date();
          await prisma.$transaction([
            prisma.feedbackReminder.update({
              where: { id: sendable[0].row.id },
              data: {
                status: "SENT",
                sentAt,
                messageId: sendResult.messageId || null,
                smtpResponse: sendResult.response || null,
                lastError: null,
                ccStatus: acceptance.ccStatus,
                ccError: acceptance.ccError,
                tokenCipher: null,
              },
            }),
            prisma.feedbackReminder.updateMany({
              where: {
                id: { in: sendableIds.filter((id) => id !== sendable[0].row.id) },
              },
              data: {
                status: "SENT",
                sentAt,
                lastError: null,
                ccStatus: acceptance.ccStatus,
                ccError: acceptance.ccError,
                tokenCipher: null,
              },
            }),
          ]);

          result.sent += 1;

          await logFeedbackAudit({
            campaignId: freshBatch.Campaign.id,
            inviteId: sendable[0].row.inviteId,
            actor: {
              userId: "system:queue",
              name: "Worker de envio",
              role: "SYSTEM",
            },
            action: acceptance.ccRejected
              ? "REMINDER_SENT_CC_REJECTED"
              : "REMINDER_SENT",
            metadata: {
              batchId: candidate.batchId,
              to: recipientEmail,
              cc: cc ?? null,
              ccStatus: acceptance.ccStatus,
              ccError: acceptance.ccError,
              messageId: sendResult.messageId,
              schools: sendable.map((entry) => entry.row.Invite.School.name),
              answeredCancelled: freshDecision.cancelledAnswered.length,
            },
          });
        } else {
          const attempts = Math.max(
            ...sendable.map((entry) => entry.row.attempts),
          );
          const maxAttempts = Math.max(
            ...sendable.map((entry) => entry.row.maxAttempts),
          );
          const retryable = attempts < maxAttempts;
          const primaryError =
            "Servidor SMTP não aceitou o destinatário principal (escola).";

          await prisma.$transaction([
            prisma.feedbackReminder.updateMany({
              where: { id: { in: sendableIds } },
              data: {
                status: retryable ? "PENDING" : "FAILED_TEMPORARY",
                lastError: primaryError,
                nextAttemptAt: retryable
                  ? new Date(Date.now() + computeBackoffDelayMs(attempts))
                  : new Date(),
                ccStatus: acceptance.ccStatus,
                ccError: acceptance.ccError,
              },
            }),
            // Evita insistir no mesmo lote enquanto o operador revisa o erro.
            prisma.feedbackReminderBatch.update({
              where: { id: candidate.batchId },
              data: { status: "PAUSED", pausedAt: new Date() },
            }),
          ]);

          result.failedTemporary += 1;

          await logFeedbackAudit({
            campaignId: freshBatch.Campaign.id,
            inviteId: sendable[0].row.inviteId,
            actor: {
              userId: "system:queue",
              name: "Worker de envio",
              role: "SYSTEM",
            },
            action: "REMINDER_PRIMARY_REJECTED",
            metadata: {
              batchId: candidate.batchId,
              to: recipientEmail,
              cc: cc ?? null,
              ccStatus: acceptance.ccStatus,
              retryable,
            },
          });
        }
      } catch (error) {
        const classified = classifySmtpError(error);

        const claimedRows = await prisma.feedbackReminder.findMany({
          where: {
            batchId: candidate.batchId,
            recipientEmailNormalized: candidate.recipientEmailNormalized,
            status: "PROCESSING",
          },
          select: { attempts: true, maxAttempts: true },
        });
        const attempts = Math.max(
          0,
          ...claimedRows.map((row) => row.attempts),
        );
        const maxAttempts = Math.max(
          1,
          ...claimedRows.map((row) => row.maxAttempts),
        );
        const retryable =
          classified.kind === "TEMPORARY" && attempts < maxAttempts;

        await prisma.feedbackReminder.updateMany({
          where: {
            batchId: candidate.batchId,
            recipientEmailNormalized: candidate.recipientEmailNormalized,
            status: "PROCESSING",
          },
          data: {
            status: retryable
              ? "PENDING"
              : classified.kind === "TEMPORARY"
                ? "FAILED_TEMPORARY"
                : "FAILED_PERMANENT",
            lastError: classified.message,
            nextAttemptAt: retryable
              ? new Date(Date.now() + computeBackoffDelayMs(attempts))
              : new Date(),
          },
        });

        if (!retryable && classified.kind === "TEMPORARY") {
          result.failedTemporary += 1;
        } else if (!retryable) {
          result.failedPermanent += 1;
        }

        await logFeedbackAudit({
          campaignId:
            (
              await prisma.feedbackReminderBatch.findUnique({
                where: { id: candidate.batchId },
                select: { campaignId: true },
              })
            )?.campaignId ?? null,
          inviteId: null,
          actor: {
            userId: "system:queue",
            name: "Worker de envio",
            role: "SYSTEM",
          },
          action: "REMINDER_SEND_FAILED",
          metadata: {
            batchId: candidate.batchId,
            kind: classified.kind,
            retryable,
            attempts,
          },
        });
      }

      await finalizeReminderBatchIfDone(candidate.batchId);
    }

    await finalizeSendingReminderBatches(limit);
    return result;
  } catch (error) {
    if (isReminderStorageMissing(error)) return result;
    throw error;
  }
}

/** Conclui o lote quando não restam linhas pendentes ou em processamento. */
export async function finalizeReminderBatchIfDone(
  batchId: number,
): Promise<void> {
  try {
    const pending = await prisma.feedbackReminder.count({
      where: { batchId, status: { in: ["PENDING", "PROCESSING"] } },
    });
    if (pending > 0) return;

    const batch = await prisma.feedbackReminderBatch.findUnique({
      where: { id: batchId },
      select: { status: true, campaignId: true },
    });
    if (!batch || batch.status !== "SENDING") return;

    const updated = await prisma.feedbackReminderBatch.updateMany({
      where: { id: batchId, status: "SENDING" },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        sentAt: new Date(),
      },
    });
    if (updated.count === 0) return;

    await logFeedbackAudit({
      campaignId: batch.campaignId,
      actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
      action: "REMINDER_BATCH_COMPLETED",
      metadata: { batchId },
    });
  } catch (error) {
    if (isReminderStorageMissing(error)) return;
    throw error;
  }
}
