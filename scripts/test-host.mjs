// Host-side security boundary regression tests. Run with: node scripts/test-host.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isLoopback, isSameOrigin, sanitizeEnvelope, matches, projectEntry,
  stripJsComments, bridgeIdentitiesInClient, installedPluginsSignature,
  discoverBridgePlugins, recordAudit, auditLog, MASK,
} from '../index.js';

let checks = 0;
function ok(cond, label) {
  checks++;
  assert.ok(cond, label);
}

// --- isLoopback: fail-closed on missing / non-loopback addresses -----------
ok(isLoopback({ socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1 is loopback');
ok(isLoopback({ socket: { remoteAddress: '::1' } }), '::1 is loopback');
ok(isLoopback({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), 'mapped loopback is loopback');
ok(isLoopback({ socket: { remoteAddress: '127.0.0.2' } }), '127/8 is loopback');
ok(!isLoopback({ socket: {} }), 'undefined remoteAddress must fail closed');
ok(!isLoopback({}), 'missing socket must fail closed');
ok(!isLoopback({ socket: { remoteAddress: '192.168.1.5' } }), 'LAN address rejected');
ok(!isLoopback({ socket: { remoteAddress: '::ffff:192.168.1.5' } }), 'mapped LAN rejected');
ok(!isLoopback({ socket: { remoteAddress: '' } }), 'empty address rejected');

// --- isSameOrigin: explicit Origin required for writes ---------------------
const host = '127.0.0.1:54736';
ok(!isSameOrigin({ headers: { host } }, 'POST'), 'POST without Origin must be rejected');
ok(!isSameOrigin({ headers: { host } }, 'PUT'), 'PUT without Origin must be rejected');
ok(isSameOrigin({ headers: { host } }, 'GET'), 'same-origin GET may omit Origin');
ok(isSameOrigin({ headers: { host } }, 'HEAD'), 'same-origin HEAD may omit Origin');
ok(!isSameOrigin({ headers: { origin: 'http://evil.example', host } }, 'POST'), 'foreign origin rejected');
ok(!isSameOrigin({ headers: { origin: 'http://127.0.0.1:54737', host } }, 'POST'), 'different port rejected');
ok(isSameOrigin({ headers: { origin: 'http://127.0.0.1:54736', host } }, 'POST'), 'matching http origin accepted');
ok(isSameOrigin({ headers: { origin: 'https://127.0.0.1:54736', host } }, 'POST'), 'matching https origin accepted');
ok(!isSameOrigin({ headers: { origin: 'file://127.0.0.1:54736', host } }, 'POST'), 'non-http(s) scheme rejected');
ok(!isSameOrigin({ headers: { origin: 'http://u:p@127.0.0.1:54736', host } }, 'POST'), 'userinfo origin rejected');
ok(!isSameOrigin({ headers: { origin: 'http://127.0.0.1:54736/path', host } }, 'POST'), 'pathful origin rejected');
ok(!isSameOrigin({ headers: { origin: 'http://127.0.0.1:54736' } }, 'GET'), 'missing host rejected');

// --- sanitizeEnvelope: metadata only, secrets always masked ----------------
const dirty = {
  id: 'e1', title: 'GitHub', category: 'apikey', username: 'liwen',
  apiKey: 'ghp_REAL_SECRET', password: 'super-secret', notes: 'n',
  customFieldSecret: 'should-be-dropped', __proto__: { polluted: true },
  links: ['e2'], accessPlugins: ['dsh-mail'], updatedAt: 3,
};
const clean = sanitizeEnvelope(dirty);
ok(clean.title === 'GitHub' && clean.category === 'apikey', 'metadata retained');
ok(clean.apiKey === MASK && clean.password === MASK, 'secret fields masked');
ok(clean.customFieldSecret === undefined, 'unknown fields dropped');
ok(clean.updatedAt === 3, 'numeric metadata retained');
ok(!Object.prototype.hasOwnProperty.call(clean, '__proto__'), 'no prototype pollution');
ok(JSON.stringify(clean).indexOf('ghp_REAL_SECRET') === -1, 'plaintext absent from envelope');

// --- projectEntry / matches ----------------------------------------------
const withToken = Object.assign({}, clean, { url: 'https://github.com', token: 'tok' });
const proj = projectEntry(withToken, 'summary');
ok(!('url' in proj) && !('notes' in proj), 'summary projection keeps only summary fields');
ok(projectEntry(withToken, 'full').token === MASK, 'secret masked in full projection');
ok(matches(clean, 'GITHUB', 'all'), 'query case-insensitive');
ok(!matches(clean, 'GitHub', 'account'), 'category filter applied');

// --- audit log must never retain raw search text --------------------------
recordAudit({ tool: 'dsh_credential_vault_read', action: 'read', query: 'ghp_REAL_SECRET', count: 1 });
const lastEvent = auditLog[auditLog.length - 1];
ok(!('query' in lastEvent), 'audit event has no query field');
ok(lastEvent.queryLength === 'ghp_REAL_SECRET'.length, 'audit records only query length');
ok(JSON.stringify(lastEvent).indexOf('ghp_REAL_SECRET') === -1, 'audit contains no query plaintext');

// --- bridge declaration discovery ----------------------------------------
ok(stripJsComments('const u = "https://a.com"; // note\n/* block */ createVaultV1Client({})')
  .indexOf('https://a.com') !== -1, 'URL slashes preserved');
ok(stripJsComments('// createVaultV1Client({ callerId: "bad" })\ncreateVaultV1Client({ callerId: "good" })')
  .indexOf('"bad"') === -1, 'line comments stripped');
const tmp = path.join(os.tmpdir(), 'vault-host-test-' + process.pid + '.js');
try {
  fs.writeFileSync(tmp, [
    '// createVaultV1Client({ callerId: "commented/plugin", label: "Ignored" })',
    'const c = createVaultV1Client({ callerId: "my-plugin", label: "My Plugin" });',
    'const d = createVaultV1Client({ callerId: "plain-plugin" });',
  ].join('\n'), 'utf8');
  const ids = bridgeIdentitiesInClient(tmp);
  ok(ids.length === 2, 'two real declarations found');
  ok(ids[0].id === 'my-plugin' && ids[0].label === 'My Plugin', 'callerId + label extracted');
  ok(ids[1].id === 'plain-plugin' && ids[1].label === '', 'label optional');
} finally {
  try { fs.unlinkSync(tmp); } catch {}
}

// --- plugin signature / discovery are cheap and side-effect free ----------
ok(typeof installedPluginsSignature() === 'string', 'signature is a string');
ok(Array.isArray(discoverBridgePlugins()), 'discovery returns an array');

console.log('host boundary tests: ALL PASS (' + checks + ' checks)');
