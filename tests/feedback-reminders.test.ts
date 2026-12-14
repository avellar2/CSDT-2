import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import {
  FEEDBACK_REMINDER_CONFIRMATION_PHRASE,
  FEEDBACK_REMINDER_DEFAULT_INTRO,
  FEEDBACK_REMINDER_DEFAULT_SUBJECT,
  feedbackReminderEmailExclusion,
} from "@/utils/feedback/config";
import {
  planReminderGroupSend,
  planReminderRecipients,
  type ReminderGroupRow,
  type ReminderInviteRow,
} from "@/utils/feedback/reminders";
import { buildFeedbackReminderEmail } from "@/utils/feedback/email";
import { encryptFeedbackToken } from "@/utils/feedback/tokens";

const readSrc = (relative: string) =>
  fs.readFileSync(path.join(process.cwd(), relative), "utf8");

const NOW = new Date("2026-12-14T12:00:00.000Z");
const FUTURE = new Date("2027-01-18T12:00:00.000Z");

function invite(
  id: number,
  schoolId: number,
  name: string,
  email: string,
  overrides: Partial<ReminderInviteRow> = {},
): ReminderInviteRow {
  return {
    id,
    schoolId,
    status: "SENT",
    recipientEmail: email,
    recipientEmailNormalized: email.toLowerCase(),
    expiresAt: FUTURE,
    reopenedAt: null,
    School: {
      id: schoolId,
      name,
      district: "1",
      inep: 33000000 + schoolId,
      students: 100,
      parentSchoolId: null,
      surveyUnitType: null,
      surveyEligible: null,
      surveyAuditReason: null,
    },
    FeedbackResponse: null,
    ...overrides,
  };
}

