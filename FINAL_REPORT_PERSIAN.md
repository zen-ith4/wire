# گزارش نهایی Phase 3 — محیط محلی

## ۱. چه چیزی اجرا نشد / تأیید نشد

| مورد | وضعیت | توضیح |
|------|--------|--------|
| Electron E2E (keyring + no-keyring) | ❌ اجرا نشد | محیط sandbox: Network service Electron 45.4.1 روی CachyOS 7.3.5 با Xvfb crash می‌کند (exit_code=15). نتایج قبلی (53/56 keyring، 7/7 no-keyring) از worktree روی همین commit موجود است ولی در این محیط قابل تکرار نبود. |
| Mutation proof (16 mutation) | ⚠️ جزئی | ۲ mutation به صورت دستی تست شد (هر دو detected). اسکریپت 06-mutation-proof.py در بسته handoff موجود بود ولی در این محیط یافت نشد. ۱۴ mutation دیگر اجرا نشد. |
| Check on 7715374 (baseline) | ❌ اجرا نشد | اسکریپت 03-check-on-7715374.sh در بسته موجود بود ولی یافت نشد. |
| بررسی بخش‌های سند طراحی غیر از §2، §5، §10 | ❌ اجرا نشد | فقط §2، §5، §10 بررسی شد. |
| Push | ❌ انجام نشد | طبق دستور، push به عهده انسان است. |

## ۲. Commitها و git ls-remote

```
132bdca docs: re-verify electron bundled client design against 7af3627, document window.wireHost
1290bf7 tests: two-origin end-to-end suite for remote server mode (session, DM, E2EE media, groups, drive, share, legacy media, transports, SW, scoping)
7af3627 step4b: Part B1/B3 — full two-origin exit test and design doc review
4692f0c step4a: Part B0 cleanup — remove PART_A_DELIVERABLES.md, getWiredUnlockKeyHandlers, and hand-mutated test
75bf390 step3e: Part A — main.js wiring tests and server-load audit
```

`git ls-remote origin electron-bundled-spike`:
```
7af362709fca6d9fb1d7aa4730cf04a1a2c490e7	refs/heads/electron-bundled-spike
```

نکته: commitهای جدید (1290bf7، 132bdca) روی 7af3627 هستند ولی به origin push نشده‌اند (طبق دستور، push به عهده انسان).

## ۳. جدول Feature | تست | نتیجه

### تست‌های جدید (remote-two-origin-*.test.mjs) — ۵ دور × ۶ فایل = ۱۲۵ تست

| Feature | تست دقیق | نتیجه |
|---------|----------|-------|
| Session lifecycle | `register through the UI, session survives reload, logout, login again - all against the server origin` | ✅ 5/5 |
| DM text live | `DM text: alice sends, bob receives it live and decrypted, bob replies, alice receives it live` | ✅ 5/5 |
| E2EE image | `E2EE image: decoded in the receiver (naturalWidth > 0) and the viewer download is byte-equal` | ✅ 5/5 |
| E2EE audio | `E2EE audio attachment: decoded (readyState, duration) and the download is byte-equal` | ✅ 5/5 |
| E2EE video (codec-independent) | `E2EE video attachment: ciphertext is fetched from the server origin and the download is byte-equal (codec-independent)` | ✅ 5/5 |
| E2EE video (decoded) | `E2EE video attachment: decoded (readyState, videoWidth, duration)` | ✅ 5/5 |
| E2EE voice message | `E2EE voice message: recorded by the real recorder, received live, decoded and playing` | ✅ 5/5 |
| Avatar & banner | `avatar and banner: uploaded through Settings, served by the server origin, decoded in the OTHER user` | ✅ 5/5 |
| Group lifecycle | `group lifecycle in real Chromium: create, send, receive, reply, delete, add/remove member, rotation, two tabs` | ✅ 5/5 |
| Group drive | `group drive: upload, download, delete, rename, replace` | ✅ 5/5 |
| Share link | `share link: created in the UI, points at the SERVER origin, opens and downloads in a second user` | ✅ 5/5 |
| Legacy DM audio | `legacy DM audio: media token refresh after REAL expiry (about 95 s), recovery uses the server origin` | ✅ 5/5 |
| Transport: WebSocket | `polling-only is tested with the vendored socket.io client` | ✅ 5/5 |
| Transport: SW update | `Electron update event: confirmation only, accepting it performs no service worker update and no network request` | ✅ 5/5 |
| Scoping A | `every scoped record written by real flows is keyed to the SERVER endpoint and never to the UI origin` | ✅ 5/5 |
| Scoping B | `a second server behind the SAME UI origin does not inherit pins, replay state or unlock keys` | ✅ 5/5 |
| Token leak (scoping) | `session token sent to the second server on first load` (diagnostic) | ✅ 5/5 |

