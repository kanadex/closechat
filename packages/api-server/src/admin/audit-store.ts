/*
 * Append-only audit delivery. Business transactions write an outbox row; this module
 * copies pending rows into the isolated audit database and reads them back for the
 * administration console. Only whitelisted metadata crosses the boundary.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { AuditOutcome } from '@closechat/shared/admin';

export interface AuditAppendInput {
  requestId: string;
  actorId: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  outcome: AuditOutcome;
  metadata: Record<string, string>;
  occurredAt: number;
}

export interface AuditEventRow {
  event_id: string;
  request_id: string;
  actor_id: string | null;
  actor_username: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  outcome: AuditOutcome;
  metadata: Record<string, string>;
  occurred_at: number;
}

interface RawAuditRow {
  event_id: string; request_id: string; actor_id: string | null; action: string; target_type: string;
  target_id: string | null; outcome: AuditOutcome; metadata: unknown; occurred_at: number | string;
}

function parseMetadata(value: unknown): Record<string, string> {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

export type AuditStorePort = Pick<AuditStore, 'append' | 'pendingCount' | 'deliverPending' | 'list' | 'exportSince'>;

export class AuditStore {
  private readonly business: Pool;

  private readonly audit: Pool;

  constructor(business: Pool, audit: Pool) {
    this.business = business;
    this.audit = audit;
  }

  async append(input: AuditAppendInput, db: Pool | PoolConnection = this.business): Promise<string> {
    const eventId = randomUUID();
    await db.execute(
      'INSERT INTO audit_outbox (event_id, request_id, actor_id, action, target_type, target_id, outcome, metadata, occurred_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, UUID_TO_BIN(?), ?, ?, FROM_UNIXTIME(? / 1000))',
      [eventId, input.requestId, input.actorId, input.action, input.targetType, input.targetId, input.outcome, JSON.stringify(input.metadata), input.occurredAt],
    );
    return eventId;
  }

  async pendingCount(): Promise<number> {
    const [rows] = await this.business.execute('SELECT COUNT(*) AS total FROM audit_outbox WHERE delivered_at IS NULL');
    return Number((rows as Array<{ total: number }>)[0]?.total ?? 0);
  }

  /** Idempotent: the audit table's unique (request_id, action) makes a replay a no-op. */
  async deliverPending(limit = 100): Promise<{ delivered: number; remaining: number }> {
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(event_id) AS event_id, BIN_TO_UUID(request_id) AS request_id,
              BIN_TO_UUID(actor_id) AS actor_id, action, target_type, BIN_TO_UUID(target_id) AS target_id,
              outcome, metadata, UNIX_TIMESTAMP(occurred_at) * 1000 AS occurred_at
         FROM audit_outbox WHERE delivered_at IS NULL ORDER BY occurred_at ASC LIMIT ?`,
      [limit],
    );
    let delivered = 0;
    for (const row of rows as Array<Record<string, any>>) {
      await this.audit.execute(
        'INSERT IGNORE INTO admin_audit_events (event_id, request_id, actor_id, action, target_type, target_id, outcome, metadata, occurred_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, UUID_TO_BIN(?), ?, ?, FROM_UNIXTIME(? / 1000))',
        [row.event_id, row.request_id, row.actor_id, row.action, row.target_type, row.target_id, row.outcome, JSON.stringify(row.metadata ?? {}), Number(row.occurred_at)],
      );
      await this.business.execute(
        'UPDATE audit_outbox SET delivered_at = NOW(3), attempt_count = attempt_count + 1 WHERE event_id = UUID_TO_BIN(?) AND delivered_at IS NULL',
        [row.event_id],
      );
      delivered++;
    }
    return { delivered, remaining: await this.pendingCount() };
  }

  async activity(now: number) {
    const hour = 3_600_000;
    const first = Math.floor(now / hour) - 167;
    const [rows] = await this.audit.execute(
      `SELECT FLOOR(UNIX_TIMESTAMP(occurred_at)/3600) AS bucket, COUNT(*) AS total,
          SUM(outcome = 'denied') AS denied, SUM(outcome = 'failure') AS failed
         FROM admin_audit_events
        WHERE occurred_at >= FROM_UNIXTIME(?) AND occurred_at <= FROM_UNIXTIME(? / 1000)
        GROUP BY bucket`, [first * 3600, now]);
    const series = Array.from({ length: 168 }, (_, i) => ({ start: (first + i) * hour, total: 0, denied: 0, failed: 0 }));
    for (const row of rows as Array<Record<string, number | string>>) {
      const point = series[Number(row.bucket) - first];
      if (point) Object.assign(point, { total: Number(row.total), denied: Number(row.denied), failed: Number(row.failed) });
    }
    return series;
  }

  async list(input: { outcome?: AuditOutcome | undefined; limit: number; offset: number; action?: string | null; actorId?: string | null; from?: number | null; to?: number | null }): Promise<{ events: AuditEventRow[]; total: number }> {
    const conditions: string[] = [];
    const params: Array<string | number | null> = [];
    if (input.action) { conditions.push('action = ?'); params.push(input.action); }
    if (input.outcome) { conditions.push('outcome = ?'); params.push(input.outcome); }
    if (input.actorId) { conditions.push('actor_id = UUID_TO_BIN(?)'); params.push(input.actorId); }
    if (input.from !== undefined && input.from !== null) { conditions.push('occurred_at >= FROM_UNIXTIME(? / 1000)'); params.push(input.from); }
    if (input.to !== undefined && input.to !== null) { conditions.push('occurred_at < FROM_UNIXTIME(? / 1000)'); params.push(input.to); }
    const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
    const rows = (await this.audit.execute(
      `SELECT BIN_TO_UUID(event_id) AS event_id, BIN_TO_UUID(request_id) AS request_id, BIN_TO_UUID(actor_id) AS actor_id,
              action, target_type, BIN_TO_UUID(target_id) AS target_id, outcome, metadata,
              UNIX_TIMESTAMP(occurred_at) * 1000 AS occurred_at
         FROM admin_audit_events` + where + ' ORDER BY occurred_at DESC, event_id DESC LIMIT ? OFFSET ?',
      [...params, input.limit, input.offset],
    ))[0] as RawAuditRow[];
    const totals = (await this.audit.execute('SELECT COUNT(*) AS total FROM admin_audit_events' + where, params))[0] as Array<{ total: number }>;
    return { events: await this.withActors(rows), total: Number(totals[0]?.total ?? 0) };
  }

  async exportSince(sinceMs: number, limit: number): Promise<AuditEventRow[]> {
    const rows = (await this.audit.execute(
      `SELECT BIN_TO_UUID(event_id) AS event_id, BIN_TO_UUID(request_id) AS request_id, BIN_TO_UUID(actor_id) AS actor_id,
              action, target_type, BIN_TO_UUID(target_id) AS target_id, outcome, metadata,
              UNIX_TIMESTAMP(occurred_at) * 1000 AS occurred_at
         FROM admin_audit_events WHERE occurred_at >= FROM_UNIXTIME(? / 1000) ORDER BY occurred_at ASC LIMIT ?`,
      [sinceMs, limit],
    ))[0] as RawAuditRow[];
    return this.withActors(rows);
  }

  /** Audit lives in its own database; actor names are resolved from the business identity table. */
  private async withActors(rows: RawAuditRow[]): Promise<AuditEventRow[]> {
    const ids = [...new Set(rows.map(row => row.actor_id).filter((id): id is string => Boolean(id)))];
    const names = new Map<string, string>();
    if (ids.length > 0) {
      const [actors] = await this.business.query(
        'SELECT BIN_TO_UUID(account_id) AS account_id, username FROM users WHERE account_id IN (' + ids.map(() => 'UUID_TO_BIN(?)').join(', ') + ')',
        ids,
      );
      for (const actor of actors as Array<{ account_id: string; username: string }>) names.set(actor.account_id, actor.username);
    }
    return rows.map(row => ({
      event_id: row.event_id, request_id: row.request_id, actor_id: row.actor_id,
      actor_username: row.actor_id ? names.get(row.actor_id) ?? null : null,
      action: row.action, target_type: row.target_type, target_id: row.target_id,
      outcome: row.outcome, metadata: parseMetadata(row.metadata), occurred_at: Number(row.occurred_at),
    }));
  }
}

export const auditFieldWhitelist = [
  'event_id', 'request_id', 'actor_id', 'actor_username', 'action', 'target_type', 'target_id', 'outcome', 'metadata', 'occurred_at',
] as const;

/** Export lines carry the same closed field set as the console. */
export function toAuditLine(event: AuditEventRow): string {
  return JSON.stringify({
    event_id: event.event_id, request_id: event.request_id, actor_id: event.actor_id,
    actor_username: event.actor_username, action: event.action, target_type: event.target_type,
    target_id: event.target_id, outcome: event.outcome, metadata: event.metadata, occurred_at: event.occurred_at,
  });
}
