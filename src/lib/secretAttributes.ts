/**
 * LDAP attributes holding credential material, lower-cased. A password hash
 * handed over HTTP is an offline cracking target, so the APIs that expose
 * entries keep these out by default. Covers OpenLDAP, Samba, Kerberos and AD
 * spellings.
 */
export const SECRET_ATTRIBUTES: readonly string[] = [
  'userpassword',
  'pwdhistory',
  'sambantpassword',
  'sambalmpassword',
  'sambapasswordhistory',
  'krbprincipalkey',
  'krbextradata',
  'krbpwdhistory',
  'unicodepwd',
  'dbcspwd',
  'lmpwdhistory',
  'ntpwdhistory',
  'supplementalcredentials',
  'userpkcs12',
  'authpassword',
  // AD local administrator (LAPS) and managed service account passwords
  'ms-mcs-admpwd',
  'mslaps-password',
  'mslaps-encryptedpassword',
  'mslaps-encrypteddsrmpassword',
  'msds-managedpassword',
  // userPassword by its numeric OID, the form a client can send instead of
  // the name when the server has not resolved it to one. Both the X.500 type
  // (2.5.4.35) and the Netscape alias are matched; `{2.5.4.35}` is canonicalised
  // to the bare OID before the lookup.
  '2.5.4.35',
  '2.16.840.1.113730.3.1.24',
  // authPassword (RFC 3112) by its OID
  '1.3.6.1.4.1.4203.1.3.4',
];

const SECRET_SET: ReadonlySet<string> = new Set(SECRET_ATTRIBUTES);

// An attribute may be named by an alias, by its numeric OID in braces
// (`{2.16.840.1.113730.3.1.24}` is userPassword), or with options after a
// semicolon (`userPassword;binary`, `;lang-en`). The brace and the options can
// combine (`{2.5.4.35;binary}`), so the braces — never valid in a base type or
// OID — are stripped before the options are split off, not after: splitting
// first would leave `{2.5.4.35` and miss the secret.
const canonicalName = (name: string): string =>
  name.toLowerCase().replace(/[{}]/g, '').split(';')[0].trim();

// Names registered at runtime, beyond the built-in list: a plugin that knows
// an attribute holds a secret the standard spellings do not name (a SCIM
// `writeOnly` mapping to a deployment's own attribute, say) adds it here so the
// log mask covers it too. Append-only and canonicalised; a mask only ever
// grows, so order of plugin loading does not matter and a stale name is harmless.
const registeredSecrets = new Set<string>();

/** Treat these attribute names as credential material, besides the built-in list. */
export function registerSecretAttributes(names: Iterable<string>): void {
  for (const name of names) registeredSecrets.add(canonicalName(name));
}

/** Whether an attribute name holds credential material. */
export function isSecretAttribute(name: string): boolean {
  const canonical = canonicalName(name);
  return SECRET_SET.has(canonical) || registeredSecrets.has(canonical);
}

/**
 * A shallow copy of an entry with every credential-bearing attribute (matched
 * case-insensitively against {@link SECRET_ATTRIBUTES}) replaced by a mask, so
 * an entry can be logged without writing a password or hash to the logs.
 */
export function maskSecretAttributes(
  entry: Record<string, unknown>
): Record<string, unknown> {
  const masked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry))
    masked[key] = isSecretAttribute(key) ? '***' : value;
  return masked;
}

/**
 * A loggable view of an LDAP modification list, each credential-bearing
 * change's values replaced by a mask, so a refused modify can be logged
 * without writing a password. The same guard as {@link maskSecretAttributes},
 * for the other write path.
 */
export function maskSecretChanges(
  changes: readonly {
    operation: string;
    modification: { type: string; values?: unknown };
  }[]
): { operation: string; modification: { type: string; values: unknown } }[] {
  return changes.map(({ operation, modification }) => ({
    operation,
    modification: {
      type: modification.type,
      values: isSecretAttribute(modification.type)
        ? '***'
        : modification.values,
    },
  }));
}

const collectSecretValues = (
  pairs: Iterable<[string, unknown]>,
  out: string[]
): string[] => {
  for (const [key, value] of pairs)
    if (isSecretAttribute(key))
      for (const v of Array.isArray(value) ? value : [value])
        if (typeof v === 'string' && v.length > 0) out.push(v);
  return out;
};

/** Every credential value an entry carries, for redaction. */
export function secretValuesOf(entry: Record<string, unknown>): string[] {
  return collectSecretValues(Object.entries(entry), []);
}

/** Every credential value a modification list carries, for redaction. */
export function secretValuesOfChanges(
  changes: readonly { modification: { type: string; values?: unknown } }[]
): string[] {
  return collectSecretValues(
    changes.map(({ modification }) => [modification.type, modification.values]),
    []
  );
}

/**
 * Replace every occurrence of a known credential value with a mask. Covers the
 * case a directory echoes a submitted value back in its diagnostic message: it
 * is masked before that message reaches a log or an HTTP answer. A no-op when
 * no secret was submitted.
 */
export function redactSecretValues(
  text: string,
  secrets: readonly string[]
): string {
  let out = text;
  for (const secret of secrets)
    if (secret.length > 0) out = out.split(secret).join('***');
  return out;
}
