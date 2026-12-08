import { Router } from "express";
import express from "express";
import { handleAirwallexWebhook } from "./controller";

// Slice 3, 6.7 "Airwallex inbound" — no authGuard: this is a server-to-server webhook, not an
// investor/admin HTTP call. `express.raw({ type: "*/*", limit: "256kb" })` gives the handler the exact,
// untouched request body as a Buffer — signature verification (controller.ts) needs the RAW
// bytes Airwallex actually signed, which would already be lost by the time app.ts's global
// express.json() had parsed and could only re-serialize them. This router MUST be mounted in
// app.ts BEFORE express.json() runs for this same request — see app.ts's own comment at the
// mount point.
export const paymentsWebhookRouter = Router();

paymentsWebhookRouter.post("/", express.raw({ type: "*/*", limit: "256kb" }), handleAirwallexWebhook);
