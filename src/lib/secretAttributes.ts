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
];

const SECRET_SET: ReadonlySet<string> = new Set(SECRET_ATTRIBUTES);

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
    masked[key] = SECRET_SET.has(key.toLowerCase()) ? '***' : value;
  return masked;
}