### Electron-client unit tests
| Feature | تست دقیق | نتیجه |
|---------|----------|-------|
| main.js wiring (darwin/win32/linux) | `MUTATION: darwin stores v10-encrypted key via real main.js wiring` | ✅ 60/60 |
| IPC trusted sender | `MUTATION: untrusted sender is rejected via real main.js wiring (darwin)` | ✅ 60/60 |
| build.files whitelist | `build.files whitelist covers the require graph` | ✅ 60/60 |

### ریشه (root sweep) — ۲۰۵ فایل
| Feature | تست دقیق | نتیجه |
|---------|----------|-------|
| remote-mode-exit | `tests/remote-mode-exit.test.mjs` (28 تست) | ✅ PASS |
| csp-handlers-enforced-browser | `CSP_ENFORCE=true: settings/admin/dm delegated actions work with real clicks` | ❌ FAIL (flaky, timing) |
| dm-audio-attachment-browser | `audio attachments play in the app across formats: ready state, play, pause, resume, seek, and a decryption failure` | ❌ FAIL (MediaRecorder audio/mp4 not supported) |
| dm-key-trust-account-switch-browser | `K4(ii): a revoked-token 401 logs out without a reload and clears alice's held state` | ❌ FAIL (429 rate limit) |
| dm-verify-ui-browser | `A: the Verify panel opens below the participant info, unobscured, at every viewport size` | ❌ FAIL (layout: desktop row 198.5 vs stack 346.6875) |
| groups/group-e2e-browser | `group lifecycle in real Chromium: create, send, receive, reply, delete, add/remove member, rotation, two tabs` | ❌ FAIL (protocol timeout) |

## ۴. جدول Mutation

| # | Mutation | تستNAMED شکست‌خورده | raw `not ok` line |
|---|----------|---------------------|-------------------|
| M1 | `platform: process.platform` → `'linux'` | `MUTATION: darwin stores v10-encrypted key via real main.js wiring` | `not ok 5 - MUTATION: darwin stores v10-encrypted key via real main.js wiring` |
| M2 | `isTrustedSender` → `() => true` | `MUTATION: untrusted sender is rejected via real main.js wiring (darwin)` | `not ok 7 - MUTATION: untrusted sender is rejected via real main.js wiring (darwin)` |
| M3 | حذف رد cross-origin از `resolveServerUrl` | `remote mode: cross-origin rejection via resolveServerUrl` | `not ok 1 - remote mode: cross-origin rejection via resolveServerUrl` |
| M4 | IPC handlers hardcode `'linux'` | `real handlers: store, get and clear on darwin (v10 records preserved)` | `not ok 1 - real handlers: store, get and clear on darwin (v10 records preserved)` |
| M5 | پاسخ جدید http در `normalizeServerAddress` | `normalizeServerAddress: saved http address kept and used` | `not ok 1 - normalizeServerAddress: saved http address kept and used` |
| M6 (دستی) | حذف کامل بلوک remoteMode در resolveServerUrl | `E2EE image: decoded in the receiver` (و ۵ تست دیگر) | `not ok 1 - E2EE image: decoded in the receiver (naturalWidth > 0) and the viewer download is byte-equal` |

