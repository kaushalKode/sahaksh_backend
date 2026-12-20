-- Existing duplicate votes must be reviewed and resolved before this migration.
-- Historical votes without a participant must be reviewed before migration.
ALTER TABLE `votes` DROP FOREIGN KEY `votes_participantId_fkey`;
ALTER TABLE `votes` MODIFY `participantId` VARCHAR(36) NOT NULL;
ALTER TABLE `votes` ADD CONSTRAINT `votes_participantId_fkey` FOREIGN KEY (`participantId`) REFERENCES `participants` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX `votes_voter_competition_participant_type_key`
  ON `votes` (`voterUserId`, `competitionId`, `participantId`, `voteType`);
