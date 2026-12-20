CREATE TABLE `event_display_settings` (
  `eventId` VARCHAR(36) NOT NULL,
  `enabled` BOOLEAN NOT NULL DEFAULT false,
  `showParticipants` BOOLEAN NOT NULL DEFAULT true,
  `showCompetitions` BOOLEAN NOT NULL DEFAULT true,
  `showScores` BOOLEAN NOT NULL DEFAULT true,
  `showActivities` BOOLEAN NOT NULL DEFAULT true,
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`eventId`),
  CONSTRAINT `event_display_settings_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `events` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
