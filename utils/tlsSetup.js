'use strict';

/*
 * TLS material for the "WireGuard-only" deployment mode (roadmap 10.1).
 *
 * The setup wizard offers two deployment modes:
 *
 *  - "domain": a real hostname with a certificate issued by a public
 *    CA (Let's Encrypt via Caddy's automatic HTTPS). Zero manual
 *    certificate handling here - this module only writes a Caddyfile.
 *
 *  - "wireguard": no public domain at all, just the private WireGuard
 *    IP. No CA will issue a certificate for a private IP, so we issue
 *    a self-signed one. That is still real TLS: browsers only require
 *    https:, not a CA-trusted certificate, for Web Crypto (E2EE and
 *    voice) to work. Users click through their browser's one-time
 *    warning. The Electron desktop client currently has no
 *    certificate pinning and no trust prompt (no `certificate-error`
 *    handler or `setCertificateVerifyProc` in electron-client/), so
 *    a self-signed server cannot be used from the desktop app yet.
 *    Pinning the public key in the Electron client is roadmap 10.2,
 *    not built here; see docs/TLS_PINNING_DESIGN.md.
 *
 * The security-critical property of this module (10.1) is that the
 * private key is STABLE: it is generated once and then reused for
 * every later run. Re-running setup with a new IP (or renewing an
 * expired certificate) re-issues the certificate for the SAME key,
 * so the SPKI pin (the value a client will pin in 10.2) does not
 * change. Implicit key regeneration is the one thing that would
 * silently break every pinned client, so it never happens: a key we
 * cannot read or that does not match the certificate is a loud
 * failure that touches no files.
 *
 * Two fingerprints exist and they are not interchangeable:
 *  - SPKI pin: SHA-256 of the DER SubjectPublicKeyInfo. Stays the
 *    same across certificate renewals. This is the value 10.2 will
 *    pin and the basis for the `sha256/<base64>` and grouped-hex forms
 *    printed by `npm run admin -- tls fingerprint`.
 *  - Certificate SHA-256: SHA-256 of the whole DER certificate. This
 *    is what browser certificate dialogs show (certFingerprint), so
 *    it changes on every renewal even when the key is unchanged.
 *
 * Notes:
 *  - Signing with an existing key uses the same `selfsigned` package
 *    (v5.5.0) with its `keyPair` option; no new dependency and no
 *    openssl shell-out in production code.
 *  - Files are written atomically (temp file in the same directory +
 *    rename), key first and then certificate. Modes: tls/ 0700, key
 *    0600, cert 0644 where the platform supports them.
 *  - Certificate dates come from the raw wall clock, because browsers
 *    verify them against their own clock; the server's effective
 *    clock (utils/clock.js) is unrelated to certificate validity.
 *    A wall clock before TLS_CLOCK_FLOOR_ISO is treated as an unset
 *    RTC and refused at mint time (see docs/CLOCK_MODEL.md).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const selfsigned = require('selfsigned');

const ROOT = path.join(__dirname, '..');
const DEFAULT_TLS_DIR = path.join(ROOT, 'tls');
const DEFAULT_CADDYFILE_PATH = path.join(ROOT, 'Caddyfile');

// Constants repeated in docs; docs/facts.json pins them to this file:
// docs/TLS_PINNING_DESIGN.md and docs/CLOCK_MODEL.md.
const TLS_CERT_VALIDITY_YEARS = 10;
const TLS_CERT_NOT_BEFORE_MARGIN_DAYS = 1;
// Earliest wall-clock instant this feature can honestly interpret as real
// time: it ships in 2026, and any clock earlier than the start of that year
// means the machine has no working RTC (a 1970 or 2000 clock), not a valid
// date. Compared as milliseconds at mint time only.
const TLS_CLOCK_FLOOR_ISO = '2026-01-01T00:00:00.000Z';
const TLS_CLOCK_FLOOR_MS = Date.parse(TLS_CLOCK_FLOOR_ISO);

const TLS_DIR_MODE = 0o700;
const TLS_KEY_MODE = 0o600;
const TLS_CERT_MODE = 0o644;
const TLS_KEY_SIZE = 2048;

const CERT_FILE = 'cert.pem';
const KEY_FILE = 'key.pem';

class TlsSetupError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'TlsSetupError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function resolveTlsDir(opts = {}) {
  if (opts.tlsDir) return path.resolve(opts.tlsDir);
  if (process.env.WIRE_TLS_DIR) return path.resolve(process.env.WIRE_TLS_DIR);
  return DEFAULT_TLS_DIR;
}

function resolveCaddyfilePath(opts = {}) {
  if (opts.caddyfilePath) return path.resolve(opts.caddyfilePath);
  if (process.env.WIRE_CADDYFILE) return path.resolve(process.env.WIRE_CADDYFILE);
  return DEFAULT_CADDYFILE_PATH;
}

// The raw wall clock. Certificate dates are wall-clock fields that browsers
// compare against their own clock, so they must not come from the server's
// effective clock (utils/clock.js); this is an allowlisted raw read in
// tests/clock-guard.test.mjs. Injectable for tests via opts.nowMs.
function rawWallClockMs(opts = {}) {
  if (Number.isFinite(opts.nowMs)) return opts.nowMs;
  return Date.now();
}

function tlsPaths(dir) {
  return {
    dir,
    certPath: path.join(dir, CERT_FILE),
    keyPath: path.join(dir, KEY_FILE),
  };
}

function colonHex(buffer) {
  return buffer
    .toString('hex')
    .toUpperCase()
    .match(/.{2}/g)
    .join(':');
}

function decodePem(pem, label) {
  const begin = `-----BEGIN ${label}-----`;
  const end = `-----END ${label}-----`;
  const body = String(pem)
    .replace(begin, '')
    .replace(end, '')
    .replace(/\s+/g, '');
  if (!body) throw new TlsSetupError('PEM_EMPTY', `empty ${label} PEM`);
  const der = Buffer.from(body, 'base64');
  if (!der.length) throw new TlsSetupError('PEM_INVALID', `invalid ${label} PEM (base64 decoded to zero bytes)`);
  return der;
}

/**
 * SHA-256 fingerprint of a PEM certificate, formatted as
 * "AA:BB:CC:..." (uppercase, colon-separated) - the same value browser
 * certificate dialogs show. This changes on every certificate renewal,
 * even when the key (and therefore the SPKI pin) is unchanged.
 */
