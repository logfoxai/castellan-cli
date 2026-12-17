// Watch mode for Castellan rollouts:
//
//   1. Resolve services via Castellan /v1/status
//   2. Optionally ask Castellan to check registries
//   3. Poll status + history; print friendly progress
//   4. Exit 0 when watched services settle on a new digest; 1 on failure/timeout

import {CastellanClient} from '../castellan/client.js';
import {resolveServices} from '../castellan/resolve.js';
import type {DeploymentEvent, ServiceState, ServiceStatus} from '../castellan/types.js';
import * as gh from '../ghAnnotations.js';
import {c, colorServiceState, shortDigest} from '../theme.js';
import {
    evaluateRollout,
    initialWatchState,
    noteEvents,
    noteStatus,
    type RolloutWatchState,
} from './rollout.js';
import {
    digestTransition,
    eventEmoji,
    formatDuration,
    formatWatchHeartbeat,
    stateEmoji,
} from './watchFormat.js';

const DEFAULT_POLL_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 15 * 60_000;

export type WatchOptions = {
    client: CastellanClient;
    serviceQueries: string[];
    forceCheck: boolean;
    pollMs?: number;
    timeoutMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    /** Override for tests — defaults to process.stdout.isTTY. */
    isTTY?: boolean;
};

type WatchIo = {
    progress: ReturnType<typeof createProgressWriter>;
    log: (...args: unknown[]) => void;
    logError: (...args: unknown[]) => void;
};

/** One watch run: its clock, what it has seen, and what it has printed. */
type WatchSession = {
    opts: WatchOptions;
    io: WatchIo;
    pollMs: number;
    timeoutMs: number;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    startedAt: number;
    watchedNames: Set<string>;
    seenEventKeys: Set<string>;
    historySeeded: boolean;
    lastStates: Record<string, ServiceState>;
    watch: RolloutWatchState;
    heartbeatTick: number;
};

export async function runWatch(opts: WatchOptions): Promise<number> {

    const now = opts.now ?? Date.now;
    const startedAt = now();
    const io = createWatchIo(opts.isTTY ?? Boolean(process.stdout.isTTY));

    io.log(`🔎 Watching ${c.fg(opts.serviceQueries.join(', '))}`);

    const watched = await resolveWatched(opts, io);

    if (!watched) return 1;
    printWatched(watched, io);

    const session = createSession(opts, io, watched, startedAt);

    await seedHistory(session);
    if (!await startRegistryCheck(session)) return 1;

    const onSigint = (): void => {

        io.progress.clear();
        process.exit(130);

    };

    process.on('SIGINT', onSigint);

    while (true) {

        const exitCode = await pollOnce(session, onSigint);

        if (exitCode !== null) return exitCode;

    }

}

function createWatchIo(isTTY: boolean): WatchIo {

    const progress = createProgressWriter(isTTY);

    return {
        progress,
        log: (...args: unknown[]): void => {

            progress.clear();
            console.log(...args);

        },
        logError: (...args: unknown[]): void => {

            progress.clear();
            console.error(...args);

        },
    };

}

function createSession(
    opts: WatchOptions,
    io: WatchIo,
    watched: ServiceStatus[],
    startedAt: number,
): WatchSession {

    return {
        opts,
        io,
        pollMs: opts.pollMs ?? DEFAULT_POLL_MS,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        now: opts.now ?? Date.now,
        sleep: opts.sleep ?? defaultSleep,
        startedAt,
        watchedNames: new Set(watched.map((service) => service.name)),
        seenEventKeys: new Set<string>(),
        historySeeded: false,
        lastStates: Object.fromEntries(watched.map((service) => [service.name, service.state])),
        watch: initialWatchState(watched),
        heartbeatTick: 0,
    };

}

/** The services to watch, or null after reporting why Castellan could not name them. */
async function resolveWatched(opts: WatchOptions, io: WatchIo): Promise<ServiceStatus[] | null> {

    let status;

    try {

        await opts.client.health();
        status = await opts.client.status();

    } catch (err) {

        const msg = err instanceof Error ? err.message : String(err);

        gh.error(msg, {title: 'castellan: Castellan unreachable'});
        io.logError(`❌ ${c.error(msg)}`);
        return null;

    }

    if (status.paused) {

        io.log(`⚠️  ${c.warning('Castellan polling is paused — updates may still run')}`);

    }

    return resolveQueries(status.services, opts.serviceQueries, io);

}

