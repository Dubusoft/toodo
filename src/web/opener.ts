/** Opens links outside the app: a new tab in a browser, the system browser in a native shell. */
import { platform } from "@/platform";

export function openUrl(url: string): Promise<void> {
  return platform.openUrl(url);
}