function certFingerprint(pemCert) {
  const der = decodePem(pemCert, 'CERTIFICATE');
  return colonHex(crypto.createHash('sha256').update(der).digest());
}

function spkiDerFromCertificate(pemCert) {
  let cert;
  try {
    cert = new crypto.X509Certificate(pemCert);
  } catch (err) {
    throw new TlsSetupError('CERT_INVALID', `certificate could not be parsed: ${err.message}`);
  }
  return cert.publicKey.export({ type: 'spki', format: 'der' });
}

/**
 * SPKI pin of a PEM certificate: SHA-256 of the DER SubjectPublicKeyInfo.
 * Two forms of the same value are returned:
 *   hex    "AA:BB:..." (uppercase, colon-separated)
 *   base64 "sha256/<base64>"
 * This is the value that stays stable across certificate renewals and the
 * one the Electron client will pin (roadmap 10.2).
 */
function spkiFingerprint(pemCert) {
  const der = spkiDerFromCertificate(pemCert);
  const digest = crypto.createHash('sha256').update(der).digest();
  return {
    hex: colonHex(digest),
    base64: `sha256/${digest.toString('base64')}`,
  };
}

function parseSubjectAltNames(subjectAltName) {
  if (!subjectAltName) return [];
  const out = [];
  const re = /(IP Address|DNS|URI|email|DirName):([^,]+)/g;
  let match;
  while ((match = re.exec(subjectAltName)) !== null) {
    out.push({ type: match[1], value: match[2].trim() });
  }
  return out;
}

// Parse a certificate into the fields the wizard, the admin CLI and the
// tests need. Throws TlsSetupError('CERT_INVALID') for unparseable input.
function certificateInfo(pemCert) {
  let x509;
  try {
    x509 = new crypto.X509Certificate(pemCert);
  } catch (err) {
    throw new TlsSetupError('CERT_INVALID', `certificate could not be parsed: ${err.message}`);
  }
  return {
    pem: pemCert,
    x509,
    subject: x509.subject,
    subjectAltNames: parseSubjectAltNames(x509.subjectAltName),
    notBefore: new Date(x509.validFrom),
    notAfter: new Date(x509.validTo),
    fingerprint: certFingerprint(pemCert),
    spki: spkiFingerprint(pemCert),
  };
}

