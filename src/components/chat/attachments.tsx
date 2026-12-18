import type { ChatAttachment } from "@/lib/bindings";
import { platform } from "@/platform";
import { apiRequest } from "@/web/session";

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Saves an attachment, fetched signed in, under its name, or shows it in the mobile app's system viewer. */
async function download(attachment: ChatAttachment) {
  const blob = await (await apiRequest(`/api/chat/attachments/${attachment.id}`)).blob();
  await platform.saveFile(new File([blob], attachment.name, { type: attachment.contentType }));
}

export function downloadLogged(attachment: ChatAttachment) {
  void download(attachment).catch((error: unknown) => console.error("toodo: download failed", error));
}
