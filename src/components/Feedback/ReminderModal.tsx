import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Loader2,
  Mail,
  Pause,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Users,
  X,
} from "lucide-react";
import { feedbackApi } from "./api";
import { EmailPreviewModal, type EmailPreviewContent } from "./EmailPreviewModal";
import {
  FEEDBACK_REMINDER_CONFIRMATION_PHRASE,
  FEEDBACK_REMINDER_DEFAULT_INTRO,
  FEEDBACK_REMINDER_DEFAULT_SUBJECT,
} from "@/utils/feedback/config";

interface ReminderIncluded {
  inviteId: number;
  schoolId: number;
  schoolName: string;
  district: string | null;
  email: string;
  sharedEmail: boolean;
  expiresAt: string;
}

interface ReminderExcluded {
  inviteId: number;
  schoolId: number;
  schoolName: string;
  email: string | null;
  code: string;
  reason: string;
}

interface ReminderStats {
  available: boolean;
  prepared: number;
  sent: number;
  cancelledAnswered: number;
  cancelled: number;
  failed: number;
  pending: number;
  lastReminderAt: string | null;
  activeBatch: {
    id: number;
    status: string;
    subject: string;
    introText: string | null;
    createdAt: string;
    prepared: number;
    sent: number;
    pending: number;
    messages: number;
  } | null;
}

interface ReminderPlanResponse {
  campaign: { id: number; name: string; status: string };
  summary: {
    respondedSchools: number;
    unrespondedSchools: number;
    eligibleSchools: number;
    totalMessages: number;
    savedMessages: number;
    excludedRecords: number;
  };
  included: ReminderIncluded[];
  excluded: ReminderExcluded[];
  groups: Array<{ email: string; schools: string[] }>;
  defaults: { subject: string; introText: string };
  preview: EmailPreviewContent;
  stats: ReminderStats;
  delivery: {
    cc: string;
    replyTo: string;
    linkBaseUrl: string;
    officialBaseUrl: string;
    officialBaseUrlValid: boolean;
    officialBaseUrlError: string | null;
  };
}

interface PrepareResponse {
  batchId: number;
  prepared: number;
  messages: number;
  skipped: number;
  preview: EmailPreviewContent;
  message: string;
  workerEnabled: boolean;
}

interface PreparedState {
  batchId: number;
  prepared: number;
  messages: number;
  skipped: number;
  preview: EmailPreviewContent;
  status: string;
}

const STATUS_LABELS: Record<string, string> = {
  DRAFT: "Rascunho",
  READY: "Pronto para autorização",
  SENDING: "Em envio",
  PAUSED: "Pausado",
  COMPLETED: "Concluído",
  CANCELLED: "Cancelado",
};

