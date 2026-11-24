-- CreateTable
CREATE TABLE "UserActionLog" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT,
    "impersonatorId" TEXT,
    "method" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "params" JSONB,
    "query" JSONB,
    "body" JSONB,
    "targets" JSONB,
    "projectId" TEXT,
    "statusCode" INTEGER NOT NULL,
    "errorMessage" TEXT,
    "durationMs" INTEGER NOT NULL,
    "ip" TEXT,
    "userAgent" TEXT,
    "searchText" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserActionLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UserActionLog_companyId_createdAt_idx" ON "UserActionLog"("companyId", "createdAt");

-- CreateIndex
CREATE INDEX "UserActionLog_companyId_userId_createdAt_idx" ON "UserActionLog"("companyId", "userId", "createdAt");

-- CreateIndex
CREATE INDEX "UserActionLog_companyId_projectId_createdAt_idx" ON "UserActionLog"("companyId", "projectId", "createdAt");
