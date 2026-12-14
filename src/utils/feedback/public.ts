import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma";
import { FEEDBACK_QUESTIONNAIRE } from "./questionnaire";
import { hashFeedbackToken, hashRequestMetadata, isPlausibleFeedbackToken } from "./tokens";
import { validateFeedbackSubmission, type FeedbackSubmissionPayload } from "./validation";

export type PublicInviteState =
  | "available"
  | "answered"
  | "expired"
  | "closed"
  | "invalid";

export interface PublicInviteView {
  state: PublicInviteState;
  campaign: {
    name: string;
    deadline: string | null;
  } | null;
  school: { name: string } | null;
  questionnaire: typeof FEEDBACK_QUESTIONNAIRE | null;
}

export interface SubmitContext {
  ip?: string;
  userAgent?: string;
}

export type LoadedInvite = Prisma.FeedbackInviteGetPayload<{
  include: { School: { select: { name: true } }; Campaign: true };
}> & { FeedbackResponse: { id: number } | null };

export interface LoadedPublicInvite {
  invite: LoadedInvite | null;
  state: PublicInviteState;
  /** Preenchido quando o link veio de um token de lembrete. */
  reminderId?: number;
}

/**
 * Resolve o convite exclusivamente pelo hash do token. O token não carrega
 * IDs: não é possível trocar a escola alterando a URL.
 *
 * Aceita tanto o token original quanto um token adicional de lembrete. Os dois
 * apontam para o MESMO FeedbackInvite, então a regra de uma resposta por
 * escola continua garantida pelo índice único de FeedbackResponse.inviteId.
 */
export async function loadPublicInvite(
  token: string,
): Promise<LoadedPublicInvite> {
  if (!isPlausibleFeedbackToken(token)) {
    return { invite: null, state: "invalid" as PublicInviteState };
  }

  const tokenHash = hashFeedbackToken(token);

  let invite = await prisma.feedbackInvite.findUnique({
    where: { tokenHash },
    include: {
      School: { select: { name: true } },
      Campaign: true,
    },
  });

  let reminderId: number | undefined;
  let reminderExpired = false;
  let reminderInvalid = false;

  if (!invite) {
    // Token adicional de lembrete: resolve para o convite original.
    const reminder = await prisma.feedbackReminder.findUnique({
      where: { tokenHash },
      include: {
        Invite: {
          include: {
            School: { select: { name: true } },
            Campaign: true,
          },
        },
      },
    });
    if (!reminder) return { invite: null, state: "invalid" };

    invite = reminder.Invite;
    reminderId = reminder.id;
    reminderExpired = reminder.expiresAt.getTime() < Date.now();
    reminderInvalid = ["CANCELLED", "FAILED_TEMPORARY", "FAILED_PERMANENT"].includes(
      reminder.status,
    );
  }

  const response = await prisma.feedbackResponse.findUnique({
    where: { inviteId: invite.id },
    select: { id: true },
  });

  if (response) {
    return {
      invite: { ...invite, FeedbackResponse: response },
      state: "answered",
      reminderId,
    };
  }

  if (invite.Campaign.status === "CLOSED") {
    return {
      invite: { ...invite, FeedbackResponse: null },
      state: "closed",
      reminderId,
    };
  }

  if (reminderInvalid) {
    return {
      invite: { ...invite, FeedbackResponse: null },
      state: "invalid",
      reminderId,
    };
  }

  if (invite.expiresAt.getTime() < Date.now() || reminderExpired) {
    if (invite.status !== "EXPIRED") {
      await prisma.feedbackInvite.update({
        where: { id: invite.id },
        data: { status: "EXPIRED" },
      });
    }
    return {
      invite: { ...invite, FeedbackResponse: null },
      state: "expired",
      reminderId,
    };
  }

  if (invite.status === "EXPIRED") {
    return {
      invite: { ...invite, FeedbackResponse: null },
      state: "expired",
      reminderId,
    };
  }

  if (invite.status === "FAILED" || invite.status === "EXCLUDED") {
    return {
      invite: { ...invite, FeedbackResponse: null },
      state: "invalid",
      reminderId,
    };
  }

  return {
    invite: { ...invite, FeedbackResponse: null },
    state: "available",
    reminderId,
  };
}

