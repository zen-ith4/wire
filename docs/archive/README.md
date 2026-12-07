# Wire docs: archive

Historical reference documents. They are not maintained against the current
tree; the live docs are in `docs/`. Rule of thumb: **if a doc and the code
disagree, the code is right.**

The rest of the old archive was removed in December 2026. The deleted files are
preserved in the annotated tag `docs-archive-2026-12`; check it out or browse it
on the remote if you need one.

## Protocol and design records

| doc | what it is |
|---|---|
| `SECURITY_CLAIMS.md` | what the encryption does and does not protect; the live file is `docs/SECURITY_CLAIMS.md` |
| `e2ee-dm-hardening.md` | design of DM v2 and peer-key trust |
| `DM_ATTACHMENTS_E2EE.md` | DM attachment encryption (STREAM container, `attachment_meta`) |
| `GROUP_E2EE_MULTIDEVICE_DESIGN.md` | group Sender Key protocol with multiple devices |
| `GROUP_ATTACHMENTS_E2EE.md` | group attachment crypto and receive path |
| `MEDIA_STREAMING_RFC.md` | progressive encrypted media design (flag OFF) |
| `PHASE_B_PLAN.md` | F12 login scheme (implemented) |
| `CSP_TODO.md` | CSP status and the rules for new code |

Current test results are in `docs/TEST_BASELINE_2026-12.md`, not here.
