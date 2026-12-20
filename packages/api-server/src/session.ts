/*
 * Issues and rotates chat sessions: short-lived access tokens bound to account and
 * device, plus single-use refresh tokens whose reuse revokes the whole family.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export interface AccessClaims {
  sub: string;
  deviceId: string;
  sessionId: string;
  issuedAt: number;
  expiresAt: number;
}

export interface SessionPorts {
  createSession(input: { sessionId: string; accountId: string; deviceId: string; refreshDigest: string; expiresAt: number; loginIp?:string; label?:string }): Promise<void>;
  rotateSession(input: { sessionId: string; presentedDigest: string; nextDigest: string; rotatedAt: number }): Promise<{ status: 'rotated'; accountId: string; deviceId: string; username: string } | { status: 'reused' | 'missing'; accountId?:string }>;
  onReplay?:(account:string)=>Promise<void>;
  revokeSession(sessionId: string, at: number): Promise<void>;
  isSessionActive(sessionId: string, accountId: string, deviceId: string): Promise<boolean>;
}

// Fixed for the lifetime of every stored chat session, including legacy rows.
// Changing this duration requires versioning the persisted issuance time first.
export const refreshMaxAgeSeconds = 30 * 24 * 60 * 60;

const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

function sign(signingKey: Buffer, body: string): string {
  return createHmac('sha256', signingKey).update(body).digest('base64url');
}

export class ChatSessions {
  private readonly signingKey: Buffer;
  private readonly refreshKey: Buffer;

  private readonly accessTtlSeconds: number;

  constructor(signingSecret: string, refreshSecret: string, accessTtlSeconds = 900) {
    this.accessTtlSeconds = accessTtlSeconds;
    this.signingKey = Buffer.from(signingSecret, 'base64url');
    this.refreshKey = Buffer.from(refreshSecret, 'base64url');
    if (this.signingKey.length < 32 || this.refreshKey.length < 32) {
      throw new Error('Session secrets must decode to at least 32 bytes each');
    }
  }

  issueAccess(claims: Omit<AccessClaims, 'issuedAt' | 'expiresAt'>, now = Date.now()): string {
    const issuedAt = Math.floor(now / 1000);
    const payload = {
      sub: claims.sub, did: claims.deviceId, sid: claims.sessionId,
      iat: issuedAt, exp: issuedAt + this.accessTtlSeconds, scope: 'chat',
    };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const head = HEADER + '.' + body;
    return head + '.' + sign(this.signingKey, head);
  }

  verifyAccess(token: unknown, now = Date.now()): AccessClaims | null {
    if (typeof token !== 'string' || token.length > 2048) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const head = parts[0] + '.' + parts[1];
    const expected = Buffer.from(sign(this.signingKey, head));
    const received = Buffer.from(parts[2]!);
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
    try {
      const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
      if (payload.scope !== 'chat') return null;
      const exp = Number(payload.exp);
      const iat = Number(payload.iat);
      if (!Number.isSafeInteger(exp) || !Number.isSafeInteger(iat) || exp * 1000 <= now || iat * 1000 > now + 60_000) return null;
      if (typeof payload.sub !== 'string' || typeof payload.did !== 'string' || typeof payload.sid !== 'string') return null;
      return { sub: payload.sub, deviceId: payload.did, sessionId: payload.sid, issuedAt: iat, expiresAt: exp };
    } catch {
      return null;
    }
  }

  digestRefresh(token: string): string {
    return createHmac('sha256', this.refreshKey).update(token).digest('hex');
  }

  async start(ports: SessionPorts, accountId: string, deviceId: string, now = Date.now(), metadata?:{loginIp:string;label:string}) {
    const sessionId = randomUUID();
    const refreshToken = randomBytes(32).toString('base64url');
    const expiresAt = now + refreshMaxAgeSeconds * 1000;
    await ports.createSession({
      sessionId, accountId, deviceId, refreshDigest: this.digestRefresh(refreshToken), expiresAt,...metadata,
    });
    return {
      accessToken: this.issueAccess({ sub: accountId, deviceId, sessionId }, now),
      refreshToken, sessionId, accessExpiresAt: Math.floor(now / 1000) + this.accessTtlSeconds,
    };
  }

  async refresh(ports: SessionPorts, sessionId: string, refreshToken: string, now = Date.now()): Promise<{ refreshToken: string; accessToken: string; accessExpiresAt: number; accountId: string; deviceId: string; username: string; sessionId: string } | null> {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId) || !/^[A-Za-z0-9_-]{43}$/.test(refreshToken)) return null;
    const presentedDigest = this.digestRefresh(refreshToken);
    // Concurrent requests for the same cookie must produce the same successor.
    // The DB only stores digests and never reverts to an older generation.
    const nextToken = createHmac('sha256',this.refreshKey).update('rotate.v1/'+sessionId+'/'+refreshToken).digest('base64url');
    const outcome = await ports.rotateSession({
      sessionId, presentedDigest, nextDigest: this.digestRefresh(nextToken), rotatedAt: now,
    });
    if(outcome.status==='reused'&&outcome.accountId)await ports.onReplay?.(outcome.accountId);
    if (outcome.status !== 'rotated') return null;
    return {
      refreshToken: nextToken,
      accessToken: this.issueAccess({ sub: outcome.accountId, deviceId: outcome.deviceId, sessionId }, now),
      accessExpiresAt: Math.floor(now / 1000) + this.accessTtlSeconds,
      accountId: outcome.accountId, deviceId: outcome.deviceId, username: outcome.username, sessionId,
    };
  }
}
