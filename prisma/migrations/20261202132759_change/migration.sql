-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "additionalCharge" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "additionalChargeCurrency" "PaymentCurrency";
