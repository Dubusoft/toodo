import { useLightbox } from "@astryxdesign/core/Lightbox";
import type { ChatAttachment } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { useChatAttachmentUrls } from "@/lib/queries";
import { cn } from "@/lib/utils";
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

/** The images the server sends inline. */
export const inlineImages = ["image/png", "image/jpeg", "image/gif", "image/webp"];

export function isImage(attachment: ChatAttachment): boolean {
  return inlineImages.includes(attachment.contentType);
}

/** Whether `touch` left the screen over `element`, rather than off it after a drag. */
function liftedOn(element: Element, touch: { clientX: number; clientY: number } | undefined): boolean {
  const box = element.getBoundingClientRect();
  return (
    touch !== undefined &&
    touch.clientX >= box.left &&
    touch.clientX <= box.right &&
    touch.clientY >= box.top &&
    touch.clientY <= box.bottom
  );
}

/** What the viewer shows under a photo: its name and a download of the file. */
function PhotoCaption({ photo }: { photo: ChatAttachment }) {
  const m = useMessages();
  return (
    <span className="flex flex-wrap items-baseline gap-x-3">
      <span className="min-w-0 break-all">{photo.name}</span>
      <button
        type="button"
        className="underline underline-offset-2 pointer-coarse:-my-3 pointer-coarse:py-3"
        onClick={() => downloadLogged(photo)}
        // The viewer takes a finger's tap anywhere on it for its own and swallows the click the lift would bring, so a
        // lift on the button that lost its click downloads here.
        onTouchEnd={(event) => {
          if (event.nativeEvent.defaultPrevented && liftedOn(event.currentTarget, event.changedTouches[0])) {
            downloadLogged(photo);
          }
        }}
      >
        {m.chat.downloadPhoto(formatSize(photo.size))}
      </button>
    </span>
  );
}

/**
 * The images `photos`, by the object URLs of their files as those load, and a viewer that pages through them; a photo
 * opens it with `viewer.getTriggerProps` of its index. `className` places the viewer.
 */
export function usePhotoViewer(photos: readonly ChatAttachment[], className?: string) {
  const urls = useChatAttachmentUrls(photos.map((photo) => photo.id));
  const viewer = useLightbox({
    media: photos.map((photo, index) => ({
      src: urls[index].data ?? "",
      alt: photo.name,
      caption: <PhotoCaption photo={photo} />,
    })),
    // Its Close, Previous and Next are Astryx buttons of 32 px; under a finger each takes a 44 px target.
    className: cn("pointer-coarse:[&_.astryx-button]:min-h-11 pointer-coarse:[&_.astryx-button]:min-w-11", className),
  });
  return { urls, viewer };
}