function readKeyObject(keyPem, keyPath) {
  let keyObject;
  try {
    keyObject = crypto.createPrivateKey(keyPem);
  } catch (err) {
    throw new TlsSetupError(
      'KEY_INVALID',
      `the private key at ${keyPath} exists but cannot be read as a private key ` +
      `(${err.message}). Refusing to touch anything: regenerating the key here ` +
      `would silently break every client pin. Restore the key from a backup, or ` +
      `run "npm run admin -- tls rotate --yes" to archive it and start a new one.`
    );
  }
  if (!['rsa', 'ec'].includes(keyObject.asymmetricKeyType)) {
    throw new TlsSetupError(
      'KEY_INVALID',
      `the private key at ${keyPath} is a ${keyObject.asymmetricKeyType} key; ` +
      'only RSA and EC keys are supported. Refusing to touch anything.'
    );
  }
  return keyObject;
}

function spkiDerFromKeyObject(keyObject) {
  const publicKey = crypto.createPublicKey(keyObject);
  return publicKey.export({ type: 'spki', format: 'der' });
}

function keyMatchesCertificate(keyObject, certInfo, keyPath) {
  const keyDer = spkiDerFromKeyObject(keyObject);
  const certDer = certInfo.x509.publicKey.export({ type: 'spki', format: 'der' });
  if (!keyDer.equals(certDer)) {
    throw new TlsSetupError(
      'KEY_CERT_MISMATCH',
      `the private key at ${keyPath} does not match ${CERT_FILE}. Refusing to ` +
      'touch anything: these files belong to different certificates (for example ' +
      'a restored backup of only one of them). Restore the matching file, or run ' +
      '"npm run admin -- tls rotate --yes" to archive both and start over.'
    );
  }
}

function sanCovers(certInfo, ip) {
  const want = [String(ip), '127.0.0.1'];
  const haveIps = new Set(
    certInfo.subjectAltNames.filter((s) => s.type === 'IP Address').map((s) => s.value)
  );
  const haveDns = new Set(
    certInfo.subjectAltNames.filter((s) => s.type === 'DNS').map((s) => s.value.toLowerCase())
  );
  return want.every((value) => haveIps.has(value)) && haveDns.has('localhost');
}

function certificateStillValid(certInfo, nowMs) {
  // Only the upper bound decides "expired": a certificate whose notBefore is
  // later than a garbage (1970) server clock is not broken - the server clock
  // is. Reusing it is exactly what a no-RTC boot must do (minting is refused
  // below the clock floor), and a client with a correct clock can still use it.
  return nowMs < certInfo.notAfter.getTime();
}

// Make the tls directory private (0700) where the platform supports modes.
// Returns a warning string, or null. Never throws for permission issues on
// platforms without POSIX modes.
function ensureTlsDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: TLS_DIR_MODE });
  if (process.platform === 'win32') return null;
  try {
    const mode = fs.statSync(dir).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      fs.chmodSync(dir, TLS_DIR_MODE);
      return `tls directory ${dir} was mode ${mode.toString(8)}; set it to ${TLS_DIR_MODE.toString(8)}`;
    }
  } catch (_err) {
    // Directory mode is defence in depth; files inside keep their own modes.
  }
  return null;
}

// Existing key files may have been created with a looser umask, or by hand.
// Fix the mode to 0600 and report it so the operator knows it was fixed.
function ensureKeyMode(keyPath) {
  if (process.platform === 'win32') return null;
  try {
    const mode = fs.statSync(keyPath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      fs.chmodSync(keyPath, TLS_KEY_MODE);
      return `${keyPath} was mode ${mode.toString(8)} (readable by others); set it to ${TLS_KEY_MODE.toString(8)}`;
    }
  } catch (_err) {
    // The read that follows will fail loudly if the file is unusable.
  }
  return null;
}

function tempPathFor(filePath, tag) {
  return `${filePath}.tmp-${process.pid}-${tag}`;
}

function writeTempFile(filePath, data, mode, tag) {
  const tmp = tempPathFor(filePath, tag);
  try {
    fs.writeFileSync(tmp, data, { mode });
    // Force the exact mode: writeFileSync's mode is masked by the umask.
    if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
    return tmp;
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_cleanupErr) { /* already gone */ }
    throw err;
  }
}

