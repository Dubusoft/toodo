// TypeScript does not infer Bun's inline text loader from import attributes.
declare module "*lane-sandbox-macos.sh" {
  const text: string;
  export default text;
}
declare module "*lane-sandbox.sh" {
  const text: string;
  export default text;
}
