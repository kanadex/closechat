/*
 * Route precedence for top-level paths. Anything not reserved is read as a username, so a new
 * page must be listed here; the check runs on the raw path and does not depend on React.
 */
export const reservedPaths = ['login', 'register', 'welcome', 'messages', 'friends', 'settings', 'plugins', 'logs', 'queue',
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

export function currentPath(): string {
  return typeof window === 'undefined' ? '/' : window.location.pathname + window.location.search;
}

// One-shot jumps (seq, media, search) must not be repeated by a tab click.
// A plugin page and its conversation scope, however, identify distinct views.
export function resumePath(path: string): string {
  const [base, search] = path.split('?');
  if (!search || (!settingsSection(base!).startsWith('plugins/') &&
      !/^\/(?:plugins\/[^/]+\/view\/[^/]+|messages\/[^/]+\/plugins\/[^/]+)$/.test(base!))) return base!;
  const query = new URLSearchParams(search);
  const keep = new URLSearchParams();
  const page = query.get('page'), conversation = query.get('conversation');
  if (page && /^[a-z][a-zA-Z0-9_-]{0,40}$/.test(page)) keep.set('page', page);
  if (conversation && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(conversation)) keep.set('conversation', conversation);
  if (query.get('global')==='1' && base!.startsWith('/messages/') && !keep.has('conversation')) keep.set('global','1');
  return keep.size ? base + '?' + keep : base!;
}

export type RouteVisit = { id: number; path: string; parents: readonly number[] };
export type NavigationIntent = 'open' | 'back' | 'tab' | 'replace';

/** History owns identity. Reopening a URL is a new visit, returning to it is not. */
export function createVisits(initial: string) {
  let next = 1;
  let current: RouteVisit = { id: next++, path: initial, parents: [] };
  const visits = new Map<number, RouteVisit>([[current.id, current]]);
  function activate(visit: RouteVisit) {
    current = visit;
    visits.delete(visit.id);
    visits.set(visit.id, visit);
    if (visits.size > 64) visits.delete(visits.keys().next().value!);
    return visit;
  }
  return {
    get: () => current,
    reset() {
      visits.clear();
      activate({ ...current, parents: [] });
    },
    move(path: string, intent: NavigationIntent, historyId?: number) {
      const target = resumePath(path);
      const prior = historyId === undefined ? undefined : visits.get(historyId);
      if (prior && resumePath(prior.path) === target) return activate({ ...prior, path });
      if (intent === 'tab' || intent === 'back') {
        const candidates = intent === 'tab' ? [...visits.keys()] : current.parents;
        for (let index = candidates.length - 1; index >= 0; index--) {
          const entry = visits.get(candidates[index]!);
          if (entry && resumePath(entry.path) === target) return activate({ ...entry, path });
        }
      }
      const parents = intent === 'open' ? [...current.parents.slice(-23), current.id]
        : intent === 'replace' ? current.parents : [];
      return activate({ id: next++, path, parents });
    },
  };
}

export const routeVisits = createVisits(currentPath());

// Tab Resume keeps navigation intent and small viewport snapshots, never mounted pages.
const snapshots = new Map<string, unknown>();
const destinations = new Map<string, string>();
let owner: string | undefined;
export const tabResume = {
  visit(session: string | undefined, path: string) {
    if (session !== owner) {
      snapshots.clear();
      destinations.clear();
      routeVisits.reset();
      owner = session;
    }
    if (!owner) return;
    const route = resumePath(path);
    const base = route.split('?')[0]!;
    if (/^\/plugins\/[^/]+\/view\/[^/]+$/.test(base)) {
      destinations.set(base, route);
      return;
    }
    const root = '/' + route.split('/')[1];
    if (['/files', '/messages', '/queue', '/friends', '/settings', '/plugins', '/logs'].includes(root)) destinations.set(root, route);
  },
  destination(root: string) { return destinations.get(root) ?? root; },
  read<T>(key: string) { return snapshots.get(key) as T | undefined; },
  save<T>(key: string, value: T) {
    if (!owner) return;
    snapshots.delete(key);
    snapshots.set(key, value);
    if (snapshots.size > 12) snapshots.delete(snapshots.keys().next().value!);
  },
  drop(key: string) { snapshots.delete(key); },
};
export type SearchRoute = { scope: 'contacts' | 'records'; conversation?: string };

export function searchRoute(path: string): SearchRoute | undefined {
  const match = /^\/messages\/search\/(contacts|records)(?:\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}))?$/.exec(path.split('?')[0]!);
  if (!match || (match[1] === 'contacts' && match[2])) return;
  if (match[1] === 'contacts') return { scope: 'contacts' };
  return match[2] ? { scope: 'records', conversation: match[2] } : { scope: 'records' };
}

