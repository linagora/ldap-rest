# 0010 — NGAC entitlements: a graph projected into profile groups

## Context

Nobody can answer "who has access to which application, and why": the why
lives in the access rules of LemonLDAP::NG (LLNG), expressions on session
attributes that would have to be evaluated for every user and application.
NGAC (NIST, ANSI INCITS 565-2020) holds entitlements as a graph, where a
decision, a review and an explanation are the same path search. ldap-rest
already manages most of that graph: accounts, groups and organizations. LLNG
reads a user's groups at login and can enforce the result. The scope is the
OIDC relying parties (RP).

## Decision

- **Graph.** The users are the accounts. The user attributes are the
  organizations, groups and rule groups; the assignments are the links they
  already have, followed transitively: a group's `member`, an account's
  organization link attribute, the organization tree. The link of a group to
  an organization is not one: it says who administers the group, not who is in
  it. The targets are profiles, a profile being a right on an application.
  Each is one group, `cn=<app>_<profile>` (each part `[a-z0-9-]`), in one
  dedicated flat branch under the groups base, such as
  `ou=ngac,ou=groups,dc=example,dc=com`; the prefix names the application. A
  profile group is never a source of entitlement, nor followed when it is a
  member of another group, so the result does not loop back into the input.
- **Associations** are LDAP entries, one each, in a branch of their own apart
  from the profile groups: a source (organization, group or account), a
  profile, a policy class. The rest of the graph is in LDAP, so they share its
  replication, backup and audit. PostgreSQL will only hold workflow state
  (access requests, review campaigns), in a later phase.
- **One policy class** in the first version. Every association carries it from
  the start, so a second one needs no migration. Any other value is refused,
  not ignored: several classes combine as an AND, and ignoring one would grant
  too much. There are no prohibitions yet; separation of duties comes later.
- **Projection.** The server writes the effective accounts as plain `member`
  values of the profile groups, through `ldap.system`, as for
  [rule groups](0009-rule-groups.md). A hand edit of these members is refused
  (`409`), whatever route made it, and so is a membership rule set on a
  profile group: two computations would write the same values. The change
  hooks follow each write, a periodic full recompute repairs the rest, and an
  empty profile keeps the `--group-dummy-user` placeholder.
- **Memory answers, the directory decides.** The graph is held in memory to
  answer questions, but each process only sees its own writes: there is no
  directory change feed. Before a member is added or removed, the profile's
  members and the paths of the accounts concerned are read again from the
  directory, not from the [search cache](0006-search-cache.md). A failed or
  partial read writes nothing. The paths are read once more after an addition,
  so that a removal made meanwhile by another process wins; if that second
  read fails, the addition stays until the next recompute.
- **Who may define a profile.** The name of a profile group names the
  application, so the name is itself a right. Creating a profile group,
  renaming it or changing its organization link is judged, besides the
  ordinary check, as the creation in the profile branch of an entry without an
  organization link. It is created without members, and no group is moved into
  or out of the branch (`409`).
- **Who may grant.** Associations are written through their own routes only; a
  direct write to their branch carrying a request is refused (`409`). Creating
  or deleting one is judged through `ldap.authorize`, then written by the
  server with the caller kept as its author, so that nobody needs a right on
  the branch itself. It needs both authority over the profile, the right to
  modify its group, and authority over the source, whose kind is read from the
  stored entry, never from the request:
  - an organization: the probe of rule groups, the creation of an account
    linked to it;
  - a group: the right to modify it;
  - a single account: reading it, a search made as the caller.

  The right to modify a group is judged as a replace of its `description`: not
  of `member`, which an administrator delegated the members alone may write,
  nor of the organization link, which is judged as a move. The whole is strict
  on purpose: relaxing it later is easy, tightening it would break
  deployments.

- **Deletes and renames.** An association is deleted with its source or its
  profile, so that a later entry at the same DN inherits nothing; a rename or
  a move rewrites it. The move of an organization is followed once, when it is
  over, so that its accounts do not leave their profiles and come back.
