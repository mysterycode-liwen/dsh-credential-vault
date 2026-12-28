import fs from 'fs';

// Load the REAL pure helpers out of client.js by evaluating the source slice
// that contains normalize() and the whole backup/format section.
const src = fs.readFileSync('client.js', 'utf8');
const startMark = '    function normalize(e) {';
const endMark = '    // ---- Access-password security store';
const a = src.indexOf(startMark);
const b = src.indexOf(endMark, a);
if (a < 0 || b < 0) throw new Error('markers not found');
const code = src.slice(a, b);
const factory = new Function('window', `
  ${code}
  return { normalize, buildBackup, buildCsv, parseCsv, parseBackup,
           buildMarkdown, parseMarkdown, parseImport, EXPORT_COLS, FIELD_LABELS,
           encryptBackup, decryptBackup, detectEncrypted, ENC_FORMAT,
           linkCandidates, LINK_CATEGORIES, pruneLinksForOwnership,
           installedPluginIds, registeredPlugins, setHostPlugins, pluginShortId, samePlugin, pluginLabel, formatAccess,
            customKey, encodeCustomText, decodeCustomText, formatCustom, parseCustom };
`);
const api = factory({
  localStorage: { getItem() { return null; }, setItem() {} },
  crypto: globalThis.crypto,
});

const sample = [
  { id: 'id-1', title: 'GitHub', category: 'account', ownership: 'company', username: 'user@example.com',
    password: 'p@ss,word"with\nnewline', url: 'https://github.com', notes: 'line1\nline2',
    links: ['id-2', 'id-6'], accessPlugins: ['dsh-mail'],
    createdAt: 1700000000000, updatedAt: 1700000001000 },
  { id: 'id-2', title: 'OpenAI | API', category: 'apikey', ownership: 'personal', provider: 'OpenAI',
    apiKey: 'sk-abc,def\\ghi', endpoint: 'https://api.openai.com/v1', expiry: '2026-12-31',
    notes: 'pipe | backslash \\ quote "', accessPlugins: ['other-plugin'],
    createdAt: 1700000002000, updatedAt: 1700000003000 },
  { id: 'id-3', title: '恢复码', category: 'other', content: '中文,包含"引号"和|竖线\n第二行',
    notes: '多行\n文本', createdAt: 1700000004000, updatedAt: 1700000005000 },
  { id: 'id-4', title: '我的公众号', category: 'wechatMp', appId: 'wx1234567890abcdef',
    appSecret: 'mp-secret-abc', token: 'mp-token-xyz', encodingAesKey: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDE',
    serverUrl: 'https://example.com/wechat/callback', notes: '公众号开发凭证',
    createdAt: 1700000006000, updatedAt: 1700000007000 },
  { id: 'id-5', title: '我的小程序', category: 'wechatMini', appId: 'wx0987654321fedcba',
    appSecret: 'mini-secret-def', uploadKey: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg...\n-----END PRIVATE KEY-----',
    domains: 'request: https://api.example.com\nsocket: wss://ws.example.com', notes: '小程序开发凭证',
    createdAt: 1700000008000, updatedAt: 1700000009000 },
  { id: 'id-6', title: 'Webhook 密钥', category: 'secretKey', keyName: 'webhook-secret',
    keyValue: 'whsec-abc123-XYZ', notes: '第三方回调签名密钥',
    createdAt: 1700000010000, updatedAt: 1700000011000 },
];
const normalized = sample.map(api.normalize);
const COLS = api.EXPORT_COLS;

let failures = 0;
function assert(cond, msg) {
  if (cond) { console.log('  ✓ ' + msg); }
  else { console.log('  ✗ ' + msg); failures++; }
}
function eqEntries(got, want, label) {
  assert(Array.isArray(got) && got.length === want.length, label + ': entry count');
  want.forEach((w, i) => {
    COLS.forEach((c) => {
      const gv = got[i] && got[i][c];
      const wv = w[c] == null ? '' : w[c];
      const norm = (v) => (v == null ? '' : String(v));
      assert(norm(gv) === norm(wv), label + ': [' + i + '].' + c + ' = ' + JSON.stringify(wv) + ' (got ' + JSON.stringify(gv) + ')');
    });
  });
}

console.log('\n== JSON round-trip ==');
const json = JSON.stringify(api.buildBackup(normalized), null, 2);
eqEntries(api.parseBackup(json), normalized, 'json');
assert(api.parseImport(json).fmt === 'json', 'json auto-detect');

