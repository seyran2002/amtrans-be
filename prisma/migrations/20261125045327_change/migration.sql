/*
  Warnings:

  - You are about to drop the column `address` on the `Receiver` table. All the data in the column will be lost.
  - You are about to drop the column `documentNumber` on the `Receiver` table. All the data in the column will be lost.
  - You are about to drop the column `enDocumentType` on the `Receiver` table. All the data in the column will be lost.
  - You are about to drop the column `hyDocumentType` on the `Receiver` table. All the data in the column will be lost.
  - You are about to drop the column `ruDocumentType` on the `Receiver` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "Receiver" DROP COLUMN "address",
DROP COLUMN "documentNumber",
DROP COLUMN "enDocumentType",
DROP COLUMN "hyDocumentType",
DROP COLUMN "ruDocumentType";
