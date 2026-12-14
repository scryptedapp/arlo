import net from 'node:net';
import tls from 'node:tls';

import type { ArloBasestation } from './basestation';
import type { ArloCamera } from './camera';
import { extraDebug, Logger } from './logging';
import type { ArloProvider } from './provider';
import { RtpPacer } from './rtp_pacer';

class RTSPMessage {
    static headerNormalization: Record<string, string> = {
        'cseq': 'CSeq',
        'rtp-info': 'RTP-Info',
    };

    firstLine = '';
    headers: [string, string][] = [];
    body: Buffer = Buffer.alloc(0);

    constructor(raw: Buffer) {
        const split = raw.indexOf('\r\n\r\n');
        const head = (split < 0 ? raw : raw.subarray(0, split)).toString('latin1');
        if (split >= 0)
            this.body = raw.subarray(split + 4);
        const [firstLine, ...lines] = head.split('\r\n');
        this.firstLine = firstLine ?? '';
        for (const line of lines) {
            const colon = line.indexOf(':');
            if (colon >= 0)
                this.headers.push([this.normalizeHeader(line.slice(0, colon).trim()), line.slice(colon + 1).trim()]);
        }
    }

    private normalizeHeader(name: string): string {
        return RTSPMessage.headerNormalization[name.toLowerCase()] ?? name;
    }

    formatted(): string {
        const lines = [this.firstLine];
        for (const [k, v] of this.headers)
            lines.push(`${k}: ${v}`);
        if (this.body.length) {
            lines.push('');
            lines.push(this.body.toString('latin1'));
        }
        return lines.join('\n');
    }

    toBytes(): Buffer {
        const lines = [this.firstLine];
        for (const [k, v] of this.headers)
            lines.push(`${k}: ${v}`);
        return Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1'), this.body]);
    }

    getHeader(name: string): string | undefined {
        return this.headers.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
    }

    setHeader(name: string, value: string): void {
        const index = this.headers.findIndex(([k]) => k.toLowerCase() === name.toLowerCase());
        if (index >= 0)
            this.headers[index] = [this.normalizeHeader(name), value];
        else
            this.headers.push([this.normalizeHeader(name), value]);
    }
}

export class ArloLocalStreamProxy {
    logger: Logger;
    listener?: net.Server;
    listenerPort = 0;
    nonce = 0;
    private pending: Buffer = Buffer.alloc(0);
    private videoPayloadType?: number;
    private firstMediaAt = 0;
    private clockRates = new Map<number, number>();

    constructor(public provider: ArloProvider, public basestation: ArloBasestation, public camera: ArloCamera) {
        this.logger = camera.logger;
    }

    async start(): Promise<number> {
        let listenTimeout: NodeJS.Timeout | undefined;
        const listener = this.listener = net.createServer(socket => {
            clearTimeout(listenTimeout);
            this.handleConnection(socket);
        });
        await new Promise<void>((resolve, reject) => {
            listener.once('error', reject);
            listener.listen(0, '127.0.0.1', () => resolve());
        });
        listener.on('error', e => this.logger.debug(`Local stream proxy error: ${e}`));
        listenTimeout = setTimeout(() => {
            if (this.listener !== listener)
                return;
            this.logger.debug('Nothing connected to the local stream proxy within 30 seconds; closing it.');
            listener.close();
            this.listener = undefined;
        }, 30_000);
        this.listenerPort = (listener.address() as net.AddressInfo).port;
        this.logger.debug(`ArloLocalStreamProxy listening on 127.0.0.1:${this.listenerPort}`);
        return this.listenerPort;
    }

    private handleConnection(rebroadcastSocket: net.Socket): void {
        this.nonce = 0;
        this.pending = Buffer.alloc(0);
        this.videoPayloadType = undefined;
        this.firstMediaAt = 0;
        this.clockRates = new Map();
        this.logger.debug(`Connecting to basestation ${this.basestation.ip}:554`);
        const basestationSocket = tls.connect({
            host: this.basestation.ip,
            port: 554,
            cert: this.basestation.peerCert,
            key: this.provider.arloPrivateKey,
            rejectUnauthorized: false,
        });
        const pacer = this.camera.localStreamPacing
            ? new RtpPacer(this.clockRates, data => this.relay(data, basestationSocket, rebroadcastSocket, false), this.logger)
            : undefined;
        let closed = false;
        const cleanupConnections = (error?: Error) => {
            if (closed)
                return;
            closed = true;
            pacer?.stop();
            if (error && (error as { code?: string }).code !== 'ECONNRESET')
                this.logger.error(`Proxy connection error: ${error.message}`);
            rebroadcastSocket.destroy();
            basestationSocket.destroy();
            this.listener?.close();
            this.listener = undefined;
        };
        rebroadcastSocket.on('data', data => this.relay(data, rebroadcastSocket, basestationSocket, true));
        basestationSocket.on('data', data => this.relayFromBasestation(data, basestationSocket, rebroadcastSocket, pacer));
        for (const socket of [rebroadcastSocket, basestationSocket]) {
            socket.on('error', cleanupConnections);
            socket.on('close', () => cleanupConnections());
        }
    }

