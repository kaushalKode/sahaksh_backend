CREATE TABLE `event_admin_duties` (
  `id` VARCHAR(36) NOT NULL,
  `eventId` VARCHAR(36) NOT NULL,
  `userId` VARCHAR(36) NOT NULL,
  `duty` VARCHAR(40) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `event_admin_duties_eventId_userId_duty_key` (`eventId`, `userId`, `duty`),
  CONSTRAINT `event_admin_duties_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `events` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `event_admin_duties_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
