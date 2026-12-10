import { createHash, randomBytes, randomInt } from "node:crypto";

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** A user's public id, shared to be invited: `u_` and 8 of [a-z0-9]. */
export function newUserId(): string {
  let id = "u_";
  for (let i = 0; i < 8; i++) id += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return id;
}

/** A user's secret token: `ut_` and 24 random bytes as base64url. */
export const newUserToken = (): string => `ut_${randomBytes(24).toString("base64url")}`;

/** A room id nobody can guess: `s_` and 12 random bytes as base64url. */
export const newSessionSlug = (): string => `s_${randomBytes(12).toString("base64url")}`;

/** What the store keeps instead of a token. */
export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/** Two names are the same person's when their keys are equal: case folded, diacritics kept. */
export const nameKey = (name: string): string => name.trim().normalize("NFC").toLocaleLowerCase("vi");
