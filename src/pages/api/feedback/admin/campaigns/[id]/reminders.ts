import type { NextApiRequest, NextApiResponse } from "next";
import { requireFeedbackAdmin } from "@/utils/feedback/adminAuth";
import {
  FEEDBACK_REMINDER_DEFAULT_INTRO,
  FEEDBACK_REMINDER_DEFAULT_SUBJECT,
  FEEDBACK_INSTITUTIONAL_CONTACT,
  FEEDBACK_OFFICIAL_CC,
  feedbackAppBaseUrl,
  isOfficialBaseUrlValid,
} from "@/utils/feedback/config";
import {
  buildReminderPreview,
  getReminderStats,
  loadReminderPlan,
  prepareReminderBatch,
} from "@/utils/feedback/reminders";
import {
  FeedbackServiceError,
  assertOfficialUrlForCampaign,
} from "@/utils/feedback/service";

/**
 * Plano de reenvio para escolas que ainda não responderam.
 *
 * GET: apenas consulta (não cria nada).
 * POST: prepara o lote e os tokens; NUNCA envia e-mail.
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const actor = await requireFeedbackAdmin(req, res);
  if (!actor) return;

  const campaignId = Number(req.query.id);
  if (!Number.isInteger(campaignId) || campaignId <= 0) {
    return res.status(400).json({ error: "Campanha inválida." });
  }

  if (req.method === "GET") {
    try {
      const { campaign, plan } = await loadReminderPlan(campaignId);
      if (campaign.status !== "SENT") {
        return res.status(409).json({
          error:
            "O reenvio só pode ser preparado para uma campanha oficial já enviada.",
        });
      }

      const baseUrl = feedbackAppBaseUrl();
      const urlCheck = isOfficialBaseUrlValid(baseUrl);
      const subject =
        typeof req.query.subject === "string" && req.query.subject.trim()
          ? req.query.subject.trim().slice(0, 300)
          : FEEDBACK_REMINDER_DEFAULT_SUBJECT;
      const introText =
        typeof req.query.introText === "string" && req.query.introText.trim()
          ? req.query.introText.trim().slice(0, 2000)
          : FEEDBACK_REMINDER_DEFAULT_INTRO;

      const [stats, preview] = await Promise.all([
        getReminderStats(campaignId),
        Promise.resolve(
          buildReminderPreview({
            plan,
            subject,
            introText,
            baseUrl,
            deadline: campaign.deadline,
          }),
        ),
      ]);

      return res.status(200).json({
        campaign: { id: campaign.id, name: campaign.name, status: campaign.status },
        summary: {
          respondedSchools: plan.respondedSchools,
          unrespondedSchools: plan.unrespondedSchools,
          eligibleSchools: plan.eligibleSchools,
          totalMessages: plan.totalMessages,
          savedMessages: plan.savedMessages,
          excludedRecords: plan.excluded.length,
        },
        included: plan.included.map((invitation) => ({
          inviteId: invitation.inviteId,
          schoolId: invitation.schoolId,
          schoolName: invitation.schoolName,
          district: invitation.district,
          email: invitation.email,
          sharedEmail: invitation.sharedEmail,
          expiresAt: invitation.expiresAt,
        })),
        excluded: plan.excluded,
        groups: plan.groups.map((group) => ({
          email: group.email,
          schools: group.invitations.map((invitation) => invitation.schoolName),
        })),
        defaults: { subject, introText },
        preview,
        stats,
        delivery: {
          to: "e-mail da unidade escolar",
          cc: FEEDBACK_OFFICIAL_CC,
          replyTo: FEEDBACK_INSTITUTIONAL_CONTACT,
          linkBaseUrl: baseUrl,
          officialBaseUrl: baseUrl,
          officialBaseUrlValid: urlCheck.ok,
          officialBaseUrlError: urlCheck.reason ?? null,
        },
      });
    } catch (error) {
      if (error instanceof FeedbackServiceError) {
        return res.status(error.status).json({ error: error.message });
      }
      console.error("Erro ao planejar lembretes:", error);
      return res.status(500).json({ error: "Erro ao planejar lembretes." });
    }
  }

  if (req.method === "POST") {
    try {
      assertOfficialUrlForCampaign(feedbackAppBaseUrl(req.headers.host));
      const body = req.body ?? {};
      const inviteIds = Array.isArray(body.inviteIds)
        ? body.inviteIds
            .map((value: unknown) => Number(value))
            .filter((value: number) => Number.isInteger(value) && value > 0)
        : undefined;

      const result = await prepareReminderBatch({
        campaignId,
        actor,
        subject: typeof body.subject === "string" ? body.subject : undefined,
        introText:
          typeof body.introText === "string" ? body.introText : undefined,
        inviteIds,
        baseUrl: feedbackAppBaseUrl(req.headers.host),
      });

      return res.status(200).json({
        ...result,
        message:
          "Lembretes preparados. Nenhuma mensagem foi enviada; o envio depende de autorização explícita.",
        workerEnabled: process.env.FEEDBACK_QUEUE_WORKER_ENABLED === "true",
      });
    } catch (error) {
      if (error instanceof FeedbackServiceError) {
        return res.status(error.status).json({ error: error.message });
      }
      console.error("Erro ao preparar lembretes:", error);
      return res.status(500).json({ error: "Erro ao preparar lembretes." });
    }
  }

  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({ error: "Method Not Allowed" });
}