console.log('\n== CSV round-trip (Chinese headers) ==');
const csv = api.buildCsv(normalized);
assert(csv.charCodeAt(0) === 0xFEFF, 'CSV has UTF-8 BOM');
assert(csv.indexOf('\uFEFF标题') === 0, 'CSV first column is 标题');
eqEntries(api.parseCsv(csv), normalized, 'csv');
assert(api.parseImport(csv).fmt === 'csv', 'csv auto-detect');
assert(api.parseImport(csv).entries.length === sample.length, 'csv detect entries');

console.log('\n== Markdown card round-trip ==');
const md = api.buildMarkdown(normalized);
assert(md.indexOf('| 字段 | 内容 |') !== -1, 'markdown has 字段/内容 header');
assert(md.indexOf('<!-- cv:') !== -1, 'markdown embeds lossless comment');
eqEntries(api.parseMarkdown(md), normalized, 'markdown');
assert(api.parseImport(md).fmt === 'md', 'markdown auto-detect');
assert(api.parseImport(md).entries.length === sample.length, 'markdown detect entries');

console.log('\n== hand-edited markdown (comment removed) ==');
const stripped = md.split('\n').filter((l) => l.indexOf('<!-- cv:') === -1).join('\n');
const fromCards = api.parseMarkdown(stripped);
assert(fromCards.length === sample.length, 'cards without comment still parse all entries');
assert(fromCards[0].title === 'GitHub', 'card title recovered');
assert(fromCards[0].username === 'user@example.com', 'card username recovered');

console.log('\n== Legacy format compatibility ==');
// Legacy CSV: English headers, raw epoch timestamps.
const legacyCsv = '\uFEFF' + COLS.join(',') + '\n' + COLS.map((c) => {
  const v = normalized[0][c];
  return v == null ? '' : String(v);
}).join(',');
assert(api.parseCsv(legacyCsv)[0].title === 'GitHub', 'legacy English-header CSV imports');
// Legacy MD: one wide table, English header row + separator.
const legacyMd = [
  '# Credential Vault / 凭据保险箱', '',
  '| ' + COLS.join(' | ') + ' |',
  '| ' + COLS.map(() => '---').join(' | ') + ' |',
  '| ' + COLS.map((c) => { const v = normalized[0][c]; return v == null ? '' : String(v).replace(/\|/g, '\\|').replace(/\n/g, '\\n'); }).join(' | ') + ' |'
].join('\n');
const legacyOut = api.parseMarkdown(legacyMd);
assert(legacyOut.length === 1 && legacyOut[0].title === 'GitHub', 'legacy wide-table Markdown imports');

console.log('\n== type-filtered readable output (dirty apikey) ==');
// An API Key record that still carries stale account-type fields.
const dirty = api.normalize({ id: 'id-dirty', title: 'DeepSeek', category: 'apikey',
  username: '1', password: '1', url: '1', provider: 'DeepSeek',
  apiKey: 'sk-test', endpoint: 'https://api.deepseek.com',
  createdAt: 1700000006000, updatedAt: 1700000007000 });
const dirtyMd = api.buildMarkdown([dirty]);
assert(dirtyMd.indexOf('| 类型 | API Key |') !== -1, 'apikey card shows 类型 = API Key');
assert(dirtyMd.indexOf('| 用户名 |') === -1, 'apikey card hides stale 用户名');
assert(dirtyMd.indexOf('| 密码 |') === -1, 'apikey card hides stale 密码');
assert(dirtyMd.indexOf('| 网址 |') === -1, 'apikey card hides stale 网址');
assert(dirtyMd.indexOf('| 服务商 | DeepSeek |') !== -1, 'apikey card shows 服务商');
// Comment still holds the full data -> lossless import.
eqEntries(api.parseMarkdown(dirtyMd), [dirty], 'apikey dirty md (comment lossless)');
const dirtyCsv = api.buildCsv([dirty]);
const csvHeader = dirtyCsv.replace(/^\uFEFF/, '').split('\r\n')[0].split(',');
const csvRow = dirtyCsv.replace(/^\uFEFF/, '').split('\r\n')[1].split(',');
const col = (name) => csvRow[csvHeader.indexOf(name)];
assert(col('用户名') === '' && col('密码') === '' && col('网址') === '', 'apikey CSV blanks stale account columns');
assert(col('服务商') === 'DeepSeek' && col('API Key') === 'sk-test', 'apikey CSV keeps real fields');

console.log('\n== import sanitizes dirty apikey (core fix) ==');
// A full JSON backup with a stale-field apikey: importing must strip them.
const dirtyBackup = JSON.stringify({ format: 'dsh-credential-vault-backup', version: 1,
  app: 'dsh-credential-vault', entries: [dirty] });
const imported = api.parseBackup(dirtyBackup);
assert(imported[0].username === undefined && imported[0].password === undefined && imported[0].url === undefined,
  'import strips stale username/password/url from apikey');
