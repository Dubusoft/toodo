/** The longest side an image keeps when it is shrunk: about what a model looks at. */
const LONGEST_SIDE = 1600;
const QUALITIES = [0.85, 0.7, 0.55] as const;
/** Below this size an image no longer reads, so it is not shrunk further. */
const SMALLEST_SIDE = 400;

/**
 * `file` as it is when it holds at most `limit` bytes, else, for an image the browser can draw, the same image as a
 * JPEG that does; `null` when it is larger and cannot be made smaller.
 */
export async function shrinkImage(file: File, limit: number): Promise<File | null> {
  if (file.size <= limit) return file;
  if (!file.type.startsWith("image/")) return null;
  const image = await createImageBitmap(file).catch(() => null);
  if (image === null) return null;
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (context === null) return null;
    for (let side = LONGEST_SIDE; side >= SMALLEST_SIDE; side = Math.floor(side * 0.75)) {
      const scale = Math.min(1, side / Math.max(image.width, image.height));
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      // JPEG has no transparency, which would turn black.
      context.fillStyle = "white";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of QUALITIES) {
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
        if (blob !== null && blob.size <= limit) return new File([blob], `${file.name.replace(/\.\w+$/, "")}.jpg`, { type: "image/jpeg" });
      }
    }
    return null;
  } finally {
    image.close();
  }
}
