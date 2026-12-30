import { posix as path } from 'node:path';
import { isSource, markdown } from './catalog.mjs';

function prose(text) {
  let fence;
  return text.split(/\r?\n/).map(line => {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (delimiter?.startsWith(fence) && line.trim() === delimiter) fence = undefined;
      return '';
    }
    if (delimiter) {
      fence = delimiter;
      return '';
    }
    return line;
  });
}

function anchors(lines) {
  const result = new Set();
  for (const line of lines) {
    const title = /^#{1,6}\s+(.+)/.exec(line)?.[1];
    if (!title) continue;
    const base = title.trim().toLowerCase().replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[^\p{L}\p{M}\p{N} _-]/gu, '').replaceAll(' ', '-');
    let slug = base;
    for (let suffix = 1; result.has(slug); suffix++) slug = base + '-' + suffix;
    result.add(slug);
  }
  return result;
}

export function checkLinks(pages, files, readTarget) {
  const failures = [];
  const headings = new Map();
  const paths = new Set([...files, ...pages.keys()]);
  for (const file of paths) {
    const parent = path.dirname(file);
    if (parent !== '.') paths.add(parent);
  }
  let count = 0;
  for (const [file, text] of pages) {
    if (!isSource(file) && file !== markdown) continue;
    for (const [i, line] of prose(text).entries()) {
      const literalFree = line.replace(/(`+).*?\1/g, '');
      for (const [, href] of literalFree.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        if (/^(?:https?:|mailto:)/i.test(href)) continue;
        count++;
        const [url, fragment] = href.split('#');
        const name = decodeURIComponent(url.split('?')[0]);
        const destination = name ? path.join(path.dirname(file), name).replace(/\/$/, '') : file;
        const error = file + ':' + (i + 1) + ' ' + href;
        if (path.isAbsolute(name) || !paths.has(destination)) {
          failures.push(error + ' 找不到目标，请检查大小写');
        } else if (fragment && destination.endsWith('.md')) {
          if (!headings.has(destination)) {
            const body = pages.get(destination) ?? readTarget(destination);
            headings.set(destination, anchors(prose(body)));
          }
          if (!headings.get(destination).has(decodeURIComponent(fragment))) failures.push(error + ' 找不到标题');
        }
      }
    }
  }
  if (failures.length) throw Error(failures.join('\n'));
  return count;
}