assert(imported[0].provider === 'DeepSeek' && imported[0].apiKey === 'sk-test',
  'import keeps real apikey fields');
// Importing a dirty CSV / Markdown must also come back clean.
const importedCsv = api.parseCsv(dirtyCsv);
assert(importedCsv[0].username === undefined && importedCsv[0].password === undefined && importedCsv[0].url === undefined,
  'CSV import strips stale account fields');
const importedMd = api.parseMarkdown(dirtyMd);
assert(importedMd[0].username === undefined && importedMd[0].password === undefined && importedMd[0].url === undefined,
  'Markdown import strips stale account fields');
// And normalize() itself (used when loading from localStorage) cleans stale fields.
assert(api.normalize(dirty).username === undefined, 'normalize() strips stale fields on load');

console.log('\n== Secret key category (密钥) ==');
const sk = api.normalize(sample[5]);
assert(sk.keyName === 'webhook-secret' && sk.keyValue === 'whsec-abc123-XYZ', 'secretKey keeps its own fields');
assert(sk.username === undefined && sk.password === undefined && sk.apiKey === undefined, 'secretKey strips unrelated fields');
const skMd = api.buildMarkdown([sk]);
assert(skMd.indexOf('| 类型 | 密钥 |') !== -1, 'secretKey card shows 类型 = 密钥');
assert(skMd.indexOf('| 密钥名称 | webhook-secret |') !== -1, 'secretKey card shows 密钥名称');
assert(skMd.indexOf('| 密钥值 | whsec-abc123-XYZ |') !== -1, 'secretKey card shows 密钥值');
eqEntries(api.parseMarkdown(skMd), [sk], 'secretKey markdown round-trip');
const skCsv = api.buildCsv([sk]);
assert(skCsv.indexOf('密钥名称') !== -1 && skCsv.indexOf('密钥值') !== -1, 'secretKey CSV has Chinese headers');
assert(skCsv.indexOf('密钥名称') < skCsv.indexOf('ID'), 'secretKey CSV keeps technical columns last');
eqEntries(api.parseCsv(skCsv), [sk], 'secretKey CSV round-trip');
eqEntries(api.parseBackup(JSON.stringify(api.buildBackup([sk]))), [sk], 'secretKey JSON round-trip');
assert(api.FIELD_LABELS.keyName === '密钥名称' && api.FIELD_LABELS.keyValue === '密钥值', 'FIELD_LABELS has secretKey fields');

console.log('\n== Linked credentials (关联凭据) ==');
const acct = api.normalize(sample[0]);
assert(Array.isArray(acct.links) && acct.links.length === 2, 'account keeps links array');
assert(acct.links[0] === 'id-2' && acct.links[1] === 'id-6', 'links keep exact IDs');
const allCsv = api.buildCsv(normalized);
assert(allCsv.indexOf('OpenAI | API(id-2)') !== -1, 'CSV shows linked credential titles');
eqEntries(api.parseCsv(allCsv), normalized, 'csv round-trip with links');
const allMd = api.buildMarkdown(normalized);
eqEntries(api.parseMarkdown(allMd), normalized, 'markdown round-trip with links');
const allStripped = allMd.split('\n').filter((l) => l.indexOf('<!-- cv:') === -1).join('\n');
const fromCardsLinks = api.parseMarkdown(allStripped);
assert(Array.isArray(fromCardsLinks[0].links) && fromCardsLinks[0].links.indexOf('id-6') >= 0, 'hand-edited card recovers link IDs');
const legacyLabel = api.parseCsv('\uFEFF标题,类型\n密钥测试,通用密钥');
assert(legacyLabel[0].category === 'secretKey', 'legacy 通用密钥 label still maps to secretKey');

console.log('\n== Accessible plugins (可访问插件) ==');
const granted = api.normalize(sample[0]);
assert(Array.isArray(granted.accessPlugins) && granted.accessPlugins.length === 1, 'account keeps accessPlugins array');
assert(granted.accessPlugins[0] === 'dsh-mail', 'accessPlugins keeps the exact plugin id');
const noGrant = api.normalize({ id: 'id-nogrant', title: '私有账号', category: 'account',
  username: 'x@example.com', password: 'pw', createdAt: 1700000012000, updatedAt: 1700000013000 });
