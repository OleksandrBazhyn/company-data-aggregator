-- CreateEnum
CREATE TYPE "SourceState" AS ENUM ('HEALTHY', 'DEGRADED', 'DOWN', 'AUTH_FAILED');

-- CreateTable
CREATE TABLE "SourceStatus" (
    "source" TEXT NOT NULL,
    "state" "SourceState" NOT NULL,
    "lastSuccessAt" TIMESTAMP(3),

    CONSTRAINT "SourceStatus_pkey" PRIMARY KEY ("source")
);

-- CreateTable
CREATE TABLE "SourceTransition" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "from" "SourceState" NOT NULL,
    "to" "SourceState" NOT NULL,
    "errorClass" TEXT,
    "reason" TEXT,
    "failures" INTEGER NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "lastSuccessAt" TIMESTAMP(3),

    CONSTRAINT "SourceTransition_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SourceTransition_source_at_idx" ON "SourceTransition"("source", "at");
