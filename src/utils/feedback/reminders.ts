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

interface QueueReminder {
  id: number;
  batchId: number;
  campaignId: number;
  inviteId: number;
  recipientEmail: string;
  recipientEmailNormalized: string;
  isPrimaryForEmail: boolean;
  status: string;
  attempts: number;
  maxAttempts: number;
  ccStatus: string | null;
  Batch: { id: number; status: string; subject: string; introText: string | null };
  Campaign: {
    id: number;
    channel: string;
    status: string;
    deadline: Date | null;
  };
  Invite: { School: ReminderSchool };
}

/**
 * Processa um lote pequeno de lembretes. Idempotente por linha: a reivindicação
 * é condicional; antes de cada envio a resposta do convite original é
 * consultada novamente. Só processa linhas primárias de lotes em SENDING.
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

  let dueJobs: QueueReminder[];
  try {
    dueJobs = (await prisma.feedbackReminder.findMany({
      where: {
        status: "PENDING",
        isPrimaryForEmail: true,
        nextAttemptAt: { lte: now },
        Batch: { status: "SENDING" },
      },
      orderBy: { nextAttemptAt: "asc" },
      take: limit,
      include: {
        Batch: {
          select: { id: true, status: true, subject: true, introText: true },
        },
        Campaign: {
          select: {
            id: true,
            channel: true,
            status: true,
            deadline: true,
          },
        },
        Invite: { select: { School: { select: REMINDER_SCHOOL_SELECT } } },
      },
    })) as QueueReminder[];
  } catch (error) {
    if (isReminderStorageMissing(error)) return result;
    throw error;
  }

  if (dueJobs.length === 0) return result;

  if (dueJobs.some((job) => job.Campaign.channel === "OFFICIAL")) {
    baseUrl = assertOfficialUrlForCampaign(baseUrl);
  }

  for (const job of dueJobs) {
    const claim = await prisma.feedbackReminder.updateMany({
      where: { id: job.id, status: "PENDING" },
      data: {
        status: "PROCESSING",
        claimedAt: new Date(),
        attempts: { increment: 1 },
      },
    });
    if (claim.count === 0) {
      result.skipped += 1;
      continue;
    }

    result.processed += 1;
    const attempts = job.attempts + 1;

    try {
      const fresh = (await prisma.feedbackReminder.findUnique({
        where: { id: job.id },
        include: {
          Batch: {
            select: { id: true, status: true, subject: true, introText: true },
          },
          Campaign: {
            select: {
              id: true,
              channel: true,
              status: true,
              deadline: true,
            },
          },
          Invite: { select: { School: { select: REMINDER_SCHOOL_SELECT } } },
        },
      })) as QueueReminder | null;

      if (!fresh) {
        await prisma.feedbackReminder.update({
          where: { id: job.id },
          data: { status: "FAILED_PERMANENT", lastError: "Lembrete não encontrado." },
        });
        result.failedPermanent += 1;
        continue;
      }

      if (fresh.Batch.status !== "SENDING") {
        await prisma.feedbackReminder.update({
          where: { id: fresh.id },
          data: {
            status: ["CANCELLED", "COMPLETED"].includes(fresh.Batch.status)
              ? "CANCELLED"
              : "PENDING",
            lastError: ["CANCELLED", "COMPLETED"].includes(fresh.Batch.status)
              ? "Lote encerrado antes do envio."
              : null,
          },
        });
        result.skipped += 1;
        continue;
      }

      const groupRows = await prisma.feedbackReminder.findMany({
        where: {
          batchId: fresh.batchId,
          recipientEmailNormalized: fresh.recipientEmailNormalized,
        },
        orderBy: { inviteId: "asc" },
        include: {
          Invite: {
            select: {
              FeedbackResponse: { select: { id: true } },
              School: { select: REMINDER_SCHOOL_SELECT },
            },
          },
        },
      });

      if (fresh.Campaign.status === "CLOSED") {
        await prisma.feedbackReminder.updateMany({
          where: { id: { in: groupRows.map((row) => row.id) }, status: { in: ["PENDING", "PROCESSING"] } },
          data: {
            status: "CANCELLED",
            lastError: "Campanha encerrada antes do envio do lembrete.",
          },
        });
        result.skipped += 1;
        await finalizeReminderBatchIfDone(fresh.batchId);
        continue;
      }

      const answeredRows = groupRows.filter(
        (row) => row.Invite.FeedbackResponse,
      );
      if (answeredRows.length > 0) {
        const answeredIds = answeredRows
          .filter((row) => ["PENDING", "PROCESSING"].includes(row.status))
          .map((row) => row.id);
        if (answeredIds.length > 0) {
          await prisma.feedbackReminder.updateMany({
            where: { id: { in: answeredIds } },
            data: {
              status: "SKIPPED_ANSWERED",
              lastError: "Resposta recebida antes do envio do lembrete.",
            },
          });
          result.cancelledAnswered += answeredIds.length;

          await logFeedbackAudit({
            campaignId: fresh.campaignId,
            inviteId: fresh.inviteId,
            actor: {
              userId: "system:queue",
              name: "Worker de envio",
              role: "SYSTEM",
            },
            action: "REMINDER_CANCELLED_ANSWERED",
            metadata: {
              batchId: fresh.batchId,
              email: fresh.recipientEmailNormalized,
              cancelled: answeredIds.length,
            },
          });
        }
      }

      const pendingRows = groupRows.filter(
        (row) =>
          !row.Invite.FeedbackResponse &&
          ["PENDING", "PROCESSING"].includes(row.status),
      );

      if (pendingRows.length === 0) {
        result.skipped += 1;
        await finalizeReminderBatchIfDone(fresh.batchId);
        continue;
      }

      // Se a linha primária respondeu (ou já não é a primeira pendente),
      // promove a primeira escola ainda pendente do grupo.
      let sender = pendingRows.find((row) => row.isPrimaryForEmail);
      if (!sender) {
        sender = pendingRows[0];
        await prisma.$transaction([
          prisma.feedbackReminder.updateMany({
            where: {
              batchId: fresh.batchId,
              recipientEmailNormalized: fresh.recipientEmailNormalized,
            },
            data: { isPrimaryForEmail: false },
          }),
          prisma.feedbackReminder.update({
            where: { id: sender.id },
            data: { isPrimaryForEmail: true },
          }),
        ]);
      }

      if (
        fresh.Campaign.channel === "OFFICIAL" &&
        classifySchoolUnit(sender.Invite.School).type !== "SCHOOL"
      ) {
        await prisma.feedbackReminder.updateMany({
          where: {
            id: { in: pendingRows.map((row) => row.id) },
          },
          data: {
            status: "CANCELLED",
            lastError:
              "Destinatário não é unidade escolar; reenvio oficial bloqueado.",
          },
        });
        result.failedPermanent += 1;
        await logFeedbackAudit({
          campaignId: fresh.campaignId,
          inviteId: sender.inviteId,
          actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
          action: "REMINDER_BLOCKED_INELIGIBLE",
          metadata: { batchId: fresh.batchId, school: sender.Invite.School.name },
        });
        await finalizeReminderBatchIfDone(fresh.batchId);
        continue;
      }

      const exclusion = feedbackReminderEmailExclusion(
        sender.recipientEmail,
      );
      if (exclusion || !isValidSchoolEmail(sender.recipientEmail)) {
        await prisma.feedbackReminder.updateMany({
          where: { id: { in: pendingRows.map((row) => row.id) } },
          data: {
            status: "CANCELLED",
            lastError:
              exclusion || "E-mail institucional inválido para reenvio.",
          },
        });
        result.failedPermanent += 1;
        await logFeedbackAudit({
          campaignId: fresh.campaignId,
          inviteId: sender.inviteId,
          actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
          action: "REMINDER_BLOCKED_EMAIL",
          metadata: { batchId: fresh.batchId },
        });
        await finalizeReminderBatchIfDone(fresh.batchId);
        continue;
      }

      const links = pendingRows.map((row) => {
        const token = row.tokenCipher
          ? decryptFeedbackToken(row.tokenCipher)
          : null;
        if (!token) {
          throw new Error("Token do lembrete indisponível para envio.");
        }
        return {
          schoolName: row.Invite.School.name,
          url: `${baseUrl}${feedbackSurveyPath(token)}`,
          reminderId: row.id,
        };
      });

      const email = buildFeedbackReminderEmail({
        schoolLinks: links.map((link) => ({
          schoolName: link.schoolName,
          url: link.url,
        })),
        deadlineLabel: formatDeadlineLabel(fresh.Campaign.deadline),
        recipientEmail: sender.recipientEmail,
        baseUrl,
        subject: fresh.Batch.subject,
        introText: fresh.Batch.introText ?? undefined,
      });

      const includeCc = sender.ccStatus !== "ACCEPTED";
      const cc = includeCc ? FEEDBACK_OFFICIAL_CC : undefined;

      // Última checagem antes do SMTP: o lote pode ter sido pausado/cancelado
      // enquanto a mensagem era montada.
      const batchState = await prisma.feedbackReminderBatch.findUnique({
        where: { id: fresh.batchId },
        select: { status: true },
      });
      if (batchState?.status !== "SENDING") {
        await prisma.feedbackReminder.updateMany({
          where: { id: { in: pendingRows.map((row) => row.id) } },
          data: {
            status: ["CANCELLED", "COMPLETED"].includes(batchState?.status ?? "")
              ? "CANCELLED"
              : "PENDING",
            lastError: "Lote encerrado antes do envio.",
          },
        });
        result.skipped += 1;
        await finalizeReminderBatchIfDone(fresh.batchId);
        continue;
      }

      const sendResult = await sendMail({
        to: sender.recipientEmail,
        cc,
        replyTo: FEEDBACK_INSTITUTIONAL_CONTACT,
        subject: email.subject,
        html: email.html,
        text: email.text,
      });

      const acceptance = analyzeMailAcceptance({
        primary: sender.recipientEmail,
        cc,
        accepted: sendResult.accepted,
        rejected: sendResult.rejected,
      });

      const pendingIds = pendingRows.map((row) => row.id);

      if (acceptance.primaryAccepted) {
        const sentAt = new Date();
        await prisma.$transaction([
          prisma.feedbackReminder.update({
            where: { id: sender.id },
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
            where: { id: { in: pendingIds.filter((id) => id !== sender.id) } },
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
          campaignId: fresh.campaignId,
          inviteId: sender.inviteId,
          actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
          action: acceptance.ccRejected
            ? "REMINDER_SENT_CC_REJECTED"
            : "REMINDER_SENT",
          metadata: {
            batchId: fresh.batchId,
            to: sender.recipientEmail,
            cc: cc ?? null,
            ccStatus: acceptance.ccStatus,
            ccError: acceptance.ccError,
            messageId: sendResult.messageId,
            schools: links.map((link) => link.schoolName),
            answeredCancelled: answeredRows.length,
          },
        });
      } else {
        const retryable = attempts < sender.maxAttempts;
        const primaryError =
          "Servidor SMTP não aceitou o destinatário principal (escola).";

        await prisma.$transaction([
          prisma.feedbackReminder.updateMany({
            where: { id: { in: pendingIds } },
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
          prisma.feedbackReminderBatch.update({
            where: { id: fresh.batchId },
            data: { status: "PAUSED", pausedAt: new Date() },
          }),
        ]);

        result.failedTemporary += 1;

        await logFeedbackAudit({
          campaignId: fresh.campaignId,
          inviteId: sender.inviteId,
          actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
          action: "REMINDER_PRIMARY_REJECTED",
          metadata: {
            batchId: fresh.batchId,
            to: sender.recipientEmail,
            cc: cc ?? null,
            ccStatus: acceptance.ccStatus,
            retryable,
          },
        });
      }
    } catch (error) {
      const classified = classifySmtpError(error);
      const retryable =
        classified.kind === "TEMPORARY" && attempts < job.maxAttempts;

      try {
        await prisma.feedbackReminder.updateMany({
          where: {
            batchId: job.batchId,
            recipientEmailNormalized: job.recipientEmailNormalized,
            status: { in: ["PENDING", "PROCESSING"] },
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
      } catch {
        // A linha reivindicada ainda precisa sair de PROCESSING.
        await prisma.feedbackReminder.update({
          where: { id: job.id },
          data: {
            status: retryable ? "PENDING" : "FAILED_PERMANENT",
            lastError: classified.message,
          },
        });
      }

      if (!retryable && classified.kind === "TEMPORARY") {
        result.failedTemporary += 1;
      } else if (!retryable) {
        result.failedPermanent += 1;
      }

      await logFeedbackAudit({
        campaignId: job.campaignId,
        inviteId: job.inviteId,
        actor: { userId: "system:queue", name: "Worker de envio", role: "SYSTEM" },
        action: "REMINDER_SEND_FAILED",
        metadata: {
          batchId: job.batchId,
          kind: classified.kind,
          retryable,
          attempts,
        },
      });
    }

    await finalizeReminderBatchIfDone(job.batchId);
  }

  return result;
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

    await prisma.feedbackReminderBatch.update({
      where: { id: batchId },
      data: { status: "COMPLETED", completedAt: new Date(), sentAt: new Date() },
    });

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
