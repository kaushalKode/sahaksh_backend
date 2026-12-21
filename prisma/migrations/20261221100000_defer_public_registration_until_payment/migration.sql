-- Public invite registrations are kept as intents until their order is paid.
ALTER TABLE `orders` MODIFY `userId` VARCHAR(36) NULL;

CREATE TABLE `registration_intents` (
    `id` VARCHAR(36) NOT NULL,
    `role` ENUM('PARTICIPANT', 'VISITOR') NOT NULL,
    `organizationId` VARCHAR(36) NOT NULL,
    `eventId` VARCHAR(36) NOT NULL,
    `eventOrganizationId` VARCHAR(36) NOT NULL,
    `orderId` VARCHAR(36) NOT NULL,
    `userId` VARCHAR(36) NULL,
    `name` VARCHAR(120) NOT NULL,
    `username` VARCHAR(60) NOT NULL,
    `email` VARCHAR(255) NULL,
    `phone` VARCHAR(30) NULL,
    `passwordHash` VARCHAR(255) NOT NULL,
    `age` INTEGER NULL,
    `weight` DOUBLE NULL,
    `avatarUrl` VARCHAR(2048) NULL,
    `bio` VARCHAR(1000) NULL,
    `quantity` INTEGER NOT NULL DEFAULT 1,
    `emailVerificationId` VARCHAR(36) NULL,
    `competitionEntries` JSON NULL,
    `status` ENUM('PENDING', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `expiresAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE INDEX `registration_intents_orderId_key` (`orderId`),
    UNIQUE INDEX `registration_intents_userId_key` (`userId`),
    INDEX `registration_intents_status_expiresAt_idx` (`status`, `expiresAt`),
    CONSTRAINT `registration_intents_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT `registration_intents_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `events` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT `registration_intents_eventOrganizationId_fkey` FOREIGN KEY (`eventOrganizationId`) REFERENCES `event_organizations` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT `registration_intents_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT `registration_intents_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

