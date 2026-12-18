/* Selection rules only inspect sequence numbers and guard ownership, never message text. */
export function selection({ id, rows }: { id: string; rows: readonly { seq: number; protected_by?: string }[] }) {
  const locked: number[] = [], other: number[] = [];
  for (const row of rows) {
    if (!Number.isSafeInteger(row.seq) || row.seq <= 0) continue;
    if (row.protected_by === id) locked.push(row.seq);
    else if (!row.protected_by) other.push(row.seq);
  }
  return { locked, other };
}
