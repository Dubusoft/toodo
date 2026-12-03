import { ApiError, isObject, json } from "./http.ts";

/**
 * The desktop app's downloads: `GET /api/v1/downloads` lists the newest build of each target, and `GET /download/<target>`
 * sends the browser to it. A release asset's name carries its version (`toodo-desktop-v<version>-<platform><suffix>`), so
 * no fixed GitHub link reaches the newest one; these read the releases and pick it.
 */

const RELEASES = "https://api.github.com/repos/Dubusoft/toodo/releases";
/** How long the edge keeps GitHub's answers, so the page stays well inside the API's unauthenticated rate limit. */
const CACHE_SECONDS = 300;

/** Each target and the end of its asset's name after the version. */
const TARGETS = {
  "windows-x86_64": "-windows-x86_64-setup.exe",
  "macos-aarch64": "-darwin-aarch64.dmg",
  "macos-x86_64": "-darwin-x86_64.dmg",
  "linux-x86_64-appimage": "-linux-x86_64.AppImage",
  "linux-x86_64-deb": "-linux-x86_64.deb",
  "linux-x86_64-rpm": "-linux-x86_64.rpm",
  "linux-aarch64-appimage": "-linux-aarch64.AppImage",
  "linux-aarch64-deb": "-linux-aarch64.deb",
  "linux-aarch64-rpm": "-linux-aarch64.rpm",
} as const;

export type DownloadTarget = keyof typeof TARGETS;
export const DOWNLOAD_TARGETS = Object.keys(TARGETS) as DownloadTarget[];

type Asset = { readonly name: string; readonly size: number; readonly url: string };
type Release = {
  readonly tag: string; readonly draft: boolean; readonly prerelease: boolean; readonly published: string; readonly assets: Asset[];
};

/** One target of `GET /api/v1/downloads`: its newest build, or none yet. */
export type Download = { readonly target: DownloadTarget } & ({
  readonly available: true;
  readonly version: string;
  readonly prerelease: boolean;
  readonly asset: string;
  readonly size: number;
  /** toodo.dev's link, which keeps leading to the newest build. */
  readonly url: string;
} | { readonly available: false });

export type DownloadsReply = { readonly downloads: Download[] };

function release(value: unknown): Release | null {
  if (!isObject(value) || typeof value["tag_name"] !== "string" || !Array.isArray(value["assets"])) return null;
  const assets = value["assets"].flatMap(asset => isObject(asset) && typeof asset["name"] === "string"
    && typeof asset["size"] === "number" && typeof asset["browser_download_url"] === "string"
    ? [{ name: asset["name"], size: asset["size"], url: asset["browser_download_url"] }] : []);
  return { tag: value["tag_name"], draft: value["draft"] === true, prerelease: value["prerelease"] === true,
    published: typeof value["published_at"] === "string" ? value["published_at"] : "", assets };
}

async function github(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "toodo.dev" },
    cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
  });
  // The repository has no stable release yet: `latest` answers 404.
  if (response.status === 404 && url.endsWith("/latest")) return null;
  if (!response.ok) throw new ApiError("upstream", "The release list could not be read. Try again.");
  return response.json();
}

/**
 * The published releases, newest first. The list holds the newest hundred, which dev prereleases can fill, so the newest
 * stable release is read on its own too.
 */
async function releases(): Promise<Release[]> {
  const [list, latest] = await Promise.all([github(`${RELEASES}?per_page=100`), github(`${RELEASES}/latest`)]);
  const all = [...Array.isArray(list) ? list : [], latest].map(release)
    .filter((entry): entry is Release => entry !== null && !entry.draft);
  const unique = [...new Map(all.map(entry => [entry.tag, entry])).values()];
  return unique.sort((a, b) => b.published.localeCompare(a.published));
}

/** The newest stable release with the target's asset, else the newest prerelease with it. */
function pick(published: Release[], target: DownloadTarget): { readonly release: Release; readonly asset: Asset } | null {
  const suffix = TARGETS[target];
  for (const prerelease of [false, true]) {
    for (const entry of published.filter(candidate => candidate.prerelease === prerelease)) {
      const asset = entry.assets.find(candidate => candidate.name.startsWith("toodo-desktop-v") && candidate.name.endsWith(suffix));
      if (asset) return { release: entry, asset };
    }
  }
  return null;
}

function cached(response: Response): Response {
  response.headers.set("Cache-Control", `public, max-age=${CACHE_SECONDS}`);
  return response;
}

/** `GET /api/v1/downloads`. */
export async function downloads(origin: string): Promise<Response> {
  const published = await releases();
  const reply: DownloadsReply = { downloads: DOWNLOAD_TARGETS.map((target): Download => {
    const picked = pick(published, target);
    if (!picked) return { target, available: false };
    const { release: entry, asset } = picked;
    return { target, available: true, version: entry.tag.replace(/^v/, ""), prerelease: entry.prerelease, asset: asset.name,
      size: asset.size, url: `${origin}/download/${target}` };
  }) };
  return cached(json(reply));
}

/** `GET /download/<target>`: a redirect to the asset of the target's newest build, or a 404 while there is none. */
export async function downloadTarget(name: string): Promise<Response> {
  const target = DOWNLOAD_TARGETS.find(candidate => candidate === name);
  const plain = (body: string, status: number) => new Response(body, { status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  if (!target) return plain("Unknown download.\n", 404);
  let picked: ReturnType<typeof pick>;
  try {
    picked = pick(await releases(), target);
  } catch (error) { // no-excuse-ok: catch (a browser gets a short text answer, not the API's JSON error)
    if (error instanceof ApiError) return plain(`${error.message}\n`, 502);
    throw error;
  }
  if (!picked) return plain("No build of this download has been released yet.\n", 404);
  return cached(new Response(null, { status: 302, headers: { Location: picked.asset.url } }));
}
