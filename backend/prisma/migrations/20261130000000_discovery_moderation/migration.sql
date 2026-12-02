ALTER TABLE `DiscoveryStory` ADD COLUMN `moderationHiddenAt` DATETIME(3) NULL;

CREATE TABLE `DiscoveryBlock` (
    `id` VARCHAR(191) NOT NULL,
    `actorId` VARCHAR(191) NOT NULL,
    `targetId` VARCHAR(191) NOT NULL,
    `displayName` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE INDEX `DiscoveryBlock_actorId_targetId_key`(`actorId`, `targetId`),
    INDEX `DiscoveryBlock_targetId_idx`(`targetId`),
    PRIMARY KEY (`id`),
    CONSTRAINT `DiscoveryBlock_actorId_fkey` FOREIGN KEY (`actorId`) REFERENCES `UserAccount`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `DiscoveryBlock_targetId_fkey` FOREIGN KEY (`targetId`) REFERENCES `UserAccount`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `DiscoveryReport` (
    `id` VARCHAR(191) NOT NULL,
    `reporterId` VARCHAR(191) NOT NULL,
    `storyId` VARCHAR(191) NOT NULL,
    `reason` VARCHAR(24) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `resolution` VARCHAR(16) NULL,
    `resolvedAt` DATETIME(3) NULL,
    `resolvedBy` VARCHAR(80) NULL,
    `mailState` VARCHAR(16) NOT NULL DEFAULT 'pending',
    `mailAttempts` INTEGER NOT NULL DEFAULT 0,
    `nextMailAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE INDEX `DiscoveryReport_reporterId_storyId_key`(`reporterId`, `storyId`),
    INDEX `DiscoveryReport_storyId_idx`(`storyId`),
    INDEX `DiscoveryReport_mailState_nextMailAt_idx`(`mailState`, `nextMailAt`),
    INDEX `DiscoveryReport_resolution_createdAt_idx`(`resolution`, `createdAt`),
    PRIMARY KEY (`id`),
    CONSTRAINT `DiscoveryReport_reporterId_fkey` FOREIGN KEY (`reporterId`) REFERENCES `UserAccount`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `DiscoveryReport_storyId_fkey` FOREIGN KEY (`storyId`) REFERENCES `DiscoveryStory`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