    private relayFromBasestation(data: Buffer, source: net.Socket, destination: net.Socket, pacer?: RtpPacer): void {
        this.pending = this.pending.length ? Buffer.concat([this.pending, data]) : data;
        let media: Buffer[] = [];
        const relayMedia = () => {
            if (media.length)
                this.relay(Buffer.concat(media), source, destination, false);
            media = [];
        };
        while (this.pending.length) {
            const length = this.messageLength(this.pending);
            if (length > this.pending.length)
                break;
            const message = this.pending.subarray(0, length);
            this.pending = this.pending.subarray(length);
            if (!this.isInterleaved(message)) {
                relayMedia();
                this.relay(message, source, destination, false);
            }
            else if (this.isBeforeFirstKeyframe(message)) {
                continue;
            }
            else if (pacer) {
                pacer.push(message);
            }
            else {
                media.push(message);
            }
        }
        relayMedia();
        pacer?.release();
    }

    private messageLength(data: Buffer): number {
        if (this.isInterleaved(data))
            return data.length < 4 ? Infinity : 4 + data.readUInt16BE(2);
        if (!this.isRtsp(data))
            return 'RTSP/'.startsWith(data.subarray(0, 5).toString('latin1')) ? Infinity : data.length;
        const split = data.indexOf('\r\n\r\n');
        if (split < 0)
            return Infinity;
        const head = new RTSPMessage(data.subarray(0, split + 4));
        return split + 4 + (Number.parseInt(head.getHeader('Content-Length') ?? '', 10) || 0);
    }

    private isBeforeFirstKeyframe(frame: Buffer): boolean {
        if (this.videoPayloadType === undefined)
            return false;
        this.firstMediaAt ||= Date.now();
        if (this.hasParameterSets(frame)) {
            this.logger.debug(`Stream starts at its first keyframe, ${Date.now() - this.firstMediaAt} ms in.`);
        }
        else if (Date.now() - this.firstMediaAt < 5_000) {
            return true;
        }
        else {
            this.logger.debug('No keyframe with SPS/PPS within 5 seconds; starting the stream without one.');
        }
        this.videoPayloadType = undefined;
        return false;
    }

    private hasParameterSets(frame: Buffer): boolean {
        if (frame.length < 17 || (frame[5] & 0x7f) !== this.videoPayloadType)
            return false;
        let offset = 16 + (frame[4] & 0x0f) * 4;
        if (frame[4] & 0x10) {
            if (frame.length < offset + 4)
                return false;
            offset += 4 + frame.readUInt16BE(offset + 2) * 4;
        }
        const type = frame[offset] & 0x1f;
        if (type !== 24)
            return type === 7;
        offset++;
        while (offset + 2 < frame.length) {
            if ((frame[offset + 2] & 0x1f) === 7)
                return true;
            offset += 2 + frame.readUInt16BE(offset);
        }
        return false;
    }

    private relay(data: Buffer, source: net.Socket, destination: net.Socket, fromRebroadcast: boolean): void {
        const writeAndDrain = (chunk: Buffer) => {
            const draining = destination.writableNeedDrain;
            if (!destination.write(chunk) && !draining) {
                source.pause();
                destination.once('drain', () => source.resume());
            }
        };
        const direction = fromRebroadcast ? 'Rebroadcast → Basestation' : 'Basestation → Rebroadcast';
        if (this.isInterleaved(data)) {
            if (extraDebug())
                this.logger.debug(`Video/Audio Stream Data: ${data.length} bytes (${direction})`);
            writeAndDrain(data);
            return;
        }
        if (!this.isRtsp(data)) {
            writeAndDrain(data);
            return;
        }
        try {
            const msg = new RTSPMessage(data);
            if (fromRebroadcast)
                this.handleOutgoingNonceAndUrls(msg);
            else
                this.handleIncomingNonceAndUrls(msg);
            if (extraDebug())
                this.logger.debug(`${fromRebroadcast ? 'Outgoing' : 'Incoming'} RTSP message:\n${msg.formatted()}`);
            writeAndDrain(msg.toBytes());
        }
        catch (e) {
            this.logger.error(`RTSP parsing error in ${direction}: ${e}. Forwarding raw.`);
            writeAndDrain(data);
        }
    }

