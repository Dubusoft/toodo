/** The React Query keys shared across modules, collected here so each value has one definition. */

/** The query of the Dori config, shared with the Settings page that edits it. */
export const doriConfigKey = ["dori-config"];

/** The query the devices list is cached under. */
export const devicesKey = ["devices"];

export const updateCheckKey = ["update-check"];

export const appInfoKey = ["app-info"];

export const signInPasswordKey = ["sign-in-password"];

export const hostSupervisorKey = ["host-supervisor"];

export const machineAddressesKey = ["machines", "addresses"] as const;
