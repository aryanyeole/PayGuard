import {
  WebhookDelivery,
  WebhookDeliveryStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';

export interface CreateWebhookDeliveryInput {
  id: string;
  merchantId: string;
  outboxEventId: string;
  payload: Prisma.InputJsonValue;
  maxAttempts?: number;
}

// Raw row returned by $queryRaw — column names match Prisma schema field names.
interface WebhookDeliveryRow {
  id: string;
  merchantId: string;
  outboxEventId: string;
  status: WebhookDeliveryStatus;
  payload: Prisma.JsonValue;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class WebhookDeliveryRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Create a webhook delivery record. Must be called with a TransactionClient
   * so the insert is atomic with the outbox event being marked processed.
   */
  async create(
    data: CreateWebhookDeliveryInput,
    tx: Prisma.TransactionClient,
  ): Promise<WebhookDelivery> {
    return tx.webhookDelivery.create({ data });
  }

  /**
   * Claim a batch of due webhook deliveries using SELECT FOR UPDATE SKIP LOCKED.
   * A delivery is "due" when:
   *   - status = PENDING
   *   - nextRetryAt IS NULL (first attempt, no delay) OR nextRetryAt <= NOW()
   *
   * Must be called with a TransactionClient — the FOR UPDATE lock prevents
   * concurrent dispatcher instances from double-delivering the same webhook.
   *
   * Rows are ordered by nextRetryAt ASC NULLS FIRST so first-attempt rows
   * (nextRetryAt IS NULL) are processed before retries.
   */
  async claimDue(
    batchSize: number,
    tx: Prisma.TransactionClient,
  ): Promise<WebhookDelivery[]> {
    const rows = await tx.$queryRaw<WebhookDeliveryRow[]>`
      SELECT
        id,
        "merchantId",
        "outboxEventId",
        status,
        payload,
        attempts,
        "maxAttempts",
        "nextRetryAt",
        "lastError",
        "createdAt",
        "updatedAt"
      FROM "WebhookDelivery"
      WHERE
        status = 'PENDING'
        AND ("nextRetryAt" IS NULL OR "nextRetryAt" <= NOW())
      ORDER BY "nextRetryAt" ASC NULLS FIRST
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `;

    return rows as WebhookDelivery[];
  }

  /**
   * Record the outcome of a delivery attempt.
   *
   * - success=true  → SUCCEEDED, clears nextRetryAt and lastError
   * - success=false, retries remaining → stays PENDING, sets nextRetryAt for backoff
   * - success=false, retries exhausted → DEAD_LETTER, clears nextRetryAt
   *
   * Called outside any transaction (after the HTTP call completes).
   * The caller is responsible for computing nextRetryAt with exponential backoff.
   */
  async recordAttempt(
    id: string,
    success: boolean,
    options?: { nextRetryAt?: Date; errorMessage?: string },
  ): Promise<void> {
    if (success) {
      await this.prisma.webhookDelivery.update({
        where: { id },
        data: {
          status: 'SUCCEEDED',
          attempts: { increment: 1 },
          nextRetryAt: null,
          lastError: null,
        },
      });
      return;
    }

    // Read current attempts + maxAttempts to decide whether to dead-letter.
    // This row was claimed via SELECT FOR UPDATE in the dispatcher's transaction
    // and is now being written back — no other worker can be touching it.
    const current = await this.prisma.webhookDelivery.findUniqueOrThrow({
      where: { id },
      select: { attempts: true, maxAttempts: true },
    });

    const newAttempts = current.attempts + 1;
    const exhausted = newAttempts >= current.maxAttempts;

    await this.prisma.webhookDelivery.update({
      where: { id },
      data: {
        attempts: newAttempts,
        status: exhausted ? WebhookDeliveryStatus.DEAD_LETTER : WebhookDeliveryStatus.PENDING,
        nextRetryAt: exhausted ? null : (options?.nextRetryAt ?? null),
        lastError: options?.errorMessage ?? null,
      },
    });
  }
}
