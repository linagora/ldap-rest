/**
 * The user-editor components build HTML from API data with `innerHTML`. A value
 * a writer controls — a user `dn`, an organization `ou`, a pointer target's dn
 * or label — must be HTML-escaped at every sink, in an attribute as well as in
 * a text node, or it runs in the administrator's browser on the API origin
 * (GHSA-7fwr-7fcq-6x3q).
 */
import fs from 'fs';
import path from 'path';

import { expect } from 'chai';
import * as ts from 'typescript';

import { UserList } from '../../src/browser/ldap-user-editor/components/UserList';
import { UserTree } from '../../src/browser/ldap-user-editor/components/UserTree';
import { PointerField } from '../../src/browser/ldap-user-editor/components/PointerField';
import { MoveUserModal } from '../../src/browser/ldap-user-editor/components/MoveUserModal';
import { UserEditor } from '../../src/browser/ldap-user-editor/components/UserEditor';
import { GroupPropertyEditor } from '../../src/browser/ldap-group-editor/components/GroupPropertyEditor';
import { UnitPropertyEditor } from '../../src/browser/ldap-unit-editor/components/UnitPropertyEditor';
import { MoveUnitModal } from '../../src/browser/ldap-unit-editor/components/MoveUnitModal';
import type { UserApiClient } from '../../src/browser/ldap-user-editor/api/UserApiClient';
import type { UnitApiClient } from '../../src/browser/ldap-unit-editor/api/UnitApiClient';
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
 * Assert the HTML escaped `marker`'s value. We match the string rather than
 * parse a DOM (no HTML parser is a dependency here). The value is rendered, so
 * the sink is exercised; it renders escaped (`marker&quot;`); and no `<img`
 * element is built from it. That `<img` check is the load-bearing one: an
 * unescaped value, in a text node or after breaking out of an attribute with
 * `">`, yields a literal `<img` tag. The raw-`"`-next-to-marker check is a
 * secondary string signal — the browser decodes `&quot;` back to `"` inside an
 * attribute, so it says nothing about the built DOM on its own.
 */
