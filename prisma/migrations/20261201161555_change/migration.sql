/*
  Warnings:

  - You are about to drop the column `volumetricDivisor` on the `SystemSetting` table. All the data in the column will be lost.
  - A unique constraint covering the columns `[key]` on the table `SystemSetting` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `key` to the `SystemSetting` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updatedAt` to the `SystemSetting` table without a default value. This is not possible if the table is not empty.
  - Added the required column `value` to the `SystemSetting` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "SystemSetting" DROP COLUMN "volumetricDivisor",
ADD COLUMN     "key" TEXT NOT NULL,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL,
ADD COLUMN     "value" TEXT NOT NULL,
ALTER COLUMN "id" DROP DEFAULT;

-- CreateIndex
CREATE UNIQUE INDEX "SystemSetting_key_key" ON "SystemSetting"("key");
