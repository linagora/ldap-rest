/**
 * The tree viewer demo page writes the entries it reads with `innerHTML`:
 * each value a directory writer controls must be escaped there
 * (`examples/web/ldap-tree-viewer.html`).
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';

import { expect } from 'chai';

import { escapeHtml } from '../../src/browser/shared/utils/dom';

const page = fs.readFileSync(
  path.join(__dirname, '../../examples/web/ldap-tree-viewer.html'),
  'utf8'
);
// The inline script, without its initialization
const script = page
  .slice(page.lastIndexOf('<script>') + '<script>'.length)
  .split('</script>')[0]
  .replace(/^\s*initViewer\(\);\s*$/m, '');

const payload = (marker: string): string =>
  `${marker}</pre><img src=x onerror=alert(1)>`;

interface Page {
  renderNodeDetails(node: unknown): void;
  performSearch(dn: string, query: string): Promise<void>;
}

function load(fetchStub: () => Promise<unknown>): {
  page: Page;
  html: (id: string) => string;
} {
  const elements = new Map<string, { innerHTML: string }>();
  const element = (id: string): { innerHTML: string } => {
    if (!elements.has(id))
      elements.set(id, {
        innerHTML: '',
        addEventListener: () => undefined,
      } as { innerHTML: string });
    return elements.get(id)!;
  };
  const context = vm.createContext({
    window: {
      LdapTreeViewer: {},
      MiniDmShared: { escapeHtml },
      location: { origin: 'http://api.test' },
    },
    document: { getElementById: element },
    console: { log: () => undefined, error: () => undefined },
    fetch: fetchStub,
    encodeURIComponent,
  });
  vm.runInContext(script, context);
  return {
    page: context as unknown as Page,
    html: id => element(id).innerHTML,
  };
}

function assertInert(html: string, ...markers: string[]): void {
  expect(html).to.not.contain('<img');
  for (const marker of markers) expect(html).to.contain(`${marker}&lt;`);
}

describe('Demo tree viewer: directory values are escaped', () => {
  it('escapes the details of a node', () => {
    const { page: demo, html } = load(async () => undefined);
    demo.renderNodeDetails({
      type: 'user',
      displayName: payload('NAME'),
      dn: payload('DN'),
      parentDn: payload('PARENT'),
      attributes: { description: payload('ATTR') },
    });
    assertInert(html('node-details'), 'NAME', 'DN', 'PARENT', 'ATTR');
  });

  it('escapes the counters of a partial list', () => {
    const { page: demo, html } = load(async () => undefined);
    demo.renderNodeDetails({
      type: 'more',
      parentDn: 'ou=x',
      attributes: {
        _totalCount: payload('TOTAL'),
        _displayedCount: payload('SHOWN'),
      },
    });
    assertInert(html('node-details'), 'TOTAL', 'SHOWN');
  });

  it('escapes search results', async () => {
    const { page: demo, html } = load(async () => ({
      ok: true,
      json: async () => [{ cn: [payload('CN')], dn: payload('DN') }],
    }));
    await demo.performSearch('ou=x', 'q');
    assertInert(html('search-results'), 'CN', 'DN');
  });

  it('escapes an error message', async () => {
    const { page: demo, html } = load(async () => {
      throw new Error(payload('ERR'));
    });
    await demo.performSearch('ou=x', 'q');
    assertInert(html('search-results'), 'ERR');
  });
});
