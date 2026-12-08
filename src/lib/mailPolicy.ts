// A switch with no dependencies, so a script can turn real email off before anything else loads: a dev script (a seed, a scenario builder, a
// replay) runs services that send mail, and must never reach the real provider, whatever the environment says. Once forbidden it stays
// forbidden for the life of the process.
let forbidden = false;

export function forbidRealEmail(): void {
  forbidden = true;
}

/** `configured` is the environment's own answer (config/env.ts EMAIL_SEND_REAL); a script's ban overrides it. */
export function realEmailAllowed(configured: boolean): boolean {
  return configured && !forbidden;
}
