/*
  Warnings:

  - The primary key for the `Certificate` table will be changed. If it partially fails, the table could be left without primary key constraint.
  - You are about to drop the column `createdAt` on the `Certificate` table. All the data in the column will be lost.
  - You are about to drop the column `id` on the `Certificate` table. All the data in the column will be lost.
  - You are about to drop the column `issuer` on the `Certificate` table. All the data in the column will be lost.
  - You are about to drop the column `purpose` on the `Certificate` table. All the data in the column will be lost.
  - You are about to drop the column `state` on the `Certificate` table. All the data in the column will be lost.
  - You are about to drop the column `subject` on the `Certificate` table. All the data in the column will be lost.
  - You are about to drop the column `updatedAt` on the `Certificate` table. All the data in the column will be lost.
  - You are about to drop the column `validFrom` on the `Certificate` table. All the data in the column will be lost.
  - You are about to drop the column `validTo` on the `Certificate` table. All the data in the column will be lost.
  - You are about to drop the column `expiresAt` on the `License` table. All the data in the column will be lost.
  - A unique constraint covering the columns `[source,edrpou,externalId]` on the table `License` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `name` to the `Certificate` table without a default value. This is not possible if the table is not empty.
  - Added the required column `source` to the `Certificate` table without a default value. This is not possible if the table is not empty.
  - Added the required column `type` to the `Certificate` table without a default value. This is not possible if the table is not empty.
  - Added the required column `source` to the `License` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "CertStatus" AS ENUM ('ACTIVE', 'BLOCKED', 'REVOKED', 'UNKNOWN');

-- DropIndex
DROP INDEX "Certificate_issuer_serial_key";

-- DropIndex
DROP INDEX "Certificate_validTo_idx";

-- DropIndex
DROP INDEX "License_edrpou_externalId_key";

-- DropIndex
DROP INDEX "License_expiresAt_idx";

-- AlterTable
ALTER TABLE "Certificate" DROP CONSTRAINT "Certificate_pkey",
DROP COLUMN "createdAt",
DROP COLUMN "id",
DROP COLUMN "issuer",
DROP COLUMN "purpose",
DROP COLUMN "state",
DROP COLUMN "subject",
DROP COLUMN "updatedAt",
DROP COLUMN "validFrom",
DROP COLUMN "validTo",
ADD COLUMN     "address" TEXT,
ADD COLUMN     "adminReg" TEXT,
ADD COLUMN     "city" TEXT,
ADD COLUMN     "crypt" "CertPurpose" NOT NULL DEFAULT 'UNKNOWN',
ADD COLUMN     "email" TEXT,
ADD COLUMN     "endDate" DATE,
ADD COLUMN     "ipn" TEXT,
ADD COLUMN     "name" TEXT NOT NULL,
ADD COLUMN     "phone" TEXT,
ADD COLUMN     "source" TEXT NOT NULL,
ADD COLUMN     "startDate" DATE,
ADD COLUMN     "status" "CertStatus" NOT NULL DEFAULT 'UNKNOWN',
ADD COLUMN     "storageType" TEXT,
ADD COLUMN     "type" TEXT NOT NULL,
ADD CONSTRAINT "Certificate_pkey" PRIMARY KEY ("source", "serial");

-- AlterTable
ALTER TABLE "Company" ADD COLUMN     "isVatPayer" BOOLEAN,
ADD COLUMN     "vatCheckedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "License" DROP COLUMN "expiresAt",
ADD COLUMN     "source" TEXT NOT NULL;

-- DropEnum
DROP TYPE "CertState";

-- CreateIndex
CREATE INDEX "Certificate_endDate_idx" ON "Certificate"("endDate");

-- CreateIndex
CREATE INDEX "License_edrpou_idx" ON "License"("edrpou");

-- CreateIndex
CREATE UNIQUE INDEX "License_source_edrpou_externalId_key" ON "License"("source", "edrpou", "externalId");