// Atomic pair write: both files are fully written as temp files in the same
// directory before either live file is replaced, then key is renamed first
// and certificate second. If anything fails before the first rename, no live
// file has changed; if a rename fails after the key was replaced, the old key
// is restored so the on-disk pair never describes different keys.
//
// opts.fault exists only so tests can prove those properties ('after-key-temp',
// 'after-cert-temp', 'after-key-rename'); production code never passes it.
function writeTlsPairAtomically({ keyPath, keyData, keyMode, certPath, certData, certMode, fault }) {
  if (!keyData || !certData) throw new Error('writeTlsPairAtomically needs both key and certificate data');

  const oldKey = fs.existsSync(keyPath) ? fs.readFileSync(keyPath) : null;
  const oldKeyMode = oldKey ? (fs.statSync(keyPath).mode & 0o777) : null;

  let keyTmp = null;
  let certTmp = null;
  let keyReplaced = false;
  try {
    keyTmp = writeTempFile(keyPath, keyData, keyMode, 'key');
    if (fault === 'after-key-temp') throw new Error('injected fault: after-key-temp');

    certTmp = writeTempFile(certPath, certData, certMode, 'cert');
    if (fault === 'after-cert-temp') throw new Error('injected fault: after-cert-temp');

    fs.renameSync(keyTmp, keyPath);
    keyTmp = null;
    keyReplaced = true;
    if (fault === 'after-key-rename') throw new Error('injected fault: after-key-rename');

    fs.renameSync(certTmp, certPath);
    certTmp = null;
  } catch (err) {
    for (const tmp of [keyTmp, certTmp]) {
      if (!tmp) continue;
      try { fs.unlinkSync(tmp); } catch (_cleanupErr) { /* already renamed or gone */ }
    }
    // If the key was already replaced but the certificate was not, put the old
    // key back (or remove the new lone key when there was none) so the live
    // pair never describes different keys.
    if (keyReplaced && oldKey) {
      try {
        fs.writeFileSync(keyPath, oldKey, { mode: oldKeyMode || keyMode });
        if (process.platform !== 'win32') fs.chmodSync(keyPath, oldKeyMode || keyMode);
      } catch (_restoreErr) {
        err.message += ` (also failed to restore the previous key at ${keyPath})`;
      }
    } else if (keyReplaced) {
      try { fs.unlinkSync(keyPath); } catch (_cleanupErr) { /* already gone */ }
    }
    throw err;
  }
}

// Replace a single file atomically (used when only the certificate is renewed).
function writeFileAtomically(filePath, data, mode, tag) {
  const tmp = writeTempFile(filePath, data, mode, tag);
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_cleanupErr) { /* already gone */ }
    throw err;
  }
}

function clockOverrideAllowed(opts = {}) {
  return opts.allowClockOverride === true || process.env.TLS_ALLOW_BAD_CLOCK === '1';
}

function assertSaneClock(nowMs, opts) {
  if (nowMs >= TLS_CLOCK_FLOOR_MS || clockOverrideAllowed(opts)) return;
  throw new TlsSetupError(
    'CLOCK_REFUSED',
    `the system clock reads ${new Date(nowMs).toISOString()}, earlier than ` +
    `${TLS_CLOCK_FLOOR_ISO}. A machine with no working real-time clock usually ` +
    'boots at 1970, and a certificate minted from that date would be invalid for ' +
    'every browser. Set the OS clock first (e.g. "timedatectl set-time"), then run ' +
    'setup again. If you really want to use this clock, pass --allow-bad-clock ' +
    '(wizard: TLS_ALLOW_BAD_CLOCK=1).'
  );
}

function certificateExtensions(ip) {
  return [
    {
      name: 'subjectAltName',
      altNames: [
        { type: 7, ip }, // IP SAN - required, browsers ignore CN-only certs
        { type: 7, ip: '127.0.0.1' },
        { type: 2, value: 'localhost' }, // DNS SAN
      ],
    },
  ];
}

function buildCertificateDates(nowMs) {
  const notBefore = new Date(nowMs - TLS_CERT_NOT_BEFORE_MARGIN_DAYS * 24 * 60 * 60 * 1000);
  const notAfter = new Date(notBefore);
  notAfter.setFullYear(notAfter.getFullYear() + TLS_CERT_VALIDITY_YEARS);
  return { notBefore, notAfter };
}

