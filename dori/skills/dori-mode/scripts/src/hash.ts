import { createHash } from "node:crypto";

/** Hex SHA-256 of `text` encoded as UTF-8. */
export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
