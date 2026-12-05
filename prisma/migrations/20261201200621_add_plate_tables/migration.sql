-- CreateTable
CREATE TABLE "Plate" (
    "listingId" TEXT NOT NULL PRIMARY KEY,
    "plateNumber" TEXT,
    "plateNumberLength" INTEGER,
    "plateCode" TEXT,
    "plateStyle" TEXT,
    "emirate" TEXT,
    "plateType" TEXT,
    "categorySlug" TEXT,
    "price" INTEGER,
    "preDiscountPrice" INTEGER,
    "discountPercentage" INTEGER,
    "isPremium" BOOLEAN,
    "title" TEXT,
    "sellerType" TEXT,
    "location" TEXT,
    "neighbourhood" TEXT,
    "detailPageUrl" TEXT,
    "isNegotiable" BOOLEAN,
    "thumbnailUrl" TEXT,
    "isVerifiedUser" BOOLEAN,
    "createdAt" DATETIME,
    "added" DATETIME,
    "last_updated" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "PlateHistory" (
    "history_id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "listingId" TEXT,
    "price" INTEGER,
    "changed_at" DATETIME NOT NULL,
    CONSTRAINT "PlateHistory_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Plate" ("listingId") ON DELETE SET NULL ON UPDATE CASCADE
);