- **Trash and tombstone.** A source moved to the
  [trash](0007-trash-and-tombstone.md) loses its associations as if deleted,
  and a restore brings none back. A restored account gets what its
  organization and groups give it at that time, computed and never read from
  the trash. A tombstoned account is left out of every profile, whatever links
  it still holds; a disabled one keeps its entitlements, since LLNG refuses
  its login. The profile and association branches are declared as derived
  (`derivedBranches`): a delete there is final, never trashed.
- **Review.** Endpoints answer "who reaches this profile" and "what does this
  account reach", with the paths, as the caller sees the directory. A path
  through an entry the caller may not read says so without naming it.
- **LLNG side.** The IAG (Identity & Access Governance) application writes the
  LLNG configuration: RP, access rule, menu. ldap-rest holds no Manager
  credentials. LLNG reads `memberOf`, and two macros derive the profiles and
  the applications from it. The access rule combines entitlement and context,
  and the context may use any LLNG variable, `$ipAddr` included. Only these
  two macros must depend on `memberOf` alone, because macros are recomputed
  when a session is refreshed. The access rule reads these macros, never
  `memberOf` itself, and a macro always returns a value, an empty one when the
  account has no profile.
- **Removal.** When an account leaves a profile, ldap-rest calls LLNG's
  `/refreshsessions` after the directory write, also when the server itself
  removed the member of a deleted account; a failed call is logged and
  counted. The `oidc-refresh-rule` LLNG plugin
  ([lemonldap-ng-plugins#277](https://github.com/linagora/lemonldap-ng-plugins/pull/277))
  evaluates the rule again at each token refresh. This belongs to the first
  phase: without it, a removal does not reach open sessions. The `errors`
  count in the answer of `/refreshsessions` is reliable only when LLNG stores
  the OIDC sessions apart from the SSO ones (`oidcStorage`). Stored together,
  the tokens of the user are counted as failures although the SSO session is
  refreshed, so the managed LLNG should separate them.

## Consequences

- An association is a delegation: afterwards, whoever administers the source
  (adds a member, links an account) grants the application without being
  judged on the profile. That includes an administrator delegated the members
  of a source group, and whoever administers a group nested in it, which may
  have been added by someone who could only read it.
- Until access requests exist, the global administrator makes the
  cross-organization grants in practice, and defines the profiles.
- With `authzLinid1`, the profile branch has to be listed in
  `--authz-global-write-branches`, or nobody can create a profile. With
  `authzPerBranch` or `authzDynamic`, a write right on the groups base
  includes the profile branch below it: whoever holds it has authority over
  every profile. With `authzPerBranch`, a narrower rule on the profile branch
  takes it away; `authzDynamic` has no such exception.
- The second read after an addition settles a race on one directory server.
  Between servers that replicate to each other, the periodic recompute does.
- The member DNs of a profile are readable to whoever reads the group.
- A review answer may lag behind writes made elsewhere until the next
  recompute, and a removal made outside ldap-rest is projected only then. A
  source deleted and created again before its associations were cleaned up,
  outside ldap-rest or after a failure, keeps them. A member the directory
  removes by itself (`refint` overlay) triggers no call to LLNG.
- Profile groups lie under the groups base, so the `core/ldap/groups` listing
  returns them. It is keyed by `cn`: a group of the same name elsewhere under
  the base collides with one there.
- The directory must maintain `memberOf`. Without it, access is refused, not
  granted.
- LLNG serves `/refreshsessions` without authentication: it must be protected
  at web server or network level. An access token already issued stays valid
  until it expires.
- After the call, an open session may still get an access for a short time, up
  to 15 seconds by default: each LLNG process keeps the session in memory
  (`handlerInternalCache`). The mock-up ran one LLNG server; several servers,
  each with its own local cache, remain to be measured.
- If ldap-rest is down, access goes on as last projected: there is no runtime
  dependency, and no new grant or removal.
- Online decisions (a decision point queried at each request) and fine-grained
  rights inside an application are left out.

## Order of work

1. A mock-up with a real OpenLDAP and LLNG, and hand-made groups. Done: it
   confirmed the login, the refusals and the removals, for open sessions and
   offline tokens.
2. The read-only graph and the review endpoints.
3. The projection.
4. The `/refreshsessions` call.

This record precedes the code: nothing above is implemented in ldap-rest
yet. See [issue 969](https://github.com/linagora/ldap-rest/issues/969).
