#!/usr/local/lib/board-event-relay/node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createConnection } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';

const unit = 'picard-openai-pilot.service';
const controlSocket = '/run/picard-openai-control/control.sock';
const configRoot = '/var/lib/picard-openai-pilot/config';
const markerDirectory = '/var/lib/picard-openai-pilot/state/markers';
const override = `/etc/systemd/system/${unit}.d/80-credit-evidence.conf`;
const cap = 5_000_000;
const day = 86_400_000;
const digest = data => createHash('sha256').update(data).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const systemctl = (...args) => execFileSync('/usr/bin/systemctl', args, { encoding: 'utf8', timeout: 22_000 }).trim();

function requireState(condition, message) {
  if (!condition) throw new Error(message);
}

function control(action) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(controlSocket);
    let response = '';
    socket.setEncoding('utf8');
    socket.setTimeout(2500, () => socket.destroy(new Error('Pilot control request timed out')));
    socket.once('error', reject);
    socket.once('connect', () => socket.write(JSON.stringify({ v: 1, action }) + '\n'));
    socket.on('data', text => { response += text; });
    socket.once('end', () => {
      try { resolve(JSON.parse(response)); } catch (error) { reject(error); }
    });
  });
}

function readEnvironment() {
  const files = systemctl('show', '-p', 'EnvironmentFiles', '--value', unit)
    .split(/\s+/).filter(value => value.startsWith('/'));
  requireState(files.length > 0 && files.every(file => fs.realpathSync(file).startsWith(configRoot + '/')),
    'Unexpected pilot environment path');
  const settings = {};
  for (const file of files) {
    for (const line of fs.readFileSync(file, 'utf8').trimEnd().split('\n')) {
      const assignment = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
      requireState(assignment, 'Unexpected pilot environment format');
      const value = assignment[2];
      requireState(value.startsWith('"') || /^[^\s"\\]*$/.test(value), 'Unexpected pilot environment value format');
      settings[assignment[1]] = value.startsWith('"') ? JSON.parse(value) : value;
    }
  }
  return settings;
}

function idle(health) {
  return health.serviceReady && health.resultRecoveryReady && !health.busy && health.unresolvedInvoking === 0
    && Object.keys(health.ledgerStateCounts).every(state => ['blocked', 'completed', 'failed', 'cancelled'].includes(state));
}

async function waitForService(releaseHash, needsProvider) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const health = await control('health').catch(() => null);
    if (health?.releaseHash === releaseHash && health.serviceReady && health.resultRecoveryReady
        && (!needsProvider || health.providerReady)) return health;
    await setTimeout(400);
  }
  throw new Error('Pilot did not return to service');
}

function writeProtected(file, data, gid) {
  fs.writeFileSync(file, data, { flag: 'wx', mode: 0o640, flush: true });
  fs.chownSync(file, 0, gid);
  execFileSync('/usr/sbin/restorecon', [file], { timeout: 10_000 });
}

// The CLI receives billing observations. The socket never accepts observations,
// authority to change project limits, files, commands, or caller-selected URLs.
const spendFile = path.join(configRoot, 'project-spend.json');
const reject = code => { throw Object.assign(Error('Change refused'), {reason:code}); };
const fields = (obj,names) => obj && Object.keys(obj).sort().join(',') === names;
const safeAmount = n => Number.isSafeInteger(n) && n >= 0;

function adminInput() {
  const bytes = Buffer.alloc(1537);
  let n = 0;
  while (n < bytes.length) {
    const read = fs.readSync(0,bytes,n,bytes.length-n,null);
    if (!read) break;
    n += read;
  }
  requireState(n > 0 && n < bytes.length, 'Invalid input');
  return JSON.parse(bytes.toString('utf8',0,n));
}

