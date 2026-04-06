import { randomUUID } from 'node:crypto';
import { Currency, Payment, PrismaClient } from '@prisma/client';
import { PaymentRepository } from '../db/repositories/PaymentRepository.js';
import { OutboxEventRepository } from '../db/repositories/OutboxEventRepository.js';
import { IdempotencyService } from './IdempotencyService.js';
import { AppError } from './AppError.js';

export interface CreatePaymentDto {
  amount: number;
  currency: Currency;
  metadata?: Record<string, unknown>;
}

/**
 * Discriminated union so callers can branch on isReplay without an extra
 * boolean flag — TypeScript narrows each branch cleanly.
 */
export type CreatePaymentResult =
  | { isReplay: true; statusCode: number; body: unknown }
  | { isReplay: false; payment: Payment };

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class PaymentService {
  constructor(
    private readonly paymentRepo: PaymentRepository,
    private readonly outboxRepo: OutboxEventRepository,
    private readonly prisma: PrismaClient,
    private readonly idempotency: IdempotencyService,
  ) {}

  /**
   * Create a payment with full idempotency guarantees:
   *
   * 1. Redis cache hit + matching hash  → replay stored response, no DB write
   * 2. Redis cache hit + hash mismatch  → 422 IDEMPOTENCY_CONFLICT
   * 3. Redis lock already held          → 409 CONCURRENT_REQUEST
   * 4. Lock acquired                    → DB write inside $transaction, cache response
   *
   * The lock is always released in a finally block.
   */
  async createPayment(
    merchantId: string,
    dto: CreatePaymentDto,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<CreatePaymentResult> {
    // ── Step 1: check for a cached response ────────────────────────────────
    const stored = await this.idempotency.getStoredResponse(idempotencyKey);

    if (stored !== null) {
      if (stored.requestHash !== requestHash) {
        throw new AppError(
          422,
          'IDEMPOTENCY_CONFLICT',
          'A different request body was already submitted for this Idempotency-Key.',
        );
      }
      // Exact replay — return the stored response without re-executing
      return { isReplay: true, statusCode: stored.statusCode, body: stored.body };
    }

    // ── Step 2: acquire in-flight lock ─────────────────────────────────────
    const lockAcquired = await this.idempotency.acquireLock(idempotencyKey);
    if (!lockAcquired) {
      throw new AppError(
        409,
        'CONCURRENT_REQUEST',
        'A request with this Idempotency-Key is already in flight. Retry after a short delay.',
      );
    }

    try {
      // ── Step 3: execute inside a single atomic transaction ──────────────
      const paymentId = randomUUID();
      const outboxId = randomUUID();

      const payment = await this.prisma.$transaction(async (tx) => {
        const created = await this.paymentRepo.create(
          {
            id: paymentId,
            idempotencyKey,
            requestHash,
            merchantId,
            amount: dto.amount,
            currency: dto.currency,
            metadata: dto.metadata,
          },
          tx,
        );

        await this.outboxRepo.create(
          {
            id: outboxId,
            paymentId: created.id,
            eventType: 'PAYMENT_CREATED',
            payload: {
              paymentId: created.id,
              merchantId: created.merchantId,
              amount: created.amount,
              currency: created.currency,
              status: created.status,
              idempotencyKey: created.idempotencyKey,
              createdAt: created.createdAt.toISOString(),
            },
          },
          tx,
        );

        return created;
      });

      // ── Step 4: cache the response for future replays ───────────────────
      await this.idempotency.storeResponse(idempotencyKey, {
        requestHash,
        statusCode: 201,
        body: payment,
      });

      return { isReplay: false, payment };
    } finally {
      // Always release the lock — even if the transaction or cache write failed
      await this.idempotency.releaseLock(idempotencyKey);
    }
  }

  /**
   * Advance a payment from PENDING → PROCESSING → COMPLETED.
   *
   * Each status transition uses a WHERE status = <expected> guard so illegal
   * transitions are rejected at the DB level, not just in application code.
   * The COMPLETED status update and its outbox event are written in a single
   * transaction to satisfy the Outbox pattern's atomicity requirement.
   */
  async processPayment(paymentId: string): Promise<Payment> {
    // PENDING → PROCESSING
    const processing = await this.paymentRepo.updateStatus(
      paymentId,
      'PROCESSING',
      'PENDING',
    );
    if (processing === null) {
      throw new AppError(
        409,
        'INVALID_TRANSITION',
        `Payment ${paymentId} is not in PENDING status and cannot be moved to PROCESSING.`,
      );
    }

    // Placeholder for real payment processor integration (PSP call, etc.)
    await sleep(100);

    // PROCESSING → COMPLETED (atomic with outbox event)
    const outboxId = randomUUID();

    const completed = await this.prisma.$transaction(async (tx) => {
      const updated = await this.paymentRepo.updateStatus(
        paymentId,
        'COMPLETED',
        'PROCESSING',
        { tx },
      );
      if (updated === null) {
        throw new AppError(
          409,
          'INVALID_TRANSITION',
          `Payment ${paymentId} is not in PROCESSING status and cannot be moved to COMPLETED.`,
        );
      }

      await this.outboxRepo.create(
        {
          id: outboxId,
          paymentId,
          eventType: 'PAYMENT_COMPLETED',
          payload: {
            paymentId: updated.id,
            merchantId: updated.merchantId,
            amount: updated.amount,
            currency: updated.currency,
            status: updated.status,
            completedAt: updated.updatedAt.toISOString(),
          },
        },
        tx,
      );

      return updated;
    });

    return completed;
  }

  /**
   * Transition a payment from COMPLETED → REFUNDED.
   * The status update and outbox event are written atomically.
   */
  async refundPayment(paymentId: string): Promise<Payment> {
    const outboxId = randomUUID();

    const refunded = await this.prisma.$transaction(async (tx) => {
      const updated = await this.paymentRepo.updateStatus(
        paymentId,
        'REFUNDED',
        'COMPLETED',
        { tx },
      );
      if (updated === null) {
        throw new AppError(
          409,
          'INVALID_TRANSITION',
          `Payment ${paymentId} is not in COMPLETED status and cannot be refunded.`,
        );
      }

      await this.outboxRepo.create(
        {
          id: outboxId,
          paymentId,
          eventType: 'PAYMENT_REFUNDED',
          payload: {
            paymentId: updated.id,
            merchantId: updated.merchantId,
            amount: updated.amount,
            currency: updated.currency,
            status: updated.status,
            refundedAt: updated.updatedAt.toISOString(),
          },
        },
        tx,
      );

      return updated;
    });

    return refunded;
  }
}
