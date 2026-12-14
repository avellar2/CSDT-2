import type { NextApiRequest, NextApiResponse } from "next";
import prisma from "@/utils/prisma";
import { requireFeedbackAdmin } from "@/utils/feedback/adminAuth";
import {
  computeParticipation,
  getFeedbackDashboardSnapshot,
  listCampaignSummaries,
} from "@/utils/feedback/adminQueries";
import { getRecipientPlan } from "@/utils/feedback/service";
import { getReminderStats, loadReminderPlan } from "@/utils/feedback/reminders";
import { summarizeRecipientPlan } from "@/utils/feedback/recipients";
import {
  FEEDBACK_INSTITUTIONAL_CONTACT,
  feedbackAppBaseUrl,
  feedbackQueueWorkerEnabled,
  feedbackSenderAddress,
  isOfficialBaseUrlValid,
} from "@/utils/feedback/config";

/** Números da visão geral do painel administrativo. */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const actor = await requireFeedbackAdmin(req, res);
  if (!actor) return;

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const plan = await getRecipientPlan();
    const [
      participation,
      campaigns,
      recentFailures,
      recentAudit,
      dashboard,
      responseGroups,
    ] = await Promise.all([
        computeParticipation(),
        listCampaignSummaries(),
        prisma.feedbackInvite.findMany({
          where: { status: "FAILED" },
          orderBy: { updatedAt: "desc" },
          take: 10,
          select: {
            id: true,
            schoolId: true,
            recipientEmail: true,
            lastError: true,
            updatedAt: true,
            School: { select: { name: true } },
            Campaign: { select: { id: true, name: true } },
          },
        }),
        prisma.feedbackAuditLog.findMany({
          orderBy: { createdAt: "desc" },
          take: 15,
          select: {
            id: true,
            action: true,
            actorName: true,
            actorRole: true,
            campaignId: true,
            createdAt: true,
          },
        }),
        getFeedbackDashboardSnapshot(actor.userId),
        prisma.feedbackResponse.groupBy({
          by: ["channel"],
          _count: { _all: true },
        }),
      ]);

    const responseCounts = {
      official:
        responseGroups.find((group) => group.channel === "OFFICIAL")?._count
          ._all ?? 0,
      test:
        responseGroups.find((group) => group.channel === "TEST")?._count._all ?? 0,
    };

    const officialCampaigns = campaigns.filter(
      (campaign) => campaign.channel === "OFFICIAL",
    );

    // Indicadores de lembrete separados dos convites originais. A ausência da
    // migration não derruba a visão geral: `available` fica false.
    let reminders: {
      available: boolean;
      campaignId: number | null;
      campaignName: string | null;
      respondedSchools: number;
      unrespondedSchools: number;
      eligibleForReminder: number;
      prepared: number;
      sent: number;
      cancelledAnswered: number;
      cancelled: number;
      failed: number;
      pending: number;
      lastReminderAt: Date | null;
      activeBatch: Awaited<ReturnType<typeof getReminderStats>>["activeBatch"];
    } = {
      available: false,
      campaignId: null,
      campaignName: null,
      respondedSchools: 0,
      unrespondedSchools: 0,
      eligibleForReminder: 0,
      prepared: 0,
      sent: 0,
      cancelledAnswered: 0,
      cancelled: 0,
      failed: 0,
      pending: 0,
      lastReminderAt: null,
      activeBatch: null,
    };

    if (dashboard.activeCampaign) {
      const campaignId = dashboard.activeCampaign.id;
      const [stats, plan] = await Promise.all([
        getReminderStats(campaignId),
        loadReminderPlan(campaignId).catch(() => null),
      ]);
      reminders = {
        ...stats,
        campaignId,
        campaignName: dashboard.activeCampaign.name,
        respondedSchools: plan?.plan.respondedSchools ?? dashboard.activeCampaign.responses,
        unrespondedSchools:
          plan?.plan.unrespondedSchools ?? dashboard.activeCampaign.pendingResponses,
        eligibleForReminder: plan?.plan.eligibleSchools ?? 0,
      };
    }

    return res.status(200).json({
      eligibility: summarizeRecipientPlan(plan),
      participation: {
        ...participation,
        unansweredSchools: Math.max(
          0,
          participation.invitationsTotal - participation.responses,
        ),
      },
      reminders,
      dashboard,
      responseCounts,
      campaigns: officialCampaigns.slice(0, 20),
      recentFailures,
      recentAudit,
      system: {
        smtpConfigured: Boolean(feedbackSenderAddress()),
        workerEnabled: feedbackQueueWorkerEnabled(),
        testRecipient: "vandersonavellar1997@gmail.com",
        institutionalContact: FEEDBACK_INSTITUTIONAL_CONTACT,
        officialBaseUrl: feedbackAppBaseUrl(),
        officialBaseUrlValid: isOfficialBaseUrlValid(feedbackAppBaseUrl()),
      },
    });
  } catch (error) {
    console.error("Erro ao carregar visão geral:", error);
    return res.status(500).json({ error: "Erro ao carregar visão geral." });
  }
}