async function signCertificate({ ip, keyPem, keyObject, nowMs }) {
  const publicKeyPem = crypto.createPublicKey(keyObject).export({ type: 'spki', format: 'pem' });
  const { notBefore, notAfter } = buildCertificateDates(nowMs);

  let pems;
  try {
    pems = await selfsigned.generate([{ name: 'commonName', value: ip }], {
      algorithm: 'sha256', // the library's default is sha1 - too weak, modern browsers warn/reject it
      keyType: keyObject.asymmetricKeyType,
      keyPair: { privateKey: keyPem, publicKey: publicKeyPem },
      notBeforeDate: notBefore,
      notAfterDate: notAfter,
      extensions: certificateExtensions(ip),
    });
  } catch (err) {
    throw new TlsSetupError('CERT_SIGN_FAILED', `could not sign a certificate with the existing key: ${err.message}`);
  }

  // Prove the certificate really carries the key we handed in; if the library
  // ever changed its keyPair handling, silently issuing a different key would
  // break the pin. Fail loudly instead.
  const certInfo = certificateInfo(pems.cert);
  if (!certInfo.x509.publicKey.export({ type: 'spki', format: 'der' })
    .equals(spkiDerFromKeyObject(keyObject))) {
    throw new TlsSetupError('CERT_SIGN_FAILED', 'the signed certificate does not contain the supplied public key');
  }
  return { certPem: pems.cert, certInfo };
}

function generateKeyPairPem() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: TLS_KEY_SIZE });
  return privateKey.export({ type: 'pkcs8', format: 'pem' });
}

/**
 * Ensure tls/key.pem and tls/cert.pem exist and are consistent for `ip`.
 *
 * Stable-key contract (roadmap 10.1):
 *  - existing readable key.pem is ALWAYS reused;
 *  - existing current certificate whose SANs cover ip/127.0.0.1/localhost
 *    and that was issued for this key is left byte-for-byte untouched;
 *  - otherwise a new certificate is issued for the SAME key (SPKI pin
 *    unchanged);
 *  - a missing key with an existing certificate is a loud failure unless
 *    opts.startOver is true (explicit "begin again" intent);
 *  - an unreadable/invalid key or a key/cert mismatch is a loud failure and
 *    no file changes;
 *  - minting (new key or new certificate) is refused when the raw clock is
 *    before TLS_CLOCK_FLOOR_ISO, unless opts.allowClockOverride is true.
 *
 * Returns the certificate paths, the certificate SHA-256 fingerprint, the
 * SPKI pin (both forms), certificate dates and SANs, plus `keyReused` /
 * `certReused` and any mode warnings.
 */
