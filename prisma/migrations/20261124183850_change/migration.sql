-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "createdById" TEXT,
ADD COLUMN     "guestCompanyName" TEXT,
ADD COLUMN     "guestDocumentNumber" TEXT,
ADD COLUMN     "guestEmail" TEXT,
ADD COLUMN     "guestEnDocumentType" TEXT,
ADD COLUMN     "guestFirstName" TEXT,
ADD COLUMN     "guestHyDocumentType" TEXT,
ADD COLUMN     "guestIsIndividual" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "guestLastName" TEXT,
ADD COLUMN     "guestPhoneNumber" TEXT,
ADD COLUMN     "guestReceiverFirstName" TEXT,
ADD COLUMN     "guestReceiverLastName" TEXT,
ADD COLUMN     "guestReceiverPhoneNumber" TEXT,
ADD COLUMN     "guestRuDocumentType" TEXT,
ADD COLUMN     "guestTaxpayerId" TEXT;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
