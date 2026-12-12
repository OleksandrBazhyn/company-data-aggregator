/*
  Warnings:

  - You are about to drop the column `isVatPayer` on the `Company` table. All the data in the column will be lost.
  - You are about to drop the column `vatCheckedAt` on the `Company` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "Company" DROP COLUMN "isVatPayer",
DROP COLUMN "vatCheckedAt";

-- CreateTable
CREATE TABLE "VatInfo" (
    "source" TEXT NOT NULL,
    "edrpou" TEXT NOT NULL,
    "isPayer" BOOLEAN NOT NULL,
    "vatNumber" TEXT,
    "registrationDate" DATE,
    "checkedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VatInfo_pkey" PRIMARY KEY ("source","edrpou")
);

-- CreateIndex
CREATE INDEX "VatInfo_edrpou_idx" ON "VatInfo"("edrpou");

-- AddForeignKey
ALTER TABLE "VatInfo" ADD CONSTRAINT "VatInfo_edrpou_fkey" FOREIGN KEY ("edrpou") REFERENCES "Company"("edrpou") ON DELETE CASCADE ON UPDATE CASCADE;