describe("Plano de lembretes para não respondentes", () => {
  it("inclui somente escolas que ainda não responderam", () => {
    const plan = planReminderRecipients(
      6,
      "Pesquisa de Feedback CSDT 2026",
      [
        invite(1, 1, "EM A", "a@edu.br"),
        invite(2, 2, "EM B", "b@edu.br", { FeedbackResponse: { id: 99 } }),
      ],
      NOW,
    );

    expect(plan.respondedSchools).toBe(1);
    expect(plan.unrespondedSchools).toBe(1);
    expect(plan.included.map((item) => item.schoolName)).toEqual(["EM A"]);
    expect(plan.totalMessages).toBe(1);
  });

  it("não lembra escola que respondeu por outro convite da campanha", () => {
    const plan = planReminderRecipients(
      6,
      "Campanha",
      [
        invite(1, 1, "EM A", "a@edu.br"),
        invite(2, 1, "EM A", "a@edu.br", {
          FeedbackResponse: { id: 50 },
          reopenedAt: new Date("2026-12-01T00:00:00Z"),
        }),
      ],
      NOW,
    );

    expect(plan.respondedSchools).toBe(1);
    expect(plan.unrespondedSchools).toBe(0);
    expect(plan.included).toHaveLength(0);
    expect(plan.excluded.some((item) => item.code === "ANSWERED")).toBe(true);
  });

  it("exclui endereço pessoal explicitamente, sem alterar o cadastro", () => {
    expect(
      feedbackReminderEmailExclusion("vandersonavellar1997@gmail.com"),
    ).toContain("pessoal");
    expect(feedbackReminderEmailExclusion("escola@smeduquedecaxias.rj.gov.br")).toBeNull();

    const plan = planReminderRecipients(
      6,
      "Campanha",
      [
        invite(1, 1, "EM ALINE GONÇALVES DE LIMA (UNIDADE EM OBRA)", "vandersonavellar1997@gmail.com"),
        invite(2, 2, "EM B", "b@edu.br"),
      ],
      NOW,
    );

    expect(plan.included.map((item) => item.schoolName)).toEqual(["EM B"]);
    expect(plan.excluded[0].code).toBe("PERSONAL_EMAIL");
  });

  it("exclui setores administrativos, reaberturas, expirados e status não enviado", () => {
    const plan = planReminderRecipients(
      6,
      "Campanha",
      [
        invite(1, 1, "SME", "sme@edu.br", {
          School: {
            id: 1,
            name: "SME",
            district: "SEDE",
            inep: 0,
            students: 0,
            parentSchoolId: null,
            surveyUnitType: "ADMIN_SECTOR",
            surveyEligible: false,
            surveyAuditReason: null,
          },
        }),
        invite(2, 2, "EM REABERTA", "r@edu.br", {
          reopenedAt: new Date("2026-12-01T00:00:00Z"),
        }),
        invite(3, 3, "EM EXPIRADA", "e@edu.br", {
          expiresAt: new Date("2026-12-01T00:00:00Z"),
        }),
        invite(4, 4, "EM PENDENTE", "p@edu.br", { status: "QUEUED" }),
        invite(5, 5, "EM OK", "ok@edu.br"),
      ],
      NOW,
    );

    expect(plan.included.map((item) => item.schoolName)).toEqual(["EM OK"]);
    expect(plan.excluded.map((item) => item.code)).toEqual([
      "NOT_SCHOOL",
      "REOPENED",
      "EXPIRED",
      "STATUS",
    ]);
  });

  it("agrupa e-mails compartilhados em uma única mensagem", () => {
    const plan = planReminderRecipients(
      6,
      "Campanha",
      [
        invite(1, 1, "EM A", "grupo@edu.br"),
        invite(2, 2, "ANEXO A", "GRUPO@edu.br"),
        invite(3, 3, "EM B", "b@edu.br"),
      ],
      NOW,
    );

    expect(plan.included).toHaveLength(3);
    expect(plan.totalMessages).toBe(2);
    expect(plan.savedMessages).toBe(1);
    expect(plan.groups.find((group) => group.email === "grupo@edu.br")?.invitations).toHaveLength(2);
    expect(plan.included.every((item) => item.sharedEmail === (item.emailNormalized === "grupo@edu.br"))).toBe(true);
  });

  it("quando uma escola do grupo respondeu, inclui só o link da outra", () => {
    const plan = planReminderRecipients(
      6,
      "Campanha",
      [
        invite(1, 1, "EM A", "grupo@edu.br", { FeedbackResponse: { id: 10 } }),
        invite(2, 2, "ANEXO A", "grupo@edu.br"),
      ],
      NOW,
    );

    expect(plan.included.map((item) => item.schoolName)).toEqual(["ANEXO A"]);
    expect(plan.totalMessages).toBe(1);
    expect(plan.included[0].sharedEmail).toBe(false);
  });
});

describe("Template do lembrete", () => {
  const input = {
    schoolLinks: [
      { schoolName: "EM Teste", url: "https://csdt.vercel.app/pesquisa/csdt/token" },
    ],
    baseUrl: "https://csdt.vercel.app",
  };

  it("usa o assunto e o texto oficiais por padrão", () => {
    expect(FEEDBACK_REMINDER_DEFAULT_SUBJECT).toBe(
      "CSDT | Lembrete – Pesquisa de Feedback 2026",
    );
    expect(FEEDBACK_REMINDER_DEFAULT_INTRO).toContain(
      "Até o momento, não identificamos o registro da resposta de sua unidade.",
    );

    const email = buildFeedbackReminderEmail(input);
    expect(email.subject).toBe(FEEDBACK_REMINDER_DEFAULT_SUBJECT);
    expect(email.html).toContain("Reiteramos o convite");
    expect(email.html).toContain("RESPONDER PESQUISA");
    expect(email.text).toContain("Reiteramos o convite");
  });

  it("mantém o layout institucional, o link alternativo e a assinatura", () => {
    const email = buildFeedbackReminderEmail(input);
    expect(email.html).toContain("<!DOCTYPE html>");
    expect(email.html).toContain("background-color:#0b2a5b");
    expect(email.html).toContain("Se o botão não abrir");
    expect(email.html).toContain(
      "https://csdt.vercel.app/pesquisa/csdt/token",
    );
    expect(email.html).toContain("csdt@smeduquedecaxias.rj.gov.br");
    expect(email.html).toContain("Equipe CSDT");
  });

  it("lista um link por escola em e-mail compartilhado", () => {
    const email = buildFeedbackReminderEmail({
      ...input,
      schoolLinks: [
        { schoolName: "EM A", url: "https://csdt.vercel.app/pesquisa/csdt/a" },
        { schoolName: "ANEXO A", url: "https://csdt.vercel.app/pesquisa/csdt/b" },
      ],
    });
    expect(email.html).toContain("EM A");
    expect(email.html).toContain("ANEXO A");
    expect(email.html).toContain("mais de uma unidade escolar");
    expect(email.text).toContain("Cada unidade possui um link próprio");
  });

  it("permite assunto e texto editáveis", () => {
    const email = buildFeedbackReminderEmail({
      ...input,
      subject: "Assunto personalizado",
      introText: "Primeiro parágrafo.\n\nSegundo parágrafo.",
    });
    expect(email.subject).toBe("Assunto personalizado");
    expect(email.html).toContain("Primeiro parágrafo.");
    expect(email.html).toContain("Segundo parágrafo.");
  });
});

