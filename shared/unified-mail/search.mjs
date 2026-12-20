import { fail } from './index.mjs';

export const bodySearchVersion = 'reader-v1';
export const searchesBody = search => Boolean(search.text && ['body', 'all'].includes(search.field));
const excluded = new Set(['head','title','script','style','template','iframe','object','svg','math','noscript','noembed','noframes']);
const breaks = new Set(['p','br','div','blockquote','pre','ul','ol','li','table','tr','td','th','h1','h2','h3','h4','hr']);

// Each runtime supplies its own installed parser. The browser and the shared
// query validator have no dependency on the server-side HTML parser.
export function readerText(html, Parser) {
  let ignored = 0, result = '', space = false;
  const parser = new Parser({
    onopentag(name) {
      if (ignored || excluded.has(name)) ignored++;
      else if (breaks.has(name)) space = true;
    },
    onclosetag(name) {
      if (ignored) ignored--;
      else if (breaks.has(name)) space = true;
    },
    ontext(value) {
      if (ignored) return;
      result += (space ? ' ' : '') + value;
      space = false;
    },
  }, { decodeEntities: true });
  parser.end(html);
  return result.replace(/[\s\u0000]+/gu, ' ').trim();
}

export function parseReadState(value = 'all') {
  if (value !== 'all' && value !== 'unread') fail('INVALID_INPUT');
  return value;
}

export function parseAttachmentFilter(value = 'all') {
  if (value !== 'all' && value !== 'with') fail('INVALID_INPUT');
  return value;
}

export function parseMailSearch(search = '', searchField = 'all') {
  if (typeof search !== 'string' || search.length > 200 || /[\u0000-\u001f\u007f]/u.test(search) ||
      !['all', 'subject', 'sender', 'body'].includes(searchField)) fail('INVALID_INPUT');
  return { text: search.trim(), field: searchField };
}

// Callers supply fixed, source-specific column maps, never request values.
// Escape LIKE metacharacters so a search always means a literal substring.
export function mailSearchPredicate(search, columns) {
  if (!search.text) return { sql: '', args: [] };
  const names = search.field === 'all' ? Object.values(columns).flat() : columns[search.field];
  if (!Array.isArray(names) || !names.length || names.some(name => !/^[a-z_][a-z_0-9]*(\.[a-z_][a-z_0-9]*)?$/i.test(name))) fail('INVALID_INPUT');
  const pattern = '%' + search.text.replace(/[!%_]/g, '!$&') + '%';
  return { sql: '(' + names.map(name => `${name} LIKE ? ESCAPE '!'`).join(' OR ') + ')', args: names.map(() => pattern) };
}