    private handleOutgoingNonceAndUrls(msg: RTSPMessage): void {
        if (this.nonce !== 0) {
            this.nonce++;
            msg.setHeader('Nonce', String(this.nonce));
        }
        const local = `localhost:${this.listenerPort}`;
        const host = this.basestation.hostName ?? this.basestation.ip;
        if (msg.firstLine.includes('rtsp://'))
            msg.firstLine = msg.firstLine.replaceAll(local, host);
        for (const [key, value] of [...msg.headers]) {
            if (value.includes('rtsp://'))
                msg.setHeader(key, value.replaceAll(local, host));
        }
    }

    private handleIncomingNonceAndUrls(msg: RTSPMessage): void {
        const newNonce = msg.getHeader('Nonce');
        if (newNonce) {
            const parsed = Number.parseInt(newNonce, 10);
            if (Number.isNaN(parsed))
                this.logger.error(`Error parsing nonce "${newNonce}"`);
            else
                this.nonce = parsed;
        }
        if (!this.basestation.hostName) {
            const host = [msg.firstLine, ...msg.headers.map(([, value]) => value)]
                .map(value => value.match(/rtsp:\/\/([^/\s:[\]]+)/)?.[1])
                .find(host => host && !net.isIP(host));
            if (host) {
                this.logger.info(`The basestation named itself ${host}; saving it as its Hostname.`);
                this.basestation.storage.setItem('host_name', host);
            }
        }
        const local = `rtsp://localhost:${this.listenerPort}`;
        if (msg.firstLine.includes('rtsp://'))
            msg.firstLine = msg.firstLine.replace(/rtsp:\/\/[^/\s]+/g, local);
        for (const [key, value] of [...msg.headers]) {
            if (value.includes('rtsp://'))
                msg.setHeader(key, value.replace(/rtsp:\/\/[^/\s]+/g, local));
        }
        this.readClockRates(msg);
        this.stripStaleParameterSets(msg);
    }

    private readClockRates(msg: RTSPMessage): void {
        if (!/application\/sdp/i.test(msg.getHeader('Content-Type') ?? ''))
            return;
        for (const [, payloadType, clockRate] of msg.body.toString('latin1').matchAll(/^a=rtpmap:(\d+) [^/\s]+\/(\d+)/gm))
            this.clockRates.set(Number(payloadType), Number(clockRate));
    }

    private stripStaleParameterSets(msg: RTSPMessage): void {
        if (!/application\/sdp/i.test(msg.getHeader('Content-Type') ?? ''))
            return;
        const sdp = msg.body.toString('latin1');
        const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
        const lines = sdp.split(eol);
        let changed = false;
        const fixed = lines.map(line => {
            if (!line.startsWith('a=fmtp:') || !/sprop-parameter-sets=/i.test(line))
                return line;
            changed = true;
            this.videoPayloadType = Number.parseInt(line.slice('a=fmtp:'.length), 10);
            const space = line.indexOf(' ');
            const params = line.slice(space + 1).split(';').map(p => p.trim())
                .filter(p => p && !/^sprop-parameter-sets=/i.test(p));
            return `${line.slice(0, space)} ${params.join(';')}`;
        });
        if (!changed)
            return;
        msg.body = Buffer.from(fixed.join(eol), 'latin1');
        msg.setHeader('Content-Length', String(msg.body.length));
        this.logger.debug('Removed sprop-parameter-sets from the basestation SDP; consumers will use the in-band SPS/PPS.');
    }

    private isRtsp(data: Buffer): boolean {
        const methods = ['RTSP/', 'OPTIONS', 'DESCRIBE', 'SETUP', 'PLAY', 'TEARDOWN', 'GET_PARAMETER', 'SET_PARAMETER', 'ANNOUNCE', 'RECORD', 'PAUSE'];
        return methods.some(method => data.subarray(0, method.length).toString('latin1') === method);
    }

    private isInterleaved(data: Buffer): boolean {
        return data[0] === 0x24;
    }
}
