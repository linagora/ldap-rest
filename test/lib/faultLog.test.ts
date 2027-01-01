import { expect } from 'chai';
import type winston from 'winston';

import { FaultLog } from '../../src/lib/faultLog';

describe('FaultLog', () => {
  const lines: string[] = [];
  const at =
    (level: string) =>
    (message: string): void => {
      lines.push(`${level} ${message}`);
    };
  const logger = {
    error: at('error'),
    warn: at('warn'),
    debug: at('debug'),
  } as unknown as winston.Logger;

  beforeEach(() => lines.splice(0));

  it('says each cause once at error, then the count', () => {
    const faults = new FaultLog(logger, 'Import');
    for (const cause of ['down', 'down', 'refused', 'down'])
      faults.log(cause, new Error(cause));
    faults.end();
    expect(lines).to.deep.equal([
      'error down',
      'debug down',
      'error refused',
      'debug down',
      'warn Import: 4 server faults',
    ]);
  });

  it('bounds the causes it says at error', () => {
    const faults = new FaultLog(logger, 'Import');
    for (let i = 0; i < 50; i++) faults.log(`cause ${i}`, undefined);
    expect(lines.filter(l => l.startsWith('error'))).to.have.length(10);
  });

  it('adds no count to a single fault', () => {
    const faults = new FaultLog(logger, 'Import');
    faults.log('down', undefined, 'line 2');
    faults.end();
    expect(lines).to.deep.equal(['error line 2: down']);
  });
});