function resolveQueries(services: ServiceStatus[], queries: string[], io: WatchIo): ServiceStatus[] | null {

    let resolved;

    try {

        resolved = resolveServices(services, queries);

    } catch (err) {

        const msg = err instanceof Error ? err.message : String(err);

        gh.error(msg, {title: 'castellan: ambiguous service'});
        io.logError(`❌ ${c.error(msg)}`);
        return null;

    }

    if (resolved.missing.length > 0) {

        const known = services.map((service) => service.name).sort().join(', ') || '(none)';
        const msg = `Unknown service(s): ${resolved.missing.join(', ')}. Known: ${known}`;

        gh.error(msg, {title: 'castellan: service not found'});
        io.logError(`❌ ${c.error(msg)}`);
        return null;

    }

    return resolved.resolved;

}

function printWatched(watched: ServiceStatus[], io: WatchIo): void {

    for (const service of watched) {

        io.log(
            `${stateEmoji(service.state)} ${c.fg(service.name)} `
            + `${colorServiceState(service.state)} `
            + `${c.muted(`${service.repository}:${service.tag}`)} `
            + `${c.dim(shortDigest(service.currentDigest))}`,
        );

    }

}

/** Seed seen events so we only stream fresh ones after watch start. */
async function seedHistory(session: WatchSession): Promise<void> {

    try {

        const history = await session.opts.client.history();

        for (const event of history.events) {

            session.seenEventKeys.add(eventKey(event));

        }

        session.historySeeded = true;

    } catch (err) {

        const msg = err instanceof Error ? err.message : String(err);

        session.io.logError(`⚠️  ${c.warning(`Couldn't load history yet: ${msg} — will retry`)}`);

    }

}

/** Ask Castellan to check registries when requested. False after reporting that the check failed. */
async function startRegistryCheck({opts, io}: WatchSession): Promise<boolean> {

    if (!opts.forceCheck) {

        io.log(`👀 Watching for changes ${c.dim('(skipped registry check)')}`);
        return true;

    }

    io.log('🔄 Checking registry for updates…');

    try {

        await opts.client.forceCheck();
        io.log('✓ Check started — waiting for rollout');
        return true;

    } catch (err) {

        const msg = err instanceof Error ? err.message : String(err);

        gh.error(msg, {title: 'castellan: check failed'});
        io.logError(`❌ ${c.error(msg)}`);
        return false;

    }

}

/** One poll of the watch loop. Returns the exit code once the watch is over, null to keep polling. */
async function pollOnce(session: WatchSession, onSigint: () => void): Promise<number | null> {

    if (session.now() - session.startedAt > session.timeoutMs) {

        const msg = `Timed out after ${formatDuration(session.timeoutMs)} waiting for rollout`;

        gh.error(msg, {title: 'castellan: timeout'});
        session.io.logError(`❌ ${c.error(msg)}`);
        return 1;

    }

    const polled = await fetchPoll(session);

    if (polled) {

        const exitCode = applyPoll(session, polled, onSigint);

        if (exitCode !== null) return exitCode;

    }

    await session.sleep(session.pollMs);
    return null;

}

/** Watched services' status and recent history, or null after reporting a lost connection. */
async function fetchPoll(
    session: WatchSession,
): Promise<{services: ServiceStatus[]; events: DeploymentEvent[]} | null> {

    try {

        const [statusResp, historyResp] = await Promise.all([
            session.opts.client.status(),
            session.opts.client.history(),
        ]);

        return {
            services: statusResp.services.filter((service) => session.watchedNames.has(service.name)),
            events: historyResp.events,
        };

    } catch (err) {

        const msg = err instanceof Error ? err.message : String(err);

        session.io.logError(`⚠️  ${c.warning(`Lost connection: ${msg} — retrying…`)}`);
        return null;

    }

}

function applyPoll(
    session: WatchSession,
    {services, events}: {services: ServiceStatus[]; events: DeploymentEvent[]},
    onSigint: () => void,
): number | null {

    // If the initial history seed failed, ignore only pre-watch events.
    // Events that landed during the gap (e.g. forceCheck deploy/failure)
    // stay unseen so noteEvents can apply them.
    if (!session.historySeeded) {

        seedRecoveredHistory(events, session.startedAt, session.seenEventKeys);
        session.historySeeded = true;

    }

    const fresh = logFreshEvents(session, events);

    session.watch = noteEvents(session.watch, fresh, session.watchedNames);
    session.watch = noteStatus(session.watch, services);

    const printedActivity = logStateChanges(session, services) || fresh.length > 0;
    const outcome = evaluateRollout(session.watch, services);

    if (outcome.kind === 'pending') {

        if (!printedActivity) showHeartbeat(session, services);
        return null;

    }

    process.off('SIGINT', onSigint);
    if (outcome.kind === 'failure') return reportFailure(session, outcome.reason);

    return reportSuccess(session, services);

}

/** Print and mark seen the watched services' events not seen yet, oldest first. */
function logFreshEvents(session: WatchSession, events: DeploymentEvent[]): DeploymentEvent[] {

    const fresh = events
        .filter((event) => session.watchedNames.has(event.service) && !session.seenEventKeys.has(eventKey(event)))
        .sort((a, b) => a.at.localeCompare(b.at));

    for (const event of fresh) {

        session.seenEventKeys.add(eventKey(event));
        session.io.log(`${eventEmoji(event.type)} ${c.fg(event.service)} ${colorEventMessage(event)}`);

    }

    return fresh;

}

/** Print services whose state changed since the last poll. True if any did. */
function logStateChanges(session: WatchSession, services: ServiceStatus[]): boolean {

    let changed = false;

    for (const service of services) {

        const prev = session.lastStates[service.name];

        if (prev !== service.state) {

            session.io.log(
                `${stateEmoji(service.state)} ${c.fg(service.name)} `
                + `${colorServiceState(service.state)} `
                + `${c.dim(digestTransition(service.currentDigest, service.desiredDigest))}`,
            );
            session.lastStates[service.name] = service.state;
            changed = true;

        }

    }

    return changed;

}

function reportSuccess(session: WatchSession, services: ServiceStatus[]): number {

    const elapsed = formatDuration(session.now() - session.startedAt);

    session.io.log(`✅ Healthy in ${c.success(elapsed)}`);

    for (const service of services) {

        const baseline = session.watch.services[service.name]?.baselineDigest ?? null;

        session.io.log(`${c.fg(service.name)} ${c.dim(digestTransition(baseline, service.currentDigest))}`);

    }

    gh.notice(`Castellan rollout settled healthy in ${elapsed}`, {title: 'castellan'});
    return 0;

}

function reportFailure(session: WatchSession, reason: string): number {

    const elapsed = formatDuration(session.now() - session.startedAt);

    gh.error(reason, {title: 'castellan: rollout failed'});
    session.io.logError(`❌ ${c.error(reason)} ${c.dim(`(after ${elapsed})`)}`);
    return 1;

}

function showHeartbeat(session: WatchSession, services: ServiceStatus[]): void {

    const states = [...new Set(services.map((service) => service.state.toUpperCase()))];

    session.io.progress.show(c.dim(formatWatchHeartbeat({
        elapsedMs: session.now() - session.startedAt,
        timeoutMs: session.timeoutMs,
        states,
        tick: session.heartbeatTick,
    })));
    session.heartbeatTick += 1;

}

export function eventKey(event: DeploymentEvent): string {

    return `${event.at}|${event.type}|${event.service}|${event.message}`;

}

/** Mark only events older than watch start as seen (recovery after a failed seed). */
export function seedRecoveredHistory(
    events: DeploymentEvent[],
    watchStartedAtMs: number,
    seenEventKeys: Set<string>,
): void {

    const startedAtIso = new Date(watchStartedAtMs).toISOString();

    for (const event of events) {

        if (event.at < startedAtIso) {

            seenEventKeys.add(eventKey(event));

        }

    }

}

function colorEventMessage(event: DeploymentEvent): string {

    if (event.type === 'failure' || event.type === 'rollback') {

        return c.warning(event.message);

    }

    return c.muted(event.message);

}

function defaultSleep(ms: number): Promise<void> {

    return new Promise((resolve) => {

        setTimeout(resolve, ms);

    });

}

/** Same-line heartbeat on TTYs; newline heartbeats in CI logs. */
export function createProgressWriter(isTTY: boolean): {
    show: (line: string) => void;
    clear: () => void;
} {

    let active = false;

    return {
        show(line: string): void {

            if (isTTY) {

                process.stdout.write(`\r${line}\x1b[K`);
                active = true;
                return;

            }

            console.log(line);

        },
        clear(): void {

            if (active && isTTY) {

                process.stdout.write('\r\x1b[K');
                active = false;

            }

        },
    };

}
