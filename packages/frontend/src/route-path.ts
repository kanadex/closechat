/*
 * Route precedence for top-level paths. Anything not reserved is read as a username, so a new
 * page must be listed here; the check runs on the raw path and does not depend on React.
 */
export const reservedPaths = ['login', 'register', 'welcome', 'messages', 'friends', 'settings', 'queue',
  'files', 'api', 'admin', 'ws', 'health', 'assets', 'profiles'];

const validName = (value: string): value is string =>
  /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(value) && value.length <= 39;

export function profileHref(username: string): string {
  return (reservedPaths.includes(username.toLowerCase()) ? '/profiles/' : '/') + encodeURIComponent(username);
}

export function profileUsername(path: string): string | null {
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  const raw = path.split('?')[0] ?? '';
  const segments = raw.split('/').filter(Boolean).map(segment => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  });
  if (segments.length === 2 && segments[0] === 'profiles') return validName(segments[1]!) ? segments[1]! : null;
  if (segments.length !== 1) return null;
  const name = segments[0]!;
  return reservedPaths.includes(name.toLowerCase()) || !validName(name) ? null : name;
}
