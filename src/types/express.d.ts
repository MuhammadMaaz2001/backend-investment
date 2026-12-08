import { AccessTokenClaims } from "../lib/jwt";

declare global {
  namespace Express {
    interface Request {
      user?: AccessTokenClaims;
      // Express 5's req.query is a getter that doesn't reliably retain properties written
      // via Object.assign (coerced/defaulted values like page/pageSize silently vanish) —
      // validateQuery/validateParams (middleware/validate.ts) stash the parsed result here
      // instead of trying to mutate req.query/req.params in place.
      validated?: {
        query?: unknown;
        params?: unknown;
      };
    }
  }
}

export {};
