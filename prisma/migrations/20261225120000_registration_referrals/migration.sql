ALTER TABLE `users`
  ADD COLUMN `referralCode` VARCHAR(24) NULL,
  ADD COLUMN `referredByUserId` VARCHAR(36) NULL,
  ADD COLUMN `registrationSource` ENUM('SELF', 'GYM', 'USER_REFERRAL') NOT NULL DEFAULT 'SELF',
  ADD COLUMN `fitnessIndustryRole` ENUM('GYM_OWNER', 'TRAINER', 'COACH', 'OTHER') NULL;

CREATE UNIQUE INDEX `users_referralCode_key` ON `users`(`referralCode`);
CREATE INDEX `users_referredByUserId_idx` ON `users`(`referredByUserId`);
ALTER TABLE `users` ADD CONSTRAINT `users_referredByUserId_fkey`
  FOREIGN KEY (`referredByUserId`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `registration_intents`
  ADD COLUMN `fitnessIndustryRole` ENUM('GYM_OWNER', 'TRAINER', 'COACH', 'OTHER') NULL;