assert(noGrant.accessPlugins === undefined, 'entry without a grant carries no accessPlugins');
const grantedCsv = api.buildCsv([granted]);
assert(grantedCsv.indexOf('可访问插件') !== -1, 'CSV has the 可访问插件 header');
assert(grantedCsv.indexOf('dsh-mail') !== -1, 'CSV shows the detected plugin short id');
eqEntries(api.parseCsv(grantedCsv), [granted], 'csv round-trip with accessPlugins');
const grantedMd = api.buildMarkdown([granted]);
assert(grantedMd.indexOf('| 可访问插件 | dsh-mail |') !== -1, 'markdown card shows 可访问插件');
eqEntries(api.parseMarkdown(grantedMd), [granted], 'markdown round-trip with accessPlugins');
const grantedStripped = grantedMd.split('\n').filter((l) => l.indexOf('<!-- cv:') === -1).join('\n');
const fromCardsAccess = api.parseMarkdown(grantedStripped);
assert(Array.isArray(fromCardsAccess[0].accessPlugins) && fromCardsAccess[0].accessPlugins[0] === 'dsh-mail',
  'hand-edited card recovers the plugin id');
eqEntries(api.parseBackup(JSON.stringify(api.buildBackup([granted]))), [granted], 'json round-trip with accessPlugins');

console.log('\n== Self-registered plugin detection (no hardcoded list) ==');
const REG_KEY = '@mysterycode-liwen/dsh-credential-vault/registry/v1';
const detectApi = factory({
  localStorage: { getItem() { return null; }, setItem() {} },
  crypto: globalThis.crypto,
  [REG_KEY]: { version: 1, plugins: [
    { id: '@mysterycode-liwen/dsh-mail', label: '邮箱 (dsh-mail)' },
    { id: 'local-dev-plugin', label: 'My Local Plugin' },
    { id: '@mysterycode-liwen/dsh-credential-vault', label: 'Vault' },
    { id: '@mysterycode-liwen/dsh-mail', label: 'duplicate' },
  ] },
});
const detected = detectApi.installedPluginIds();
assert(detected.indexOf('@mysterycode-liwen/dsh-mail') !== -1, 'detects a self-registered plugin from any scope');
assert(detected.indexOf('local-dev-plugin') !== -1, 'detects an unscoped/local-dev plugin id');
assert(detected.indexOf('@mysterycode-liwen/dsh-credential-vault') === -1, 'excludes the vault itself');
assert(detected.filter((x) => x === '@mysterycode-liwen/dsh-mail').length === 1, 'dedupes repeated ids');
const regs = detectApi.registeredPlugins();
assert(regs[0].label === '邮箱 (dsh-mail)', 'keeps the label a plugin declared');
assert(detectApi.pluginShortId('@scope/dsh-mail') === 'dsh-mail', 'short id extracted from scoped package');
assert(detectApi.samePlugin('@scope/dsh-mail', 'dsh-mail') === true, 'scoped and short ids match generically');
assert(detectApi.samePlugin('dsh-mail', 'dsh-other') === false, 'different plugins do not match');
assert(detectApi.samePlugin('', 'dsh-mail') === false, 'empty id does not match');
assert(detectApi.pluginLabel('@mysterycode-liwen/dsh-mail') === '邮箱 (dsh-mail)', 'pluginLabel uses the registered friendly label');
assert(detectApi.pluginLabel('never-registered') === 'never-registered', 'unregistered id falls back to short id');
assert(detectApi.formatAccess(['@scope/unknown-one', 'plain-local-plugin']) === 'unknown-one、plain-local-plugin', 'formatAccess uses short ids for unknown plugins');
const noneDetected = factory({ localStorage: { getItem() { return null; }, setItem() {} }, crypto: globalThis.crypto }).installedPluginIds();
assert(Array.isArray(noneDetected) && noneDetected.length === 0, 'no registry -> empty detection (no crash)');

// Host-provided plugins are detected without ever entering their UI.
const hostApi = factory({ localStorage: { getItem() { return null; }, setItem() {} }, crypto: globalThis.crypto });
hostApi.setHostPlugins([
  { id: '@scope/dsh-mail', label: 'Mail' },
  { id: 'local-tunnel', label: '' },
  { id: '@mysterycode-liwen/dsh-credential-vault', label: 'Vault' },
]);
const hostDetected = hostApi.installedPluginIds();
assert(hostDetected.indexOf('@scope/dsh-mail') !== -1, 'detects a Host-listed plugin never opened');
assert(hostDetected.indexOf('local-tunnel') !== -1, 'detects an unscoped Host-listed plugin');
assert(hostDetected.indexOf('@mysterycode-liwen/dsh-credential-vault') === -1, 'Host list excludes the vault itself');
// Merged with self-registry: friendly label wins, no duplicate id.
const merged = factory({
  localStorage: { getItem() { return null; }, setItem() {} },
  crypto: globalThis.crypto,
  [REG_KEY]: { version: 1, plugins: [{ id: '@scope/dsh-mail', label: '邮箱 (dsh-mail)' }] },
});
merged.setHostPlugins([{ id: '@scope/dsh-mail', label: 'Mail' }, { id: 'local-tunnel', label: 'Tunnel' }]);
const mergedRows = merged.registeredPlugins();
assert(mergedRows.filter((p) => p.id === '@scope/dsh-mail').length === 1, 'Host + self-registry dedupes the same plugin id');
assert(merged.pluginLabel('dsh-mail') === '邮箱 (dsh-mail)', 'self-registered friendly label wins over Host short label');
assert(mergedRows.some((p) => p.id === 'local-tunnel'), 'Host-only plugin survives the merge');

