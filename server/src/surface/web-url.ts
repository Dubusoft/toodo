// Which URLs a browser may be sent to.

/** Whether `url` is one a browser may be sent to (`valid_web_url` of the Rust server): HTTPS,
 * or HTTP to this machine, with a host and without credentials. */
export function isWebUrl(url: URL): boolean {
  return (
    url.hostname !== "" &&
    url.username === "" &&
    url.password === "" &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  );
}
