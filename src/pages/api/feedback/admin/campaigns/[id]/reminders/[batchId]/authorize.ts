import type { NextApiRequest, NextApiResponse } from "next";
import { requireFeedbackAdmin } from "@/utils/feedback/adminAuth";
import { feedbackQueueWorkerEnabled } from "@/utils/feedback/config";
import {
  authorizeReminderBatch,
} from "@/utils/feedback/reminders";
import { FeedbackServiceError } from "@/utils/feedback/service";

/**
 * Autorização explícita do reenvio. Não envia diretamente: libera a fila, que
 * processa em lotes de até cinco mensagens.
 */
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
  if (
    !Number.isInteger(campaignId) ||
    campaignId <= 0 ||
    !Number.isInteger(batchId) ||
    batchId <= 0
  ) {
    return res.status(400).json({ error: "Campanha ou lote inválido." });
  }

  const body = req.body ?? {};
  if (body.confirm !== true) {
    return res.status(400).json({
      error: "Confirmação explícita obrigatória para autorizar o reenvio.",
    });
  }

  try {
    const result = await authorizeReminderBatch({
      campaignId,
      batchId,
      actor,
      expectedMessages: Number(body.expectedMessages),
      confirmationText: String(body.confirmationText ?? ""),
    });

    return res.status(200).json({
      ...result,
      workerEnabled: feedbackQueueWorkerEnabled(),
      message: feedbackQueueWorkerEnabled()
        ? "Reenvio autorizado. Os lembretes serão processados em lotes pela fila."
        : "Reenvio autorizado, mas o worker está desabilitado (FEEDBACK_QUEUE_WORKER_ENABLED). Nenhuma mensagem será enviada até habilitar.",
    });
  } catch (error) {
    if (error instanceof FeedbackServiceError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Erro ao autorizar lembretes:", error);
    return res.status(500).json({ error: "Erro ao autorizar lembretes." });
  }
}
