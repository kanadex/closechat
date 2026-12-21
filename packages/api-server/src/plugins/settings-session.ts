/* Single-use settings grants. Only a digest is retained. The transaction holding
 * the account settings row serializes verification, revision changes and renewal. */
import { createHash, randomBytes } from 'node:crypto';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const idleMs = 60_000;
const lifetimeMs = 180_000;

export class SettingsSessions {
  private readonly entries = new Map<string, { binding: string; revision: number; deadline: number; expires: number; family: string }>();
  private readonly now: () => number;

  constructor(clock = () => performance.now()) { this.now = clock; }

  // Media requested by the native list expires when this particular grant
  // rotates, closes or times out. Keep only the digest in the callback.
  lifetime(ticket:string){
    const id=digest(ticket);
    return ()=>{
      const entry=this.entries.get(id);
      return !!entry&&this.now()<entry.expires;
    };
  }

  consume(ticket: string, binding: string, revision: number) {
    const id = digest(ticket);
    const entry = this.entries.get(id);
    if (!entry || entry.binding !== binding) throw Error('plugin_expired');
    this.entries.delete(id);
    if (entry.revision !== revision || this.now() >= entry.expires) throw Error('plugin_expired');
    return entry;
  }

  issue(binding: string, revision: number, prior?: { deadline: number; family: string }) {
    const now = this.now();
    const deadline = prior?.deadline ?? now + lifetimeMs;
    const expires = Math.min(deadline, now + idleMs);
    if (expires <= now) return undefined;
    for (const [id, entry] of this.entries) if (entry.expires <= now) this.entries.delete(id);
    if (this.entries.size >= 512) this.entries.delete(this.entries.keys().next().value!);
    const ticket = randomBytes(32).toString('hex');
    const family = prior?.family ?? digest(ticket);
    this.entries.set(digest(ticket), { binding, revision, deadline, expires, family });
    return { ticket, ttlMs: Math.floor(expires - now) };
  }
}
