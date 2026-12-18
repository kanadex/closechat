import type { HandleCommand, ValidateMessage } from '@closechat/plugin-sdk';

// The validator only receives counts and a flag. There is no access to message text.
export const activate: ValidateMessage = ({ length, forwarded }) => forwarded || length <= 500;

function inputText(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const record = input as { text?: unknown; values?: unknown };
  if (typeof record.text === 'string') return record.text;
  const values = record.values;
  return values && typeof values === 'object' && typeof (values as { text?: unknown }).text === 'string'
    ? (values as { text: string }).text : '';
}

// The host persists this account's state document after the command succeeds.
export const command: HandleCommand = (name, input, state, host) => {
  if (name !== 'remember' && name !== 'archive') throw Error('unknown_command');
  const text = inputText(input);
  const count = Array.from(text.replaceAll('\r\n', '\n')).length;
  const previous = state && typeof state === 'object' && typeof (state as { total?: unknown }).total === 'number'
    && Number.isFinite((state as { total: number }).total) ? Math.max(0, Math.trunc((state as { total: number }).total)) : 0;
  const next = state && typeof state === 'object' && typeof (state as { next?: unknown }).next === 'number'
    && Number.isFinite((state as { next: number }).next) ? Math.max(0, Math.trunc((state as { next: number }).next)) : 0;
  const total = previous + count;
  if (name === 'remember') return { output: '已记录 ' + count + ' 个字符，服务端累计 ' + total, state: { total, next } };
  // Field values must be deterministic across host replays; the invocation clock is supplied by the host.
  host.tables.insert({ table: 'records', rows: [{ id: 'run-' + (next + 1), chars: count, total, recorded_at: host.now }] });
  host.log('info', '统计记录已保存');
  return { output: '已保存第 ' + (next + 1) + ' 条统计记录，累计 ' + total, state: { total, next: next + 1 } };
};
