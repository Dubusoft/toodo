export class SetupError extends Error {}

/** The script the supervisor unit runs first (ExecStartPre), rendered from templates/dori-boot-prep.sh. */
export const BOOT_PREP = "dori-boot-prep.sh";

export const renderTemplate = (text: string, values: Readonly<Record<string, string>>): string =>
  text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
    const v = values[name];
    if (v === undefined) throw new SetupError(`template value {{${name}}} is missing`);
    if (/[\n\r]/.test(v)) throw new SetupError(`template value {{${name}}} spans lines`);
    return v;
  });
