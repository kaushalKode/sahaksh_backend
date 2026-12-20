CREATE TABLE `email_verifications` (
  `id` VARCHAR(36) NOT NULL,
  `email` VARCHAR(255) NOT NULL,
  `codeHash` VARCHAR(255) NOT NULL,
  `purpose` VARCHAR(60) NOT NULL DEFAULT 'PROFILE_REGISTRATION',
  `attempts` INT NOT NULL DEFAULT 0,
  `expiresAt` DATETIME(3) NOT NULL,
  `verifiedAt` DATETIME(3) NULL,
  `consumedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `email_verifications_email_purpose_createdAt_idx` (`email`, `purpose`, `createdAt`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
