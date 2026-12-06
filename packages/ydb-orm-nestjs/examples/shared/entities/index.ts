/**
 * Сущности примеров NestJS-пакета.
 *
 * Граф связей согласован: UserEntity ↔ PostEntity ↔ TagEntity,
 * UserEntity ↔ ProfileEntity. Таблицы уникальны в пространстве примеров.
 */
export { UserEntity } from './user.entity.js';
export { PostEntity } from './post.entity.js';
export { ProfileEntity } from './profile.entity.js';
export { TagEntity } from './tag.entity.js';
export { ArticleEntity } from './article.entity.js';
export { OrderEntity, OrderStatus } from './order.entity.js';
export { TtlDocEntity } from './ttl-doc.entity.js';
export { EncryptedUserEntity } from './encrypted-user.entity.js';
