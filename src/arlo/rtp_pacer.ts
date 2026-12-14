import { performance } from 'node:perf_hooks';

import type { Logger } from './logging';

const MAX_WINDOW_MS = 1_500;
const MIN_WINDOW_MS = 10_000;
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
    readonly queue: QueuedPacket[] = [];
    offset?: number;
    private lastTimestamp?: number;
    private mediaMs = 0;
    private lastDue = -Infinity;
    private outliersSince?: number;
    private readonly maxSamples: Sample[] = [];
    private readonly minSamples: Sample[] = [];

    constructor(private readonly clockRate: number) { }

    get spread(): number {
        return this.offset === undefined || !this.minSamples.length ? 0 : this.offset - this.minSamples[0].transit;
    }

    schedule(timestamp: number, now: number): { due: number, outlier: boolean, reset: boolean } {
        let advanced = 0;
        if (this.lastTimestamp !== undefined) {
            advanced = ((timestamp - this.lastTimestamp) | 0) * 1000 / this.clockRate;
            this.mediaMs += advanced;
        }
        this.lastTimestamp = timestamp;
        const transit = now - this.mediaMs;
        let outlier = false;
        let reset = this.offset === undefined || this.offset - transit > MAX_HOLD_MS;
        if (!reset && transit + MARGIN_MS > this.offset!) {
            if (transit - this.minSamples[0].transit <= MAX_SPREAD_MS) {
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
            this.reset(transit, now);
        this.addSample(this.maxSamples, { at: now, transit }, MAX_WINDOW_MS, (a, b) => a >= b);
        this.addSample(this.minSamples, { at: now, transit }, MIN_WINDOW_MS, (a, b) => a <= b);
        const max = this.maxSamples[0].transit;
        if (!reset && !outlier && advanced > 0 && max + MARGIN_MS < this.offset!)
            this.offset = Math.max(max + MARGIN_MS, this.offset! - advanced * CATCH_UP);
        const due = Math.max(this.mediaMs + this.offset!, this.lastDue);
        this.lastDue = due;
        return { due, outlier: outlier && !reset, reset };
    }

    private reset(transit: number, now: number): void {
        this.offset = transit + MARGIN_MS;
        this.maxSamples.length = 0;
        this.minSamples.length = 0;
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
    private readonly tracks = new Map<number, PacedTrack>();
    private timer?: NodeJS.Timeout;
    private stopped = false;
    private statsSince = performance.now();
    private stats = { paced: 0, late: 0, outliers: 0, resets: 0, heldMs: 0, maxHeldMs: 0 };

    constructor(
        private readonly clockRates: Map<number, number>,
        private readonly send: (data: Buffer) => void,
        private readonly logger: Logger,
    ) { }

    push(message: Buffer): void {
        if (this.stopped)
            return;
        const channel = message[1];
        const clockRate = message.length >= 16 && channel % 2 === 0 ? this.clockRates.get(message[5] & 0x7f) : undefined;
        if (!clockRate) {
            this.send(message);
            return;
        }
        let track = this.tracks.get(channel);
        if (!track) {
            track = new PacedTrack(clockRate);
            this.tracks.set(channel, track);
        }
        const now = performance.now();
        const { due, outlier, reset } = track.schedule(message.readUInt32BE(8), now);
        if (outlier)
            this.stats.outliers++;
        if (reset)
            this.stats.resets++;
        if (due <= now)
            this.stats.late++;
        track.queue.push({ due, arrived: now, packet: message });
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
            while (track.queue.length && track.queue[0].due <= now + TIMER_SLACK_MS)
                ready.push(track.queue.shift()!);
            if (track.queue.length)
                next = Math.min(next, track.queue[0].due);
        }
        if (ready.length) {
            ready.sort((a, b) => a.due - b.due);
            for (const { arrived } of ready) {
                const held = now - arrived;
                this.stats.paced++;
                this.stats.heldMs += held;
                this.stats.maxHeldMs = Math.max(this.stats.maxHeldMs, held);
            }
            this.send(ready.length === 1 ? ready[0].packet : Buffer.concat(ready.map(({ packet }) => packet)));
        }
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
    }

    private logStats(now: number): void {
        const { paced, late, outliers, resets, heldMs, maxHeldMs } = this.stats;
        const spreads = [...this.tracks.values()].map(track => Math.round(track.spread)).join('/');
        this.logger.debug(`Local Stream Pacing: ${paced} packets in ${Math.round((now - this.statsSince) / 1000)} s, `
            + `held ${paced ? Math.round(heldMs / paced) : 0} ms on average and ${Math.round(maxHeldMs)} ms at most, `
            + `${late} late, ${outliers} outliers, ${resets} resets, current delay ${spreads} ms.`);
        this.statsSince = now;
        this.stats = { paced: 0, late: 0, outliers: 0, resets: 0, heldMs: 0, maxHeldMs: 0 };
    }
}
