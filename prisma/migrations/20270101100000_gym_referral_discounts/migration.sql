ALTER TABLE `discount_coupons`
  ADD COLUMN `organizationId` VARCHAR(36) NULL;

CREATE UNIQUE INDEX `discount_coupons_organizationId_key`
  ON `discount_coupons`(`organizationId`);

ALTER TABLE `discount_coupons`
  ADD CONSTRAINT `discount_coupons_organizationId_fkey`
  FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`)
  ON DELETE CASCADE ON UPDATE CASCADE;