console.log('\n== WeChat categories round-trip ==');
const wxMp = api.normalize(sample[3]);
const wxMini = api.normalize(sample[4]);
assert(wxMp.appSecret === 'mp-secret-abc' && wxMp.token === 'mp-token-xyz', 'wechatMp keeps its secret fields');
assert(wxMini.uploadKey && wxMini.uploadKey.indexOf('PRIVATE KEY') !== -1, 'wechatMini keeps upload key');
assert(wxMp.username === undefined && wxMini.apiKey === undefined, 'wechat types strip unrelated stale fields');
const wxCsv = api.buildCsv([wxMp, wxMini]);
const wxCsvHeader = wxCsv.replace(/^\uFEFF/, '').split('\r\n')[0].split(',');
const wxCsvRowMp = wxCsv.replace(/^\uFEFF/, '').split('\r\n')[1].split(',');
const wxCol = (row, name) => row[wxCsvHeader.indexOf(name)];
assert(wxCol(wxCsvRowMp, 'AppID') === 'wx1234567890abcdef', 'wechatMp CSV shows AppID');
assert(wxCol(wxCsvRowMp, 'AppSecret') === 'mp-secret-abc', 'wechatMp CSV shows AppSecret');
assert(wxCol(wxCsvRowMp, '用户名') === '' && wxCol(wxCsvRowMp, '密码') === '', 'wechatMp CSV blanks account columns');
eqEntries(api.parseCsv(wxCsv), [wxMp, wxMini], 'wechat CSV round-trip');
const wxMd = api.buildMarkdown([wxMp, wxMini]);
assert(wxMd.indexOf('| 类型 | 微信公众号 |') !== -1, 'wechatMp card label correct');
assert(wxMd.indexOf('| 类型 | 微信小程序 |') !== -1, 'wechatMini card label correct');
eqEntries(api.parseMarkdown(wxMd), [wxMp, wxMini], 'wechat Markdown round-trip');
eqEntries(api.parseBackup(JSON.stringify(api.buildBackup([wxMp, wxMini]))), [wxMp, wxMini], 'wechat JSON round-trip');

console.log('\n== Ownership (个人/公司) ==');
const ownCompany = api.normalize(sample[0]);
const ownPersonal = api.normalize(sample[1]);
assert(ownCompany.ownership === 'company' && ownPersonal.ownership === 'personal', 'normalize keeps ownership values');
const ownNone = api.normalize({ id: 'id-own-none', title: '无归属', category: 'other', content: 'x' });
assert(ownNone.ownership === undefined, 'missing ownership is not defaulted into stored data');
const ownLegacy = api.normalize({ id: 'id-own-legacy', title: '旧版', category: 'other', content: 'x', ownership: '公司' });
assert(ownLegacy.ownership === 'company', 'legacy Chinese ownership maps to company');
assert(api.FIELD_LABELS.ownership === '归属', 'FIELD_LABELS has ownership');
const ownCsv = api.buildCsv(normalized); // full list so link IDs resolve
assert(ownCsv.indexOf('归属') !== -1, 'CSV has the 归属 header');
assert(ownCsv.indexOf('公司') !== -1 && ownCsv.indexOf('个人') !== -1, 'CSV shows Chinese ownership labels');
eqEntries(api.parseCsv(ownCsv), normalized, 'csv round-trip with ownership');
const ownMd = api.buildMarkdown(normalized);
assert(ownMd.indexOf('| 归属 | 公司 |') !== -1 && ownMd.indexOf('| 归属 | 个人 |') !== -1, 'markdown cards show ownership');
eqEntries(api.parseMarkdown(ownMd), normalized, 'markdown round-trip with ownership');
const ownStripped = ownMd.split('\n').filter((l) => l.indexOf('<!-- cv:') === -1).join('\n');
assert(api.parseMarkdown(ownStripped)[0].ownership === 'company', 'hand-edited card recovers ownership');
eqEntries(api.parseBackup(JSON.stringify(api.buildBackup(normalized))), normalized, 'json round-trip with ownership');

