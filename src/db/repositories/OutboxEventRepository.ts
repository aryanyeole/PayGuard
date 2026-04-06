import { OutboxEvent, OutboxEventType, Prisma, PrismaClient } from '@prisma/client';

export interface CreateOutboxEventInput {
  id: string;
  paymentId: string;
  eventType: OutboxEventType;
  payload: Prisma.InputJsonValue;
}

// Raw row returned by $queryRaw — column names match the Prisma schema field names
// because Prisma does not snake_case column names unless @map is used.
interface OutboxEventRow {
  id: string;
  paymentId: string;
  eventType: OutboxEventType;
  payload: Prisma.JsonValue;
  processedAt: Date | null;
  createdAt: Date;
}

export class OutboxEventRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Create an outbox event. Must be called with a TransactionClient so the
   * insert is atomic with the payment state change that triggers it.
   */
  async create(
    data: CreateOutboxEventInput,
    tx: Prisma.TransactionClient,
  ): Promise<OutboxEvent> {
    return tx.outboxEvent.create({ data });
  }

  /**
   * Claim a batch of unprocessed outbox events using SELECT FOR UPDATE SKIP LOCKED.
   * Must be called with a TransactionClient — the FOR UPDATE lock is held for the
   * lifetime of the transaction, preventing other workers from claiming the same rows.
   *
   * Rows are ordered by createdAt ASC to process events in insertion order.
   */
  async claimUnprocessed(
    batchSize: number,
    tx: Prisma.TransactionClient,
  ): Promise<OutboxEvent[]> {
    const rows = await tx.$queryRaw<OutboxEventRow[]>`
      SELECT
        id,
        "paymentId",
        "eventType",
        payload,
        "processedAt",
        "createdAt"
      FROM "OutboxEvent"
      WHERE "processedAt" IS NULL
      ORDER BY "createdAt" ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `;

    // $queryRaw returns plain objects; cast satisfies Prisma's OutboxEvent type
    return rows as OutboxEvent[];
  }

  /**
   * Mark an outbox event as processed. Must be called with a TransactionClient
   * so the update is committed atomically alongside webhook delivery creation.
   */
  async markProcessed(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.outboxEvent.update({
      where: { id },
      data: { processedAt: new Date() },
    });
  }
}
