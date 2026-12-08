-- Two-person approval of a High-risk KYC case: the status a case waits in between the first approver
-- and the second. Its own migration because the next one uses the value (Postgres refuses a new enum
-- value in the transaction that adds it).
ALTER TYPE "KycProfileStatus" ADD VALUE 'awaiting_second_approval';
