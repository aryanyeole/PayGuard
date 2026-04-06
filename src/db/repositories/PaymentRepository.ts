import { Payment, PaymentStatus, Currency, Prisma, PrismaClient } from '@prisma/client';

export interface CreatePaymentInput {
  id: string;
  idempotencyKey: string;
  requestHash: string;
  merchantId: string;
  amount: number;
  currency: Currency;
  metadata?: Prisma.InputJsonValue;
}

export class PaymentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(
    data: CreatePaymentInput,
    tx?: Prisma.TransactionClient,
  ): Promise<Payment> {
    return (tx ?? this.prisma).payment.create({ data });
  }

  async findById(id: string): Promise<Payment | null> {
    return this.prisma.payment.findUnique({ where: { id } });
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<Payment | null> {
    return this.prisma.payment.findUnique({ where: { idempotencyKey } });
  }

  /**
   * Transitions a payment to newStatus only if its current status matches
   * expectedStatus. The WHERE clause guards against lost-update races and
   * illegal state transitions at the DB level, not just in application code.
   *
   * Returns the updated payment, or null if the row was not found or the
   * status guard did not match (caller should treat null as a transition
   * rejection and throw an appropriate AppError).
   */
  async updateStatus(
    id: string,
    newStatus: PaymentStatus,
    expectedStatus: PaymentStatus,
    options?: { failureReason?: string; tx?: Prisma.TransactionClient },
  ): Promise<Payment | null> {
    const client = options?.tx ?? this.prisma;

    const result = await client.payment.updateMany({
      where: { id, status: expectedStatus },
      data: {
        status: newStatus,
        ...(options?.failureReason !== undefined ? { failureReason: options.failureReason } : {}),
        updatedAt: new Date(),
      },
    });

    if (result.count === 0) {
      // Either id not found or status did not match — both are rejection cases
      return null;
    }

    return client.payment.findUnique({ where: { id } });
  }
}