console.log('\n== empty / invalid ==');
let threwParse = false;
try { api.parseImport('garbage nonsense'); } catch (e) { threwParse = e.message === 'parse'; }
assert(threwParse, 'garbage throws parse error');

console.log('\n== encrypted backup round-trip ==');
// The encryption helpers are async (Web Crypto derived key).
const password = 'correct horse battery staple';
const envelope = await api.encryptBackup(normalized, password);
assert(envelope && envelope.format === api.ENC_FORMAT, 'encrypted envelope has expected format');
assert(typeof envelope.cipherText === 'string' && envelope.cipherText.length > 0, 'cipherText present');
assert(JSON.stringify(envelope).indexOf('p@ss') === -1, 'plaintext secret NOT present in encrypted file');
assert(api.detectEncrypted(JSON.stringify(envelope)) !== null, 'encrypted file auto-detected');
let parseEncryptedSignalled = false;
try { api.parseBackup(JSON.stringify(envelope)); } catch (e) { parseEncryptedSignalled = e.message === 'ENCRYPTED'; }
assert(parseEncryptedSignalled, 'parseBackup signals ENCRYPTED for encrypted files');
const decrypted = await api.decryptBackup(envelope, password);
eqEntries(decrypted, normalized, 'encrypted round-trip');
let wrongPw = false;
try { await api.decryptBackup(envelope, 'wrong password'); } catch (e) { wrongPw = e.message === 'WRONG_PASSWORD'; }
assert(wrongPw, 'wrong password rejected with WRONG_PASSWORD');

console.log('\n== Link candidates scoped by ownership ==');
{
  const all = [
    { id: 'c1', title: 'Company API', category: 'apikey', ownership: 'company' },
    { id: 'c2', title: 'Company Key', category: 'secretKey', ownership: 'company' },
    { id: 'p1', title: 'Personal API', category: 'apikey', ownership: 'personal' },
    { id: 'p2', title: 'Personal Other', category: 'other' },                 // unset = personal
    { id: 'c3', title: 'Company Account', category: 'account', ownership: 'company' }, // not linkable
    { id: 'c4', title: 'Company Official Account', category: 'wechatMp', ownership: 'company' },
    { id: 'c5', title: 'Company Mini Program', category: 'wechatMini', ownership: 'company' },
    { id: 'p3', title: 'Personal Official Account', category: 'wechatMp' },
  ];
  const companyDraft = { id: 'self', category: 'other', ownership: 'company' };
  const personalDraft = { id: 'self', category: 'other', ownership: 'personal' };
  const unsetDraft = { id: 'self', category: 'other' };
  const ids = (d) => api.linkCandidates(all, d).map((x) => x.id).sort().join(',');
  assert(ids(companyDraft) === 'c1,c2,c4,c5', 'company draft links only company linkable entries incl. WeChat');
  assert(ids(personalDraft) === 'p1,p2,p3', 'personal draft links only personal entries (unset counted) incl. WeChat');
  assert(ids(unsetDraft) === 'p1,p2,p3', 'unset draft treated as personal');
  assert(api.linkCandidates(all, { id: 'c1', ownership: 'company' }).every((x) => x.id !== 'c1'), 'self excluded from candidates');
  assert(api.LINK_CATEGORIES.join(',') === 'apikey,secretKey,other,wechatMp,wechatMini', 'linkable categories include WeChat Official Account & Mini Program');

  // Switching ownership prunes links that belong to the old scope.
  const links = ['c1', 'p1', 'missing-id'];
  assert(api.pruneLinksForOwnership(links, 'company', all).join(',') === 'c1,missing-id', 'switch to company drops personal links, keeps unresolved');
  assert(api.pruneLinksForOwnership(links, 'personal', all).join(',') === 'p1,missing-id', 'switch to personal drops company links, keeps unresolved');
  assert(api.pruneLinksForOwnership([], 'company', all).length === 0, 'empty links unchanged');
}
console.log('\n' + (failures === 0 ? 'ALL PASS' : failures + ' FAILURES'));