export async function getPublicInviteView(
  token: string,
): Promise<PublicInviteView> {
  const { invite, state } = await loadPublicInvite(token);

  if (!invite) {
    return { state, campaign: null, school: null, questionnaire: null };
  }

  const isUsable = state === "available";
  return {
    state,
    campaign: {
      name: invite.Campaign.name,
      deadline: invite.Campaign.deadline
        ? invite.Campaign.deadline.toISOString()
        : null,
    },
    school: { name: invite.School.name },
    questionnaire: isUsable ? FEEDBACK_QUESTIONNAIRE : null,
  };
}

export type SubmitResult =
  | { ok: true; responseId: number }
  | { ok: false; status: number; errors: string[] };

/**
 * Grava a resposta de forma atômica. A restrição UNIQUE(FeedbackResponse.inviteId)
 * garante uma única resposta por escola/campanha mesmo com duplo clique,
 * refresh ou requisições concorrentes.
 */
export async function submitFeedbackResponse(
  token: string,
  payload: FeedbackSubmissionPayload,
  context: SubmitContext = {},
): Promise<SubmitResult> {
  const { invite, state, reminderId } = await loadPublicInvite(token);

  if (!invite) {
    return { ok: false, status: 404, errors: ["Link inválido."] };
  }
  if (state === "answered") {
    return {
      ok: false,
      status: 409,
      errors: ["Esta pesquisa já foi respondida para esta unidade escolar."],
    };
  }
  if (state === "expired") {
    return { ok: false, status: 410, errors: ["Este link expirou."] };
  }
  if (state === "closed") {
    return {
      ok: false,
      status: 410,
      errors: ["Esta campanha foi encerrada."],
    };
  }
  if (state === "invalid") {
    return { ok: false, status: 404, errors: ["Link inválido."] };
  }

  const validation = validateFeedbackSubmission(payload);
  if (!validation.ok) {
    return { ok: false, status: 422, errors: validation.errors };
  }

  try {
    const response = await prisma.$transaction(async (tx) => {
      const created = await tx.feedbackResponse.create({
        data: {
          campaignId: invite.campaignId,
          inviteId: invite.id,
          schoolId: invite.schoolId,
          channel: invite.Campaign.channel,
          respondentName: validation.respondent.name,
          respondentRegistration: validation.respondent.registration,
          respondentRole: validation.respondent.role,
          ipHash: hashRequestMetadata(context.ip),
          userAgentHash: hashRequestMetadata(context.userAgent),
          Answer: {
            create: validation.answers.map((answer) => ({
              questionKey: answer.questionKey,
              kind: answer.kind,
              optionKeys: answer.optionKeys,
              optionLabels: answer.optionLabels,
              textValue: answer.textValue,
              otherText: answer.otherText,
            })),
          },
        },
        select: { id: true },
      });

      await tx.feedbackInvite.update({
        where: { id: invite.id },
        data: { status: "ANSWERED", answeredAt: new Date() },
      });

      return created;
    });

    // Best-effort: uma resposta recebida tira da fila qualquer lembrete ainda
    // pendente para a mesma escola. A checagem de resposta no worker continua
    // sendo a garantia final antes de cada envio.
    try {
      const reminderClient = (
        prisma as unknown as {
          feedbackReminder?: {
            updateMany: (args: unknown) => Promise<unknown>;
          };
        }
      ).feedbackReminder;
      if (reminderClient) {
        await reminderClient.updateMany({
          where: {
            inviteId: invite.id,
            status: { in: ["PENDING", "PROCESSING"] },
          },
          data: {
            status: "SKIPPED_ANSWERED",
            lastError: "Resposta recebida antes do envio do lembrete.",
          },
        });

        // Se o lote ficou sem mensagens pendentes, conclui imediatamente em
        // vez de deixá-lo em SENDING até a próxima execução da fila.
        try {
          const { finalizeSendingReminderBatches } = await import("./reminders");
          await finalizeSendingReminderBatches(5);
        } catch {
          // A fila também conclui lotes vazios na próxima execução.
        }
      }
    } catch {
      // A resposta já foi gravada; a fila revalida a resposta antes de enviar.
    }

    if (reminderId) {
      try {
        const { logFeedbackAudit } = await import("./service");
        await logFeedbackAudit({
          campaignId: invite.campaignId,
          inviteId: invite.id,
          actor: { userId: "public:survey", name: "Formulário público", role: "PUBLIC" },
          action: "REMINDER_RESPONSE_RECEIVED",
          metadata: { reminderId },
        });
      } catch {
        // Auditoria não pode impedir o registro da resposta.
      }
    }

    return { ok: true, responseId: response.id };
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return {
        ok: false,
        status: 409,
        errors: ["Esta pesquisa já foi respondida para esta unidade escolar."],
      };
    }
    throw error;
  }
}
