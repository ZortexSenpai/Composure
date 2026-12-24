// Exclude patterns, relative to the project folder:
//
//   node_modules      a file or folder with this name, at any depth
//   data/cache        a path (any pattern containing a slash)
//   *.log             * matches within a name, ** also across slashes, ? one character
//
// An excluded folder is skipped with everything in it.

const escape = (text) => text.replace(/[.+^${}()|[\]\\]/g, '\\$&');

const normalize = (pattern) => pattern.replace(/^(\.?\/)+/, '').replace(/\/+$/, '');
const isPath = (pattern) => pattern.includes('/') || pattern.includes('**');

/** Problem with a pattern as text, or null. */
export function excludeProblem(pattern) {
  if (/[\\\0\n]/.test(pattern)) return 'backslashes and line breaks are not supported';
  if (!normalize(pattern) || /^[*/]+$/.test(pattern)) return 'this would exclude everything';
  if (normalize(pattern).split('/').includes('..')) return '".." is not supported';
  return null;
}

/**
 * Returns a test for paths relative to the root. Paths are "latin1" strings, one
 * character per byte, because file names on Linux are bytes and not always UTF-8.
 */
export function excludeMatcher(patterns) {
  const bytes = (text) => Buffer.from(text, 'utf8').toString('latin1');
  const tests = patterns.map((raw) => {
    const pattern = normalize(raw);
    const source = escape(bytes(pattern))
      .replace(/\*\*|\*|\?/g, (wildcard) => ({ '**': '.*', '*': '[^/]*', '?': '[^/]' })[wildcard]);
    return { path: isPath(pattern), re: new RegExp(`^${source}$`, 's') };
  });
  return (path) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return tests.some((t) => t.re.test(t.path ? path : name));
  };
}

/** The same patterns as rsync filters. */
export const rsyncExcludes = (patterns) =>
  patterns.map((raw) => {
    const pattern = normalize(raw).replaceAll('[', '\\[');
    return `--exclude=${isPath(pattern) ? '/' : ''}${pattern}`;
  });
