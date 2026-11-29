import type { Connector } from "../../src/lib/remote-access.ts";

export type ResourceIds = { readonly tunnelId: string | null; readonly dnsId: string | null };
export type Operation = {
  readonly handle: string;
  readonly hostname: string;
  readonly resources: ResourceIds;
  readonly save: (resources: ResourceIds) => Promise<void>;
};

export interface Transport {
  readonly kind: Connector["kind"];
  provision(operation: Operation, ingress: { readonly port: number; readonly previousPort: number | null }): Promise<Connector>;
  teardown(operation: Operation): Promise<void>;
  /** Whether the machine's connector is connected, so that the hostname reaches its Toodo. */
  online(operation: Operation): Promise<boolean>;
}
