import { Merchant, PrismaClient } from '@prisma/client';

export class MerchantRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findById(id: string): Promise<Merchant | null> {
    return this.prisma.merchant.findUnique({ where: { id } });
  }

  async findByApiKey(apiKey: string): Promise<Merchant | null> {
    return this.prisma.merchant.findUnique({ where: { apiKey } });
  }
}
