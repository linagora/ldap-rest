/**
 * The user-editor components build HTML from API data with `innerHTML`. A value
 * a writer controls — a user `dn`, an organization `ou`, a pointer target's dn
 * or label — must be HTML-escaped at every sink, in an attribute as well as in
 * a text node, or it runs in the administrator's browser on the API origin
 * (GHSA-7fwr-7fcq-6x3q).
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

/**
 * A payload that breaks out of an attribute (its `"`) and of a text node (its
 * `<`). `escapeHtml` turns `"`, `<`, `>`, `&` and `'` into entities, so once a
 * value is escaped none of these survive raw next to its marker.
 */
function payload(marker: string): string {
  return `${marker}"><img src=x onerror=alert(1)>`;
}

/**
 * Assert the HTML escaped `marker`'s value. The value is rendered (so the sink
 * is exercised, not short-circuited), its `"` does not survive raw (an
 * attribute breakout such as `x" onmouseover=…` needs no tag), and no `<img`
 * tag is built (a text breakout).
 */
function assertEscaped(html: string, marker: string): void {
  expect(html, `${marker} rendered escaped`).to.contain(`${marker}&quot;`);
  expect(html, `${marker} attribute breakout`).to.not.contain(`${marker}"`);
  expect(html, 'raw <img tag').to.not.contain('<img');
}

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

describe('Browser user-editor: stored attributes are escaped', () => {
  it('UserList escapes the entry dn (attribute) and name (text)', () => {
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
          dn: `uid=${payload('DNMARK')},ou=people,dc=example,dc=com`,
          uid: [payload('UIDMARK')],
        },
      ],
    });
    (list as unknown as { renderUserList(): void }).renderUserList();
    const listEl = container.querySelector('#user-list-items') as HTMLElement;
    assertEscaped(listEl.innerHTML, 'DNMARK');
    assertEscaped(listEl.innerHTML, 'UIDMARK');
  });

  it('UserTree escapes the node dn (attribute) and display name (text)', async () => {
    const tree = new UserTree(stubEl(), '', () => undefined);
    const realFetch = globalThis.fetch;
    const stubFetch = async (): Promise<Response> =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async (): Promise<unknown> => ({ ou: [payload('OUMARK')] }),
      }) as unknown as Response;
    globalThis.fetch = stubFetch as unknown as typeof fetch;
    try {
      const html = await (
        tree as unknown as {
          renderNode(dn: string, level: number): Promise<string>;
        }
      ).renderNode(`ou=${payload('DNMARK')},dc=example,dc=com`, 0);
      assertEscaped(html, 'DNMARK');
      assertEscaped(html, 'OUMARK');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('PointerField escapes an option dn (attribute) and label (text)', async () => {
    const options: PointerOption[] = [
      { dn: `cn=${payload('DNMARK')},ou=x`, label: payload('LABELMARK') },
    ];
    const api = {
      getPointerOptions: async (): Promise<PointerOption[]> => options,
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
        type === 'array'
          ? [`cn=${payload('DNMARK')},ou=x`]
          : `cn=${payload('DNMARK')},ou=x`,
        () => undefined
      );
      await field.init();
      const html = field.render();
      assertEscaped(html, 'DNMARK');
      assertEscaped(html, 'LABELMARK');
    }
  });
});
