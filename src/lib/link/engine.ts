import { x25519 } from '@noble/curves/ed25519.js';
import { AppState } from 'react-native';

import { applyLinkRecords, getLinkChangeCounter, getWifiOnlySync } from '../db';
import { currentConnection } from '../network';
import { randomBytes } from '../protected-crypto';
import {
  adoptVaultParamsFromStore,
  materializeProtectedClips,
} from '../protected-sync';
import type { ClipRecord } from '../types';
import { getStoredVaultKey } from '../vault-store';
import { linkNative, type DiscoveredService, type LinkNativeModule } from './native';
import {
  base64ToBytes,
  bytesToBase64,
  CodeGate,
  codeProof,
  computeWant,
  CONFIRM_TIMEOUT_MS,
  deriveSession,
  formatCode,
  FrameCipher,
  FrameReader,
  isHello,
  isLinkRecord,
  isValidCode,
  LINK_DEFAULT_PORT,
  LINK_VERSION,
  normalizeCode,
  PairingFlow,
  parseCodeLink,
  plaintextFrame,
  RECORDS_BATCH_MAX,
  signTranscript,
  verifyTranscript,
  type DigestEntry,
  type Hello,
  type LinkIdentity,
  type PairingFailure,
  type SessionKeys,
} from './protocol';
import {
  BlobReceiver,
  buildLinkLibrary,
  linkBlobTransfer,
  missingBlobHashes,
  type LinkLibrary,
} from './records';
import {
  linkIdentity,
  listPinnedPeers,
  pinPeer,
  touchPeer,
  unpairPeer,
  type PinnedPeer,
} from './store';

/**
 * The device-linking engine: discovery, pairing and sync
 * sessions while the app is open.
 *
 * Android syncs only while ClipKeep is open (the v1
 * decision — no foreground service, no background wake).
 * The engine therefore starts with the signed-in app,
 * advertises and listens only when there is a pinned peer
 * to sync with or a pairing code on screen (the device
 * name is visible to the Wi-Fi while advertising, and the
 * UI says so), auto-connects to pinned peers it discovers,
 * and pushes live rounds when the local library changes
 * under an open session.
 *
 * One pairing at a time; one session per peer. The wire
 * conversation itself is protocol.ts — this file is the
 * orchestration around it.
 */

export interface DiscoveredPeer {
  serviceName: string;
  host: string;
  port: number;
  deviceId: string;
  name: string;
  plat: string;
  pinned: boolean;
}

export interface PairingSnapshot {
  mode: 'show' | 'enter';
  phase: PairingFlow['phase'];
  failure: PairingFailure | null;
  code: string | null;
  expiresAt: number | null;
  attemptsLeft: number;
  words: string[];
  peerName: string | null;
  localConfirmed: boolean;
  peerConfirmed: boolean;
}

export interface SessionSnapshot {
  deviceId: string;
  name: string;
  status: 'connecting' | 'pairing' | 'syncing' | 'synced' | 'error';
  detail: string | null;
}

export interface LinkSnapshot {
  available: boolean;
  deviceName: string | null;
  deviceId: string | null;
  localAddress: string | null;
  listenPort: number | null;
  advertised: boolean;
  peers: PinnedPeer[];
  discovered: DiscoveredPeer[];
  pairing: PairingSnapshot | null;
  sessions: SessionSnapshot[];
  note: string | null;
  /** Bumped when a round applied records, so the Gallery
   *  can reload live. */
  lastAppliedAt: number;
  syncing: boolean;
}

const HELLO_TIMEOUT_MS = 10 * 1000;
const AUTO_CONNECT_THROTTLE_MS = 60 * 1000;
const LIVE_POLL_MS = 4000;

type SessionStage = 'hello' | 'auth' | 'confirm' | 'sync' | 'closed';
type SessionMode = 'pairing' | 'pinned' | 'undecided';

interface RoundState {
  active: boolean;
  library: LinkLibrary | null;
  digestSent: boolean;
  peerDigest: DigestEntry[];
  peerDigestComplete: boolean;
  wantSent: boolean;
  peerWantReceived: boolean;
  recordsSent: boolean;
  blobWantSent: boolean;
  peerBlobWantReceived: boolean;
  blobsSent: boolean;
  peerRecordsComplete: boolean;
  doneSent: boolean;
  doneReceived: boolean;
  applied: number;
  sent: number;
  blobsApplied: number;
  blobsFailed: number;
  /** Local-change counter when the round's library was
   *  built: a change during the round must trigger another
   *  round, not be absorbed by this one. */
  changeCounterAtStart: number;
}

function freshRound(): RoundState {
  return {
    active: false,
    library: null,
    digestSent: false,
    peerDigest: [],
    peerDigestComplete: false,
    wantSent: false,
    peerWantReceived: false,
    recordsSent: false,
    blobWantSent: false,
    peerBlobWantReceived: false,
    blobsSent: false,
    peerRecordsComplete: false,
    doneSent: false,
    doneReceived: false,
    applied: 0,
    sent: 0,
    blobsApplied: 0,
    blobsFailed: 0,
    changeCounterAtStart: 0,
  };
}

class Session {
  stage: SessionStage = 'hello';
  mode: SessionMode;
  peerHello: Hello | null = null;
  keys: SessionKeys | null = null;
  cipher: FrameCipher | null = null;
  round: RoundState = freshRound();
  status: SessionSnapshot['status'] = 'connecting';
  detail: string | null = null;
  readonly reader = new FrameReader();
  /** This session's X25519 ephemeral secret, minted with
   *  the session so concurrent sessions never share one. */
  readonly ephemeralSecret = randomBytes(32);
  private queue: Promise<void> = Promise.resolve();
  private sendChain: Promise<void> = Promise.resolve();
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;
  private blobReceivers = new Map<string, BlobReceiver>();
  private wantIds: string[] = [];
  private blobWantHashes: string[] = [];
  closed = false;

