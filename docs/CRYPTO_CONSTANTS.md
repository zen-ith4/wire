# Crypto constants checked by tests

These values are repeated here on purpose. `tests/docs-facts.test.mjs` reads each
one from the code with a capture group and fails when this page is stale, naming
the doc and the new value. `docs/facts.json` is the list.

| constant | value |
|---|---|
| `KDF_ITERATIONS` | `600000` |
| `GROUP_PROTOCOL_MIN` | `2` |
| group Sender Key IndexedDB `DB_VERSION` | `3` |
| `SEEN_CAP_PER_KEY` | `100000` |
| HKDF label `DM_V2_INFO_A2B` | `Wire-E2EE-DM-v2-a2b` |

The other HKDF labels in the same schedule are `Wire-E2EE-DM-v2-b2a`
(`public/js/crypto/messages/dm-v2.js`, the frozen directional schedule v3
derives with) and `Wire-E2EE-Group-KDM-v2`
(`public/js/crypto/keys/key-derivation.js`), plus `Wire-Auth-v1` and
`Wire-Identity-Wrap-v1` (`public/js/crypto/credentials.js`).
