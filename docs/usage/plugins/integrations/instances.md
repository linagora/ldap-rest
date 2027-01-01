# Workplace Instances

`core/twake/instances` gives every account this server creates its workplace
instance. It replaces `core/twake/cozyProvision` and
`core/twake/clouderyProvision`, and refuses to start when either is loaded
too. What changes when moving to it is in the
[upgrade notes](../../upgrading.md#twakeinstances-replaces-cozyprovision-and-clouderyprovision).

Every account must be created through this server (REST, SCIM, the LSC
plugin, scripts through the API). An entry written straight to the directory
gets no instance.

## Behaviour

- Once an add has written an entry whose DN matches `--twake-instance-dn`,
  the instance is looked up, then asked for if missing, before the add
  answers (through the
  [`ldapaddafter`](../../../plugin-development/hooks.md#ldapaddafter) hook).
  An entry holding `--twake-instance-skip-value` in
  `--twake-instance-skip-attribute`, a technical account for instance, gets
  none, and neither does a tombstone
  (`--twake-lifecycle-deleted-attribute`) put back in place. Each expression
  is tried against the canonical DN first, then against the DN as sent: an
  account created under a branch written with other spacing or case is still
  one, and an expression written with the directory's own spelling (`\2C`, a
  doubled space) still matches. An expression naming a value that holds a
  comma writes it `\2C` or `\,`: a value comma never stands in for an RDN
  separator in the form matched.
- The address (`--twake-instance-fqdn-attribute`) and the mark
  (`--twake-instance-sent-attribute`) are this plugin's to write: an add that
  carries them has them removed, and so has a caller's modify that sets the
  mark. Clearing the mark stays allowed: the account is then announced again.
  An address written by a modify is taken only as
  [below](#which-account-an-instance-is).
- The address is written when the instance is asked for, before it is built:
  it reserves the instance for the account (see
  [which account an instance is](#which-account-an-instance-is)). It does not
  say the instance is built; the mark and the provider do. Whatever reads the
  address, a LemonLDAP login sending the user to it or
  [`core/twake/drive`](drive.md) when they read the same attribute, may meet
  an instance still being built; the drive plugin takes the `404` it then
  gets for a missing instance.
- A refused, unreachable or slow provider leaves the entry written and
  pending, and the error is logged; only a refusal takes the reservation
  back. The add itself succeeds, whatever the door (REST, SCIM, bulk import).
  `--twake-instance-timeout` bounds each call, so a lookup, a creation and,
  with cozy-stack, the onboarding can hold an add up to three times as long.
- Once the instance exists, its address is written if the provider gave another,
  `user.created` is published on the auth exchange, without a password hash and
  with the time it is sent as `timestamp`, a number of milliseconds since the
  epoch, and the entry is marked with that time, as an ISO date. The event is sent at least once: a failure
  between the publication and the mark sends it again on the next attempt, and
  two replicas handling the same account at once may both send it. Within one
  replica, the work on one account is done one step at a time.
- An entry another tool created, whose classes do not allow the address or
  the mark, is given the auxiliary class of `--user-class` that allows it,
  as the
  [repair of entries created by other tools](../ldap/flat-generic.md#entries-created-by-other-tools)
  does, whether the address comes from `workplace.created` or from making
  sure of its instance.
- The server does not start without a reachable broker, and an event that
  cannot be published fails its attempt rather than being marked as sent.
- With cozy-stack, deleting an account destroys its instance, when that
  instance's OIDC id is this account's and no other entry holds its address:
  the one its slug names, or the numbered one its entry holds the address of.
  If the account has no instance at that numbered address, the one its slug
  names is destroyed. At any other address than the one the entry held, the
  instance is left when another entry has the same uid. An instance at another
  numbered address is not looked for: with one at `ab2` and the address changed
  to `ab4`, the instance at `ab2` stays. An instance left because it may be
  another account's is logged as a warning (event `destroy`).

## Making sure an account has its instance

`POST /api/v1/twake/instances/ensure` with `{ "dn": … }` or `{ "mail": … }`
(or `ensureInstance(dn)` from another plugin) writes a missing address and
announces the account when its instance exists, and asks for the instance
when it does not. It answers `ready` or `pending`, and `400` when the body
names no account.

The route reads and writes the account with the caller's rights: an account
the caller cannot read answers `404`, as a missing one does, and one it
cannot write is refused before the provider or the broker hear of it.

Pending accounts are the entries under the `--twake-instance-dn` branches
with a mail and no mark, for instance
`(&(mail=*)(!(twakeCreatedEventAt=*)))`, technical accounts aside: an address
alone may be a reservation. The route
can be called for each of them: an account already announced answers
`ready` and is left as it is.

`GET /api/v1/users/:id/services` reads an account's instance from the
address and the mark, and `POST /api/v1/users/:id/services/workplace/setup`
makes sure of it as this route does: see
[account services](account-services.md#workplace--coretwakeinstances).

## Organizations

`ensureOrganization({ id, name, domain })` asks for an organization's own
instance, for the application that creates organizations to call once it
has written the organization entry. With the Cloudery it creates the
Cloudery organization first. The organization entry, found under
`--twake-instance-organization-base` by
`--twake-instance-organization-id-attribute`, gets the address when
`--twake-instance-organization-fqdn-attribute` names where. With the
Cloudery the organization is then linked to its instance (`PATCH
/api/v2/organizations/<id>` with `instance_fqdn`), which the Cloudery needs
before it takes its members' `user.created`. Then `organization.created` is
published on the b2b exchange, and the entry is marked. The message carries
the organization's id, address, domain, and its name as `organization`, read
from `--twake-instance-organization-name-attribute`, which
`ensureOrganization` fills from `name` when the entry has none. An id captured
from a `--twake-instance-dn` group is read from the organization entry when
one exists, so the case a caller spells the branch in is not sent. The mark,
not the address, says the organization is done.

With the Cloudery, a member's `user.created` waits for its organization's: a
member under an organization entry that is not marked yet gets its address but
no event and no mark. A member outside its organization entry is not held, since
nothing would find it to release it: it is announced with a warning, and needs
sending again once the organization is linked. A stored address the provider
does not confirm keeps a member held, with a warning, until `ensureInstance`
sends it. Once the organization is marked, every member under its entry with an
address and no mark gets its `user.created`, each on its own: one that fails is
logged, the others are still sent, and the message is redelivered. A stored
address is sent only if it is the account's, as
[below](#which-account-an-instance-is). Nothing of this is kept in memory: the
organization's `workplace.created` again, or `ensureOrganization` on a marked
organization, links the organization again and sends whatever is still held,
from any replica. That also links an organization marked before the link
existed.

The Cloudery builds no member instance for an organization it does not
have. Before asking for a member's instance, the plugin asks for its
organization and the organization's instance when the Cloudery has neither,
so making sure of a member also repairs an organization whose creation
failed.

An organization created before 0.13.0 has a built instance but was never
announced, and that instance is owned at the platform domain rather than
`<id>@<domain>`, as a personal account's is. The plugin takes it as the
organization's whatever its email, as any instance (see
[which account an instance is](#which-account-an-instance-is)), and announces
the organization when one of its members is added or made sure of.
Announcing writes the organization with the plugin's rights, so making sure
of a member through the API announces it only for a caller who may write the
organization entry, and is refused with a `403` otherwise.

## Providers

- `cloudery`: the Cloudery accepts the request and builds the instance
  afterwards. An instance already at the account's address is taken when it
  is this account's (see
  [which account an instance is](#which-account-an-instance-is)), so a
  re-created account keeps its instance. The address
  arrives with `workplace.created`, consumed on `--twake-instance-queue`,
  with a dead-letter queue. The message goes to an organization when its
  `twakeId` is an organization id and its `internalEmail` that
  organization's own (`<id>@<domain>`); otherwise to the account with that
  `internalEmail`.
- `cozy-stack`: the admin API builds the instance before answering, and the
  address is written in the request. The instance's onboarding is marked as
  finished, so its first login does not open the setup wizard. An instance
  already there is taken only when it is this account's, its OIDC id the
  account's `uid`.

The instance id is `--twake-instance-id`, a template of the account's `uid`
and the named groups of the matching DN expression, for example `{uid}{org}`.
It is lowercased and reduced to `[a-z0-9-]`: the Cloudery refuses other
characters in a slug, such as `_` or `@`, so `jane.doe_stg` gives
`janedoestg`. With the Cloudery no `-` is kept by default
(`--twake-instance-slug-dashes auto`), so `jean-claude.dusse` gives
`jeanclaudedusse`; cozy-stack keeps it, unless the setting says `false`. An
account at the address the other setting gives keeps its instance there (see
[configuration](../../configuration.md#coretwakeinstances)). The slug is cut
to the 30 characters the Cloudery takes, or to a DNS label's 63 with
cozy-stack. Two `uid`s that reduce to the same slug cannot both have an
instance at it: the second is refused, as the address is the first one's. With
`--twake-instance-slug-numbered` it gets `slug2`, or the next number free or
already its own, up to `slug99`. A name no expression captures stops
the server at startup. It is the slug of the instance's address; the OIDC id is
this slug with the Cloudery, the `uid` with
`--twake-instance-cloudery-oidc uid`, and the `uid` with cozy-stack. `user.created`
names the account by its `uid` (`twakeId`), and gives its Matrix ID as
`matrixId`, `@local:domain` from its lowercased `mail`; a mail that gives no
valid Matrix ID sends none, and
[cozy-stack](https://github.com/cozy/cozy-stack/blob/3c05972703d8f6c1fe71c9cf1b7a747607a4b395/model/settings/common/common.go#L321-L329)
derives one from the instance's email. A group named `org` is the organization
id sent to the provider and in `user.created`, with the mail's domain as its
domain; with cozy-stack and no such group, `--twake-instance-cozy-org-id` and
`--twake-instance-cozy-org-domain` stand for them.

## Which account an instance is

An instance is the one of the entry whose address attribute
(`--twake-instance-fqdn-attribute`, or for an organization
`--twake-instance-organization-fqdn-attribute`) names it. The account's
`mail`, the one OpenID Connect gives, is the one that counts: an instance
whose email differs is never refused for it. With the Cloudery the OIDC id is
the slug by default, so two `uid`s that reduce to one slug cannot be told
apart by the provider; the directory tells them apart. The provider still
refuses an instance whose OIDC id is another: with
`--twake-instance-cloudery-oidc uid`, as with cozy-stack, that also tells two
such `uid`s apart.

- An instance at an address another entry holds is not taken, nor asked
  about. A tombstone keeps its entry and its address, so a deleted account's
  instance stays its own.
- An address written on the account, which a caller's modify can do, is
  taken only when it is the address of the account's slug, or of a numbered
  form of it, no other entry holds it, and the provider confirms it. It may
  be a reservation, so the provider also says whether the instance is built:
  a held member whose instance is still built stays held, with no warning,
  until its `workplace.created`. Any other address is not the account's: the
  instance is looked for, or asked for, again.
- An instance no entry holds is the account's whose slug gives its address:
  without [`core/twake/tombstone`](tombstone.md), an instance a deleted
  account left on the Cloudery, whose address no entry holds any more, is
  given to a new account with the same slug.
- An instance being built is reserved: its address is written on the account
  before the provider is asked for it, so another `uid` reducing to the same
  slug finds it held, and is numbered or refused. Two entries reserving one
  address at once each check again after writing it: within one replica the
  reservations of an address wait for each other, and across replicas the
  entry whose DN sorts first keeps it, the other taking its own back. A
  creation the provider refuses takes the reservation back; one that times
  out or fails on the way keeps it, since the provider may have accepted it,
  and the next attempt finds the instance or asks for it again. An organization's instance is
  reserved the same way on its entry, when
  `--twake-instance-organization-fqdn-attribute` names where.

`core/twake/clouderyProvision` deletes an account's instance on a SCIM delete
under the same rules: only at the address of the account's slug, or of a
numbered form of it, under `--cloudery-domain`, when no other entry holds that
address (an entry [`core/ldap/trash`](../ldap/trash.md) keeps holds it too)
and the Cloudery gives the instance's OIDC id and it is the account's. The
slug is read with the organization id of the delete's `x-cloudery-org-id`
header (`--cloudery-org-id-header`) and with the entry's
`twakeOrganizationId` (`--cloudery-org-id-attribute`): the address is the
account's when either gives it, so a wrong header does not stop the deletion
when the entry has the right organization id, and the other checks still
apply. Otherwise the instance is left in place with a warning, whose `reason`
says why, and no `domain.user.deleted` is published for it:

- `missing_org_id`: neither the header nor the entry gives an organization
  id, so the account's slug is unknown.
- `not_own_address`: the address is not the account's slug, or a numbered
  form of it, with either organization id.
- `held_elsewhere`: another entry holds the address.
- `holder_lookup_failed`: the directory could not say who holds the address.
- `oidc_unknown`: the Cloudery's answer gives no OIDC id for the instance.
- `oidc_mismatch`: the instance's OIDC id is another account's.

The pre-delete context is carried to the post-delete hook by the entry's DN,
so two deletes of the same id in different organizations each tear down their
own instance. A context whose delete never reaches the post-delete hook is
dropped after five minutes. The create context is carried the same way, by the
DN of the entry being created.

The instance's email is not changed to the account's `mail`;
[`core/twake/drive`](drive.md) sends it to cozy-stack when the `mail`
changes.

## What the address and the mark say

The address attribute (`--twake-instance-fqdn-attribute`, `twakeWorkspaceUrl`
by default) is the address of the account's instance, built or being built:
it is written when the instance is asked for. The mark
(`--twake-instance-sent-attribute`, `twakeCreatedEventAt` by default) is
written once the instance is built and `user.created` sent; a caller clears it
to have the account announced again. With the default attributes, under the
`--twake-instance-dn` branches:

| The account                        | Filter                                                          |
| ---------------------------------- | --------------------------------------------------------------- |
| Built and announced                | `(twakeCreatedEventAt=*)`                                       |
| Its address, not announced yet     | `(&(twakeWorkspaceUrl=*)(!(twakeCreatedEventAt=*)))`            |
| Neither: nothing asked, or refused | `(&(mail=*)(!(twakeWorkspaceUrl=*))(!(twakeCreatedEventAt=*)))` |

An address without the mark is one of: a reservation, the instance being
built or its creation not answered; with the Cloudery, a built instance whose
member waits for its organization, found under an organization entry that has
no mark yet with the same filter; or a built instance whose `user.created`
could not be sent or marked. Only the provider tells them apart, which making
sure of the account asks. Technical accounts aside, every account without the
mark is pending, and making sure of it is safe.

`core/twake/clouderyProvision` writes no mark: it writes the address as a
reservation too, then, once the instance is built, the address with
`twakeOrganizationId` and `twakeInvited` (`--cloudery-org-id-attribute`,
`--cloudery-invited-attribute`). An entry with the address and without
`twakeOrganizationId` is a reservation, for instance
`(&(twakeWorkspaceUrl=*)(!(twakeOrganizationId=*)))`.

## Configuration

```bash
--plugin core/twake/instances \
--twake-instance-dn '^uid=(?<uid>[^,]+),ou=users,ou=(?<org>[^,]+),ou=organizations,dc=example,dc=com$' \
--twake-instance-id '{uid}{org}' \
--twake-instance-skip-attribute employeeType \
--twake-instance-skip-value technical \
--twake-instance-provider cloudery \
--twake-instance-cloudery-url https://manager.example.com \
--twake-instance-cloudery-token … \
--twake-instance-cloudery-domain example.com \
--twake-instance-cloudery-organization-offer organization \
--twake-instance-organization-base ou=organizations,dc=example,dc=com
```

A DN holds commas, so in `DM_TWAKE_INSTANCE_DN` end each expression with `;`.

With the Cloudery, `--twake-instance-cloudery-offer` is the offer of every
account's instance, or one offer per `--twake-instance-dn` expression,
separated by `;` in the same order: `personal;business` gives the accounts
the first expression matches `personal`, those of the second `business`. A
final `;` is ignored. An expression with an empty item, or none, leaves the
choice to the Cloudery. More offers than expressions stop the server at
startup. An organization's own instance keeps
`--twake-instance-cloudery-organization-offer`.
Every option and its default is listed in the
[configuration reference](../../configuration.md). The plugin needs
`--rabbitmq-url`.

The directory schema must define the address and mark attributes, and with
`--twake-instance-organization-base` the organization domain (and address)
attributes: the defaults `twakeWorkspaceUrl`, `twakeCreatedEventAt` and
`twakeDomain` come from the Twake schema, which this repository does not
ship. The server refuses to start when one is missing.