export function ReminderModal({
  campaignId,
  onClose,
  onChanged,
}: {
  campaignId: number;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [plan, setPlan] = useState<ReminderPlanResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [subject, setSubject] = useState(FEEDBACK_REMINDER_DEFAULT_SUBJECT);
  const [introText, setIntroText] = useState(FEEDBACK_REMINDER_DEFAULT_INTRO);
  const [prepared, setPrepared] = useState<PreparedState | null>(null);

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState<EmailPreviewContent | null>(null);

  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirmText, setConfirmText] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await feedbackApi<ReminderPlanResponse>(
        `/api/feedback/admin/campaigns/${campaignId}/reminders`,
      );
      setPlan(response);
      setSubject(response.defaults.subject);
      setIntroText(response.defaults.introText);
      setPreviewData(response.preview);
      setSelected(new Set(response.included.map((item) => item.inviteId)));

      const active = response.stats.activeBatch;
      if (active) {
        setPrepared({
          batchId: active.id,
          prepared: active.prepared,
          messages: active.messages,
          skipped: 0,
          preview: response.preview,
          status: active.status,
        });
        if (active.subject) setSubject(active.subject);
        if (active.introText) setIntroText(active.introText);
      } else {
        setPrepared(null);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Erro ao carregar o plano de reenvio.",
      );
    } finally {
      setLoading(false);
    }
  }, [campaignId]);

  useEffect(() => {
    load();
  }, [load]);

  const selectedIncluded = useMemo(
    () => (plan ? plan.included.filter((item) => selected.has(item.inviteId)) : []),
    [plan, selected],
  );

  const liveMessages = useMemo(() => {
    const emails = new Set(selectedIncluded.map((item) => item.email.toLowerCase()));
    return emails.size;
  }, [selectedIncluded]);

  const toggleSchool = (inviteId: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(inviteId)) next.delete(inviteId);
      else next.add(inviteId);
      return next;
    });
  };

  const selectAll = () => {
    if (!plan) return;
    setSelected(new Set(plan.included.map((item) => item.inviteId)));
  };

  const clearAll = () => setSelected(new Set());

  const openPreview = async () => {
    setBusy("preview");
    setError(null);
    try {
      const params = new URLSearchParams({ subject, introText });
      const response = await feedbackApi<ReminderPlanResponse>(
        `/api/feedback/admin/campaigns/${campaignId}/reminders?${params.toString()}`,
      );
      setPreviewData(response.preview);
      setPreviewOpen(true);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Erro ao gerar pré-visualização.",
      );
    } finally {
      setBusy(null);
    }
  };

  const prepare = async () => {
    if (!plan) return;
    setBusy("prepare");
    setError(null);
    setNotice(null);
    try {
      const result = await feedbackApi<PrepareResponse>(
        `/api/feedback/admin/campaigns/${campaignId}/reminders`,
        {
          method: "POST",
          body: JSON.stringify({
            inviteIds: Array.from(selected),
            subject,
            introText,
          }),
        },
      );
      setPrepared({
        batchId: result.batchId,
        prepared: result.prepared,
        messages: result.messages,
        skipped: result.skipped,
        preview: result.preview,
        status: "READY",
      });
      setPreviewData(result.preview);
      setNotice(
        `${result.message} Lote #${result.batchId}: ${result.prepared} escola(s) em ${result.messages} mensagem(ns).`,
      );
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro ao preparar lembretes.");
    } finally {
      setBusy(null);
    }
  };

  const authorize = async () => {
    if (!prepared) return;
    setBusy("authorize");
    setError(null);
    setNotice(null);
    try {
      const result = await feedbackApi<{
        queued: number;
        total: number;
        cancelledAnswered: number;
        message: string;
      }>(
        `/api/feedback/admin/campaigns/${campaignId}/reminders/${prepared.batchId}/authorize`,
        {
          method: "POST",
          body: JSON.stringify({
            confirm: true,
            confirmationText: confirmText,
            expectedMessages: prepared.messages,
          }),
        },
      );
      setPrepared((current) =>
        current ? { ...current, status: "SENDING" } : current,
      );
      setConfirmChecked(false);
      setConfirmText("");
      setNotice(
        `${result.message} Mensagens liberadas: ${result.queued}. Canceladas por resposta: ${result.cancelledAnswered}.`,
      );
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro ao autorizar lembretes.");
    } finally {
      setBusy(null);
    }
  };

  const changeBatchStatus = async (action: "PAUSE" | "RESUME" | "CANCEL") => {
    if (!prepared) return;
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      await feedbackApi(
        `/api/feedback/admin/campaigns/${campaignId}/reminders/${prepared.batchId}/action`,
        { method: "POST", body: JSON.stringify({ action }) },
      );
      setNotice(
        action === "PAUSE"
          ? "Lote pausado. Novos lembretes ficam suspensos até retomar."
          : action === "RESUME"
            ? "Lote retomado."
            : "Lote cancelado. Nenhum lembrete pendente será enviado.",
      );
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro ao alterar o lote.");
    } finally {
      setBusy(null);
    }
  };

  const stats = plan?.stats;
  const isBatchOpen = prepared
    ? ["READY", "SENDING", "PAUSED"].includes(prepared.status)
    : false;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Reenviar lembrete para escolas não respondentes"
      className="fixed inset-0 z-40 flex items-start justify-center overflow-y-auto bg-slate-900/60 p-3 sm:p-6"
      onClick={onClose}
    >
      <div
        className="my-4 w-full max-w-5xl rounded-2xl bg-white shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 flex-none items-center justify-center rounded-xl bg-[#0b2a5b] text-white">
              <Mail className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-[#0b2a5b]">
                Reenviar para não respondentes
              </h2>
              <p className="mt-0.5 text-xs text-slate-600">
                Lembrete da campanha original. Preparar nunca envia e-mail.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="rounded-md p-2 text-slate-500 hover:bg-slate-100"
          >
            <X className="h-5 w-5" />
          </button>
        </header>

        <div className="max-h-[80vh] space-y-4 overflow-y-auto px-5 py-4">
          {loading && (
            <div className="flex items-center gap-2 py-10 text-sm text-slate-600">
              <Loader2 className="h-4 w-4 animate-spin" /> Calculando escolas não
              respondentes...
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
              {error}
            </div>
          )}
          {notice && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
              {notice}
            </div>
          )}

          {plan && (
            <>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <MiniStat
                  label="Escolas respondentes"
                  value={plan.summary.respondedSchools}
                  tone="success"
                />
                <MiniStat
                  label="Escolas não respondentes"
                  value={plan.summary.unrespondedSchools}
                />
                <MiniStat
                  label="Elegíveis para lembrete"
                  value={plan.summary.eligibleSchools}
                />
                <MiniStat
                  label="Mensagens previstas"
                  value={prepared ? prepared.messages : liveMessages}
                  tone="info"
                />
              </div>

              {!plan.stats.available && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
                  <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" />
                  <p>
                    A estrutura de lembretes ainda não existe no banco. Aplique a
                    migration aditiva <code>20261214120000_add_feedback_reminders</code>{" "}
                    antes de preparar o lote.
                  </p>
                </div>
              )}

              <div className="grid gap-4 lg:grid-cols-2">
                <label className="text-xs font-medium text-slate-600">
                  Assunto
                  <input
                    value={subject}
                    onChange={(event) => setSubject(event.target.value)}
                    maxLength={300}
                    className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                  />
                </label>
                <div className="flex items-end gap-2">
                  <button
                    type="button"
                    onClick={openPreview}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    <Eye className="h-3.5 w-3.5" /> Prévia do e-mail
                  </button>
                  <button
                    type="button"
                    onClick={load}
                    disabled={loading}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                    Atualizar
                  </button>
                </div>
                <label className="text-xs font-medium text-slate-600 lg:col-span-2">
                  Texto introdutório
                  <textarea
                    value={introText}
                    onChange={(event) => setIntroText(event.target.value)}
                    rows={7}
                    maxLength={2000}
                    className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                  />
                </label>
              </div>

              {!prepared && (
                <>
                  <section className="rounded-xl border border-slate-200">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-2.5">
                      <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-800">
                        <Users className="h-4 w-4 text-[#1d4ed8]" /> Destinatários (
                        {selectedIncluded.length} escolas)
                      </h3>
                      <div className="flex gap-2 text-xs">
                        <button
                          type="button"
                          onClick={selectAll}
                          className="font-medium text-[#1d4ed8] hover:underline"
                        >
                          Selecionar todas
                        </button>
                        <button
                          type="button"
                          onClick={clearAll}
                          className="font-medium text-slate-500 hover:underline"
                        >
                          Limpar
                        </button>
                      </div>
                    </div>
                    <ul className="max-h-64 divide-y divide-slate-100 overflow-y-auto">
                      {plan.included.map((item) => (
                        <li key={item.inviteId} className="flex items-start gap-3 px-4 py-2">
                          <input
                            type="checkbox"
                            checked={selected.has(item.inviteId)}
                            onChange={() => toggleSchool(item.inviteId)}
                            className="mt-0.5 h-4 w-4 accent-[#1d4ed8]"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium text-slate-800">
                              {item.schoolName}
                              {item.sharedEmail && (
                                <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                                  e-mail compartilhado
                                </span>
                              )}
                            </p>
                            <p className="truncate text-[11px] text-slate-500">
                              {item.email}
                              {item.district ? ` · Distrito ${item.district}` : ""}
                            </p>
                          </div>
                        </li>
                      ))}
                      {plan.included.length === 0 && (
                        <li className="px-4 py-8 text-center text-sm text-slate-500">
                          Nenhuma escola não respondente elegível.
                        </li>
                      )}
                    </ul>
                  </section>

                  {plan.excluded.length > 0 && (
                    <details className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                      <summary className="cursor-pointer text-xs font-semibold text-slate-700">
                        Excluídos do reenvio e motivos ({plan.excluded.length})
                      </summary>
                      <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto text-[11px] text-slate-600">
                        {plan.excluded.map((item) => (
                          <li key={item.inviteId}>
                            <span className="font-medium text-slate-800">
                              {item.schoolName}
                            </span>{" "}
                            — {item.reason}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50/60 p-3">
                    <p className="text-xs text-amber-900">
                      <strong>{liveMessages}</strong> mensagem(ns) para{" "}
                      <strong>{selectedIncluded.length}</strong> escola(s). E-mails
                      compartilhados geram uma única mensagem com um link por escola.
                    </p>
                    <button
                      type="button"
                      onClick={prepare}
                      disabled={
                        busy === "prepare" ||
                        selectedIncluded.length === 0 ||
                        !plan.stats.available ||
                        plan.delivery.officialBaseUrlValid === false
                      }
                      className="inline-flex items-center gap-2 rounded-md bg-[#1d4ed8] px-4 py-2.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {busy === "prepare" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Users className="h-3.5 w-3.5" />
                      )}
                      Preparar lembretes ({liveMessages})
                    </button>
                  </div>
                  {plan.delivery.officialBaseUrlValid === false && (
                    <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-800">
                      <strong>Envio oficial bloqueado:</strong>{" "}
                      {plan.delivery.officialBaseUrlError ||
                        "URL de produção inválida."}
                    </div>
                  )}
                  <p className="text-[11px] text-slate-500">
                    Nenhuma mensagem é enviada nesta etapa. O envio só acontece
                    depois da autorização explícita e em lotes de até 5 mensagens.
                  </p>
                </>
              )}

              {prepared && (
                <section className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-800">
                        Lote #{prepared.batchId} —{" "}
                        {STATUS_LABELS[prepared.status] ?? prepared.status}
                      </h3>
                      <p className="text-xs text-slate-600">
                        {prepared.prepared} escola(s) · {prepared.messages} mensagem(ns)
                        {prepared.skipped > 0
                          ? ` · ${prepared.skipped} selecionada(s) já não elegível(is)`
                          : ""}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={openPreview}
                        className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700"
                      >
                        <Eye className="h-3.5 w-3.5" /> Prévia
                      </button>
                      {prepared.status === "SENDING" && (
                        <button
                          type="button"
                          onClick={() => changeBatchStatus("PAUSE")}
                          disabled={busy === "PAUSE"}
                          className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800"
                        >
                          <Pause className="h-3.5 w-3.5" /> Pausar
                        </button>
                      )}
                      {prepared.status === "PAUSED" && (
                        <button
                          type="button"
                          onClick={() => changeBatchStatus("RESUME")}
                          disabled={busy === "RESUME"}
                          className="inline-flex items-center gap-1.5 rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800"
                        >
                          <Play className="h-3.5 w-3.5" /> Retomar
                        </button>
                      )}
                      {isBatchOpen && (
                        <button
                          type="button"
                          onClick={() => changeBatchStatus("CANCEL")}
                          disabled={busy === "CANCEL"}
                          className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-600"
                        >
                          Cancelar lote
                        </button>
                      )}
                    </div>
                  </div>

                  {["READY", "PAUSED"].includes(prepared.status) && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-4">
                      <h4 className="flex items-center gap-2 text-sm font-semibold text-amber-900">
                        <ShieldAlert className="h-4 w-4" /> Autorização de envio
                      </h4>
                      <p className="mt-1 text-xs text-amber-900">
                        {prepared.messages} mensagem(ns) serão enfileiradas. A escola
                        que responder antes da vez é cancelada automaticamente; em
                        e-mails compartilhados, só o link de quem ainda não respondeu
                        é enviado.
                      </p>
                      <label className="mt-3 flex items-start gap-2 text-xs text-amber-900">
                        <input
                          type="checkbox"
                          checked={confirmChecked}
                          onChange={(event) => setConfirmChecked(event.target.checked)}
                          className="mt-0.5 h-4 w-4 accent-[#1d4ed8]"
                        />
                        Confirmo que revisei os destinatários e o texto do lembrete.
                      </label>
                      <label className="mt-2 block text-xs font-medium text-amber-900">
                        Digite exatamente{" "}
                        <code className="rounded bg-amber-100 px-1">
                          {FEEDBACK_REMINDER_CONFIRMATION_PHRASE}
                        </code>
                        <input
                          value={confirmText}
                          onChange={(event) => setConfirmText(event.target.value)}
                          className="mt-1 w-full rounded-md border border-amber-300 bg-white px-3 py-2 text-sm"
                          placeholder={FEEDBACK_REMINDER_CONFIRMATION_PHRASE}
                        />
                      </label>
                      <button
                        type="button"
                        onClick={authorize}
                        disabled={
                          busy === "authorize" ||
                          !confirmChecked ||
                          confirmText !== FEEDBACK_REMINDER_CONFIRMATION_PHRASE ||
                          prepared.messages === 0
                        }
                        className="mt-3 inline-flex items-center gap-2 rounded-md bg-[#1d4ed8] px-4 py-2.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Send className="h-3.5 w-3.5" /> AUTORIZAR REENVIO
                      </button>
                    </div>
                  )}

                  {prepared.status === "SENDING" && (
                    <div className="flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-900">
                      <RefreshCw className="mt-0.5 h-4 w-4 flex-none" />
                      <p>
                        Lote autorizado. Use <strong>Processar lote</strong> ou o{" "}
                        <strong>processamento automático</strong> na campanha para
                        enviar em lotes de até 5 mensagens. O worker precisa estar
                        habilitado.
                      </p>
                    </div>
                  )}
                </section>
              )}

              {stats && stats.available && (
                <section className="rounded-xl border border-slate-200 p-4">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-800">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" /> Indicadores
                    de lembretes
                  </h3>
                  <dl className="mt-3 grid gap-2 text-xs text-slate-600 sm:grid-cols-2 lg:grid-cols-4">
                    <StatRow label="Preparados" value={stats.prepared} />
                    <StatRow label="Enviados" value={stats.sent} />
                    <StatRow
                      label="Cancelados por resposta"
                      value={stats.cancelledAnswered}
                    />
                    <StatRow label="Falhas" value={stats.failed} />
                    <StatRow label="Pendentes" value={stats.pending} />
                    <StatRow label="Cancelados" value={stats.cancelled} />
                    <StatRow
                      label="Último lembrete"
                      value={
                        stats.lastReminderAt
                          ? new Date(stats.lastReminderAt).toLocaleString("pt-BR", {
                              timeZone: "America/Sao_Paulo",
                            })
                          : "—"
                      }
                    />
                    <StatRow
                      label="Participação"
                      value={`${
                        plan.summary.respondedSchools + plan.summary.unrespondedSchools > 0
                          ? Math.round(
                              (plan.summary.respondedSchools /
                                (plan.summary.respondedSchools +
                                  plan.summary.unrespondedSchools)) *
                                1000,
                            ) / 10
                          : 0
                      }%`}
                    />
                  </dl>
                </section>
              )}
            </>
          )}
        </div>
      </div>

      {previewOpen && previewData && (
        <EmailPreviewModal
          preview={previewData}
          onClose={() => setPreviewOpen(false)}
          title="Prévia do lembrete"
        />
      )}
    </div>
  );
}

function MiniStat({
  label,
  value,
  tone = "default",
}: {
  label: string;
  value: number;
  tone?: "default" | "success" | "info";
}) {
  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <p className="text-[11px] text-slate-500">{label}</p>
      <p
        className={`text-lg font-semibold tabular-nums ${
          tone === "success"
            ? "text-emerald-700"
            : tone === "info"
              ? "text-[#1d4ed8]"
              : "text-slate-800"
        }`}
      >
        {value}
      </p>
    </div>
  );
}

function StatRow({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="flex justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2">
      <dt>{label}</dt>
      <dd className="font-semibold tabular-nums text-slate-800">{value}</dd>
    </div>
  );
}
