import crypto from "crypto";

export function generateOtp(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export function hashOtp(otp: string): string {
  return crypto.createHash("sha256").update(otp).digest("hex");
}

export function generateOpaqueToken(bytes = 48): string {
  return crypto.randomBytes(bytes).toString("hex");
}