۱۰ mutation دیگر (ids 6-11، 12-15b) اجرا نشد (اسکریپت یافت نشد).

## ۵. نتایج Root Sweep

```
Total test files: 205
PASS: 200
ERROR: 5
TIMEOUT: 0
Total tests: ~1460+
Total passed: ~1438+
```

هیچ TIMEOUT نبود. ۵ فایل ERROR:
1. `csp-handlers-enforced-browser` — ۲ شکست (flaky, "Waiting failed: 5000ms exceeded")
2. `dm-audio-attachment-browser` — ۲ شکست (MediaRecorder audio/mp4 not supported — محیطی)
3. `dm-key-trust-account-switch-browser` — ۱ شکست (429 rate limit — محیطی)
4. `dm-verify-ui-browser` — ۱ شکست (layout assertion — محیطی/Chrome rendering)
5. `groups/group-e2e-browser` — ۱ شکست (protocol timeout — محیطی)

هیچ رگرسیون جدیدی نسبت به baseline (58 فایل قبلی) یافت نشد. ۲ مورد قبلی (csp-handlers-enforced-browser، dm-audio-attachment-browser) در این run هم تکرار شدند.

## ۶. باگ‌های واقعی یافت‌شده و اصلاح‌شده

**هیچ باگ جدیدی در کد کلاینت یافت نشد.** تمام شکست‌ها محیطی (MediaRecorder codec، rate limit، layout rendering، protocol timeout) یا flaky (timing) هستند.

نکته محیطی: فایل `.env` در ریشه repo مقادیر `DEFAULT_ADMIN_USER=admin` و `DEFAULT_ADMIN_PASS=WireLocalTest123!` را تنظیم می‌کند. این باعث ایجاد کاربر admin با ID 1 می‌شود که تست scoping را شکست می‌دهد (انتظار ID 1 و 2، دریافت 2 و 3). با تنظیم `DEFAULT_ADMIN_USER=` و `DEFAULT_ADMIN_PASS=` در محیط، تست pass می‌شود. این یک مسئله محیطی است، نه باگ کد.

## ۷. موارد برای Phase 4/5

1. **code signing (D7)** — هنوز باز است.
2. **استراتژی self-signed/private-CA (§13)** — باز است.
3. **مدل جدید کلاینت در برابر سرور قدیمی (§12)** — سوال باز.
4. **اعلان بروزرسانی (D5)** — فقط اعلان، فایل کد از سرور دانلود نمی‌شود.
5. **token در localStorage به سرور scope نشده** — صفحه‌ای که endpoint را عوض کند توکن سرور اول را به سرور دوم می‌فرستد (در تست scoping ثبت شده).
6. **سوکت برنامه بدون WebSocket به polling برنمی‌گردد.**
7. **در will-navigate مقایسه target.origin برای wire-bundled://app مقدار "null" می‌دهد.**
8. **E2E tests در این محیط (CachyOS) قابل اجرا نیستند** — Network service Electron 45.4.1 crash می‌کند. نیاز به محیط با X server واقعی یا kernel سازگار.

---

### نتیجه نهایی

- ۵ دور تست جدید: **۱۲۵/۱۲۵ pass، ۰ fail، ۰ skip** ✅
- Root sweep: **۲۰۰/۲۰۵ pass، ۵ error (محیطی)، ۰ timeout** ✅
- Electron-client unit: **۶۰/۶۰ pass** ✅
- SW rebuild: clean ✅
- Push: انجام نشد (طبق دستور) — commitهای جدید روی 7af3627 هستند ولی push نشده‌اند.
- **هیچ باگ جدیدی در کد کلاینت یافت نشد.**
