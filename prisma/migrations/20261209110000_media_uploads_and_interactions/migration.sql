ALTER TABLE `organizations`
  ADD COLUMN `logoUrl` VARCHAR(2048) NULL;

ALTER TABLE `media`
  MODIFY `eventId` VARCHAR(36) NULL,
  ADD COLUMN `organizationId` VARCHAR(36) NULL,
  ADD COLUMN `caption` VARCHAR(1000) NULL,
  ADD COLUMN `tags` JSON NULL;

CREATE TABLE `media_likes` (
  `id` VARCHAR(36) NOT NULL,
  `mediaId` VARCHAR(36) NOT NULL,
  `userId` VARCHAR(36) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `media_likes_mediaId_userId_key`(`mediaId`, `userId`),
  INDEX `media_likes_userId_idx`(`userId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `media_comments` (
  `id` VARCHAR(36) NOT NULL,
  `mediaId` VARCHAR(36) NOT NULL,
  `authorUserId` VARCHAR(36) NOT NULL,
  `body` VARCHAR(1000) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  INDEX `media_comments_mediaId_createdAt_idx`(`mediaId`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE INDEX `media_eventId_visibility_createdAt_idx` ON `media`(`eventId`, `visibility`, `createdAt`);
CREATE INDEX `media_organizationId_createdAt_idx` ON `media`(`organizationId`, `createdAt`);

ALTER TABLE `media`
  ADD CONSTRAINT `media_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `media_likes`
  ADD CONSTRAINT `media_likes_mediaId_fkey` FOREIGN KEY (`mediaId`) REFERENCES `media`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `media_likes_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `media_comments`
  ADD CONSTRAINT `media_comments_mediaId_fkey` FOREIGN KEY (`mediaId`) REFERENCES `media`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `media_comments_authorUserId_fkey` FOREIGN KEY (`authorUserId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