  constructor(
    private readonly engine: LinkEngine,
    readonly connectionId: string,
    readonly role: 'A' | 'B',
    mode: SessionMode,
    private readonly enterCode: string | null,
  ) {
    this.mode = mode;
    this.helloTimer = setTimeout(() => {
      this.fail('offline', 'The other device did not answer.');
    }, HELLO_TIMEOUT_MS);
  }

  get peerDeviceId(): string | null {
    return this.peerHello?.deviceId ?? null;
  }

  get peerName(): string {
    return this.peerHello?.name ?? 'Device';
  }

  snapshot(): SessionSnapshot {
    return {
      deviceId: this.peerDeviceId ?? this.connectionId,
      name: this.peerName,
      status: this.status,
      detail: this.detail,
    };
  }

  // MARK: transport

  private async sendRaw(frame: Uint8Array): Promise<void> {
    const native = this.engine.nativeModule();
    if (!native || this.closed) return;
    await native.send(this.connectionId, bytesToBase64(frame));
  }

  /** Seal and send one message. Sealing happens inside the
   *  send chain so frame counters always match wire order,
   *  however many senders race. */
  send(message: unknown): Promise<void> {
    this.sendChain = this.sendChain.then(async () => {
      if (this.closed || !this.cipher) return;
      await this.sendRaw(this.cipher.seal(message));
    });
    return this.sendChain;
  }

  sendPlaintext(message: unknown): Promise<void> {
    this.sendChain = this.sendChain.then(async () => {
      if (this.closed) return;
      await this.sendRaw(plaintextFrame(message));
    });
    return this.sendChain;
  }