function schoolRow(
  id: number,
  overrides: Partial<ReminderGroupRow["Invite"]["School"]> = {},
): ReminderGroupRow["Invite"]["School"] {
  return {
    id,
    name: `EM ${id}`,
    district: "1",
    inep: 33000000 + id,
    students: 100,
    parentSchoolId: null,
    surveyUnitType: null,
    surveyEligible: null,
    surveyAuditReason: null,
    ...overrides,
  };
}

function groupRow(
  id: number,
  overrides: {
    answered?: boolean;
    status?: string;
    email?: string;
    expiresAt?: Date;
    inviteStatus?: string;
    inviteExpiresAt?: Date;
    school?: ReturnType<typeof schoolRow>;
    tokenCipher?: string | null;
  } = {},
): ReminderGroupRow {
  const email = overrides.email ?? "grupo@edu.br";
  return {
    id,
    inviteId: 100 + id,
    status: overrides.status ?? "PENDING",
    recipientEmail: email,
    recipientEmailNormalized: email.toLowerCase(),
    ccStatus: null,
    tokenCipher:
      overrides.tokenCipher === undefined
        ? encryptFeedbackToken(`token-${id}`)
        : overrides.tokenCipher,
    expiresAt: overrides.expiresAt ?? FUTURE,
    attempts: 0,
    maxAttempts: 4,
    Invite: {
      id: 100 + id,
      status: overrides.inviteStatus ?? "SENT",
      expiresAt: overrides.inviteExpiresAt ?? FUTURE,
      FeedbackResponse: overrides.answered ? { id: 900 + id } : null,
      School: overrides.school ?? schoolRow(id),
    },
  };
}

