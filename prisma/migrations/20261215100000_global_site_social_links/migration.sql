CREATE TABLE `site_settings` (
  `id` VARCHAR(36) NOT NULL DEFAULT 'global',
  `facebookUrl` VARCHAR(2048) NULL,
  `instagramUrl` VARCHAR(2048) NULL,
  `youtubeUrl` VARCHAR(2048) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
