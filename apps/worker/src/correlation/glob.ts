/**
 * Minimal glob matching for repository paths: `**` matches any number of
 * path segments (including none), `*` matches within one segment, `?` matches
 * one non-slash character. Everything else is literal.
 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        re += '(?:.*/)?'; // "**/" : zero or more directories
      } else {
        re += '.*';
      }
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

export class PathMatcher {
  private readonly res: RegExp[];
  constructor(patterns: readonly string[]) {
    this.res = patterns.map(globToRegExp);
  }
  matches(file: string): boolean {
    const f = file.replace(/^\.?\//, '');
    return this.res.some((r) => r.test(f));
  }
}
