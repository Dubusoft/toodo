import type { ChatAttachment } from "@/lib/bindings";
import { apiRequest } from "@/web/session";

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Saves an attachment, fetched signed in, under its name. */
async function download(attachment: ChatAttachment) {
  const blob = await (await apiRequest(`/api/chat/attachments/${attachment.id}`)).blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = attachment.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function downloadLogged(attachment: ChatAttachment) {
  void download(attachment).catch((error: unknown) => console.error("toodo: download failed", error));
}
