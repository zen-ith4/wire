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
| `SECRET_KEY_BYTES` | `16` |
| `SECRET_KEY_CHARS` | `26` |
| `SECRET_KEY_CRC_CHARS` | `4` |
| `SECRET_KEY_DATA_CHARS` | `30` |
| `SECRET_KEY_PREFIX` | `WSK1` |
| `SECRET_KEY_GROUP_SIZE` | `4` |
| `SECRET_KEY_DISPLAY_LENGTH` | `42` |
| `SECRET_KEY_SLOT_BYTES` | `16` |
| `SCHEME3_KDF_NAME` | `PBKDF2-SHA-256+HKDF-SHA-256+SK-v1` |
| `SCHEME3_IDENTITY_VERSION` | `3` |
| `SCHEME3_KDF_MIX_INFO` | `Wire-KDF-Mix-v1` |
| `SCHEME3_AUTH_INFO` | `Wire-Auth-v3` |
| `SCHEME3_WRAP_INFO` | `Wire-Identity-Wrap-v3` |
| `SCHEME3_SECRET_KEY_SLOT_BYTES` | `16` |

The other HKDF labels in the same schedule are `Wire-E2EE-DM-v2-b2a`
(`public/js/crypto/messages/dm-v2.js`, the frozen directional schedule v3
derives with) and `Wire-E2EE-Group-KDM-v2`
(`public/js/crypto/keys/key-derivation.js`), plus `Wire-Auth-v1` and
`Wire-Identity-Wrap-v1` (`public/js/crypto/credentials.js`).

Scheme-3 constants are the ROADMAP 13.1 primitives
(`public/js/crypto/credentials.js`, `public/js/crypto/secret-key.js`).
The running app still derives with scheme 2 and the `Wire-Auth-v1` /
`Wire-Identity-Wrap-v1` labels; no account or UI calls the scheme-3
derivation until ROADMAP 13.2/13.3.
