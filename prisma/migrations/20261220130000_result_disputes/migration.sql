CREATE TABLE `result_disputes` (
  `id` VARCHAR(36) NOT NULL,
  `resultId` VARCHAR(36) NOT NULL,
  `participantUserId` VARCHAR(36) NOT NULL,
  `reason` VARCHAR(2000) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  `resolvedBy` VARCHAR(36) NULL,
  `resolution` VARCHAR(2000) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `resolvedAt` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  INDEX `result_disputes_resultId_status_idx` (`resultId`, `status`),
  CONSTRAINT `result_disputes_resultId_fkey` FOREIGN KEY (`resultId`) REFERENCES `results` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
