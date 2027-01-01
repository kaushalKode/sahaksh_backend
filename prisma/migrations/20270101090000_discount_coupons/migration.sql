CREATE TABLE `discount_coupons` (
  `id` VARCHAR(36) NOT NULL,
  `code` VARCHAR(40) NOT NULL,
  `type` ENUM('PERCENT', 'FLAT') NOT NULL,
  `value` DOUBLE NOT NULL,
  `startsAt` DATETIME(3) NOT NULL,
  `endsAt` DATETIME(3) NOT NULL,
  `isActive` BOOLEAN NOT NULL DEFAULT true,
  `createdBy` VARCHAR(36) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  UNIQUE INDEX `discount_coupons_code_key` (`code`),
  INDEX `discount_coupons_isActive_startsAt_endsAt_idx` (`isActive`, `startsAt`, `endsAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `discount_coupons_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `orders` ADD COLUMN `couponCode` VARCHAR(40) NULL;
