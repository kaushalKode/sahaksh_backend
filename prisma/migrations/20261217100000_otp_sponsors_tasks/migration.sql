CREATE TABLE `whatsapp_otps` (
  `id` VARCHAR(36) NOT NULL,
  `phone` VARCHAR(30) NOT NULL,
  `codeHash` VARCHAR(255) NOT NULL,
  `purpose` VARCHAR(60) NOT NULL DEFAULT 'PROFILE_REGISTRATION',
  `attempts` INT NOT NULL DEFAULT 0,
  `expiresAt` DATETIME(3) NOT NULL,
  `verifiedAt` DATETIME(3) NULL,
  `consumedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `whatsapp_otps_phone_purpose_createdAt_idx` (`phone`, `purpose`, `createdAt`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `sponsors` (
  `id` VARCHAR(36) NOT NULL,
  `name` VARCHAR(160) NOT NULL,
  `logoUrl` VARCHAR(2048) NULL,
  `contact` VARCHAR(100) NULL,
  `url` VARCHAR(2048) NULL,
  `contactPerson` VARCHAR(120) NULL,
  `instagramUrl` VARCHAR(2048) NULL,
  `youtubeUrl` VARCHAR(2048) NULL,
  `facebookUrl` VARCHAR(2048) NULL,
  `sortOrder` INT NOT NULL DEFAULT 0,
  `isActive` BOOLEAN NOT NULL DEFAULT true,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `sponsors_isActive_sortOrder_idx` (`isActive`, `sortOrder`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `tasks` (
  `id` VARCHAR(36) NOT NULL,
  `eventId` VARCHAR(36) NOT NULL,
  `createdBy` VARCHAR(36) NOT NULL,
  `assignedTo` VARCHAR(36) NULL,
  `title` VARCHAR(200) NOT NULL,
  `description` VARCHAR(2000) NULL,
  `status` ENUM('NEED_TO_DO', 'DONE', 'CANCELLED') NOT NULL DEFAULT 'NEED_TO_DO',
  `dueAt` DATETIME(3) NULL,
  `completedAt` DATETIME(3) NULL,
  `cancelledAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `tasks_eventId_status_assignedTo_idx` (`eventId`, `status`, `assignedTo`),
  CONSTRAINT `tasks_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `events` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `tasks_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `tasks_assignedTo_fkey` FOREIGN KEY (`assignedTo`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
