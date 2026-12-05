export type Env = Readonly<Record<string, string | undefined>>;
export type Ran = { readonly code: number; readonly out: string };
/** Runs `argv` to completion, with `env` over the environment; its exit code and output. */
export type Run = (argv: readonly string[], env?: Env) => Promise<Ran>;

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The systemd unit of the one-process host. */
export const UNIT = "toodo.service";
