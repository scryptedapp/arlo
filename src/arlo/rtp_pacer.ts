import { performance } from 'node:perf_hooks';

import type { Logger } from './logging';

const LATEST_ARRIVAL_WINDOW_MS = 1_500;
const EARLIEST_ARRIVAL_WINDOW_MS = 10_000;
const MARGIN_MS = 10;
const MAX_SPREAD_MS = 750;
const MAX_HOLD_MS = MAX_SPREAD_MS + 50;
const OUTLIER_RESET_MS = 1_000;
const CATCH_UP = 0.1;
const TIMER_SLACK_MS = 2;
const STATS_INTERVAL_MS = 60_000;

interface Sample {
    at: number;
    transit: number;
}

interface QueuedPacket {
    due: number;
    arrived: number;
    packet: Buffer;
}

class PacedTrack {
    private queue: QueuedPacket[] = [];
    private offset?: number;
    private lastTimestamp?: number;
    private mediaMs = 0;
    private lastDue = -Infinity;
    private outliersSince?: number;
    private latestArrivals: Sample[] = [];
    private earliestArrivals: Sample[] = [];

    constructor(private clockRate: number) { }

    get spread(): number {
        return this.offset === undefined || !this.earliestArrivals.length ? 0 : this.offset - this.earliestArrivals[0].transit;
    }

    get nextDue(): number {
        return this.queue.length ? this.queue[0].due : Infinity;
    }

    update(timestamp: number, now: number): { outlier: boolean, reset: boolean } {
        let advanced = 0;
        if (this.lastTimestamp !== undefined) {
            advanced = ((timestamp - this.lastTimestamp) | 0) * 1000 / this.clockRate;
            this.mediaMs += advanced;
        }
        this.lastTimestamp = timestamp;
        const transit = now - this.mediaMs;
        let outlier = false;
        if (this.offset === undefined)
            this.offset = transit + MARGIN_MS;
        let reset = this.offset - transit > MAX_HOLD_MS;
        if (!reset && transit + MARGIN_MS > this.offset) {
            if (transit - this.earliestArrivals[0].transit <= MAX_SPREAD_MS) {
                this.offset = transit + MARGIN_MS;
            }
            else {
                outlier = true;
                this.outliersSince ??= now;
                reset = now - this.outliersSince > OUTLIER_RESET_MS;
            }
        }
        if (!outlier)
            this.outliersSince = undefined;
        if (reset)
            this.reset(now);
        this.addSample(this.latestArrivals, { at: now, transit }, LATEST_ARRIVAL_WINDOW_MS, (a, b) => a >= b);
        this.addSample(this.earliestArrivals, { at: now, transit }, EARLIEST_ARRIVAL_WINDOW_MS, (a, b) => a <= b);
        const latest = this.latestArrivals[0].transit;
        if (!reset && !outlier && advanced > 0 && latest + MARGIN_MS < this.offset)
            this.offset = Math.max(latest + MARGIN_MS, this.offset - advanced * CATCH_UP);
        return { outlier: outlier && !reset, reset };
    }

    enqueue(packet: Buffer, delay: number, now: number): number {
        const due = Math.min(Math.max(this.mediaMs + this.earliestArrivals[0].transit + delay, this.lastDue), now + MAX_HOLD_MS);
        this.lastDue = due;
        this.queue.push({ due, arrived: now, packet });
        return due;
    }

    takeReady(until: number, ready: QueuedPacket[]): void {
        while (this.queue.length && this.queue[0].due <= until)
            ready.push(this.queue.shift());
    }

    reset(now: number): void {
        if (this.offset === undefined)
            return;
        const transit = now - this.mediaMs;
        this.offset = transit + MARGIN_MS;
        this.latestArrivals = [{ at: now, transit }];
        this.earliestArrivals = [{ at: now, transit }];
        this.outliersSince = undefined;
        this.lastDue = now;
        for (const queued of this.queue)
            queued.due = Math.min(queued.due, now);
    }

