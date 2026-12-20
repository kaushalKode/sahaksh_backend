ALTER TABLE `media`
  ADD COLUMN `moderationStatus` ENUM('PENDING', 'APPROVED', 'REJECTED') NOT NULL DEFAULT 'APPROVED',
  ADD COLUMN `moderatedAt` DATETIME(3) NULL,
  ADD COLUMN `moderationNote` VARCHAR(500) NULL;

CREATE INDEX `media_eventId_moderationStatus_createdAt_idx`
  ON `media`(`eventId`, `moderationStatus`, `createdAt`);
