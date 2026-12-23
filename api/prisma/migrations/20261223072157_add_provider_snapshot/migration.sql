-- CreateTable
CREATE TABLE "ProviderSnapshot" (
    "provider" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderSnapshot_pkey" PRIMARY KEY ("provider","code")
);