console.log('\n== custom fields on "other" (文本 + 密钥) ==');
const cfDefs = [
  { key: api.customKey('账号'), name: '账号', type: 'text' },
  { key: api.customKey('访问口令'), name: '访问口令', type: 'secret' },
];
const cfEntry = api.normalize({
  id: 'id-cf', title: '私有记录', category: 'other',
  content: '主体内容', notes: '普通备注',
  customFields: cfDefs,
  [api.customKey('账号')]: 'hello, world\nsecond line',
  [api.customKey('访问口令')]: 'p\\ss|word',
  createdAt: 1700000014000, updatedAt: 1700000015000,
});
assert(Array.isArray(cfEntry.customFields) && cfEntry.customFields.length === 2, 'normalize keeps customFields definitions');
assert(cfEntry[api.customKey('账号')] === 'hello, world\nsecond line', 'normalize keeps text custom value');
assert(cfEntry[api.customKey('访问口令')] === 'p\\ss|word', 'normalize keeps secret custom value');
// Encode/decode round-trip (must produce real control chars, not literal \n).
const cfRaw = 'line1\nline2\rback\\slash';
assert(api.decodeCustomText(api.encodeCustomText(cfRaw)) === cfRaw, 'custom text encode/decode round-trip');
// CSV: one 自定义字段 column with 名称: 值 lines; lossless back.
const cfCsv = api.buildCsv([cfEntry]);
assert(cfCsv.indexOf('自定义字段') !== -1, 'CSV has one 自定义字段 column');
assert(cfCsv.indexOf('访问口令（密钥）') !== -1, 'CSV marks secret custom field with （密钥）');
eqEntries(api.parseCsv(cfCsv), [cfEntry], 'csv round-trip with custom fields');
assert(api.parseImport(cfCsv).fmt === 'csv', 'csv with custom fields auto-detect');
// Markdown: readable rows plus lossless comment.
const cfMd = api.buildMarkdown([cfEntry]);
assert(cfMd.indexOf('| 账号 | hello, world<br>second line |') !== -1, 'markdown card shows text custom field');
const cfSecretLabel = '| 访问口令（密钥） |';
const cfEscapedTail = String.raw`\|word |`;
assert(cfMd.indexOf(cfSecretLabel) !== -1 && cfMd.indexOf(cfEscapedTail) !== -1, 'markdown card shows secret custom field');
eqEntries(api.parseMarkdown(cfMd), [cfEntry], 'markdown round-trip with custom fields');
// Hand-edited card (comment removed) must still recover custom fields.
const cfStripped = cfMd.split('\n').filter((l) => l.indexOf('<!-- cv:') === -1).join('\n');
const cfHand = api.parseMarkdown(cfStripped);
assert(cfHand[0].customFields && cfHand[0].customFields.length === 2, 'hand-edited card recovers customFields definitions');
assert(cfHand[0][api.customKey('账号')] === 'hello, world\nsecond line', 'hand-edited card recovers custom text value');
// JSON backup.
eqEntries(api.parseBackup(JSON.stringify(api.buildBackup([cfEntry]))), [cfEntry], 'json round-trip with custom fields');
// Custom fields must not leak onto other categories.
const cfAcct = api.normalize({ id: 'id-cfacct', title: '普通账号', category: 'account',
  username: 'u', password: 'p', customFields: cfDefs, [api.customKey('账号')]: 'leak' });
assert(cfAcct.customFields === undefined, 'customFields stripped from non-other category');

console.log('\n== Card renders "other" custom fields without crashing ==');
{
  const fsrc = fs.readFileSync('client.js', 'utf8');
  const s0 = fsrc.indexOf('    var ICONS = {');
  const e0 = fsrc.indexOf('    function EditorModal(props) {', s0);
  if (s0 < 0 || e0 < 0) throw new Error('Icon/Field/Card markers not found');
  class VNode { constructor(tag, props, children) { this.tag = tag; this.props = props; this.children = children; } }
  function validate(c) {
    if (Array.isArray(c)) { c.forEach(validate); return; }
    if (c && typeof c === 'object' && Object.getPrototypeOf(c) === Object.prototype) {
      throw new Error('Objects are not valid as a React child');
    }
  }
  const fieldCalls = [];
  function h(tag, props, ...children) {
    children.forEach(validate);
    if (typeof tag === 'function') {
      if (tag.name === 'Field') fieldCalls.push(props || {});
      return tag(props || {}, ...children);
    }
    return new VNode(tag, props, children);
  }
  const OTHER_SCHEMA = [
    { key: 'title', label: 'fTitle', type: 'text' },
    { key: 'ownership', label: 'fOwnership', type: 'ownership' },
    { key: 'content', label: 'fContent', type: 'secretarea' },
    { key: 'accessPlugins', label: 'fAccessPlugins', type: 'access' },
    { key: 'notes', label: 'fNotes', type: 'textarea' },
    { key: 'customFields', label: 'fCustomFields', type: 'custom' },
  ];
  const render = new Function('h', 'CATEGORIES', 'schemaOf', 'MASK', 'looksLikeUrl', 'pluginLabel', 'isSecretField', 'isMultilineField',
    fsrc.slice(s0, e0) + '\nreturn { Field, Card };'
  )(h,
    [{ k: 'account', label: 'catAccount' }, { k: 'other', label: 'catOther' }],
    (cat) => OTHER_SCHEMA,
    '••••••••', () => false, (id) => id,
    (f) => f.type === 'secret' || f.type === 'secretarea',
    (f) => f.type === 'textarea' || f.type === 'secretarea'
  );
  let err = null;
  try {
    render.Card({
      entry: { id: 'x', title: '测试', category: 'other',
        customFields: [{ key: 'cf_test', name: '测试字段', type: 'text' }], cf_test: '值' },
      t: (k) => k, entries: [], revealed: false,
      onToggle() {}, onCopy() {}, onCopyAll() {}, onVisit() {}, onGo() {}, onEdit() {}, onDelete() {}
    });
  } catch (e) { err = e; }
  assert(!err, 'Card renders an "other" entry with custom fields (no crash)' + (err ? ' -> ' + err.message : ''));
  assert(fieldCalls.some((x) => x.value === '值'), 'custom field value is rendered by the dedicated block');
  assert(fieldCalls.every((x) => !Array.isArray(x.value)), 'no definition array is ever passed as a field value');
}