async function generateSelfSignedCert(ip, opts = {}) {
  if (typeof ip !== 'string' || !ip.trim()) {
    throw new TlsSetupError('BAD_IP', 'generateSelfSignedCert needs the IP address clients will connect to');
  }
  const hostIp = ip.trim();
  const dir = resolveTlsDir(opts);
  const { certPath, keyPath } = tlsPaths(dir);
  const warnings = [];
  const nowMs = rawWallClockMs(opts);

  const dirWarning = ensureTlsDir(dir);
  if (dirWarning) warnings.push(dirWarning);

  const keyExists = fs.existsSync(keyPath);
  const certExists = fs.existsSync(certPath);

  let keyPem = null;
  let keyObject = null;
  if (keyExists) {
    // Read first: any problem is reported before a single byte changes.
    try {
      keyPem = fs.readFileSync(keyPath, 'utf8');
    } catch (err) {
      throw new TlsSetupError('KEY_UNREADABLE', `cannot read the private key at ${keyPath}: ${err.message}. Refusing to touch anything.`);
    }
    const keyWarning = ensureKeyMode(keyPath);
    if (keyWarning) warnings.push(keyWarning);
    keyObject = readKeyObject(keyPem, keyPath);
  }

  let existingCertInfo = null;
  let certProblem = null;
  if (certExists) {
    try {
      existingCertInfo = certificateInfo(fs.readFileSync(certPath, 'utf8'));
    } catch (err) {
      certProblem = err;
    }
  }

  if (!keyExists) {
    if (certExists && !opts.startOver) {
      throw new TlsSetupError(
        'KEY_MISSING',
        `${certPath} exists but ${keyPath} does not. Refusing to generate a new ` +
        'key: the new key would change the SPKI pin, and the old key cannot be ' +
        'recovered from the certificate. Restore key.pem from the setup backup, or ' +
        'run "npm run admin -- tls rotate --yes" to archive the old certificate and ' +
        'start a new key on purpose.'
      );
    }
    // opts.startOver is the explicit "drop whatever is there" path.
  }

  if (keyObject && existingCertInfo) {
    // Both files present: this pair must be consistent before we trust it.
    keyMatchesCertificate(keyObject, existingCertInfo, keyPath);
  }

  let keyReused = !!keyObject;
  let certReused = false;

  if (keyObject && existingCertInfo) {
    if (certificateStillValid(existingCertInfo, nowMs) && sanCovers(existingCertInfo, hostIp)) {
      certReused = true;
    }
  }

  if (certReused) {
    return {
      certPath,
      keyPath,
      fingerprint: existingCertInfo.fingerprint,
      spki: existingCertInfo.spki,
      san: existingCertInfo.subjectAltNames,
      notBefore: existingCertInfo.notBefore,
      notAfter: existingCertInfo.notAfter,
      keyReused,
      certReused,
      warnings,
    };
  }

  // We are about to mint (a new key or a new certificate for the same key):
  // refuse a wall clock that is obviously an unset RTC.
  assertSaneClock(nowMs, opts);

  let mintedKeyIsNew = false;
  if (!keyObject) {
    keyPem = generateKeyPairPem();
    keyObject = crypto.createPrivateKey(keyPem);
    mintedKeyIsNew = true;
    keyReused = false;
  }

  const { certPem, certInfo } = await signCertificate({ ip: hostIp, keyPem, keyObject, nowMs });

  // The library round-trips the private key it was given; keep our canonical
  // PEM either way so the file bytes are deterministic for a reused key.
  const canonicalKeyPem = crypto.createPrivateKey(keyPem).export({ type: 'pkcs8', format: 'pem' });

  if (mintedKeyIsNew) {
    writeTlsPairAtomically({
      keyPath,
      keyData: canonicalKeyPem,
      keyMode: TLS_KEY_MODE,
      certPath,
      certData: certPem,
      certMode: TLS_CERT_MODE,
      fault: opts.fault,
    });
  } else {
    // Reused key: never rewrite it (setup twice must leave the key untouched).
    writeFileAtomically(certPath, certPem, TLS_CERT_MODE, 'cert');
  }

  return {
    certPath,
    keyPath,
    fingerprint: certInfo.fingerprint,
    spki: certInfo.spki,
    san: certInfo.subjectAltNames,
    notBefore: certInfo.notBefore,
    notAfter: certInfo.notAfter,
    keyReused,
    certReused: false,
    warnings,
  };
}

/**
 * Inspect the TLS directory without changing it (`tls fingerprint`).
 * Works without the key for the fingerprint itself, but reports a missing
 * key and any key/certificate inconsistency.
 */
function inspectTls(opts = {}) {
  const dir = resolveTlsDir(opts);
  const { certPath, keyPath } = tlsPaths(dir);
  const warnings = [];
  const nowMs = rawWallClockMs(opts);

  const certExists = fs.existsSync(certPath);
  const keyExists = fs.existsSync(keyPath);
  if (!certExists && !keyExists) {
    throw new TlsSetupError('TLS_MISSING', `no TLS material in ${dir}: neither ${CERT_FILE} nor ${KEY_FILE} exists.`);
  }
  if (!certExists) {
    throw new TlsSetupError('CERT_MISSING', `${keyPath} exists but ${certPath} does not; run setup again to issue a certificate for this key.`);
  }

  let certPem;
  try {
    certPem = fs.readFileSync(certPath, 'utf8');
  } catch (err) {
    throw new TlsSetupError('CERT_UNREADABLE', `cannot read ${certPath}: ${err.message}`);
  }
  const certInfo = certificateInfo(certPem);

  let keyMode = null;
  let keyModeWarning = null;
  let keyMatches = null;
  if (keyExists) {
    try {
      const keyPem = fs.readFileSync(keyPath, 'utf8');
      const keyObject = readKeyObject(keyPem, keyPath);
      keyMatches = spkiDerFromKeyObject(keyObject)
        .equals(certInfo.x509.publicKey.export({ type: 'spki', format: 'der' }));
      if (!keyMatches) warnings.push(`the private key at ${keyPath} does not match ${CERT_FILE}`);
    } catch (err) {
      warnings.push(err.message);
    }
    if (process.platform !== 'win32') {
      keyMode = fs.statSync(keyPath).mode & 0o777;
      if ((keyMode & 0o077) !== 0) {
        keyModeWarning = `${keyPath} is mode ${keyMode.toString(8)} (readable by others); should be ${TLS_KEY_MODE.toString(8)}`;
        warnings.push(keyModeWarning);
      }
    }
  } else {
    warnings.push(`the private key ${keyPath} is missing (the certificate fingerprint still works, but the server cannot serve TLS)`);
  }

  return {
    tlsDir: dir,
    certPath,
    keyPath,
    certFingerprint: certInfo.fingerprint,
    spki: certInfo.spki,
    subjectAltNames: certInfo.subjectAltNames,
    notBefore: certInfo.notBefore.toISOString(),
    notAfter: certInfo.notAfter.toISOString(),
    expired: !certificateStillValid(certInfo, nowMs),
    notYetValid: nowMs < certInfo.notBefore.getTime(),
    keyPresent: keyExists,
    keyMode,
    keyMatchesCert: keyMatches,
    warnings,
  };
}

