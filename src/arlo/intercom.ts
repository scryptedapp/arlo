import sdk, { RTCAVSignalingSetup, RTCSessionControl, RTCSignalingChannel, RTCSignalingSession, ScryptedDeviceType, ScryptedInterface } from '@scrypted/sdk';

import { ArloDeviceBase } from './base';
import type { ArloCamera } from './camera';
import type { ArloDevice } from './client';
import type { ArloProvider } from './provider';
import { Deferred, sleep } from './util';
import {
    ArloIntercomSIPSessionControl,
    ArloIntercomSIPSignalingSession,
    ArloIntercomWebRTCSessionControl,
    ArloIntercomWebRTCSignalingSession,
    createOfferWithCandidates,
} from './webrtc_sip';

export class ArloIntercom extends ArloDeviceBase implements RTCSignalingChannel {
    private activeSignalingSessions = new Map<ArloIntercomSIPSignalingSession | ArloIntercomWebRTCSignalingSession, Deferred<void>>();

    constructor(nativeId: string, arloDevice: ArloDevice, arloBasestation: ArloDevice, arloProperties: Record<string, any>,
        provider: ArloProvider, public camera: ArloCamera) {
        super(nativeId, arloDevice, arloBasestation, arloProperties, provider);
    }

    async close(): Promise<void> {
        await this.endTalk();
        await super.close();
    }

    async endTalk(): Promise<void> {
        const sessions = [...this.activeSignalingSessions];
        this.activeSignalingSessions.clear();
        for (const [session, ready] of sessions) {
            await ready.promise;
            await session.close().catch(e => this.logger.debug(`Could not close a talk session: ${e}`));
        }
    }

    getApplicableInterfaces(): string[] {
        return [ScryptedInterface.RTCSignalingChannel];
    }

    getDeviceType(): string {
        return ScryptedDeviceType.Speaker;
    }

    async startRTCSignalingSession(scryptedSession: RTCSignalingSession): Promise<RTCSessionControl | undefined> {
        const started = Date.now();
        const sessionType = this.camera.usesSipPushToTalk ? 'SIP' : 'WebRTC';
        this.logger.debug(`Using ${sessionType} for intercom session.`);
        const pluginSession = this.camera.usesSipPushToTalk ? new ArloIntercomSIPSignalingSession(this) : new ArloIntercomWebRTCSignalingSession(this);
        const ready = new Deferred<void>();
        this.activeSignalingSessions.set(pluginSession, ready);
        const onEnd = () => this.activeSignalingSessions.delete(pluginSession);
        try {
            if (this.camera.webrtcStreamActive)
                throw new Error("This camera's WebRTC stream is running; talk goes through that stream.");
            const available = this.camera.checkAvailable('talk');
            available.catch(() => { });
            if (!this.camera.usesSipPushToTalk || this.camera.unavailableReason)
                await available;
            await pluginSession.delayedInit();
            pluginSession.scryptedSession = scryptedSession;
            const scryptedSetup: RTCAVSignalingSetup = {
                type: 'offer',
                audio: { direction: 'sendrecv' },
                configuration: { iceServers: pluginSession.iceServers, iceCandidatePoolSize: 0 },
            };
            if (pluginSession instanceof ArloIntercomWebRTCSignalingSession) {
                const sendIceCandidate = async (candidate: RTCIceCandidateInit) => {
                    try {
                        await this.provider.arlo.notifyPushToTalkOfferCandidate(this.arloBasestation, this.arloDevice, pluginSession.sessionId, candidate.candidate ?? '');
                        this.logger.debug(`Sent ICE candidate: ${candidate.candidate}`);
                    }
                    catch (e) {
                        this.logger.error('Error sending ICE candidate:', e);
                    }
                };
                const scryptedOffer = await scryptedSession.createLocalDescription('offer', scryptedSetup, sendIceCandidate);
                this.logger.debug(`Setting local description with offer: ${scryptedOffer.sdp}`);
                await pluginSession.setRemoteDescription(scryptedOffer);
                this.logger.debug('Waiting for local description to be set by plugin session.');
                const deadline = Date.now() + 10_000;
                while (!pluginSession.answer && this.activeSignalingSessions.has(pluginSession) && Date.now() < deadline)
                    await sleep(100);
                if (!pluginSession.answer)
                    throw new Error(this.activeSignalingSessions.has(pluginSession)
                        ? 'Arlo did not answer the intercom within 10 seconds.'
                        : 'The intercom session closed before Arlo answered.');
                this.logger.debug(`Setting remote description with answer: ${pluginSession.answer.sdp}`);
                await scryptedSession.setRemoteDescription(pluginSession.answer, scryptedSetup);
                this.logger.debug('WebRTC signaling session established.');
                this.camera.logger.info(`Talk started over push-to-talk; Arlo answered in ${Date.now() - started} ms.`);
                return new ArloIntercomWebRTCSessionControl(pluginSession, onEnd);
            }
            const scryptedOffer = await createOfferWithCandidates(scryptedSession, scryptedSetup);
            this.logger.debug(`Setting local description with offer: ${scryptedOffer.sdp}`);
            await available;
            await pluginSession.setRemoteDescription(scryptedOffer);
            const pluginAnswer = await pluginSession.createLocalDescription();
            this.logger.debug(`Setting remote description with answer: ${pluginAnswer.sdp}`);
            await scryptedSession.setRemoteDescription(pluginAnswer, scryptedSetup);
            this.logger.debug('SIP signaling session established.');
            this.camera.logger.info(`Talk started over SIP; Arlo answered in ${Date.now() - started} ms.`);
            return new ArloIntercomSIPSessionControl(pluginSession, onEnd);
        }
        catch (e) {
            onEnd();
            await pluginSession.close().catch(() => { });
            this.logger.error(`Failed to start ${sessionType} signaling session:`, e);
            throw e;
        }
        finally {
            ready.resolve();
        }
    }

    speaker(): any {
        return sdk.systemManager.getDeviceById(this.id);
    }
}
