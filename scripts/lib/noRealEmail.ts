// Imported (for its effect) by every dev script, right after dotenv: whatever the environment says, a dev script never sends real email.
// Its emails go to the local outbox. Both the environment flag (read when config/env.ts loads) and the process-wide ban are set, so it holds
// whichever order the script's other imports run in.
import { forbidRealEmail } from "../../src/lib/mailPolicy";

process.env.DEV_EMAIL_SEND_REAL = "false";
forbidRealEmail();