describe("Grupo compartilhado — decisão imediatamente antes do SMTP", () => {
  it("linha primária respondeu antes do processamento: envia só o link restante", () => {
    const decision = planReminderGroupSend({
      rows: [
        groupRow(1, { answered: true }),
        groupRow(2),
      ],
      now: NOW,
      batchStatus: "SENDING",
      campaignStatus: "SENT",
    });

    expect(decision.kind).toBe("SEND");
    if (decision.kind === "SEND") {
      expect(decision.sendable.map((entry) => entry.row.id)).toEqual([2]);
      expect(decision.cancelledAnswered).toEqual([1]);
    }
  });

  it("linha primária respondeu durante o processamento: envia só a outra", () => {
    const decision = planReminderGroupSend({
      rows: [
        groupRow(1, { answered: true, status: "PROCESSING" }),
        groupRow(2, { status: "PROCESSING" }),
      ],
      now: NOW,
      batchStatus: "SENDING",
      campaignStatus: "SENT",
    });

    expect(decision.kind).toBe("SEND");
    if (decision.kind === "SEND") {
      expect(decision.sendable.map((entry) => entry.row.id)).toEqual([2]);
      expect(decision.cancelledAnswered).toEqual([1]);
    }
  });

  it("todas as escolas restantes responderam antes do envio: cancela", () => {
    const decision = planReminderGroupSend({
      rows: [
        groupRow(1, { answered: true, status: "PROCESSING" }),
        groupRow(2, { answered: true, status: "PROCESSING" }),
      ],
      now: NOW,
      batchStatus: "SENDING",
      campaignStatus: "SENT",
    });

    expect(decision.kind).toBe("CANCEL");
    if (decision.kind === "CANCEL") {
      expect(decision.cancelledAnswered.sort()).toEqual([1, 2]);
    }
  });

  it("token expirado durante a espera: cancela sem enviar", () => {
    const decision = planReminderGroupSend({
      rows: [groupRow(1, { expiresAt: new Date("2026-12-01T00:00:00Z") })],
      now: NOW,
      batchStatus: "SENDING",
      campaignStatus: "SENT",
    });

    expect(decision.kind).toBe("CANCEL");
    if (decision.kind === "CANCEL") {
      expect(decision.cancelledInvalid[0].reason).toContain("expirado");
    }
  });

  it("escola deixa de ser elegível: cancela sem enviar", () => {
    const decision = planReminderGroupSend({
      rows: [
        groupRow(1, {
          school: schoolRow(1, {
            surveyUnitType: "ADMIN_SECTOR",
            surveyEligible: false,
            district: "SEDE",
            inep: 0,
            students: 0,
          }),
        }),
      ],
      now: NOW,
      batchStatus: "SENDING",
      campaignStatus: "SENT",
    });

    expect(decision.kind).toBe("CANCEL");
    if (decision.kind === "CANCEL") {
      expect(decision.cancelledInvalid[0].reason).toContain("unidade escolar");
    }
  });

  it("endereço pessoal excluído: cancela sem enviar", () => {
    const decision = planReminderGroupSend({
      rows: [
        groupRow(1, {
          email: "vandersonavellar1997@gmail.com",
        }),
      ],
      now: NOW,
      batchStatus: "SENDING",
      campaignStatus: "SENT",
    });

    expect(decision.kind).toBe("CANCEL");
    if (decision.kind === "CANCEL") {
      expect(decision.cancelledInvalid[0].reason).toContain("pessoal");
    }
  });

  it("lote pausado ou cancelado: não envia", () => {
    for (const batchStatus of ["PAUSED", "CANCELLED", "COMPLETED", "READY"]) {
      const decision = planReminderGroupSend({
        rows: [groupRow(1, { status: "PROCESSING" })],
        now: NOW,
        batchStatus,
        campaignStatus: "SENT",
      });
      expect(decision.kind, batchStatus).toBe("SKIP");
    }
  });

  it("campanha encerrada: cancela todos os links", () => {
    const decision = planReminderGroupSend({
      rows: [groupRow(1, { status: "PROCESSING" })],
      now: NOW,
      batchStatus: "SENDING",
      campaignStatus: "CLOSED",
    });

    expect(decision.kind).toBe("CANCEL");
    if (decision.kind === "CANCEL") {
      expect(decision.cancelledInvalid[0].reason).toContain("encerrada");
    }
  });

  it("token de lembrete ausente/adulterado: cancela sem enviar", () => {
    const decision = planReminderGroupSend({
      rows: [groupRow(1, { tokenCipher: "v1.invalido" })],
      now: NOW,
      batchStatus: "SENDING",
      campaignStatus: "SENT",
    });

    expect(decision.kind).toBe("CANCEL");
    if (decision.kind === "CANCEL") {
      expect(decision.cancelledInvalid[0].reason).toContain("Token");
    }
  });
});

