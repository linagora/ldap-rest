/**
 * The user-editor components write API data into `innerHTML`. A value a
 * writer can store (an organization `ou`, a user `dn`, a pointer target's
 * display name) must be HTML-escaped, or it runs in the administrator's
 * browser on the API origin (GHSA-7fwr-7fcq-6x3q).
 */
import { expect } from 'chai';

import { UserList } from '../../src/browser/ldap-user-editor/components/UserList';
import { UserTree } from '../../src/browser/ldap-user-editor/components/UserTree';
import { PointerField } from '../../src/browser/ldap-user-editor/components/PointerField';
import type { UserApiClient } from '../../src/browser/ldap-user-editor/api/UserApiClient';
import type {
  SchemaAttribute,
  PointerOption,
} from '../../src/browser/ldap-user-editor/types';

const SCRIPT = '<img src=x onerror=alert(1)>';
const BREAKOUT = '</select><img src=x onerror=alert(1)>';

/** A DOM stub that records the HTML written into it, with a per-selector child */
function stubEl(): HTMLElement {
  const children = new Map<string, HTMLElement>();
  const noop = (): void => undefined;
  const el = {
    innerHTML: '',
    classList: { add: noop, remove: noop, toggle: noop },
    addEventListener: noop,
    removeEventListener: noop,
    setAttribute: noop,
    getAttribute: (): null => null,
    querySelectorAll: (): NodeListOf<Element> =>
      [] as unknown as NodeListOf<Element>,
    querySelector: (sel: string): HTMLElement => {
      if (!children.has(sel)) children.set(sel, stubEl());
      return children.get(sel) as HTMLElement;
    },
  };
  return el as unknown as HTMLElement;
}

function assertNoInjection(html: string): void {
  // An escaped payload never reopens a tag: `<img` and the breakout `</select`
  // sequence can only come from an unescaped value.
  expect(html).to.not.contain('<img');
  expect(html).to.not.contain(BREAKOUT);
  // The payload must survive, only in escaped form
  expect(html).to.contain('&lt;img');
}

describe('ldap-user-editor: stored-attribute escaping', () => {
  it('UserList escapes the entry dn and display name', () => {
    const list = new UserList(
      stubEl(),
      {} as unknown as UserApiClient,
      'ou=people,dc=example,dc=com',
      () => undefined
    );
    const container = stubEl();
    Object.assign(list as unknown as Record<string, unknown>, {
      container,
      schema: { entity: { mainAttribute: 'uid' }, attributes: {} },
      searchQuery: '',
      users: [
        {
          dn: `uid=${BREAKOUT},ou=people,dc=example,dc=com`,
          uid: [SCRIPT],
        },
      ],
    });
    (list as unknown as { renderUserList(): void }).renderUserList();
    const listEl = container.querySelector('#user-list-items') as HTMLElement;
    assertNoInjection(listEl.innerHTML);
  });

  it('UserTree escapes the organization ou and dn', async () => {
    const tree = new UserTree(stubEl(), '', () => undefined);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ ou: [SCRIPT] }),
    })) as unknown as typeof fetch;
    try {
      const html = await (
        tree as unknown as {
          renderNode(dn: string, level: number): Promise<string>;
        }
      ).renderNode(`ou=${BREAKOUT},dc=example,dc=com`, 0);
      assertNoInjection(html);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('PointerField escapes an option label and dn (single and array)', async () => {
    const options: PointerOption[] = [
      { dn: `cn=${BREAKOUT},ou=x`, label: BREAKOUT },
    ];
    const api = {
      getPointerOptions: async () => options,
    } as unknown as UserApiClient;

    for (const type of ['pointer', 'array'] as const) {
      const attribute = {
        type,
        branch: ['ou=x,dc=example,dc=com'],
        items: { branch: ['ou=x,dc=example,dc=com'] },
      } as unknown as SchemaAttribute;
      const field = new PointerField(
        api,
        'manager',
        attribute,
        type === 'array' ? [`cn=${BREAKOUT},ou=x`] : `cn=${BREAKOUT},ou=x`,
        () => undefined
      );
      await field.init();
      assertNoInjection(field.render());
    }
  });
});