/**
 * Roadmap 10.3: decide whether this deployment uses a self-signed certificate
 * (the mode where SPKI pinning is meaningful) or a public-CA/domain
 * certificate (Caddy-managed; pinning it would turn a normal renewal into an
 * outage, so no pin is advertised).
 *
 * The rule, documented in docs/TLS_PINNING_DESIGN.md:
 *   - no tls/cert.pem file  -> "domain" (Caddy owns the certificate);
 *   - cert.pem present, subject == issuer AND its own public key verifies the
 *     signature -> "self-signed";
 *   - any other readable cert.pem (a CA-issued certificate copied in) ->
 *     "domain";
 *   - unreadable/invalid cert -> "unknown" with the error, never guessed.
 *
 * Works without the private key; never reads or returns key material.
 */
function detectTlsMode(opts = {}) {
  const dir = resolveTlsDir(opts);
  const { certPath, keyPath } = tlsPaths(dir);
  if (!fs.existsSync(certPath)) {
    return {
      mode: 'domain',
      selfSigned: false,
      tlsDir: dir,
      certPath,
      certFingerprint: null,
      spki: null,
      subjectAltNames: [],
      warning: null,
    };
  }

  let certPem;
  let certInfo;
  try {
    certPem = fs.readFileSync(certPath, 'utf8');
    certInfo = certificateInfo(certPem);
  } catch (err) {
    return {
      mode: 'unknown',
      selfSigned: false,
      tlsDir: dir,
      certPath,
      certFingerprint: null,
      spki: null,
      subjectAltNames: [],
      warning: `cannot read ${certPath}: ${err.message}`,
    };
  }

  let selfSigned = false;
  try {
    selfSigned = certInfo.x509.subject === certInfo.x509.issuer &&
      certInfo.x509.verify(certInfo.x509.publicKey) === true;
  } catch {
    selfSigned = false;
  }

  return {
    mode: selfSigned ? 'self-signed' : 'domain',
    selfSigned,
    tlsDir: dir,
    certPath,
    keyPath,
    certFingerprint: certInfo.fingerprint,
    spki: certInfo.spki,
    subjectAltNames: certInfo.subjectAltNames,
    warning: keyPath && !fs.existsSync(keyPath)
      ? `the private key ${keyPath} is missing`
      : null,
  };
}

/**
 * Copy cert.pem + key.pem into `to`. The private key is written 0600; the
 * copy refuses to overwrite existing files unless `yes` is true.
 */
function backupTls(opts = {}) {
  const dir = resolveTlsDir(opts);
  const { certPath, keyPath } = tlsPaths(dir);
  if (!opts.to || typeof opts.to !== 'string') {
    throw new TlsSetupError('BACKUP_NO_TARGET', 'backup needs a destination directory (--to <dir>)');
  }
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    throw new TlsSetupError(
      'BACKUP_NO_MATERIAL',
      `backup needs both ${certPath} and ${keyPath}; run "npm run admin -- tls fingerprint" to see what is there.`
    );
  }

  const targetDir = path.resolve(opts.to);
  fs.mkdirSync(targetDir, { recursive: true });
  const targetCert = path.join(targetDir, CERT_FILE);
  const targetKey = path.join(targetDir, KEY_FILE);

  const existing = [targetCert, targetKey].filter((p) => fs.existsSync(p));
  if (existing.length && !opts.yes) {
    throw new TlsSetupError(
      'BACKUP_EXISTS',
      `refusing to overwrite ${existing.join(', ')}. Re-run with --yes if that is really what you want.`
    );
  }

  const warnings = [];
  writeFileAtomically(targetCert, fs.readFileSync(certPath), TLS_CERT_MODE, 'backup-cert');
  writeFileAtomically(targetKey, fs.readFileSync(keyPath), TLS_KEY_MODE, 'backup-key');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(keyPath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      warnings.push(`the source private key ${keyPath} is mode ${mode.toString(8)}; the backup copy is ${TLS_KEY_MODE.toString(8)} - consider fixing the original`);
    }
  }

  return { to: targetDir, certPath: targetCert, keyPath: targetKey, warnings };
}

