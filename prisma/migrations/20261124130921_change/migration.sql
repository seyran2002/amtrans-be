/*
  Warnings:

  - You are about to drop the column `tnVedCode` on the `Order` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "Order" DROP COLUMN "tnVedCode";

-- AlterTable
ALTER TABLE "OrderProduct" ADD COLUMN     "tnVedCode" TEXT;