export type SettingsSection = 'root' | 'profile' | 'profile/edit' | 'profile/devices' | 'privacy' | 'security' | 'security/fingerprint'
  | `plugins/${string}` | 'data' | 'data/cache-content' | 'data/history' | 'messages' | 'messages/trash' | 'messages/stickers' | 'messages/stickers/popular' | 'messages/stickers/archived' | 'appearance' | 'about';

/** Only carry canonical, unscoped plugin pages through sign-in. Never accept a URL or arbitrary query. */
export function pluginSettingsTarget(path: string): string | null {
  if (path.length > 240) return null;
  const section = settingsSection(path);
  if (!section.startsWith('plugins/')) return null;
  const root = '/settings/' + section;
  if (path === root) return root;
  const suffix = path.slice(root.length);
  return path.startsWith(root) && /^\?page=[a-z][a-zA-Z0-9_-]{0,40}$/.test(suffix) ? path : null;
}

// Default surface, explicit surface and an unambiguous shipped alias describe
// the same document. Core settings names always win. A chat route stays local
// to its own conversation, even when the same surface is mounted elsewhere.
type SettingsProvider={preinstalled?:boolean|undefined;bundle:{id:string;client?:{surfaces?:readonly {
  slot:string;id:string;legacySettings?:string|undefined}[]|undefined}|undefined}};
export function settingsDocument(path:string,entries:readonly SettingsProvider[]):SettingsSection {
  const section=settingsSection(path);
  const base=path.split('?')[0]!;
  if(section==='root'&&/^\/settings\/[a-z][a-z0-9_]*$/.test(base)){
    const providers=entries.flatMap(e=>e.preinstalled?(e.bundle.client?.surfaces??[])
      .filter(s=>s.slot==='settings.page'&&base==='/settings/'+s.legacySettings&&!!s.legacySettings)
      .map(s=>'plugins/'+e.bundle.id+'/'+s.id as SettingsSection):[]);
    return providers.length===1?providers[0]!:section;
  }
  if(!section.startsWith('plugins/'))return section;
  const [,id,explicit]=section.split('/');
  if(explicit)return section;
  const first=entries.find(e=>e.bundle.id===id)?.bundle.client?.surfaces?.find(s=>s.slot==='settings.page');
  return first?`plugins/${id}/${first.id}`:section;
}

export function settingsSection(path: string): SettingsSection {
  const raw = path.split('?')[0]!.replace(/\/+$/, '');
  const suffix = raw.startsWith('/settings') ? raw.slice('/settings'.length).replace(/^\/+/, '') : '';
  if (/^plugins\/[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+(?:\/[a-z][a-z0-9_]{0,32})?$/.test(suffix)) return suffix as SettingsSection;
  switch (suffix) {
    case 'profile': return 'profile';
    case 'profile/devices': return 'profile/devices';
    case 'profile/edit': return 'profile/edit';
    case 'privacy': return 'privacy';
    case 'security': return 'security';
    case 'security/fingerprint': return 'security/fingerprint';
    case 'data': return 'data';
    case 'data/cache-content': return 'data/cache-content';
    case 'data/history': return 'data/history';
    case 'messages': return 'messages';
    case 'messages/trash': return 'messages/trash';
    case 'messages/stickers':
    case 'messages/stickers/popular':
    case 'messages/stickers/archived': return suffix;
    case 'appearance': return 'appearance';
    case 'about': return 'about';
    default: return 'root';
  }
}
