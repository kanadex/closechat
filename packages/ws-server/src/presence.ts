/*
 * Online presence ports. Presence is per device with a lease so a crashed connection
 * expires on its own; the account is online while at least one device lease is alive.
 */
import type { Presence } from '@closechat/shared/protocol';

export interface PresenceStore {
  markOnline(accountId: string, deviceId: string): Promise<void>;
  markOffline(accountId: string, deviceId: string): Promise<void>;
  refresh(accountId: string, deviceId: string): Promise<void>;
  deviceStatus?(accountId:string,deviceId:string):Promise<Presence>;
  statusOf(accountId: string): Promise<Presence>;
  statusOfMany(accountIds: readonly string[]): Promise<Record<string, Presence>>;
}

export const presenceLeaseSeconds = 90;

/** Test double that mirrors the lease semantics without Redis. */
export class MemoryPresence implements PresenceStore {
  private readonly devices = new Map<string, Map<string, number>>();

  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async markOnline(accountId: string, deviceId: string): Promise<void> {
    const leases = this.devices.get(accountId) ?? new Map<string, number>();
    leases.set(deviceId, this.now() + presenceLeaseSeconds * 1000);
    this.devices.set(accountId, leases);
  }

  async markOffline(accountId: string, deviceId: string): Promise<void> {
    this.devices.get(accountId)?.delete(deviceId);
  }

  async refresh(accountId: string, deviceId: string): Promise<void> {
    if (this.devices.get(accountId)?.has(deviceId)) this.devices.get(accountId)!.set(deviceId, this.now() + presenceLeaseSeconds * 1000);
  }

  async deviceStatus(accountId:string,deviceId:string):Promise<Presence>{
    return (this.devices.get(accountId)?.get(deviceId)??0)>this.now()?'online':'offline';
  }
  async statusOf(accountId: string): Promise<Presence> {
    const leases = this.devices.get(accountId);
    if (!leases || leases.size === 0) return 'offline';
    const now = this.now();
    for (const [deviceId, expiresAt] of leases) {
      if (expiresAt <= now) leases.delete(deviceId);
      else return 'online';
    }
    return 'offline';
  }

  async statusOfMany(accountIds: readonly string[]): Promise<Record<string, Presence>> {
    const out: Record<string, Presence> = {};
    for (const accountId of accountIds) out[accountId] = await this.statusOf(accountId);
    return out;
  }
}
