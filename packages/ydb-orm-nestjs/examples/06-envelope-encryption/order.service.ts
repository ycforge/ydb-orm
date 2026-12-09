/**
 * Сервис заказов: обычный CRUD, шифрование полностью прозрачно.
 *
 * Поиск по `secret` требует tenant-а: полный PK или фиксированный tenant FK.
 * В `per-tenant` blind index привязан к keyspace, поэтому без tenant-а ORM
 * отказывает (`ENCRYPTION_TENANT_UNRESOLVED`).
 */
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@ycforge/ydb-orm-nestjs';
import type { YdbRepository } from '@ycforge/ydb-orm';
import { Order, Organization } from './entities.js';

@Injectable()
export class OrderService {
  constructor(
    @InjectRepository(Order)
    private readonly orders: YdbRepository<Order>,
    @InjectRepository(Organization)
    private readonly organizations: YdbRepository<Organization>,
  ) {}

  async createOrganization(name: string): Promise<Organization> {
    const organization = new Organization();
    organization.name = name;
    return this.organizations.save(organization);
  }

  async create(
    organizationId: string,
    title: string,
    secret: string,
    internalNote: string,
  ): Promise<Order> {
    const order = new Order();
    order.title = title;
    order.organization = { id: organizationId } as Organization;
    order.secret = secret;
    order.internalNote = internalNote;
    return this.orders.save(order);
  }

  /** Полный PK фиксирован — tenant для blind index резолвится сам. */
  findByPkAndSecret(id: string, secret: string): Promise<Order | null> {
    return this.orders.find({ id, secret });
  }

  async findDecrypted(id: string): Promise<Order | null> {
    return this.orders.find({ id });
  }

  /** Прозрачный перенос одной строки в другой tenant (одна транзакция). */
  async move(id: string, targetOrganizationId: string): Promise<Order> {
    const current = await this.orders.find({ id });
    if (!current) throw new Error(`Order ${id} not found`);
    current.organization = { id: targetOrganizationId } as Organization;
    return this.orders.save(current);
  }

  async cleanup(
    orderId: string,
    organizationIds: readonly string[],
  ): Promise<void> {
    await this.orders.delete(orderId);
    for (const id of organizationIds) {
      await this.organizations.delete(id);
    }
  }
}