    private addSample(samples: Sample[], sample: Sample, window: number, keep: (a: number, b: number) => boolean): void {
        while (samples.length && !keep(samples[samples.length - 1].transit, sample.transit))
            samples.pop();
        samples.push(sample);
        while (samples[0].at < sample.at - window)
            samples.shift();
    }
}

export class RtpPacer {
    private tracks = new Map<number, PacedTrack>();
    private unpaced: Buffer[] = [];
    private timer?: NodeJS.Timeout;
    private stopped = false;
    private statsSince = performance.now();
    private stats = { paced: 0, late: 0, outliers: 0, resets: 0, heldMs: 0, maxHeldMs: 0 };

    constructor(
        private clockRates: Map<number, number>,
        private send: (data: Buffer) => void,
        private logger: Logger,
    ) { }

    push(message: Buffer): void {
        if (this.stopped)
            return;
        const channel = message[1];
        const clockRate = message.length >= 16 && channel % 2 === 0 ? this.clockRates.get(message[5] & 0x7f) : undefined;
        if (!clockRate) {
            this.unpaced.push(message);
            return;
        }
        let track = this.tracks.get(channel);
        if (!track) {
            track = new PacedTrack(clockRate);
            this.tracks.set(channel, track);
        }
        const now = performance.now();
        const { outlier, reset } = track.update(message.readUInt32BE(8), now);
        if (outlier)
            this.stats.outliers++;
        if (reset) {
            this.stats.resets++;
            for (const other of this.tracks.values()) {
                if (other !== track)
                    other.reset(now);
            }
        }
        if (track.enqueue(message, this.delay, now) <= now)
            this.stats.late++;
    }

    release(): void {
        if (this.stopped)
            return;
        clearTimeout(this.timer);
        this.timer = undefined;
        const now = performance.now();
        const ready: QueuedPacket[] = [];
        let next = Infinity;
        for (const track of this.tracks.values()) {
            track.takeReady(now + TIMER_SLACK_MS, ready);
            next = Math.min(next, track.nextDue);
        }
        ready.sort((a, b) => a.due - b.due);
        for (const { arrived } of ready) {
            const held = now - arrived;
            this.stats.paced++;
            this.stats.heldMs += held;
            this.stats.maxHeldMs = Math.max(this.stats.maxHeldMs, held);
        }
        const packets = [...this.unpaced, ...ready.map(({ packet }) => packet)];
        this.unpaced = [];
        if (packets.length)
            this.send(packets.length === 1 ? packets[0] : Buffer.concat(packets));
        if (next !== Infinity)
            this.timer = setTimeout(() => this.release(), Math.max(0, next - now - TIMER_SLACK_MS));
        if (now - this.statsSince >= STATS_INTERVAL_MS)
            this.logStats(now);
    }

    stop(): void {
        this.stopped = true;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.tracks.clear();
        this.unpaced = [];
    }

    private get delay(): number {
        let delay = 0;
        for (const track of this.tracks.values())
            delay = Math.max(delay, track.spread);
        return delay;
    }

    private logStats(now: number): void {
        const { paced, late, outliers, resets, heldMs, maxHeldMs } = this.stats;
        const spreads = [...this.tracks.values()].map(track => Math.round(track.spread)).join('/');
        this.logger.debug(`Local Stream Pacing: ${paced} packets in ${Math.round((now - this.statsSince) / 1000)} s, `
            + `held ${paced ? Math.round(heldMs / paced) : 0} ms on average and ${Math.round(maxHeldMs)} ms at most, `
            + `${late} late, ${outliers} outliers, ${resets} resets, current delay ${Math.round(this.delay)} ms (per track ${spreads}).`);
        this.statsSince = now;
        this.stats = { paced: 0, late: 0, outliers: 0, resets: 0, heldMs: 0, maxHeldMs: 0 };
    }
}