export function adminStatus({current, markerNames, health, keyUpdatedAt, spend, now}) {
  const reserved = markerNames.filter(name => /^groq-once-.+\.consumed$/.test(name)).length * 25000;
  const trustedSpend = spend?.projectId === current.projectId && spend.organizationId === current.organizationId &&
    safeAmount(spend.spendMicros) && safeAmount(spend.spendAt) && spend.spendAt <= now;
  const revision = digest(JSON.stringify([current,markerNames]));
  const fresh = current.verifiedAt <= now && now + 30000 < Math.min(current.creditExpiresAt,current.verifiedAt+day);
  const clean = markerNames.every(name => /^groq-once-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.consumed$/.test(name));
  return {v:1,revision,keyUpdatedAt,ready:health.providerReady===true && fresh,
    editable:!!(clean && fresh && idle(health) && !health.draining && reserved < cap),
    creditBalanceMicros:current.creditBalanceMicros, verifiedAt:current.verifiedAt, creditExpiresAt:current.creditExpiresAt,
    budgetMicros:current.budgetMicros, reservedMicros:reserved,
    spendMicros:trustedSpend ? spend.spendMicros : null, spendAt:trustedSpend ? spend.spendAt : null};
}

export async function planChange(input, status, current, request=fetch) {
  if (!input || input.revision !== status.revision) reject('changed');
  if (!status.editable || input.confirm !== true) reject('stopped');
  if (input.action === 'limit' && fields(input,'action,budgetMicros,confirm,revision')) {
    const limit = input.budgetMicros;
    if (!safeAmount(limit) || limit % 10000 || limit > cap || limit < 30000 || limit < status.reservedMicros) reject('insufficient');
    if (limit === current.budgetMicros) reject('unchanged');
    return {budgetMicros:limit};
  }
  if (input.action !== 'key' || !fields(input,'action,confirm,key,revision') ||
      typeof input.key !== 'string' || !/^sk-proj-[A-Za-z0-9_-]{16,500}$/.test(input.key)) reject('invalid_key');
  const keySha256 = digest(input.key);
  if (keySha256 === current.keySha256) reject('same_key');
  // Metadata only. Never call Responses, follow a redirect or echo upstream data.
  try {
    const response = await request('https://api.openai.com/v1/models/'+encodeURIComponent(current.model), {
      method:'GET', redirect:'error', signal:AbortSignal.timeout(7500),
      headers:{Authorization:'Bearer '+input.key,'OpenAI-Organization':current.organizationId,'OpenAI-Project':current.projectId}
    });
    if (response.status !== 200) { await response.body?.cancel(); reject('invalid_key'); }
    const model = await response.json();
    if (model.id !== current.model || model.object !== 'model') reject('invalid_key');
  } catch { reject('invalid_key'); }
  return {keySha256};
}

export async function withRollback(apply, restore) {
  try { await apply(); }
  catch { await restore(); reject('rollback'); }
}

