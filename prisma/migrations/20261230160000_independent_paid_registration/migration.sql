ALTER TABLE `registration_intents`
  DROP FOREIGN KEY `registration_intents_organizationId_fkey`,
  DROP FOREIGN KEY `registration_intents_eventOrganizationId_fkey`;

ALTER TABLE `registration_intents`
  MODIFY `organizationId` VARCHAR(36) NULL,
  MODIFY `eventOrganizationId` VARCHAR(36) NULL,
  ADD COLUMN `registrationSource` ENUM('SELF', 'GYM', 'USER_REFERRAL') NOT NULL DEFAULT 'GYM',
  ADD COLUMN `referredByUserId` VARCHAR(36) NULL,
  ADD INDEX `registration_intents_referredByUserId_idx` (`referredByUserId`),
  ADD CONSTRAINT `registration_intents_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `registration_intents_eventOrganizationId_fkey` FOREIGN KEY (`eventOrganizationId`) REFERENCES `event_organizations` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `event_registrations`
  DROP FOREIGN KEY `event_registrations_eventOrganizationId_fkey`;

ALTER TABLE `event_registrations`
  MODIFY `eventOrganizationId` VARCHAR(36) NULL,
  ADD CONSTRAINT `event_registrations_eventOrganizationId_fkey` FOREIGN KEY (`eventOrganizationId`) REFERENCES `event_organizations` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;