import { Request, Response } from "express";
import * as service from "./adminService";
import type { ListLedgerTransactionsQueryInput } from "./adminSchema";

export async function listTransactions(req: Request, res: Response) {
  const query = req.validated!.query as ListLedgerTransactionsQueryInput;
  const result = await service.listLedgerTransactionsForSource(query);
  res.status(200).json(result);
}
