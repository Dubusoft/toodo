// Text files the server imports with `with { type: "text" }`, so they are bundled into a
// compiled binary instead of read from disk beside the source.
declare module "*.sql" {
  const text: string;
  export default text;
}

declare module "*.md" {
  const text: string;
  export default text;
}
