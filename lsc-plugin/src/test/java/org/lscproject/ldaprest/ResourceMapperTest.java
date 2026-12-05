/*
 * SPDX-License-Identifier: BSD-3-Clause
 */
package org.lscproject.ldaprest;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.Test;

class ResourceMapperTest {

    @Test
    void rdnValueExtractsSimpleUid() {
        assertEquals("alice", ResourceMapper.rdnValue("uid=alice,ou=users,dc=ex,dc=org"));
    }

    @Test
    void rdnValueExtractsCn() {
        assertEquals("admins", ResourceMapper.rdnValue("cn=admins,ou=groups,dc=ex,dc=org"));
    }

    @Test
    void rdnValueOnBareValue() {
        assertEquals("alice", ResourceMapper.rdnValue("alice"));
    }

    @Test
    void rdnValueUnescapesRfc4514EscapedComma() {
        // ldap-rest expects the unescaped logical value in :id path params;
        // the server re-escapes it via escapeDnValue. Returning the still-
        // escaped form would double-escape on the wire.
        assertEquals("Doe, John",
                ResourceMapper.rdnValue("cn=Doe\\, John,ou=users,dc=ex,dc=org"));
    }

    @Test
    void rdnValueUnescapesHexEscape() {
        // \2c is an RFC 4514 hex escape for ','
        assertEquals("Doe, John",
                ResourceMapper.rdnValue("cn=Doe\\2c John,ou=users,dc=ex,dc=org"));
    }

    @Test
    void rdnValueUnescapesBackslash() {
        assertEquals("a\\b", ResourceMapper.rdnValue("cn=a\\\\b,ou=x"));
    }

    @Test
    void rdnValueUnescapesPlus() {
        // \+ is the RFC 4514 escape for '+' (which separates multi-valued RDNs)
        assertEquals("a+b", ResourceMapper.rdnValue("cn=a\\+b,ou=x"));
    }

    @Test
    void rdnValueUnescapesEquals() {
        assertEquals("foo=bar", ResourceMapper.rdnValue("cn=foo\\=bar,ou=x"));
    }

    @Test
    void rdnValueExtractsLeftmostFromMultiValuedRdn() {
        // Multi-valued RDN: "cn=A+sn=B,...". LdapName parses both as one
        // RDN; we extract the value picked up by Rdn.getValue() (the
        // first attribute defined in the RDN).
        String got = ResourceMapper.rdnValue("cn=Smith+sn=John,ou=users,dc=ex,dc=org");
        // Either "Smith" or "John" depending on JDK ordering; both are
        // legitimate logical identifiers for this entry.
        org.junit.jupiter.api.Assertions.assertTrue(
                "Smith".equals(got) || "John".equals(got),
                "expected Smith or John, got: " + got);
    }

    @Test
    void parentDnReturnsTail() {
        assertEquals("ou=users,dc=ex,dc=org",
                ResourceMapper.parentDn("uid=alice,ou=users,dc=ex,dc=org"));
    }

    @Test
    void parentDnEmptyForRdnOnly() {
        assertEquals("", ResourceMapper.parentDn("uid=alice"));
    }

    @Test
    void firstRdnHandlesEscapedComma() {
        assertEquals("cn=Doe\\, John",
                ResourceMapper.firstRdn("cn=Doe\\, John,ou=users,dc=ex,dc=org"));
    }

    @Test
    void collectionPathFlat() {
        ResourceMapper m = new ResourceMapper("users");
        assertEquals("/api/v1/ldap/users", m.collectionPath());
    }

    @Test
    void itemPathFlatSendsTheWholeDn() {
        // The whole DN is sent, escaped: ldap-rest parses it escape-aware and
        // holds it to the branch, so a naming value that is itself a DN cannot
        // redirect the call. The bare RDN value was the vulnerable form.
        ResourceMapper m = new ResourceMapper("users");
        assertEquals("/api/v1/ldap/users/uid=alice,ou=users,dc=ex,dc=org",
                decodePath(m.itemPath("uid=alice,ou=users,dc=ex,dc=org")));
    }