/**
 * Archive the current key + certificate under tls/archive/<timestamp>/ and
 * mint a brand-new key + certificate. Requires opts.yes; never restarts
 * Caddy or the server itself. Refuses before archiving when the wall clock
 * is below the sane floor (minting a new certificate is the whole point).
 */
async function rotateTls(ip, opts = {}) {
  if (!opts.yes) {
    throw new TlsSetupError(
      'ROTATE_NEEDS_YES',
      'rotation replaces the private key and every pinned client will have to pin ' +
      'the new SPKI fingerprint again. Re-run with --yes to confirm.'
    );
  }
  const dir = resolveTlsDir(opts);
  const { certPath, keyPath } = tlsPaths(dir);
  const nowMs = rawWallClockMs(opts);

  // Check before archiving: a failed rotation must leave the live files alone.
  assertSaneClock(nowMs, opts);

  ensureTlsDir(dir);

  const archived = [];
  let archiveDir = null;
  if (fs.existsSync(keyPath) || fs.existsSync(certPath)) {
    const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
    archiveDir = path.join(dir, 'archive', stamp);
    fs.mkdirSync(archiveDir, { recursive: true, mode: TLS_DIR_MODE });
    if (process.platform !== 'win32') fs.chmodSync(archiveDir, TLS_DIR_MODE);

    for (const [filePath, mode] of [[keyPath, TLS_KEY_MODE], [certPath, TLS_CERT_MODE]]) {
      if (!fs.existsSync(filePath)) continue;
      const target = path.join(archiveDir, path.basename(filePath));
      fs.renameSync(filePath, target);
      if (process.platform !== 'win32') fs.chmodSync(target, mode);
      archived.push(target);
    }
  }

  const result = await generateSelfSignedCert(ip, {
    ...opts,
    tlsDir: dir,
    startOver: true,
  });

  return { archiveDir, archived, ...result, keyReused: false, certReused: false };
}

function writeCaddyfileForDomain(domain, upstreamPort, opts = {}) {
  const caddyfilePath = resolveCaddyfilePath(opts);
  const content =
    `${domain} {\n` +
    `\treverse_proxy localhost:${upstreamPort} {\n` +
    `\t\t# Overwrite, never append: the app trusts X-Forwarded-For only from loopback.\n` +
    `\t\theader_up X-Forwarded-For {remote_host}\n` +
    `\t}\n` +
    `}\n`;

  fs.writeFileSync(caddyfilePath, content);

  return caddyfilePath;
}

function writeCaddyfileForSelfSigned(ip, upstreamPort, certPath, keyPath, opts = {}) {
  const caddyfilePath = resolveCaddyfilePath(opts);
  const content =
    `https://${ip} {\n` +
    `\ttls ${certPath} ${keyPath}\n` +
    `\treverse_proxy localhost:${upstreamPort} {\n` +
    `\t\t# Overwrite, never append: the app trusts X-Forwarded-For only from loopback.\n` +
    `\t\theader_up X-Forwarded-For {remote_host}\n` +
    `\t}\n` +
    `}\n`;

  fs.writeFileSync(caddyfilePath, content);

  return caddyfilePath;
}

module.exports = {
  TLS_CERT_VALIDITY_YEARS,
  TLS_CERT_NOT_BEFORE_MARGIN_DAYS,
  TLS_CLOCK_FLOOR_ISO,
  TlsSetupError,
  resolveTlsDir,
  resolveCaddyfilePath,
  generateSelfSignedCert,
  certFingerprint,
  spkiFingerprint,
  certificateInfo,
  inspectTls,
  detectTlsMode,
  backupTls,
  rotateTls,
  writeCaddyfileForDomain,
  writeCaddyfileForSelfSigned,
};
