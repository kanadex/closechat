/*
 * Defines the versioned HTTP contract shared by browser clients and server routing.
 * Route handlers import these values instead of building paths locally.
 */
export const API_BASE_PATH = '/api/v1';
export const API_NAMESPACE = '/api';
export const DEFAULT_WS_PATH = '/ws';
export const DEFAULT_ADMIN_PATH = '/admin';

/** Local browser origin, also used at the client end of an SSH port forward.
 * A wildcard or a request Host must never become a trusted origin. */
export function localBrowserOrigin(host:string, port:number) {
  const loopback=host.includes(':')?'[::1]':'127.0.0.1';
  return new URL('http://'+loopback+':'+port).origin;
}

// Only mounted document routes may contain a dotted plugin ID. Vite source files can have the same basename.
export function isPluginPage(path: string, mount = ''): boolean {
  if (!mount && /^\/messages\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/plugins\/[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\/?$/.test(path)) return true;
  if (!mount && /^\/settings\/plugins\/[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\/?$/.test(path)) return true;
  if (!path.startsWith(mount + '/plugins/')) return false;
  const relative = path.slice(mount.length);
  return mount
    ? /^\/plugins\/(?:policy\/)?[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\/?$/.test(relative)
    : /^\/plugins\/[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+(?:\/page)?\/?$/.test(relative);
}

export const EP = {
  telemetry: API_BASE_PATH + '/telemetry',
  auth: {
    register: API_BASE_PATH + '/auth/register',
    login: API_BASE_PATH + '/auth/login',
    refresh: API_BASE_PATH + '/auth/refresh',
    devices: API_BASE_PATH + '/auth/devices',
    logout: API_BASE_PATH + '/auth/logout',
    handshake: API_BASE_PATH + '/auth/handshake',
  },
  profile: {
    self: API_BASE_PATH + '/me/profile',
    lookup: API_BASE_PATH + '/profiles/lookup',
    names: API_BASE_PATH + '/profiles/by-name',
    byUsername: (username: string) => API_BASE_PATH + '/profiles/by-name/' + encodeURIComponent(username),
  },
  friends: {
    directory: API_BASE_PATH + '/friends/directory',
    cancel: API_BASE_PATH + '/friends/cancel',
    list: API_BASE_PATH + '/friends',
    requests: API_BASE_PATH + '/friends/requests',
    request: API_BASE_PATH + '/friends/request',
    accept: API_BASE_PATH + '/friends/accept',
    reject: API_BASE_PATH + '/friends/reject',
    remove: API_BASE_PATH + '/friends/remove',
  },
  cloudFiles: API_BASE_PATH + '/media/files',
  stickers: {
    root: API_BASE_PATH + '/stickers',
    list: API_BASE_PATH + '/stickers',
    packs: API_BASE_PATH + '/stickers/packs',
    packObjects: API_BASE_PATH + '/stickers/packs/objects',
    pack: (revision: string) => API_BASE_PATH + '/stickers/packs/' + encodeURIComponent(revision),
    collect: API_BASE_PATH + '/stickers/collect',
    uploadInit: API_BASE_PATH + '/stickers/uploads/init',
    uploadPart: (stickerId: string, variant: 'preview' | 'original') => API_BASE_PATH + '/stickers/uploads/' + encodeURIComponent(stickerId) + '/' + variant,
    uploadComplete: (stickerId: string) => API_BASE_PATH + '/stickers/uploads/' + encodeURIComponent(stickerId) + '/complete',
    download: (stickerId: string, variant: 'preview' | 'original') => API_BASE_PATH + '/stickers/' + encodeURIComponent(stickerId) + '/' + variant + '/ticket',
    object: (stickerId: string, variant: 'preview' | 'original') => API_BASE_PATH + '/stickers/' + encodeURIComponent(stickerId) + '/' + variant,
    materialize: (stickerId: string) => API_BASE_PATH + '/stickers/' + encodeURIComponent(stickerId) + '/materialize',
    remove: (stickerId: string) => API_BASE_PATH + '/stickers/' + encodeURIComponent(stickerId),
  },
  media: {
    root: API_BASE_PATH + '/media',
    upload: (conversationId: string) => API_BASE_PATH + '/media/uploads/' + encodeURIComponent(conversationId),
    uploadInit: (conversationId: string) => API_BASE_PATH + '/media/uploads/' + encodeURIComponent(conversationId) + '/init',
    uploadPart: (mediaId: string, variant: 'preview' | 'original') => API_BASE_PATH + '/media/uploads/' + encodeURIComponent(mediaId) + '/' + variant,
    uploadComplete: (mediaId: string) => API_BASE_PATH + '/media/uploads/' + encodeURIComponent(mediaId) + '/complete',
    download: (mediaId: string, variant: 'preview' | 'original') => API_BASE_PATH + '/media/' + encodeURIComponent(mediaId) + '/' + variant + '/ticket',
    object: (mediaId: string, variant: 'preview' | 'original') => API_BASE_PATH + '/media/' + encodeURIComponent(mediaId) + '/' + variant,
  },
  messageTrash: API_BASE_PATH + '/message-trash',
  plugins: API_BASE_PATH + '/plugins',
  pluginRoutes: API_BASE_PATH + '/plugin',
  pluginRoute: (pluginId: string, path: string) => API_BASE_PATH + '/plugin/' + encodeURIComponent(pluginId) + '/' + path,
  search: API_BASE_PATH + '/search',
  messageSettings: API_BASE_PATH + '/settings/messages',
  conversations: {
    list: API_BASE_PATH + '/conversations',
    open: API_BASE_PATH + '/conversations',
    messages: (conversationId: string) => API_BASE_PATH + '/conversations/' + encodeURIComponent(conversationId) + '/messages',
    read: (conversationId: string) => API_BASE_PATH + '/conversations/' + encodeURIComponent(conversationId) + '/read',
  },
} as const;

export const FRIEND_ROUTES = [EP.friends.list, EP.friends.directory, EP.friends.cancel, EP.friends.requests, EP.friends.request, EP.friends.accept, EP.friends.reject, EP.friends.remove];

export function pathWithin(path: string, base: string): boolean {
  return path === base || path.startsWith(base + '/');
}

export function validateIngressPaths(wsPath: string, adminPath: string): void {
  const valid = /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/;
  for (const path of [wsPath, adminPath]) {
    if (!valid.test(path) || path.trim() !== path || [API_NAMESPACE, '/assets', '/health'].some(base => pathWithin(path, base))) {
      throw new Error('Invalid or reserved ingress path');
    }
  }
  if (pathWithin(wsPath, adminPath) || pathWithin(adminPath, wsPath) || pathWithin(wsPath, DEFAULT_ADMIN_PATH)) {
    throw new Error('WebSocket and administration paths overlap');
  }
}