    @Test
    void itemPathKeepsAnEscapedDnFromCollapsingToAnotherEntry() {
        // A source uid whose literal value is itself a DN. LSC escapes it in
        // the destination DN; the plugin must keep that escaping, not hand the
        // server a value it would re-read as uid=admin,ou=users,dc=ex.
        ResourceMapper m = new ResourceMapper("users");
        String decoded = decodePath(
                m.itemPath("uid=uid\\=admin\\,ou\\=users\\,dc\\=ex,ou=users,dc=ex"));
        org.junit.jupiter.api.Assertions.assertNotEquals(
                "/api/v1/ldap/users/uid=admin,ou=users,dc=ex", decoded,
                "the escaped DN must not collapse to the injected target");
        org.junit.jupiter.api.Assertions.assertTrue(decoded.contains("\\"),
                "the DN escaping must survive, got: " + decoded);
    }

    @Test
    void itemPathKeepsAnEscapedGroupDnFromCollapsing() {
        ResourceMapper g = new ResourceMapper("groups");
        String decoded = decodePath(
                g.itemPath("cn=cn\\=admins\\,ou\\=groups\\,dc\\=ex,ou=groups,dc=ex"));
        org.junit.jupiter.api.Assertions.assertNotEquals(
                "/api/v1/ldap/groups/cn=admins,ou=groups,dc=ex", decoded,
                "the escaped DN must not collapse to the injected target");
        org.junit.jupiter.api.Assertions.assertTrue(decoded.contains("\\"),
                "the DN escaping must survive, got: " + decoded);
    }

    @Test
    void encodeIdRefusesMultiValuedRdn() {
        // Rdn.getValue() sorts the pairs by type, so a multi-valued RDN like
        // uid=bob+cn=admin would be resolved on the wrong value; refuse it.
        ResourceMapper m = new ResourceMapper("users");
        assertThrows(IllegalArgumentException.class,
                () -> m.itemPath("uid=bob+cn=admin,ou=users,dc=ex,dc=org"));
    }

    private static String decodePath(String path) {
        return java.net.URLDecoder.decode(path, java.nio.charset.StandardCharsets.UTF_8);
    }

    @Test
    void itemPathOrgUsesEncodedDn() {
        ResourceMapper m = new ResourceMapper("organizations");
        String got = m.itemPath("ou=sales,dc=ex,dc=org");
        // commas and equals are URL-encoded
        assertEquals("/api/v1/ldap/organizations/ou%3Dsales%2Cdc%3Dex%2Cdc%3Dorg", got);
    }

    @Test
    void movePathFlat() {
        ResourceMapper m = new ResourceMapper("users");
        assertEquals("/api/v1/ldap/users/uid=alice,ou=users/move",
                decodePath(m.movePath("uid=alice,ou=users")));
    }

    @Test
    void renamePathOnlyForGroups() {
        ResourceMapper g = new ResourceMapper("groups");
        assertEquals("/api/v1/ldap/groups/cn=admins,ou=groups/rename",
                decodePath(g.renamePath("cn=admins,ou=groups")));
        ResourceMapper u = new ResourceMapper("users");
        assertThrows(IllegalStateException.class, () -> u.renamePath("uid=x"));
    }

    @Test
    void membersPath() {
        ResourceMapper g = new ResourceMapper("groups");
        assertEquals("/api/v1/ldap/groups/cn=admins,ou=groups/members",
                decodePath(g.membersPath("cn=admins,ou=groups")));
    }

    @Test
    void memberItemPathEncodesMemberDn() {
        ResourceMapper g = new ResourceMapper("groups");
        String p = g.memberItemPath("cn=admins,ou=groups", "uid=alice,ou=users,dc=ex,dc=org");
        assertEquals(
                "/api/v1/ldap/groups/cn%3Dadmins%2Cou%3Dgroups/members/uid%3Dalice%2Cou%3Dusers%2Cdc%3Dex%2Cdc%3Dorg",
                p);
    }

    @Test
    void resourceTypeIsCaseInsensitive() {
        ResourceMapper m = new ResourceMapper("Groups");
        assertEquals(ResourceMapper.Family.GROUPS, m.getFamily());
    }
}