  onData(dataB64: string): void {
    if (this.closed) return;
    let frames: Uint8Array[];
    try {
      frames = this.reader.push(base64ToBytes(dataB64));
    } catch {
      this.fail('protocol', 'The other device sent something ClipKeep could not read.');
      return;
    }
    for (const frame of frames) {
      if (this.stage === 'hello' && !this.cipher) {
        // The one plaintext frame: hello / helloAck / error.
        let message: unknown;
        try {
          message = JSON.parse(new TextDecoder().decode(frame)) as unknown;
        } catch {
          this.fail('protocol', 'The other device sent something ClipKeep could not read.');
          return;
        }
        this.enqueue(() => this.handleHello(message));
      } else if (this.cipher) {
        let message: unknown;
        try {
          message = this.cipher.open(frame);
        } catch {
          this.fail('protocol', 'A message from the other device failed its integrity check.');
          return;
        }
        this.enqueue(() => this.handleMessage(message));
      } else {
        this.fail('protocol', 'The other device spoke out of turn.');
        return;
      }
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch(() => {
      this.fail('protocol', 'Linking hit a protocol error and closed.');
    });
  }

  onClosed(error?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.stage = 'closed';
    this.clearTimers();
    for (const receiver of this.blobReceivers.values()) receiver.abort();
    this.blobReceivers.clear();
    this.engine.sessionClosed(this, error);
  }

  close(): void {
    if (this.closed) return;
    const native = this.engine.nativeModule();
    void native?.close(this.connectionId).catch(() => {});
    this.onClosed();
  }

  private clearTimers(): void {
    if (this.helloTimer) clearTimeout(this.helloTimer);
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    this.helloTimer = null;
    this.confirmTimer = null;
  }

  fail(reason: PairingFailure, detail: string): void {
    if (this.closed) return;
    this.status = 'error';
    this.detail = detail;
    this.engine.sessionFailed(this, reason, detail);
    this.close();
  }

  // MARK: hello and authentication

  async begin(): Promise<void> {
    if (this.role === 'B') {
      const hello = this.engine.makeHello(this, 'hello');
      this.ownHello = hello;
      await this.sendPlaintext(hello);
    }
  }

  private ownHello: Hello | null = null;

  private async handleHello(message: unknown): Promise<void> {
    if (this.closed) return;
    const record = message as Record<string, unknown> | null;
    if (record?.t === 'error') {
      this.fail(
        record.code === 'version' ? 'protocol' : 'offline',
        record.code === 'version'
          ? 'The other device speaks a different linking version. Update ClipKeep on both devices.'
          : 'The other device refused the connection.',
      );
      return;
    }
    if (!isHello(message)) {
      this.fail('protocol', 'The other device sent an invalid hello.');
      return;
    }
    if (message.v !== LINK_VERSION) {
      await this.sendPlaintext({ t: 'error', code: 'version' });
      this.fail('protocol', 'The other device speaks a different linking version.');
      return;
    }
    if (this.role === 'A' && message.t !== 'hello') {
      this.fail('protocol', 'The other device spoke out of turn.');
      return;
    }
    if (this.role === 'B' && message.t !== 'helloAck') {
      this.fail('protocol', 'The other device spoke out of turn.');
      return;
    }
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.peerHello = message;

    if (this.role === 'A') {
      this.ownHello = this.engine.makeHello(this, 'helloAck');
      await this.sendPlaintext(this.ownHello);
    }
    const helloA = this.role === 'A' ? this.ownHello! : message;
    const helloB = this.role === 'A' ? message : this.ownHello!;
    this.keys = deriveSession(helloA, helloB, this.ephemeralSecret, this.role);
    this.cipher = new FrameCipher(this.keys.sessionKey, this.keys.transcript, this.role);
    this.stage = 'auth';
    this.engine.sessionHelloDone(this);

    if (this.role === 'B') {
      if (this.mode === 'pairing' && this.enterCode) {
        await this.send({
          t: 'codeProof',
          proof: bytesToBase64(codeProof(this.enterCode, this.keys.transcript)),
        });
        this.engine.pairingHelloExchanged(this);
      } else {
        this.mode = 'pinned';
        await this.send({
          t: 'auth',
          sig: bytesToBase64(
            signTranscript(this.engine.identity.secretKey, this.keys.transcript),
          ),
        });
      }
    }
  }

  private async handleMessage(message: unknown): Promise<void> {
    if (this.closed || !this.keys || !this.peerHello) return;
    const msg = message as Record<string, unknown>;
    switch (msg.t) {
      case 'codeProof':
        await this.handleCodeProof(msg);
        return;
      case 'proofOk':
        this.enterConfirm();
        return;
      case 'auth':
        await this.handleAuth(msg);
        return;
      case 'confirm':
        await this.handleConfirm(msg);
        return;
      case 'error':
        this.handleError(msg);
        return;
      case 'digest':
      case 'want':
      case 'records':
      case 'blobWant':
      case 'blob':
      case 'done':
        if (this.stage !== 'sync') {
          this.fail('protocol', 'Sync started before pairing finished.');
          return;
        }
        await this.handleSyncMessage(msg);
        return;
      default:
        this.fail('protocol', 'The other device sent an unknown message.');
    }
  }

  private async handleCodeProof(msg: Record<string, unknown>): Promise<void> {
    if (this.role !== 'A' || this.stage !== 'auth') {
      this.fail('protocol', 'Unexpected code proof.');
      return;
    }
    this.mode = 'pairing';
    const proof = typeof msg.proof === 'string' ? base64ToBytes(msg.proof) : new Uint8Array(0);
    const result = this.engine.checkCodeProof(proof, this.keys!.transcript);
    if (result !== 'ok') {
      const code =
        result === 'wrong' ? 'wrong-code' : result === 'expired' ? 'expired' : 'burned';
      await this.send({ t: 'error', code });
      this.engine.codeProofRejected(this, result);
      this.close();
      return;
    }
    await this.send({ t: 'proofOk' });
    this.enterConfirm();
  }

  private enterConfirm(): void {
    this.stage = 'confirm';
    this.status = 'pairing';
    this.engine.pairingProofAccepted(this, this.keys!.confirmWords);
    this.confirmTimer = setTimeout(() => {
      void this.send({ t: 'error', code: 'timeout' });
      this.engine.burnCode();
      this.fail('timeout', 'Pairing timed out — start again with a fresh code.');
    }, CONFIRM_TIMEOUT_MS);
  }

  async confirmLocal(): Promise<void> {
    if (this.stage !== 'confirm' || !this.keys) return;
    await this.send({
      t: 'confirm',
      sig: bytesToBase64(signTranscript(this.engine.identity.secretKey, this.keys.transcript)),
    });
    this.engine.pairingLocalConfirmed(this);
    await this.maybePaired();
  }

  async rejectLocal(): Promise<void> {
    if (this.stage !== 'confirm') return;
    await this.send({ t: 'error', code: 'rejected' });
    this.engine.burnCode();
    this.fail('rejected', 'Pairing rejected.');
  }

  private async handleConfirm(msg: Record<string, unknown>): Promise<void> {
    if (this.stage !== 'confirm' || !this.keys || !this.peerHello) {
      this.fail('protocol', 'Unexpected confirmation.');
      return;
    }
    const sig = typeof msg.sig === 'string' ? base64ToBytes(msg.sig) : new Uint8Array(0);
    if (!verifyTranscript(sig, this.keys.transcript, base64ToBytes(this.peerHello.idPub))) {
      this.engine.burnCode();
      this.fail('protocol', 'The other device’s confirmation did not verify.');
      return;
    }
    this.engine.pairingPeerConfirmed(this);
    await this.maybePaired();
  }

  private async maybePaired(): Promise<void> {
    if (!this.engine.pairingComplete(this)) return;
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    this.stage = 'sync';
    this.status = 'syncing';
    await this.engine.sessionPaired(this);
    await this.startRound();
  }

  private async handleAuth(msg: Record<string, unknown>): Promise<void> {
    if (this.stage !== 'auth' || !this.keys || !this.peerHello) {
      this.fail('protocol', 'Unexpected authentication.');
      return;
    }
    const sig = typeof msg.sig === 'string' ? base64ToBytes(msg.sig) : new Uint8Array(0);
    const peer = this.engine.pinnedPeer(this.peerHello.deviceId);
    if (!peer || peer.idPub !== this.peerHello.idPub) {
      if (this.role === 'A') await this.send({ t: 'error', code: 'not-paired' });
      this.fail('notPaired', 'That device is not paired with this phone. Pair it first.');
      return;
    }
    if (!verifyTranscript(sig, this.keys.transcript, base64ToBytes(peer.idPub))) {
      if (this.role === 'A') await this.send({ t: 'error', code: 'not-paired' });
      this.fail('notPaired', 'That device could not prove its paired identity.');
      return;
    }
    this.mode = 'pinned';
    if (this.role === 'A') {
      await this.send({
        t: 'auth',
        sig: bytesToBase64(signTranscript(this.engine.identity.secretKey, this.keys.transcript)),
      });
    }
    this.stage = 'sync';
    this.status = 'syncing';
    await this.engine.sessionAuthenticated(this);
    await this.startRound();
  }

  private handleError(msg: Record<string, unknown>): void {
    const code = typeof msg.code === 'string' ? msg.code : '';
    switch (code) {
      case 'wrong-code':
        this.fail('wrongCode', 'That code was not accepted. Check it and try again.');
        return;
      case 'expired':
        this.fail('expired', 'That code has expired. Show a fresh code and try again.');
        return;
      case 'burned':
        this.fail('burned', 'Too many wrong attempts — that code is burned. Show a fresh code.');
        return;
      case 'rejected':
        this.engine.burnCode();
        this.fail('rejected', 'Pairing was rejected on the other device.');
        return;
      case 'timeout':
        this.engine.burnCode();
        this.fail('timeout', 'Pairing timed out — start again with a fresh code.');
        return;
      case 'not-paired':
        this.fail('notPaired', 'That device is not paired with this phone. Pair it first.');
        return;
      default:
        this.fail('protocol', 'The other device ended the session.');
    }
  }

  // MARK: sync rounds

  async startRound(): Promise<void> {
    if (this.closed || this.stage !== 'sync' || this.round.active) return;
    this.round = freshRound();
    this.round.active = true;
    this.status = 'syncing';
    this.detail = null;
    this.engine.sessionChanged(this);
    this.round.changeCounterAtStart = await getLinkChangeCounter();
    this.round.library = await buildLinkLibrary();
    if (this.closed) return;
    const digest = this.round.library.digest;
    for (let i = 0; i < digest.length || i === 0; i += 400) {
      const slice = digest.slice(i, i + 400);
      await this.send({ t: 'digest', records: slice, more: i + 400 < digest.length });
      if (digest.length === 0) break;
    }
    this.round.digestSent = true;
    await this.maybeSendWant();
    this.maybeSendDone();
  }

  private async maybeSendWant(): Promise<void> {
    const round = this.round;
    if (!round.active || round.wantSent || !round.library || !round.peerDigestComplete) return;
    round.wantSent = true;
    this.wantIds = computeWant(round.library.digest, round.peerDigest);
    for (let i = 0; i < this.wantIds.length || i === 0; i += 1000) {
      const slice = this.wantIds.slice(i, i + 1000);
      await this.send({ t: 'want', ids: slice, more: i + 1000 < this.wantIds.length });
      if (this.wantIds.length === 0) break;
    }
  }

  private async maybeSendBlobWant(): Promise<void> {
    const round = this.round;
    if (!round.active || round.blobWantSent || !round.peerRecordsComplete) return;
    round.blobWantSent = true;
    this.blobWantHashes = await missingBlobHashes();
    for (let i = 0; i < this.blobWantHashes.length || i === 0; i += 1000) {
      const slice = this.blobWantHashes.slice(i, i + 1000);
      await this.send({ t: 'blobWant', hashes: slice, more: i + 1000 < this.blobWantHashes.length });
      if (this.blobWantHashes.length === 0) break;
    }
    this.maybeSendDone();
  }

  private maybeSendDone(): void {
    const round = this.round;
    if (
      !round.active ||
      round.doneSent ||
      !round.digestSent ||
      !round.peerWantReceived ||
      !round.recordsSent ||
      !round.peerBlobWantReceived ||
      !round.blobsSent
    ) {
      return;
    }
    round.doneSent = true;
    void this.send({ t: 'done', applied: round.applied, sent: round.sent });
    void this.maybeCompleteRound();
  }

  private async maybeCompleteRound(): Promise<void> {
    const round = this.round;
    if (!round.active || !round.doneSent || !round.doneReceived) return;
    round.active = false;
    this.status = 'synced';
    this.detail =
      round.applied > 0 || round.sent > 0
        ? `${round.applied} received · ${round.sent} sent`
        : 'Up to date';
    for (const receiver of this.blobReceivers.values()) receiver.abort();
    this.blobReceivers.clear();
    await this.engine.roundComplete(this, round);
    this.engine.sessionChanged(this);
  }

  private async handleSyncMessage(msg: Record<string, unknown>): Promise<void> {
    const round = this.round;
    switch (msg.t) {
      case 'digest': {
        if (!this.round.active) {
          // The peer started a round (a live change on its
          // side): join it, building our library and sending
          // our digest before filing theirs. Awaited so the
          // entries below land in the new round, not the
          // finished one this handler captured.
          await this.startRound();
        }
        const round = this.round;
        const entries = Array.isArray(msg.records) ? (msg.records as DigestEntry[]) : [];
        for (const entry of entries) {
          if (
            entry &&
            typeof entry.id === 'string' &&
            typeof entry.updatedAt === 'number' &&
            typeof entry.hash === 'string'
          ) {
            round.peerDigest.push(entry);
          }
        }
        if (msg.more !== true) {
          round.peerDigestComplete = true;
          await this.maybeSendWant();
        }
        return;
      }
      case 'want': {
        const ids = Array.isArray(msg.ids) ? (msg.ids as string[]) : [];
        this.peerWantIds.push(...ids.filter((id) => typeof id === 'string'));
        if (msg.more !== true) {
          round.peerWantReceived = true;
          void this.sendRecords(this.peerWantIds).then(() => {
            round.recordsSent = true;
            this.maybeSendDone();
          });
          this.peerWantIds = [];
        }
        return;
      }
      case 'records': {
        const items = Array.isArray(msg.items) ? msg.items : [];
        const valid = items.filter(isLinkRecord);
        if (valid.length > 0) {
          const applied = await applyLinkRecords(valid);
          round.applied += applied.length;
          if (applied.length > 0) this.engine.recordsApplied();
        }
        if (msg.more !== true) {
          round.peerRecordsComplete = true;
          await this.maybeSendBlobWant();
        }
        return;
      }
      case 'blobWant': {
        const hashes = Array.isArray(msg.hashes) ? (msg.hashes as string[]) : [];
        this.peerBlobWantHashes.push(...hashes.filter((h) => /^[a-f0-9]{64}$/.test(h)));
        if (msg.more !== true) {
          round.peerBlobWantReceived = true;
          const wanted = this.peerBlobWantHashes;
          this.peerBlobWantHashes = [];
          void this.sendBlobs(wanted).then(() => {
            round.blobsSent = true;
            this.maybeSendDone();
          });
        }
        return;
      }
      case 'blob': {
        await this.handleBlobChunk(msg);
        return;
      }
      case 'done': {
        round.doneReceived = true;
        await this.maybeCompleteRound();
        return;
      }
    }
  }

  private peerWantIds: string[] = [];
  private peerBlobWantHashes: string[] = [];

  private async sendRecords(ids: string[]): Promise<void> {
    const library = this.round.library ?? (await buildLinkLibrary());
    this.round.library = library;
    const records = ids
      .map((id) => library.records.get(id))
      .filter((record): record is ClipRecord => record !== undefined);
    let batch: ClipRecord[] = [];
    let batchBytes = 0;
    const flush = async (more: boolean) => {
      await this.send({ t: 'records', items: batch, more });
      this.round.sent += batch.length;
      batch = [];
      batchBytes = 0;
    };
    for (const record of records) {
      const size = JSON.stringify(record).length;
      if (batch.length >= RECORDS_BATCH_MAX || (batch.length > 0 && batchBytes + size > 384 * 1024)) {
        await flush(true);
      }
      batch.push(record);
      batchBytes += size;
    }
    await flush(false);
  }

  private async sendBlobs(hashes: string[]): Promise<void> {
    const library = this.round.library ?? (await buildLinkLibrary());
    this.round.library = library;
    for (const hash of hashes) {
      const source = library.blobs.get(hash);
      if (!source) continue;
      let offset = 0;
      let pending: Uint8Array | null = null;
      for await (const chunk of source.chunks()) {
        if (pending) {
          await this.send({
            t: 'blob',
            hash,
            offset,
            dataB64: bytesToBase64(pending),
            final: false,
          });
          offset += pending.length;
        }
        pending = chunk;
      }
      await this.send({
        t: 'blob',
        hash,
        offset,
        dataB64: bytesToBase64(pending ?? new Uint8Array(0)),
        final: true,
      });
    }
  }

  private async handleBlobChunk(msg: Record<string, unknown>): Promise<void> {
    const hash = typeof msg.hash === 'string' ? msg.hash : '';
    if (!/^[a-f0-9]{64}$/.test(hash)) return;
    const offset = typeof msg.offset === 'number' ? msg.offset : -1;
    const data = typeof msg.dataB64 === 'string' ? base64ToBytes(msg.dataB64) : new Uint8Array(0);
    let receiver = this.blobReceivers.get(hash);
    if (!receiver) {
      receiver = new BlobReceiver(hash, null);
      this.blobReceivers.set(hash, receiver);
    }
    try {
      await receiver.write(data, offset);
    } catch {
      receiver.abort();
      this.blobReceivers.delete(hash);
      this.round.blobsFailed += 1;
      return;
    }
    if (msg.final === true) {
      this.blobReceivers.delete(hash);
      const ok = await receiver.finish();
      if (ok) {
        this.round.blobsApplied += 1;
        this.engine.recordsApplied();
      } else {
        this.round.blobsFailed += 1;
      }
    }
  }
}

export class LinkEngine {
  identity!: LinkIdentity;
  private native: LinkNativeModule | null = null;
  private started = false;
  private listeners = new Set<() => void>();
  private snapshot: LinkSnapshot = {
    available: false,
    deviceName: null,
    deviceId: null,
    localAddress: null,
    listenPort: null,
    advertised: false,
    peers: [],
    discovered: [],
    pairing: null,
    sessions: [],
    note: null,
    lastAppliedAt: 0,
    syncing: false,
  };
  private sessions = new Map<string, Session>();
  private discoveredByService = new Map<string, DiscoveredPeer>();
  private flow: PairingFlow | null = null;
  private pairingMode: 'show' | 'enter' | null = null;
  private gate: CodeGate | null = null;
  private pairingSession: Session | null = null;
  private serverRunning = false;
  private discoveryRunning = false;
  private deviceName: string | null = null;
  private autoConnectAt = new Map<string, number>();
  private lastChangeCounter = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private codeExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingEnter: { code: string; deviceId: string | null; deadline: number } | null = null;
  /** Data that arrived for a connection JS has not
   *  registered yet (event ordering across the bridge):
   *  replayed into the session the moment it exists. */
  private pendingData = new Map<string, string[]>();