console.log('\n== EditorModal renders "other" custom field controls ==');
{
  const fsrc = fs.readFileSync('client.js', 'utf8');
  const s0 = fsrc.indexOf('    function EditorModal(props) {');
  const e0 = fsrc.indexOf('    function ResetModal(props) {', s0);
  if (s0 < 0 || e0 < 0) throw new Error('EditorModal/ResetModal markers not found');
  class VNode { constructor(tag, props, children) { this.tag = tag; this.props = props; this.children = children; } }
  function validate(c) {
    if (Array.isArray(c)) { c.forEach(validate); return; }
    if (c && typeof c === 'object' && Object.getPrototypeOf(c) === Object.prototype &&
        !(c instanceof VNode)) throw new Error('Objects are not valid as a React child');
  }
  function h(tag, props, ...children) {
    children.forEach(validate);
    if (typeof tag === 'function') { try { return tag(props || {}, ...children); } catch (e) { throw e; } }
    return new VNode(tag, props, children);
  }
  const st = () => ['', () => {}];
  const refs = () => ({ current: null });
  const OTHER_SCHEMA = [
    { key: 'title', label: 'fTitle', type: 'text', required: true },
    { key: 'ownership', label: 'fOwnership', type: 'ownership' },
    { key: 'content', label: 'fContent', type: 'secretarea' },
    { key: 'accessPlugins', label: 'fAccessPlugins', type: 'access' },
    { key: 'notes', label: 'fNotes', type: 'textarea' },
    { key: 'customFields', label: 'fCustomFields', type: 'custom' },
  ];
  const d = { id: '', title: '测试', category: 'other', content: '', notes: '',
    ownership: 'personal', links: [], accessPlugins: [],
    customFields: [{ key: 'cf_text', name: '文本字段', type: 'text' }, { key: 'cf_sec', name: '密钥字段', type: 'secret' }],
    cf_text: 'abc', cf_sec: 'xyz' };
  const render = new Function('h', 'useState', 'useRef', 'useEffect', 'document', 'CATEGORIES',
    'schemaOf', 'isSecretField', 'isMultilineField', 'customKey', 'linkCandidates',
    'pruneLinksForOwnership', 'registeredPlugins', 'samePlugin', 'SecretInput',
    fsrc.slice(s0, e0) + '\nreturn EditorModal;'
  )(h, (init) => [init === true ? true : (init || ''), () => {}], refs, () => {},
    { addEventListener() {}, removeEventListener() {} },
    [{ k: 'account', label: 'catAccount', hint: 'h' }, { k: 'other', label: 'catOther', hint: 'h' }],
    () => OTHER_SCHEMA, (f) => f.type === 'secret' || f.type === 'secretarea',
    (f) => f.type === 'textarea', (n) => 'cf_' + String(n).trim(), () => [], () => [], () => [], () => false,
    function SecretInput(props) { return h('div', null, h('input', { value: props.value })); }
  );
  let err = null;
  try {
    render({ draft: d, t: (k) => k, onChange: () => {}, onSave: () => {}, onCancel: () => {},
      entries: [], titleKey: 'editTitle' });
  } catch (e) { err = e; }
  assert(!err, 'EditorModal renders "other" draft with custom fields (no crash)' + (err ? ' -> ' + err.message : ''));
}

console.log('\n' + (failures === 0 ? 'ALL PASS' : failures + ' FAILURES'));
process.exit(failures === 0 ? 0 : 1);
