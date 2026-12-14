import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  reminderFindMany: vi.fn(),
  reminderUpdateMany: vi.fn(),
  reminderCount: vi.fn(),
  batchFindMany: vi.fn(),
  batchFindUnique: vi.fn(),
  batchUpdateMany: vi.fn(),
  auditCreate: vi.fn(),
  queryRaw: vi.fn(),
  txUpdateMany: vi.fn(),
  txUpdate: vi.fn(),
}));

vi.mock("@/utils/prisma", () => {
  const tx = {
    $queryRaw: mocks.queryRaw,
    feedbackReminder: {
      updateMany: mocks.txUpdateMany,
      update: mocks.txUpdate,
    },
  };
  return {
    default: {
      $transaction: async (arg: unknown) =>
        typeof arg === "function"
          ? (arg as (client: typeof tx) => unknown)(tx)
          : Promise.all(arg as unknown[]),
      feedbackReminder: {
        findMany: mocks.reminderFindMany,
        updateMany: mocks.reminderUpdateMany,
        count: mocks.reminderCount,
      },
      feedbackReminderBatch: {
        findMany: mocks.batchFindMany,
        findUnique: mocks.batchFindUnique,
        updateMany: mocks.batchUpdateMany,
      },
      feedbackAuditLog: { create: mocks.auditCreate },
    },
  };
});

import {
  claimReminderGroup,
  finalizeSendingReminderBatches,
  releaseStaleReminderProcessing,
} from "@/utils/feedback/reminders";

const NOW = new Date("2026-12-14T12:00:00.000Z");

describe("Concorrência da fila de lembretes", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.txUpdateMany.mockResolvedValue({ count: 1 });
    mocks.txUpdate.mockResolvedValue({});
    mocks.reminderUpdateMany.mockResolvedValue({ count: 1 });
    mocks.batchUpdateMany.mockResolvedValue({ count: 1 });
    mocks.auditCreate.mockResolvedValue({});
  });

  it("reivindica todas as linhas do grupo, inclusive as não primárias", async () => {
    mocks.queryRaw.mockResolvedValue([
      { id: 1, status: "PENDING", isPrimaryForEmail: true },
      { id: 2, status: "PENDING", isPrimaryForEmail: false },
    ]);

    const claimed = await claimReminderGroup({
      batchId: 10,
      email: "grupo@edu.br",
      now: NOW,
    });

    expect(claimed).toEqual([1, 2]);
    expect(mocks.txUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] } },
      data: {
        status: "PROCESSING",
        claimedAt: NOW,
        attempts: { increment: 1 },
      },
    });
  });

  it("segundo worker desiste quando o grupo já está PROCESSING", async () => {
    mocks.queryRaw.mockResolvedValue([
      { id: 1, status: "PROCESSING", isPrimaryForEmail: true },
      { id: 2, status: "PENDING", isPrimaryForEmail: false },
    ]);

    const claimed = await claimReminderGroup({
      batchId: 10,
      email: "grupo@edu.br",
      now: NOW,
    });

    expect(claimed).toBeNull();
    expect(mocks.txUpdateMany).not.toHaveBeenCalled();
  });

  it("promove outra escola pendente quando a primária já respondeu", async () => {
    mocks.queryRaw.mockResolvedValue([
      { id: 1, status: "SKIPPED_ANSWERED", isPrimaryForEmail: true },
      { id: 2, status: "PENDING", isPrimaryForEmail: false },
    ]);

    const claimed = await claimReminderGroup({
      batchId: 10,
      email: "grupo@edu.br",
      now: NOW,
    });

    expect(claimed).toEqual([2]);
    expect(mocks.txUpdate).toHaveBeenCalledWith({
      where: { id: 2 },
      data: { isPrimaryForEmail: true },
    });
    expect(mocks.txUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          batchId: 10,
          recipientEmailNormalized: "grupo@edu.br",
        },
        data: { isPrimaryForEmail: false },
      }),
    );
  });

  it("não reivindica grupo sem linhas pendentes", async () => {
    mocks.queryRaw.mockResolvedValue([
      { id: 1, status: "SENT", isPrimaryForEmail: true },
      { id: 2, status: "SKIPPED_ANSWERED", isPrimaryForEmail: false },
    ]);

    const claimed = await claimReminderGroup({
      batchId: 10,
      email: "grupo@edu.br",
      now: NOW,
    });

    expect(claimed).toBeNull();
    expect(mocks.txUpdateMany).not.toHaveBeenCalled();
  });
});

describe("Conclusão de lotes de lembrete", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.reminderUpdateMany.mockResolvedValue({ count: 1 });
    mocks.batchUpdateMany.mockResolvedValue({ count: 1 });
    mocks.auditCreate.mockResolvedValue({});
  });

  it("conclui lote SENDING sem linhas pendentes", async () => {
    mocks.batchFindMany.mockResolvedValue([
      { id: 1, campaignId: 6 },
      { id: 2, campaignId: 6 },
    ]);
    mocks.reminderCount
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(2);

    const completed = await finalizeSendingReminderBatches(10);

    expect(completed).toBe(1);
    expect(mocks.batchUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.batchUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1, status: "SENDING" },
        data: expect.objectContaining({ status: "COMPLETED" }),
      }),
    );
  });

  it("não conclui lote com linhas PENDING/PROCESSING", async () => {
    mocks.batchFindMany.mockResolvedValue([{ id: 1, campaignId: 6 }]);
    mocks.reminderCount.mockResolvedValue(1);

    const completed = await finalizeSendingReminderBatches(10);

    expect(completed).toBe(0);
    expect(mocks.batchUpdateMany).not.toHaveBeenCalled();
  });

  it("PROCESSING abandonado vira falha definitiva e nunca volta para PENDING", async () => {
    mocks.reminderFindMany.mockResolvedValue([
      { batchId: 1, campaignId: 6 },
    ]);
    mocks.batchFindUnique.mockResolvedValue({
      status: "SENDING",
      campaignId: 6,
    });
    mocks.reminderCount.mockResolvedValue(0);

    const released = await releaseStaleReminderProcessing(NOW);

    expect(released).toBe(1);
    const update = mocks.reminderUpdateMany.mock.calls[0][0];
    expect(update.data.status).toBe("FAILED_PERMANENT");
    expect(update.data.status).not.toBe("PENDING");
    expect(update.data.lastError).toContain("incerto");
  });
});
