import type {CastellanClient} from '../castellan/client.js';
import {resolveServices} from '../castellan/resolve.js';
import type {ServiceStatus} from '../castellan/types.js';
import * as gh from '../ghAnnotations.js';
import {c, colorServiceState, shortDigest} from '../theme.js';

const TAG = c.accent('[castellan]');

export type StatusOptions = {
    client: CastellanClient;
    serviceQueries: string[];
};

/** One-shot /v1/status dump. */
export async function runStatus(opts: StatusOptions): Promise<number> {

    const status = await fetchStatus(opts.client);

    if (!status) return 1;

    const services = opts.serviceQueries.length > 0
        ? selectServices(status.services, opts.serviceQueries)
        : status.services;

    if (!services) return 1;

    if (status.paused) {

        console.log(`${TAG} ${c.warning('Castellan polling is paused')}`);

    }

    if (services.length === 0) {

        console.log(`${TAG} ${c.muted('No managed services')}`);
        return 0;

    }

    console.log(`${c.primary('==>')} Castellan status (${services.length})`);

    for (const service of services) printService(service);

    return 0;

}

/** Castellan's status, or null after reporting that it is unreachable. */
async function fetchStatus(client: CastellanClient): Promise<{paused: boolean; services: ServiceStatus[]} | null> {

    try {

        await client.health();
        const status = await client.status();

        return {paused: status.paused, services: status.services};

    } catch (err) {

        const msg = err instanceof Error ? err.message : String(err);

        gh.error(msg, {title: 'castellan-cli: Castellan unreachable'});
        console.error(c.error(msg));
        return null;

    }

}

/** The services the queries name, or null after reporting an ambiguous or unknown query. */
function selectServices(services: ServiceStatus[], queries: string[]): ServiceStatus[] | null {

    let resolved;

    try {

        resolved = resolveServices(services, queries);

    } catch (err) {

        const msg = err instanceof Error ? err.message : String(err);

        gh.error(msg, {title: 'castellan-cli: ambiguous service'});
        console.error(c.error(msg));
        return null;

    }

    if (resolved.missing.length > 0) {

        const known = services.map((service) => service.name).sort().join(', ') || '(none)';
        const msg = `Unknown Castellan service(s): ${resolved.missing.join(', ')}. Known: ${known}`;

        gh.error(msg, {title: 'castellan-cli: service not found'});
        console.error(c.error(msg));
        return null;

    }

    return resolved.resolved;

}

function printService(service: ServiceStatus): void {

    const desired =
        service.desiredDigest && service.desiredDigest !== service.currentDigest
            ? ` ${c.muted('→')} ${c.dim(shortDigest(service.desiredDigest))}`
            : '';

    console.log(
        `${TAG} ${c.fg(service.name)} ${colorServiceState(service.state)} `
        + `${c.muted(`${service.repository}:${service.tag}`)} `
        + `${c.dim(shortDigest(service.currentDigest))}${desired}`,
    );

    if (service.lastError) {

        console.log(`  ${c.error(service.lastError)}`);

    }

}
