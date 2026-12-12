# 0009 — Rule groups: computed members, judged by a probe

## Context

A group whose members follow a rule must still be read as a plain group:
mail delivery and the other consumers read `member`, and know nothing of
rules. A free LDAP filter stored on the group would be easy to evaluate but
impossible to scope: no authorization plugin can tell which branches a filter
reaches. And the authorization plugins know who writes which organization,
but expose no common question for "does this caller write there".

## Decision

- The rule is a restricted JSON document in one group attribute: conditions
  on the account attributes the schema names by role, `all` or `any`, and two
  lists of accounts. It is validated strictly on every write that sets it, and
  stored in one spelling. The LDAP filter is built from it by the server, every
  value escaped.
- The server writes the result as ordinary `member` values. A rule saved
  brings its members in the same write, through `ldapaddrequest` and
  `ldapmodifyrequest`; afterwards `onLdapEntryChange` and `onLdapMove` add or
  remove the one account whose verdict changed, evaluated in memory against
  the entry before and after; a periodic full recompute repairs the rest. All
  maintenance writes go through `ldap.system`; a member write carrying a
  request on a rule group is refused (`409`), whatever route made it.
- Authorization reuses the plugins' judgement of a write instead of a new
  interface: a rule confined to organizations is judged, through
  `ldap.authorize`, as the creation of an account linked to each of them; any
  other rule as the creation of one linked to the top organization. Whatever
  model is loaded, a caller saves a rule only where they could create the
  accounts it selects.

## Consequences

- A rule group is a delegation: the rule is judged once, when saved, and the
  server then writes, with its own rights, every account the rule selects now
  and later, wherever that account is stored. The member DNs are readable to
  whoever reads the group, though they may hold nothing on the accounts'
  branches. The author of the rule accepts that when saving it; confining a
  local administrator to organizations they write is what bounds it.
- Readers of the directory need no change; a group can turn static again by
  dropping its rule.
- Membership is eventually consistent outside the saving write: a change made
  around the server waits for the next recompute, and an organization move
  relinking many accounts may make members leave and come back.
- A rule only reaches the fields mapped to roles; anything wider is a new
  field with its own validation, filter and evaluation, never a free
  expression.
- The probe names an account that does not exist; an authorization plugin
  judging such a creation by something else than its organization link judges
  the rule by that too.

See [rule groups](../../usage/plugins/ldap/rule-groups.md).
