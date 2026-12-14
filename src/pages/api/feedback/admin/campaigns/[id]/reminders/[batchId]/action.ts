import type { NextApiRequest, NextApiResponse } from "next";
import { requireFeedbackAdmin } from "@/utils/feedback/adminAuth";
import { setReminderBatchStatus } from "@/utils/feedback/reminders";
import { FeedbackServiceError } from "@/utils/feedback/service";

const ACTIONS = new Set(["PAUSE", "RESUME", "CANCEL"]);

/** Pausa, retoma ou cancela um lote de lembretes. */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const actor = await requireFeedbackAdmin(req, res);
  if (!actor) return;

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const campaignId = Number(req.query.id);
  const batchId = Number(req.query.batchId);
  const action = String(req.body?.action ?? "");

  if (
    !Number.isInteger(campaignId) ||
    campaignId <= 0 ||
    !Number.isInteger(batchId) ||
    batchId <= 0
  ) {
    return res.status(400).json({ error: "Campanha ou lote inválido." });
  }
  if (!ACTIONS.has(action)) {
    return res.status(400).json({ error: "Ação inválida." });
  }

  try {
    await setReminderBatchStatus({
      campaignId,
      batchId,
      actor,
      action: action as "PAUSE" | "RESUME" | "CANCEL",
    });
    return res.status(200).json({ success: true });
  } catch (error) {
    if (error instanceof FeedbackServiceError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Erro ao alterar lote de lembretes:", error);
    return res.status(500).json({ error: "Erro ao alterar lote de lembretes." });
  }
}
