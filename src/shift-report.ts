import { dueTime, iso, type PrivateShift, type Shift } from './shift-state.js';

export function summarizeShift(state: Shift) {
  const events = state.cycles.flatMap(c => c.events);
  const failures = events.filter(e => e.fingerprint);
  const reviews = state.cycles.flatMap(c => c.review ? [{ cycleId: c.cycleId, ...c.review }] : []);
  const calls = reviews.flatMap(r => r.calls);
  const repairs = reviews.flatMap(r => r.repair ? [{ cycleId: r.cycleId, incident: r.fingerprint, ...r.repair }] : []);
  const checks = state.cycles.flatMap(c => c.checks.map(check => ({ cycleId: c.cycleId, ...check })));
  const attempts = repairs.flatMap(r => r.attempts);
  const incidents = [...new Set(failures.map(e => e.fingerprint!))].map(fingerprint => {
    const occurrences = failures.filter(e => e.fingerprint === fingerprint);
    const history = reviews.filter(r => r.fingerprint === fingerprint);
    const verified = repairs.find(r => r.incident === fingerprint && r.digest);
    const unsafe = checks.some(c => c.fingerprint === fingerprint && c.outcome !== 'pass');
    let decision = 'Triage unresolved incident';
    if (verified) decision = 'Review verified local patch';
    if (unsafe) decision = 'Hold patch and investigate failed revalidation';
    return { fingerprint, count: occurrences.length, first: occurrences[0]!.timestamp, last: occurrences.at(-1)!.timestamp,
      classification: occurrences[0]!.observed, references: [...new Set(occurrences.map(e => e.ref))], history, decision };
  });
  const usage = { provider: state.config.mode === 'rehearse' ? 'offline' : 'omega-cli:openai',
    reviews: reviews.length, investigations: reviews.filter(r => r.receipts?.['case-001:investigation']).length,
    handoffs: reviews.filter(r => r.case?.handoff).length, calls,
    omegaCalls: calls.length, omegaRetries: calls.filter(c => c.retry !== 'none').length,
    workerAttempts: attempts.length, tirionDispatches: attempts.filter(a => a.dispatchedAt).length,
    workerRetries: attempts.filter(a => a.number > 1).length };
  const metrics = { events: events.length, unexpected: failures.length, incidents: incidents.length,
    duplicates: failures.length - incidents.length, verified: repairs.filter(r => r.digest).length,
    regressionChecks: checks.length, pending: incidents.length, completed: state.cycles.filter(c => c.events.length).length };
  return { reviews, repairs, checks, incidents, usage, metrics };
}

function duration(ms: number) {
  if (ms < 60_000) return `${Math.max(0, ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.floor(ms / 60_000) % 60}m ${Math.floor(ms / 1000) % 60}s`;
}
const count = (n: number, label: string) => `${n} ${label}${n === 1 ? '' : 's'}`;
const local = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'medium' });
const ist = (at: string) => `${local.format(new Date(at))} IST`;
const modeLabel = (state: Shift) => state.config.mode === 'shift' ? 'LIVE SHIFT' : `${state.config.mode.toUpperCase()} · NON-QUALIFYING`;

export function dashboard(state: PrivateShift) {
  const { metrics: m, usage: u } = summarizeShift(state);
  const { startedAt, finishedAt, config } = state;
  const elapsed = (finishedAt ? Date.parse(finishedAt) : Date.now()) - Date.parse(startedAt);
  const slot = state.active?.slot ?? state.cycles.at(-1)?.slot ?? 0;
  const next = finishedAt || slot >= config.scheduled ? 'none' : config.intervalMs ? iso(dueTime(state, slot + 1)) : 'immediate';
  let status = finishedAt ? 'FINISHED' : 'MONITORING';
  if (!finishedAt && state.interruptions.at(-1)?.action.startsWith('SIG')) status = 'INTERRUPTED';
  return [
    '\nNIGHTSHIFT COMMANDER  |  Autonomous Incident Operations',
    `${state.runId}  ·  ${modeLabel(state)}  ·  ${status}  ·  ${iso(Date.now())}`,
    `Start ${startedAt}  |  elapsed ${duration(elapsed)}  |  remaining ${duration(config.durationMs - elapsed)}`,
    `Cycle ${slot}/${config.scheduled}  |  events ${m.events}  |  unexpected ${m.unexpected}  |  unique ${m.incidents}  |  duplicates suppressed ${m.duplicates}`,
    `Investigations ${u.investigations}  |  repair attempts ${u.workerAttempts}  |  verified ${m.verified}  |  regression checks ${m.regressionChecks}  |  pending decisions ${m.pending}`,
    `Omega calls ${u.omegaCalls} (${u.omegaRetries} retries)  |  Tirion dispatches ${u.tirionDispatches}  |  next ${next}`,
  ].join('\n');
}