async function main(mode) {
  const admin = mode === 'admin';
  requireState(process.getuid() === 0 && ['status','check','apply','apply-now','admin'].includes(mode),'Unknown operation');
  const input = admin ? adminInput() : null;
  const before = await control('health');
  requireState(before.updateReady && /^[a-f0-9]{64}$/.test(before.releaseHash),'Unverified pilot runtime');
  const settings = readEnvironment();
  const current = readJson(settings.OPENAI_CREDIT_ENROLLMENT_FILE);
  const markers = () => fs.readdirSync(markerDirectory).sort();
  const markerNames = markers();
  requireState(current.budgetMicros <= cap && current.budgetMicros >= 25000 && current.noPaidFallback === true &&
    settings.BRIDGE_PROVIDER === 'openai' && settings.OPENAI_PILOT_MARKER_DIRECTORY === markerDirectory,'Unexpected pilot configuration');
  const readStatus = (enrollment,health,keyFile) => adminStatus({current:enrollment,markerNames:markers(),health,
    spend:fs.existsSync(spendFile)?readJson(spendFile):null,keyUpdatedAt:Math.floor(fs.statSync(keyFile).mtimeMs),now:Date.now()});
  const report = (outcome, evidence = current, health = before) => console.log(JSON.stringify({
    outcome, capUsd:evidence.budgetMicros/1e6, projectCapUsd:5, reservedUsd:markerNames.length*25000/1e6,
    verifiedAt:new Date(evidence.verifiedAt).toISOString(),
    refreshBefore:new Date(Math.min(evidence.verifiedAt+day,evidence.creditExpiresAt)).toISOString(),
    grantExpiresAt:new Date(evidence.creditExpiresAt).toISOString(),providerReady:health.providerReady
  }));
  if (mode === 'status') return report('status');
  const now = Date.now();
  const observation = admin ? current : JSON.parse(fs.readFileSync(0,'utf8'));
  const {verifiedAt,creditExpiresAt,creditBalanceMicros} = observation;
  if (!admin) {
    requireState(observation.v === 1 && observation.projectId === current.projectId && observation.organizationId === current.organizationId
      && observation.projectLimitEnforced === true && observation.projectCapMicros === cap && observation.autoReloadOff === true,
      'Current organization, project limit and auto-reload settings must be verified');
    requireState([verifiedAt, creditExpiresAt, creditBalanceMicros].every(Number.isSafeInteger)
      && verifiedAt <= now && now - verifiedAt <= 15 * 60_000 && verifiedAt > current.verifiedAt
      && creditBalanceMicros >= cap && creditExpiresAt > now + 30_000, 'Fresh, sufficient promotional credit is required');
  }
  const release = `/usr/local/lib/board-event-relay/releases/${before.releaseHash}`;
  const { canonical } = await import(`${release}/src/protocol.mjs`);
  const { validOpenaiEnrollment, openaiCreditEvidenceCurrent } = await import(`${release}/src/admission-enrollment.mjs`);
  const { admissionConfigurationDigest } = await import(`${release}/src/admission-runtime.mjs`);
  const { loadOracleConfig } = await import(`${release}/src/oracle-service.mjs`);
  const oldID = digest(canonical(current));
  const baseline = readJson(settings.BRIDGE_ADMISSION_LEGACY_BASELINE_FILE);
  const policy = readJson(settings.BRIDGE_ADMISSION_CATALOGUE_FILE);
  requireState(validOpenaiEnrollment(current) && baseline.enrollmentId === oldID && baseline.rows.length === 0
    && policy.catalogue.enrollmentId === oldID && policy.catalogue.entries.length === 0
    && policy.configurationSha256 === admissionConfigurationDigest({ config: loadOracleConfig(settings),
      enrollmentId: oldID, keySha256: current.keySha256, markerDirectory }), 'Pilot policy differs from the expected configuration');
  requireState(digest(fs.readFileSync(settings.OPENAI_API_KEY_FILE,'utf8').trim())===current.keySha256,
    'Project key does not match enrollment');
  const status = readStatus(current,before,settings.OPENAI_API_KEY_FILE);
  if (admin && fields(input,'action') && input.action==='status') return console.log(JSON.stringify(status));
  const changes = admin ? await planChange(input,status,current) : {};
  requireState(markerNames.length < 200 && markerNames.every(name => /^groq-once-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.consumed$/.test(name)),
    'Pilot reservations are exhausted or require review');
  const enrollment = { ...current, ...changes, verifiedAt, creditExpiresAt, creditBalanceMicros, enrolledAt: now,
    evidenceRef: admin ? current.evidenceRef : 'OpenAI Platform Credit grants, Billing overview, and Picard Relay project Limits checked ' + new Date(verifiedAt).toISOString() };
  requireState(validOpenaiEnrollment(enrollment) && openaiCreditEvidenceCurrent(enrollment, Date.now(), 30_000), 'Invalid replacement credit evidence');
  if (mode === 'check') return report('observation-valid');
  const gid = fs.statSync(configRoot).gid;
  if (!admin && observation.projectSpendMicros !== undefined) {
    requireState(safeAmount(observation.projectSpendMicros),'Invalid spending observation');
    const file = spendFile+'.'+process.pid;
    writeProtected(file,JSON.stringify({organizationId:current.organizationId,projectId:current.projectId,
      spendMicros:observation.projectSpendMicros,spendAt:verifiedAt})+'\n',gid);
    fs.renameSync(file,spendFile);
  }
  if (mode === 'apply' && before.providerReady && current.creditExpiresAt === creditExpiresAt
      && current.creditBalanceMicros === creditBalanceMicros && now - current.verifiedAt < day / 2) return report('still-current');
  if (!idle(before) || before.draining) reject('busy');
  const staged = fs.mkdtempSync(`${configRoot}/credit-${verifiedAt}-`);
  fs.chownSync(staged, 0, gid);
  fs.chmodSync(staged, 0o750);
  execFileSync('/usr/sbin/restorecon', [staged], { timeout: 10_000 });
  const enrollmentId = digest(canonical(enrollment));
  const baselineText = canonical({ ...baseline, enrollmentId, observedAt: now }) + '\n';
  const overrides = {
    OPENAI_CREDIT_ENROLLMENT_FILE: path.join(staged, 'enrollment.json'),
    BRIDGE_ADMISSION_LEGACY_BASELINE_FILE: path.join(staged, 'baseline.json'),
    BRIDGE_ADMISSION_LEGACY_BASELINE_SHA256: digest(baselineText),
    BRIDGE_ADMISSION_CATALOGUE_FILE: path.join(staged, 'catalogue.json'),
  };
  // Every later credit refresh carries forward the current key and local ceiling.
  overrides.OPENAI_API_KEY_FILE = settings.OPENAI_API_KEY_FILE;
  if (changes.keySha256) {
    overrides.OPENAI_API_KEY_FILE = path.join(staged,'project.key');
    writeProtected(overrides.OPENAI_API_KEY_FILE,input.key+'\n',gid);
  }
  const updated = { ...settings, ...overrides };
  const configurationSha256 = admissionConfigurationDigest({ config: loadOracleConfig(updated), enrollmentId,
    keySha256: enrollment.keySha256, markerDirectory });
  const catalogue = { ...policy.catalogue, enrollmentId, notBefore: now, expiresAt: Math.min(verifiedAt + day, creditExpiresAt) };
  writeProtected(overrides.OPENAI_CREDIT_ENROLLMENT_FILE, canonical(enrollment) + '\n', gid);
  writeProtected(overrides.BRIDGE_ADMISSION_LEGACY_BASELINE_FILE, baselineText, gid);
  writeProtected(overrides.BRIDGE_ADMISSION_CATALOGUE_FILE, canonical({ v: 1, catalogue, costEnrollment: enrollment, configurationSha256 }) + '\n', gid);
  const envFile = path.join(staged, 'evidence.env');
  writeProtected(envFile, Object.entries(overrides).map(([k, v]) => `${k}=${JSON.stringify(v)}\n`).join(''), gid);

  const previous = fs.existsSync(override) ? fs.readFileSync(override, 'utf8') : null;
  const pending = `${override}.${process.pid}.staged`;
  fs.writeFileSync(pending, `[Service]\nEnvironmentFile=${envFile}\n`, { flag: 'wx', mode: 0o644, flush: true });
  execFileSync('/usr/sbin/restorecon', [pending], { timeout: 10_000 });
  const drained = await control('drain');
  if (!idle(drained) || JSON.stringify(markers())!==JSON.stringify(markerNames)) {
    for (let attempt = 0; attempt < 20 && (await control('health')).busy; attempt++) await setTimeout(1000);
    requireState(!(await control('health')).busy, 'Pilot did not finish draining');
    systemctl('restart', unit);
    reject('busy');
  }
  let after;
  await withRollback(async () => {
    fs.renameSync(pending, override);
    systemctl('daemon-reload');
    systemctl('restart', unit);
    const hasRoom = status.reservedMicros + 25000 <= enrollment.budgetMicros;
    after = await waitForService(before.releaseHash, hasRoom);
    requireState(after.providerReady === hasRoom && readEnvironment().OPENAI_CREDIT_ENROLLMENT_FILE === overrides.OPENAI_CREDIT_ENROLLMENT_FILE,
      'Changed configuration not active');
  }, async () => {
    if (previous === null) fs.rmSync(override, { force: true });
    else {
      fs.writeFileSync(`${pending}.rollback`, previous, { flag: 'wx', mode: 0o644, flush: true });
      fs.renameSync(`${pending}.rollback`, override);
      execFileSync('/usr/sbin/restorecon', [override], { timeout: 10_000 });
    }
    systemctl('daemon-reload');
    systemctl('restart', unit);
    await waitForService(before.releaseHash, false);
  });
  if (admin) return console.log(JSON.stringify(readStatus(enrollment,after,overrides.OPENAI_API_KEY_FILE)));
  report('refreshed', enrollment, after);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  main(mode).catch(error => {
    if (mode==='admin') console.log(JSON.stringify({error:error.reason??'unknown'}));
    else { console.error(error.reason??'Could not verify or refresh the pilot'); process.exitCode=1; }
  });
}
