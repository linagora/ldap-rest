import { expect } from 'chai';
import type winston from 'winston';

import { ScimBulk, type ScimBulkOptions } from '../../../src/plugins/scim/bulk';

describe('SCIM /Bulk server faults', () => {
  it('logs one error for operations failing for one reason', async () => {
    const logged: string[] = [];
    const at =
      (level: string) =>
      (message: string): void => {
        logged.push(`${level} ${message}`);
      };
    const bulk = new ScimBulk({
      options: { scim_bulk_max_operations: 10 },
      logger: {
        error: at('error'),
        warn: at('warn'),
        debug: () => undefined,
      } as unknown as winston.Logger,
      users: {
        delete: async () => {
          throw new Error('connect ECONNREFUSED 10.0.0.1:389');
        },
      },
      hookBus: { chain: async () => undefined, notify: () => undefined },
      scimPrefix: '/scim/v2',
    } as unknown as ScimBulkOptions);
    const res = await bulk.execute({} as never, {
      schemas: [],
      Operations: ['a', 'b', 'c'].map(id => ({
        method: 'DELETE' as const,
        path: `/Users/${id}`,
      })),
    });
    expect(res.Operations.map(o => o.status)).to.deep.equal([
      '500',
      '500',
      '500',
    ]);
    expect(logged).to.deep.equal([
      'error connect ECONNREFUSED 10.0.0.1:389',
      'warn SCIM /Bulk: 3 server faults',
    ]);
  });
});