function assertEscaped(html: string, marker: string): void {
  expect(html, `${marker} rendered escaped`).to.contain(`${marker}&quot;`);
  expect(html, 'raw <img tag').to.not.contain('<img');
  expect(html, `${marker} raw quote`).to.not.contain(`${marker}"`);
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
  it('UserList escapes the entry dn (attribute), name and email (text)', () => {
    const list = new UserList(
      stubEl(),
      {} as unknown as UserApiClient,
      'ou=people,dc=example,dc=com',
      () => undefined
    );
    const container = stubEl();
    // `mail` carries the `primaryEmail` role so the `email` branch renders.
    Object.assign(list as unknown as Record<string, unknown>, {
      container,
      schema: {
        entity: { mainAttribute: 'uid' },
        attributes: { mail: { role: 'primaryEmail' } },
      },
      searchQuery: '',
      users: [
        {
          dn: `uid=${payload('DNMARK')},ou=people,dc=example,dc=com`,
          uid: [payload('UIDMARK')],
          mail: [`${payload('MAILMARK')}@a.b`],
        },
      ],
    });
    (list as unknown as { renderUserList(): void }).renderUserList();
    const listEl = container.querySelector('#user-list-items') as HTMLElement;
    assertEscaped(listEl.innerHTML, 'DNMARK');
    assertEscaped(listEl.innerHTML, 'UIDMARK');
    assertEscaped(listEl.innerHTML, 'MAILMARK');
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

  it('MoveUserModal escapes the org node dn (attribute) and display name (text)', async () => {
    const api = {
      baseUrl: 'http://api.test',
      cachedFetch: async (): Promise<unknown> => ({ ou: [payload('OUMARK')] }),
    } as unknown as UserApiClient;
    const modal = new MoveUserModal(
      api,
      'ou=current,dc=example,dc=com',
      () => undefined
    );
    // Not expanded, so renderNode returns this node alone (no subnode fetch).
    const html = await (
      modal as unknown as {
        renderNode(dn: string, level: number): Promise<string>;
      }
    ).renderNode(`ou=${payload('DNMARK')},dc=example,dc=com`, 0);
    assertEscaped(html, 'DNMARK');
    assertEscaped(html, 'OUMARK');
  });

  it('UserEditor escapes the user dn and name (both text nodes) in its header', () => {
    const container = stubEl();
    const editor = new UserEditor(
      container,
      {} as unknown as UserApiClient,
      `uid=${payload('DNMARK')},ou=people,dc=example,dc=com`,
      () => undefined,
      () => undefined
    );
    // The name comes from the entry's main attribute: writer-controlled too.
    Object.assign(editor as unknown as Record<string, unknown>, {
      user: { uid: [payload('NAMEMARK')] },
      schema: { entity: { mainAttribute: 'uid' }, attributes: {} },
    });
    (editor as unknown as { render(): void }).render();
    assertEscaped(container.innerHTML, 'NAMEMARK');
    assertEscaped(container.innerHTML, 'DNMARK');
  });
});

describe('Browser unit-editor: stored attributes are escaped', () => {
  it('MoveUnitModal escapes the org node dn (attribute) and display name (text)', async () => {
    const api = {
      getUnit: async (): Promise<unknown> => ({ ou: [payload('OUMARK')] }),
    } as unknown as UnitApiClient;
    const modal = new MoveUnitModal(
      api,
      'ou=current,dc=example,dc=com',
      () => undefined
    );
    const html = await (
      modal as unknown as {
        renderNode(dn: string, level: number): Promise<string>;
      }
    ).renderNode(`ou=${payload('DNMARK')},dc=example,dc=com`, 0);
    assertEscaped(html, 'DNMARK');
    assertEscaped(html, 'OUMARK');
  });
});

describe('Browser property editors: numeric values are escaped', () => {
  for (const [Editor, field] of [
    [GroupPropertyEditor, 'group'],
    [UnitPropertyEditor, 'unit'],
  ] as const) {
    const render = (value: unknown, type: string): string => {
      const editor = new Editor(stubEl(), {} as never, 'cn=x') as unknown as {
        renderField(name: string, attribute: unknown): string;
      };
      Object.assign(editor, { [field]: { count: value }, schema: null });
      return editor.renderField('count', { type });
    };

    it(`${Editor.name} escapes a stored number and integer`, () => {
      for (const type of ['number', 'integer'])
        assertEscaped(render(payload('NUMMARK'), type), 'NUMMARK');
    });

    it(`${Editor.name} displays a stored 0`, () => {
      expect(render(0, 'integer')).to.contain('value="0"');
    });
  }
});

describe('Browser: a single escapeHtml implementation', () => {
  // The escaping helper must have one definition. A render test cannot tell a
  // shared call from an identical copy, so guard it structurally: every file
  // under src/browser that mentions escapeHtml imports it from shared/utils/dom
  // and none declares its own. Declarations are read from the TypeScript
  // syntax tree, so a copy in any syntax is caught and a call never is.
  // Verified non-vacuous: on the tree before the dedup this lists every
  // private copy.
  const browserDir = path.join(__dirname, '../../src/browser');
  const shared = path.resolve(browserDir, 'shared/utils/dom.ts');

  function tsFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return tsFiles(full);
      return entry.isFile() && full.endsWith('.ts') ? [full] : [];
    });
  }

  // Imports { escapeHtml } (any alias) from a specifier resolving to the shared
  // module — the specifier is relative and its depth varies, so resolve it.
  function importsShared(src: string, file: string): boolean {
    return [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']+)'/g)].some(
      ([, names, spec]) =>
        /(^|,)\s*escapeHtml\s*(,|$)/.test(
          names.replace(/\s+/g, ' ').replace(/ as \w+/g, '')
        ) &&
        path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts')) ===
          shared
    );
  }

  // A declaration bound to the name escapeHtml, read from the syntax tree so
  // that a call or a reference (`wrap(\n  escapeHtml(v))`,
  // `{ escapeHtml: escapeHtml }`) is never one, whatever its layout, and every
  // form of definition is: a function (default export included), a method or
  // accessor of a class or object literal with any modifier, a property, a
  // variable, or an object property holding a function.
  function declaresOwn(src: string, file: string): boolean {
    const source = ts.createSourceFile(file, src, ts.ScriptTarget.Latest);
    const named = (name: ts.Node | undefined): boolean =>
      !!name &&
      (ts.isIdentifier(name) ||
        ts.isPrivateIdentifier(name) ||
        ts.isStringLiteral(name)) &&
      name.text.replace(/^#/, '') === 'escapeHtml';
    const isFunction = (node: ts.Node | undefined): boolean =>
      !!node && (ts.isFunctionExpression(node) || ts.isArrowFunction(node));
    const visit = (node: ts.Node): boolean => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isGetAccessorDeclaration(node) ||
          ts.isSetAccessorDeclaration(node) ||
          ts.isPropertyDeclaration(node) ||
          ts.isVariableDeclaration(node) ||
          ts.isClassDeclaration(node)) &&
        named(node.name)
      )
        return true;
      if (
        ts.isPropertyAssignment(node) &&
        named(node.name) &&
        isFunction(node.initializer)
      )
        return true;
      return ts.forEachChild(node, visit) ?? false;
    };
    return visit(source);
  }

  it('is imported from shared/utils/dom everywhere, and defined nowhere else', () => {
    expect(fs.readFileSync(shared, 'utf8')).to.match(
      /export\s+function\s+escapeHtml\b/
    );
    const problems: string[] = [];
    for (const file of tsFiles(browserDir)) {
      if (path.resolve(file) === shared) continue;
      const src = fs.readFileSync(file, 'utf8');
      if (!/\bescapeHtml\b/.test(src)) continue;
      const rel = path.relative(browserDir, file);
      if (!importsShared(src, file))
        problems.push(`does not import it: ${rel}`);
      if (declaresOwn(src, file)) problems.push(`declares its own: ${rel}`);
    }
    expect(problems, problems.join('; ')).to.be.empty;
  });
});