export function morningReport(state: Shift) {
  const { incidents, repairs, checks, metrics: m, usage: u, reviews } = summarizeShift(state);
  const end = state.finishedAt ?? state.cycles.at(-1)?.endedAt ?? state.startedAt;
  const risks = [
    ...state.cycles.flatMap(c => c.failure ? [`${c.cycleId}: ${c.failure}`] : []),
    ...reviews.flatMap(r => r.failure ? [`${r.cycleId}: ${r.failure}`] : []),
    ...u.calls.filter(c => c.result !== 'ok').map(c => `${c.id}: ${c.result}`),
    ...repairs.filter(r => !r.digest).map(r => `${r.cycleId}: ${r.status} — ${r.reason}`),
    ...checks.filter(c => c.outcome !== 'pass').map(c => `${c.cycleId}: ${c.outcome}`),
    ...state.interruptions.map(i => `${ist(i.timestamp)}: ${i.action} at slot ${i.slot}`),
  ];
  return [
    '# Good Morning, Pratik', '## Your Night Shift Incident Briefing', '',
    `**${modeLabel(state)}** · \`${state.runId}\` · ${state.finishedAt ? 'Finished' : 'In progress / interrupted'} · Git \`${state.gitSha}\``, '',
    '## Executive summary', '',
    `${m.completed}/${state.config.scheduled} cycles processed ${m.events} original HTTP deliveries. ${count(m.unexpected, 'unexpected outcome')} grouped into ${count(m.incidents, 'incident')}. Deduplication prevented ${count(m.duplicates, 'repeat case')}.`, '',
    `${count(m.verified, 'verified local repair')} · ${count(m.regressionChecks, 'fresh check')} · ${count(m.pending, 'pending decision')}. **No repair was applied, merged, pushed or deployed.**`, '',
    '## Decisions requiring human attention', '',
    ...(incidents.length ? [] : ['No incident decisions pending.']),
    ...incidents.map(i => `- ${i.decision}: \`${i.fingerprint}\`.`), '',
    '## Incident breakdown and root cause analysis', '',
    ...(incidents.length ? [] : ['No unexpected outcomes recorded.', '']),
    ...incidents.flatMap(i => [`### ${i.fingerprint}`, `${i.count} occurrences · ${ist(i.first)} – ${ist(i.last)} · ${i.classification.result} · ${i.references.join(', ')}`, '',
      ...i.history.map(r => `- ${r.cycleId} (${r.reason}, ${r.case?.status ?? 'unconfirmed'}): ${r.case?.investigation?.diagnosis ?? 'No validated diagnosis.'}`), '']),
    '## Autonomous repair and regression comparison', '',
    ...(repairs.length ? [] : ['No repair was attempted. There is no candidate comparison for this run.']),
    ...repairs.map(r => `- ${r.cycleId}: ${r.status}, ${count(r.attempts.length, 'attempt')}. Baseline ${r.baseline?.mismatches ?? '—'}/18 → candidate ${r.checks?.mismatches ?? '—'}/18. ${r.digest ? `[Patch](${r.incident}.patch) · SHA-256 \`${r.digest}\`` : 'No verified patch.'}`),
    ...checks.map(c => `- ${c.cycleId} · ${c.fingerprint}: ${c.before} → ${c.after ?? 'unknown'} fresh mismatches (${c.outcome}); invalid inputs preserved: ${c.invalidPreserved ? 'yes' : 'not confirmed'}.`), '',
    '## Agent collaboration', '',
    `${u.provider} · ${u.investigations} investigations, ${u.handoffs} native handoffs, ${u.omegaCalls} Omega calls including ${u.omegaRetries} retries, ${u.tirionDispatches} Tirion dispatches.`,
    ...reviews.map(r => {
      const decision = r.case?.recommendation;
      const action = decision?.decision === 'recommend' ? decision.correctiveAction : decision?.reason ?? 'No validated decision.';
      return `- ${ist(r.startedAt)} · ${r.cycleId}: ${r.case?.handoff ? 'Investigator → Repair Lead' : 'No confirmed handoff'} · ${action}`;
    }), '',
    '## Shift duration and activity timeline', '',
    `${ist(state.startedAt)} – ${ist(end)} · ${duration(Date.parse(end) - Date.parse(state.startedAt))}`, '',
    '| Cycle | Start (IST) | Duration | Deliveries | Unexpected |', '|---|---|---:|---:|---:|',
    ...state.cycles.map(c => `| ${c.cycleId} | ${ist(c.startedAt)} | ${duration(c.durationMs!)} | ${c.events.length} | ${c.events.filter(e => e.fingerprint).length} |`), '',
    '## Failures and unresolved risks', '', ...risks.map(r => `- ${r}`),
    '- Synthetic traffic is not production coverage. Check missing slots and qualification independently.', '',
    '## Recommended next actions', '', 'Review unresolved evidence and any patch digest before considering a separate change. Reproduce failed checks in isolation.', '',
    '## Supporting evidence', '', ...['shift-summary.json', 'cycles.jsonl', 'events.jsonl', 'incidents.json', 'repairs.json', 'verification.json', 'usage.json', 'run-verification.json'].map(f => `- [${f}](${f})`), '',
  ].join('\n');
}
