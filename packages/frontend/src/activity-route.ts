import { activityWindow, type ActivitySlice } from '@closechat/shared/profile';

type Range = Extract<ActivitySlice, { from: string }>;

export function activityRange(slice: ActivitySlice, today: string): Range {
  if ('from' in slice) return slice;
  const { month } = slice;
  const last = new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5)),0));
  const end = last.toISOString().slice(0,10);
  return { from:month+'-01', to:end<today ? end : today };
}

export function activityPath(path: string, range?: Range) {
  const [base, search] = path.split('?');
  const query = new URLSearchParams(search);
  for (const key of ['year','month','more','from','to']) query.delete(key);
  if (range) {
    query.set('from',range.from);
    query.set('to',range.to);
  }
  return query.size ? base+'?'+query : base!;
}

export function activityRoute(path: string): Range | undefined {
  const query = new URLSearchParams(path.split('?')[1]);
  if (query.getAll('from').length!==1 || query.getAll('to').length!==1) return;
  const result = activityWindow.safeParse({from:query.get('from'),to:query.get('to')});
  if (result.success && typeof result.data==='object' && 'from' in result.data) return result.data;
}