describe("Segurança do reenvio", () => {
  it("preparar o lote não envia e-mail", () => {
    const source = readSrc("src/utils/feedback/reminders.ts");
    const prepareBlock = source.slice(
      source.indexOf("export async function prepareReminderBatch"),
      source.indexOf("export async function authorizeReminderBatch"),
    );
    expect(prepareBlock).not.toContain("sendMail(");
    expect(prepareBlock).toContain("feedbackReminderBatch.create");
  });

  it("autorização exige frase exata e número esperado de mensagens", () => {
    expect(FEEDBACK_REMINDER_CONFIRMATION_PHRASE).toBe(
      "AUTORIZAR REENVIO DO LEMBRETE",
    );
    const source = readSrc("src/utils/feedback/reminders.ts");
    const authorizeBlock = source.slice(
      source.indexOf("export async function authorizeReminderBatch"),
      source.indexOf("export async function setReminderBatchStatus"),
    );
    expect(authorizeBlock).toContain("FEEDBACK_REMINDER_CONFIRMATION_PHRASE");
    expect(authorizeBlock).toContain("expectedMessages");
    expect(authorizeBlock).toContain("reconcileReminderElection");
  });

  it("a fila reivindica o grupo atomicamente e revalida todas as escolas antes do SMTP", () => {
    const source = readSrc("src/utils/feedback/reminders.ts");
    expect(source).toContain("FOR UPDATE");
    expect(source).toContain("claimReminderGroup");
    expect(source).toContain("planReminderGroupSend");
    expect(source).toContain("loadReminderGroupRows");
    expect(source).toContain("freshRows");
    expect(source).toContain("releaseStaleReminderProcessing");
    expect(source).toContain("finalizeSendingReminderBatches");
    expect(source).toContain("SKIPPED_ANSWERED");
    expect(source).toContain("status: \"PROCESSING\"");
    expect(source).toContain("aceite SMTP incerto");
    const queueBlock = source.slice(
      source.indexOf("export async function processFeedbackReminderQueue"),
      source.indexOf("export async function finalizeReminderBatchIfDone"),
    );
    expect(queueBlock).not.toContain("isPrimaryForEmail");
  });

  it("não altera convites respondidos, respostas, campanha ou estatísticas", () => {
    const source = readSrc("src/utils/feedback/reminders.ts");
    expect(source).not.toContain("feedbackCampaign.create");
    expect(source).not.toContain("feedbackCampaign.update");
    expect(source).not.toContain("feedbackInvite.update");
    expect(source).not.toContain("feedbackResponse.update");
    expect(source).not.toContain("feedbackResponse.delete");
  });

  it("não registra tokens em auditoria", () => {
    const source = readSrc("src/utils/feedback/reminders.ts");
    expect(source).not.toMatch(/metadata:\s*{[^}]*(tokenHash|tokenCipher|tokenHint)/i);
    expect(source).not.toMatch(/metadata:\s*{[^}]*token/i);
  });

  it("impede lote duplicado enquanto houver lote ativo", () => {
    const source = readSrc("src/utils/feedback/reminders.ts");
    expect(source).toContain("DRAFT\", \"READY\", \"SENDING\", \"PAUSED");
    expect(source).toContain("Já existe um lote de lembretes em andamento");
  });

  it("processa em lotes de até cinco mensagens", () => {
    const source = readSrc("src/utils/feedback/reminders.ts");
    expect(source).toContain("FEEDBACK_QUEUE_BATCH_SIZE");
    expect(source).toContain("Math.min(");
    expect(source).not.toMatch(/while\s*\(/);
  });

  it("a migration é aditiva, tem RLS e revoga acesso direto", () => {
    const sql = readSrc(
      "prisma/migrations/20261214120000_add_feedback_reminders/migration.sql",
    );
    expect(sql).not.toMatch(/DROP TABLE/i);
    expect(sql).not.toMatch(/DELETE FROM/i);
    expect(sql).not.toMatch(/TRUNCATE/i);
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain('REVOKE ALL ON TABLE "public"."FeedbackReminder"');
    expect(sql).toContain("FeedbackReminder_batchId_inviteId_key");
  });

  it("as APIs de lembrete são exclusivas do ADMTOTAL", () => {
    for (const file of [
      "src/pages/api/feedback/admin/campaigns/[id]/reminders.ts",
      "src/pages/api/feedback/admin/campaigns/[id]/reminders/[batchId]/authorize.ts",
      "src/pages/api/feedback/admin/campaigns/[id]/reminders/[batchId]/action.ts",
    ]) {
      expect(readSrc(file), file).toContain("requireFeedbackAdmin");
    }
  });

  it("o bloqueio de campanha oficial em Preview continua sendo aplicado", () => {
    const source = readSrc("src/utils/feedback/reminders.ts");
    expect(source).toContain("assertOfficialUrlForCampaign");
  });
});