  nativeModule(): LinkNativeModule | null {
    return this.native;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): LinkSnapshot => this.snapshot;

  private emit(patch: Partial<LinkSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  private refreshDerived(): void {
    const sessions = [...this.sessions.values()]
      .filter((s) => !s.closed)
      .map((s) => s.snapshot());
    this.emit({
      peers: this.snapshot.peers,
      discovered: [...this.discoveredByService.values()].map((peer) => ({
        ...peer,
        pinned: this.snapshot.peers.some((p) => p.deviceId === peer.deviceId),
      })),
      pairing: this.pairingSnapshot(),
      sessions,
      syncing: sessions.some((s) => s.status === 'syncing' || s.status === 'connecting'),
    });
  }

  private pairingSnapshot(): PairingSnapshot | null {
    if (!this.flow || !this.pairingMode) return null;
    return {
      mode: this.pairingMode,
      phase: this.flow.phase,
      failure: this.flow.failure,
      code: this.gate ? formatCode(this.gate.code) : null,
      expiresAt: this.gate?.expiresAt ?? null,
      attemptsLeft: this.gate?.attemptsLeft ?? 0,
      words: this.flow.words,
      peerName: this.flow.peerName,
      localConfirmed: this.flow.localConfirmed,
      peerConfirmed: this.flow.peerConfirmed,
    };
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.native = linkNative();
    this.identity = await linkIdentity();
    const peers = await listPinnedPeers();
    this.lastChangeCounter = await getLinkChangeCounter();
    let name: string | null = null;
    let address: string | null = null;
    if (this.native) {
      name = await this.native.deviceName().catch(() => null);
      address = await this.native.localAddress().catch(() => null);
      this.wireNativeEvents();
    }
    this.deviceName = name?.trim() ? name.trim().slice(0, 60) : 'Android phone';
    this.emit({
      available: this.native !== null,
      deviceName: this.deviceName,
      deviceId: this.identity.deviceId,
      localAddress: address,
      peers,
    });
    this.refreshDerived();
    if (!this.native) return;
    if (peers.length > 0) {
      await this.ensureServer();
      await this.ensureDiscovery();
    }
    this.pollTimer = setInterval(() => void this.poll(), LIVE_POLL_MS);
    AppState.addEventListener('change', (state) => {
      if (state === 'active') void this.onForeground();
    });
  }

  private wireNativeEvents(): void {
    const native = this.native!;
    native.addListener('onConnection', ({ connectionId }) => {
      const session = new Session(this, connectionId, 'A', 'undecided', null);
      this.sessions.set(connectionId, session);
      const buffered = this.pendingData.get(connectionId) ?? [];
      this.pendingData.delete(connectionId);
      for (const dataB64 of buffered) session.onData(dataB64);
      this.refreshDerived();
    });
    native.addListener('onData', ({ connectionId, dataB64 }) => {
      const session = this.sessions.get(connectionId);
      if (session) {
        session.onData(dataB64);
      } else {
        const buffered = this.pendingData.get(connectionId) ?? [];
        if (buffered.length < 64) buffered.push(dataB64);
        this.pendingData.set(connectionId, buffered);
      }
    });
    native.addListener('onClose', ({ connectionId, error }) => {
      this.pendingData.delete(connectionId);
      this.sessions.get(connectionId)?.onClosed(error);
    });
    native.addListener('onServiceFound', (service) => this.onServiceFound(service));
    native.addListener('onServiceLost', ({ name }) => {
      this.discoveredByService.delete(name);
      this.refreshDerived();
    });
  }

  private async onForeground(): Promise<void> {
    if (!this.native) return;
    const peers = await listPinnedPeers();
    this.emit({ peers, localAddress: await this.native.localAddress().catch(() => null) });
    if (peers.length > 0) {
      await this.ensureServer();
      await this.ensureDiscovery();
    }
    for (const peer of this.discoveredByService.values()) this.maybeAutoConnect(peer);
    await this.poll();
    this.refreshDerived();
  }

  private async poll(): Promise<void> {
    if (AppState.currentState !== 'active') return;
    const counter = await getLinkChangeCounter();
    if (counter === this.lastChangeCounter) return;
    this.lastChangeCounter = counter;
    if (await this.wifiGated()) return;
    for (const session of this.sessions.values()) {
      if (session.stage === 'sync' && !session.round.active) {
        void session.startRound();
      }
    }
  }

  private async wifiGated(): Promise<boolean> {
    return (await getWifiOnlySync()) && (await currentConnection()) === 'cellular';
  }

  // MARK: server and discovery

  async ensureServer(): Promise<void> {
    if (!this.native || this.serverRunning) return;
    this.serverRunning = true;
    try {
      const result = await this.native.startServer(
        LINK_DEFAULT_PORT,
        this.deviceName ?? 'Android phone',
        {
          v: String(LINK_VERSION),
          id: this.identity.deviceId,
          name: this.deviceName ?? 'Android phone',
          plat: 'android',
        },
      );
      this.emit({ listenPort: result.port, advertised: result.advertised });
    } catch {
      this.serverRunning = false;
      this.emit({ note: 'Could not start listening on this Wi-Fi.' });
    }
  }

  private async stopServerIfIdle(): Promise<void> {
    if (!this.native || !this.serverRunning) return;
    if (this.snapshot.peers.length > 0 || this.pairingMode === 'show') return;
    this.serverRunning = false;
    await this.native.stopServer().catch(() => {});
    this.emit({ listenPort: null, advertised: false });
  }

  async ensureDiscovery(): Promise<void> {
    if (!this.native || this.discoveryRunning) return;
    this.discoveryRunning = true;
    try {
      await this.native.startDiscovery();
    } catch {
      this.discoveryRunning = false;
    }
  }

  private onServiceFound(service: DiscoveredService): void {
    const deviceId = service.txt.id ?? '';
    if (!/^[a-f0-9]{16}$/.test(deviceId)) return;
    if (deviceId === this.identity.deviceId) return;
    const peer: DiscoveredPeer = {
      serviceName: service.name,
      host: service.host,
      port: service.port,
      deviceId,
      name: service.txt.name || service.name,
      plat: service.txt.plat || 'unknown',
      pinned: false,
    };
    this.discoveredByService.set(service.name, peer);
    this.refreshDerived();
    if (this.pendingEnter && this.pendingEnter.deviceId === deviceId) {
      const { code } = this.pendingEnter;
      this.pendingEnter = null;
      void this.enterCode(code, peer);
      return;
    }
    this.maybeAutoConnect(peer);
  }

  private maybeAutoConnect(peer: DiscoveredPeer): void {
    if (!this.native || AppState.currentState !== 'active') return;
    if (!this.snapshot.peers.some((p) => p.deviceId === peer.deviceId)) return;
    // Deterministic initiator: the lower deviceId connects,
    // the other accepts — never both at once.
    if (this.identity.deviceId > peer.deviceId) return;
    if ([...this.sessions.values()].some((s) => !s.closed && s.peerDeviceId === peer.deviceId)) {
      return;
    }
    const last = this.autoConnectAt.get(peer.deviceId) ?? 0;
    if (Date.now() - last < AUTO_CONNECT_THROTTLE_MS) return;
    this.autoConnectAt.set(peer.deviceId, Date.now());
    void (async () => {
      if (await this.wifiGated()) {
        this.emit({ note: 'Wi-Fi-only sync is on — linked sync waits for Wi-Fi.' });
        return;
      }
      await this.connect(peer.host, peer.port, 'pinned', null);
    })();
  }

  private async connect(
    host: string,
    port: number,
    mode: SessionMode,
    enterCode: string | null,
  ): Promise<Session | null> {
    if (!this.native) return null;
    try {
      const connectionId = await this.native.connect(host, port);
      const session = new Session(this, connectionId, 'B', mode, enterCode);
      this.sessions.set(connectionId, session);
      if (mode === 'pairing') this.pairingSession = session;
      this.refreshDerived();
      await session.begin();
      return session;
    } catch {
      if (mode === 'pairing') {
        this.flow?.fail('offline');
        this.emit({ note: 'Could not reach that device. Both devices must be on the same Wi-Fi.' });
        this.refreshDerived();
      }
      return null;
    }
  }

  // MARK: pairing entry points

  async showCode(): Promise<void> {
    if (!this.native) return;
    this.flow = new PairingFlow();
    this.flow.showCode();
    this.pairingMode = 'show';
    this.gate = CodeGate.mint(randomBytes, Date.now());
    await this.ensureServer();
    await this.ensureDiscovery();
    if (this.codeExpiryTimer) clearTimeout(this.codeExpiryTimer);
    this.codeExpiryTimer = setTimeout(() => {
      if (this.gate?.status(Date.now()) === 'expired' && this.flow?.phase === 'showingCode') {
        this.flow.fail('expired');
        this.refreshDerived();
      }
    }, this.gate.expiresAt - Date.now() + 250);
    this.emit({ note: null });
    this.refreshDerived();
  }

  async enterCode(
    rawCode: string,
    target?: DiscoveredPeer,
    manual?: { host: string; port: number },
  ): Promise<void> {
    if (!this.native) return;
    const code = normalizeCode(rawCode);
    if (!isValidCode(code)) {
      this.emit({ note: 'That code does not look right — it is 8 characters, like K7QX-4MNP.' });
      return;
    }
    this.flow = new PairingFlow();
    this.flow.connect();
    this.pairingMode = 'enter';
    this.gate = null;
    this.emit({ note: null });
    this.refreshDerived();
    await this.ensureDiscovery();
    const discovered = target ?? this.pickDiscovered();
    if (manual) {
      await this.connect(manual.host, manual.port, 'pairing', code);
    } else if (discovered) {
      await this.connect(discovered.host, discovered.port, 'pairing', code);
    } else {
      this.flow.fail('offline');
      this.emit({
        note: 'No ClipKeep device found on this Wi-Fi yet. Open ClipKeep on the other device, check both are on the same Wi-Fi, or enter its address manually.',
      });
      this.refreshDerived();
    }
  }

  private pickDiscovered(): DiscoveredPeer | null {
    const candidates = [...this.discoveredByService.values()].filter(
      (peer) => !this.snapshot.peers.some((p) => p.deviceId === peer.deviceId),
    );
    return candidates.length === 1 ? candidates[0] : null;
  }

  /** A clipkeep://link QR/deep link: remember the code and
   *  connect as soon as the named device is discovered. */
  async handleCodeLink(url: string): Promise<boolean> {
    const parsed = parseCodeLink(url);
    if (!parsed || !this.native) return false;
    // Cold start delivers the same link twice (initial URL
    // plus the route redirect); one enter flow is enough.
    if (
      this.pairingMode === 'enter' &&
      this.flow &&
      ['connecting', 'awaitingProof', 'confirmWords'].includes(this.flow.phase)
    ) {
      return true;
    }
    await this.ensureDiscovery();
    const found = [...this.discoveredByService.values()].find(
      (peer) => peer.deviceId === parsed.deviceId,
    );
    if (found) {
      await this.enterCode(parsed.code, found);
    } else {
      this.pendingEnter = {
        code: parsed.code,
        deviceId: parsed.deviceId,
        deadline: Date.now() + 30 * 1000,
      };
      this.flow = new PairingFlow();
      this.flow.connect();
      this.pairingMode = 'enter';
      this.emit({ note: 'Looking for that device on this Wi-Fi…' });
      this.refreshDerived();
      setTimeout(() => {
        if (this.pendingEnter?.code === parsed.code) {
          this.pendingEnter = null;
          this.flow?.fail('offline');
          this.emit({
            note: 'That device was not found on this Wi-Fi. Open ClipKeep on it and try again.',
          });
          this.refreshDerived();
        }
      }, 30 * 1000);
    }
    return true;
  }

  async confirmPairing(): Promise<void> {
    await this.pairingSession?.confirmLocal();
  }

  async rejectPairing(): Promise<void> {
    await this.pairingSession?.rejectLocal();
  }

  cancelPairing(): void {
    this.pendingEnter = null;
    this.gate?.burn();
    this.gate = null;
    this.pairingSession?.close();
    this.pairingSession = null;
    this.flow = null;
    this.pairingMode = null;
    void this.stopServerIfIdle();
    this.refreshDerived();
  }

  dismissPairing(): void {
    if (this.flow?.phase === 'paired' || this.flow?.phase === 'failed') {
      this.flow = null;
      this.pairingMode = null;
      this.gate = null;
      this.pairingSession = null;
      void this.stopServerIfIdle();
      this.refreshDerived();
    }
  }

  // MARK: peer actions

  async syncPeer(deviceId: string): Promise<void> {
    const session = [...this.sessions.values()].find(
      (s) => !s.closed && s.peerDeviceId === deviceId && s.stage === 'sync',
    );
    if (session) {
      await session.startRound();
      return;
    }
    const discovered = [...this.discoveredByService.values()].find(
      (peer) => peer.deviceId === deviceId,
    );
    if (!discovered) {
      this.emit({
        note: 'That device is not on this Wi-Fi right now. Open ClipKeep on it, on the same Wi-Fi, and it will sync.',
      });
      return;
    }
    this.emit({ note: null });
    await this.connect(discovered.host, discovered.port, 'pinned', null);
  }

  async unpair(deviceId: string): Promise<void> {
    for (const session of this.sessions.values()) {
      if (session.peerDeviceId === deviceId) session.close();
    }
    const peers = await unpairPeer(deviceId);
    this.emit({ peers, note: 'Unpaired. Clips already on the other device stay there.' });
    await this.stopServerIfIdle();
    this.refreshDerived();
  }

  // MARK: session callbacks

  makeHello(session: Session, t: 'hello' | 'helloAck'): Hello {
    return {
      t,
      v: LINK_VERSION,
      deviceId: this.identity.deviceId,
      name: this.deviceName ?? 'Android phone',
      plat: 'android',
      idPub: bytesToBase64(this.identity.publicKey),
      ephPub: bytesToBase64(x25519.getPublicKey(session.ephemeralSecret)),
      nonce: bytesToBase64(randomBytes(16)),
    };
  }

  sessionHelloDone(session: Session): void {
    if (session.mode === 'pairing') {
      this.pairingSession = session;
    }
    this.refreshDerived();
  }

  pairingHelloExchanged(session: Session): void {
    if (this.flow && session.peerHello) {
      try {
        this.flow.helloExchanged(session.peerHello.name);
      } catch {
        // Already advanced; the proof verdict drives next.
      }
    }
    this.refreshDerived();
  }

  checkCodeProof(proof: Uint8Array, transcript: Uint8Array): 'ok' | 'wrong' | 'expired' | 'burned' | 'consumed' {
    if (!this.gate) return 'expired';
    const result = this.gate.check(proof, transcript, Date.now());
    this.refreshDerived();
    return result;
  }

  codeProofRejected(session: Session, result: string): void {
    if (this.pairingSession === session) this.pairingSession = null;
    if (result === 'wrong') {
      this.emit({
        note: `Wrong code attempt — ${this.gate?.attemptsLeft ?? 0} left before this code burns.`,
      });
    } else if (result === 'burned') {
      this.flow?.fail('burned');
      this.emit({ note: 'Too many wrong attempts — that code is burned. Show a fresh code.' });
    } else {
      this.flow?.fail('expired');
      this.emit({ note: 'That code has expired. Show a fresh code.' });
    }
    this.refreshDerived();
  }

  burnCode(): void {
    this.gate?.burn();
  }

  pairingProofAccepted(session: Session, words: string[]): void {
    this.pairingSession = session;
    if (this.flow) {
      if (this.flow.phase === 'showingCode' || this.flow.phase === 'connecting') {
        this.flow.helloExchanged(session.peerName);
      }
      if (this.flow.phase === 'awaitingProof') this.flow.proofAccepted(words);
    }
    this.refreshDerived();
  }

  pairingLocalConfirmed(_session: Session): void {
    try {
      this.flow?.confirmLocal();
    } catch {
      // Flow already paired/failed.
    }
    this.refreshDerived();
  }

  pairingPeerConfirmed(_session: Session): void {
    try {
      this.flow?.confirmPeer();
    } catch {
      // Flow already paired/failed.
    }
    this.refreshDerived();
  }

  pairingComplete(session: Session): boolean {
    return this.pairingSession === session && this.flow?.phase === 'paired';
  }

  async sessionPaired(session: Session): Promise<void> {
    if (!session.peerHello) return;
    const peers = await pinPeer({
      deviceId: session.peerHello.deviceId,
      name: session.peerHello.name,
      plat: session.peerHello.plat,
      idPub: session.peerHello.idPub,
      lastSeen: Date.now(),
      lastSync: null,
    });
    this.emit({ peers, note: `Linked with ${session.peerHello.name}. Syncing your library…` });
    await this.ensureServer();
    await this.ensureDiscovery();
    this.refreshDerived();
  }

  async sessionAuthenticated(session: Session): Promise<void> {
    if (!session.peerHello) return;
    const peers = await touchPeer(session.peerHello.deviceId, {
      lastSeen: Date.now(),
      name: session.peerHello.name,
    });
    this.emit({ peers });
    this.refreshDerived();
  }

  pinnedPeer(deviceId: string): PinnedPeer | null {
    return this.snapshot.peers.find((peer) => peer.deviceId === deviceId) ?? null;
  }

  recordsApplied(): void {
    this.emit({ lastAppliedAt: Date.now() });
  }

  async roundComplete(session: Session, round: RoundState): Promise<void> {
    if (session.peerDeviceId) {
      const peers = await touchPeer(session.peerDeviceId, {
        lastSeen: Date.now(),
        lastSync: Date.now(),
      });
      this.emit({ peers });
    }
    this.lastChangeCounter = round.changeCounterAtStart;
    // Sealed records may have landed: learn the vault
    // parameters from their envelopes, and materialize what
    // the stored key can open, through the link blob cache.
    try {
      await adoptVaultParamsFromStore();
      const key = await getStoredVaultKey();
      if (key && (round.applied > 0 || round.blobsApplied > 0)) {
        await materializeProtectedClips(key, linkBlobTransfer());
        this.recordsApplied();
      }
    } catch {
      // Materialization waits for vault unlock; the sealed
      // records are safe in their rooms either way.
    }
    if ((await getLinkChangeCounter()) !== round.changeCounterAtStart) {
      // The library moved under the round: go again so the
      // peer hears about it without waiting for the poll.
      void session.startRound();
    }
    if (round.blobsFailed > 0) {
      this.emit({
        note: `${round.blobsFailed} attachment${round.blobsFailed === 1 ? '' : 's'} could not be verified and will be asked for again next sync.`,
      });
    }
    this.refreshDerived();
  }

  sessionChanged(_session: Session): void {
    this.refreshDerived();
  }

  sessionFailed(session: Session, reason: PairingFailure, detail: string): void {
    if (this.pairingSession === session && this.flow && this.flow.phase !== 'paired') {
      this.flow.fail(reason);
      this.emit({ note: detail });
    }
    this.refreshDerived();
  }

  sessionClosed(session: Session, _error?: string): void {
    this.sessions.delete(session.connectionId);
    if (this.pairingSession === session) {
      this.pairingSession = null;
      if (this.flow && this.flow.phase !== 'paired' && this.flow.phase !== 'failed') {
        if (this.pairingMode === 'show' && this.gate?.isLive) {
          // A stray/wrong-code connection closed; the code
          // is still on screen for the real device.
          this.flow = new PairingFlow();
          this.flow.showCode();
        } else {
          this.flow.fail('offline');
          this.emit({ note: 'The connection closed before pairing finished.' });
        }
      }
    }
    this.refreshDerived();
  }
}

export const linkEngine = new LinkEngine();
