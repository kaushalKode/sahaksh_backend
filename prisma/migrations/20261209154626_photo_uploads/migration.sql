-- DropForeignKey
ALTER TABLE `media` DROP FOREIGN KEY `media_eventId_fkey`;

-- AddForeignKey
ALTER TABLE `media` ADD CONSTRAINT `media_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `events`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
