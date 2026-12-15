import { PermanentError } from '../src/errors';
import { formatLogLine, Logger, LogLevel } from '../src/logger';

describe('Logger', () => {
  it('writes key=value lines and quotes values that would break the format', () => {
    const lines: Array<[LogLevel, string]> = [];
    const logger = new Logger((level, line) => lines.push([level, line]));
    logger.info('job completed', { jobId: 'abc-123', attempt: 2, ok: true, note: 'a b=c\nd' });
    expect(lines).toEqual([
      [
        'info',
        'level=info msg="job completed" jobId=abc-123 attempt=2 ok=true note="a b=c\\nd"',
      ],
    ]);
  });

  it('drops keys that are not plain identifiers', () => {
    expect(formatLogLine('warn', 'x', { 'bad key': 'v', good: 'v' })).toBe(
      'level=warn msg=x good=v',
    );
  });
});

describe('PermanentError', () => {
  it('has the correct name and prototype', () => {
    const err = new PermanentError('event not found');
    expect(err).toBeInstanceOf(PermanentError);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('PermanentError');
    expect(err.message).toBe('event not found');
  });
});
