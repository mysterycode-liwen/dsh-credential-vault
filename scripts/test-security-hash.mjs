// Tests for PBKDF2 access-password hashing and transparent legacy migration.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { webcrypto } from 'node:crypto';

const src = fs.readFileSync('client.js', 'utf8');
const a = src.indexOf('    function simpleHash(s) {');
const b = src.indexOf('    function isVaultLocked() {', a);
if (a < 0 || b < 0) throw new Error('security-hash markers not found');

let security = { salt: 'salt-123', passwordHash: '', answerHash: '' };
let saves = 0;
function factory(cryptoObj) {
  const win = { crypto: cryptoObj, TextEncoder };
  return new Function('window', 'KDF_ITERATIONS', 'getSecurity', 'saveSecurity', `
    ${src.slice(a, b)}
    return { hashWithSalt, verifyStored, verifyPassword, verifyAnswer, safeEqual };
  `)(win, 210000, () => security, (s) => { security = Object.assign({}, s); saves++; });
}

const api = factory(webcrypto);
let checks = 0;
function ok(cond, label) {
  checks++;
  assert.ok(cond, label);
}

// New hashes use PBKDF2-SHA256 with 210000 iterations, never sha256$/simple$.
const h = await api.hashWithSalt('salt-123', 'my-password');
ok(/^pbkdf2\$210000\$[0-9a-f]{64}$/.test(h), 'new hash is PBKDF2 with 210000 iterations');
ok(await api.verifyStored('salt-123', 'my-password', h).then(r => r.ok), 'PBKDF2 hash verifies');
ok(!(await api.verifyStored('salt-123', 'wrong', h).then(r => r.ok)), 'wrong password rejected');

// Legacy single-SHA-256 hash is accepted and transparently upgraded.
const legacySha = 'sha256$' + createHash('sha256').update('salt-123:my-password').digest('hex');
const r1 = await api.verifyStored('salt-123', 'my-password', legacySha);
ok(r1.ok === true, 'legacy sha256$ hash accepted');
ok(/^pbkdf2\$210000\$[0-9a-f]{64}$/.test(r1.upgraded), 'legacy sha256$ upgraded to PBKDF2');

// Legacy djb2 hash is accepted and transparently upgraded.
function simpleHash(s) {
  let x = 5381;
  for (let i = 0; i < s.length; i++) x = ((x << 5) + x + s.charCodeAt(i)) | 0;
  return (x >>> 0).toString(16);
}
const legacySimple = 'simple$' + simpleHash('salt-123:my-password');
const r2 = await api.verifyStored('salt-123', 'my-password', legacySimple);
ok(r2.ok === true, 'legacy simple$ hash accepted');
ok(/^pbkdf2\$/.test(r2.upgraded), 'legacy simple$ upgraded to PBKDF2');
ok(!(await api.verifyStored('salt-123', 'bad', legacySimple).then(r => r.ok)), 'legacy wrong password rejected');

// verifyPassword persists the upgraded hash into the security record.
security = { salt: 'salt-123', passwordHash: legacySha, answerHash: '' };
const before = saves;
ok(await api.verifyPassword(security, 'my-password'), 'verifyPassword succeeds on legacy hash');
ok(saves === before + 1 && /^pbkdf2\$/.test(security.passwordHash), 'upgraded hash persisted');

// No weak fallback when Web Crypto is missing: rejects with NO_CRYPTO.
const noCrypto = factory(undefined);
await assert.rejects(() => noCrypto.hashWithSalt('salt-123', 'my-password'), /NO_CRYPTO/);
checks++;

console.log('security hash tests: ALL PASS (' + checks + ' checks)');
