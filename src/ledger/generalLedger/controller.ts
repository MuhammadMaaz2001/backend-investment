import type { Request, Response } from "express";
import * as service from "./service";
import type { AccountPostingsQuery, JournalQuery, ListAccountsQuery, TrialBalanceQuery } from "./schema";

export async function accounts(req: Request, res: Response) {
  res.status(200).json(await service.listAccounts(req.validated!.query as ListAccountsQuery, req.user!.roles));
}

export async function accountPostings(req: Request, res: Response) {
  const { accountId } = req.validated!.params as { accountId: string };
  res.status(200).json(await service.listAccountPostingsWithBalance(accountId, req.validated!.query as AccountPostingsQuery, req.user!.roles));
}

export async function journal(req: Request, res: Response) {
  res.status(200).json(await service.listJournal(req.validated!.query as JournalQuery, req.user!.roles));
}

export async function trialBalance(req: Request, res: Response) {
  res.status(200).json(await service.trialBalance(req.validated!.query as TrialBalanceQuery, req.user!.roles));
}

export async function journalTypes(_req: Request, res: Response) {
  res.status(200).json(await service.listJournalTypes());
}

export async function journalPeople(_req: Request, res: Response) {
  res.status(200).json(await service.listJournalPeople());
}
