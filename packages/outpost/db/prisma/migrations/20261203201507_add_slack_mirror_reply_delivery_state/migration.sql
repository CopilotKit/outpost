-- Per-message Slack delivery ledger. A unique messageId makes one row the
-- single durable identity of that reply; nullable claim fields let a worker
-- lease the row before posting and recover after a process exits.
CREATE TABLE "SlackMirrorDelivery" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "deliveredAt" TIMESTAMP(3),
    "claimToken" TEXT,
    "claimUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SlackMirrorDelivery_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SlackMirrorDelivery_messageId_key" ON "SlackMirrorDelivery"("messageId");

ALTER TABLE "SlackMirrorDelivery" ADD CONSTRAINT "SlackMirrorDelivery_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;
