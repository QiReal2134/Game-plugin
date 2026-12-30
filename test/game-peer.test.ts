import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGamePeer, decodePeerStateBinary } from '../web/views/game/gamePeer';
import type { GameMatchSignal, GameMatchState, GamePeerSession } from '../shared/game';

const session = { matchId: 'match', sessionId: 'session', stunUrls: [] };
const frame: GameMatchState = {
  matchId: session.matchId, round: 1, x: 5, y: 42, vx: 2, vy: 0, facing: 1,
  dead: false, respawnDelay: 0, inputs: { left: false, right: true, jump: false, down: false },
};

function setup(slot: 0 | 1, stunUrls: string[] = [], extra: Partial<GamePeerSession> = {}, auto = false) {
  const channel = {
    readyState: 'connecting',
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
    onopen: vi.fn(),
    onmessage: vi.fn(),
  };
  const pc = {
    iceGatheringState: 'complete',
    iceConnectionState: 'new',
    localDescription: { sdp: 'local' },
    onicecandidate: null as null | ((ev: { candidate: { candidate: string } | null }) => void),
    oniceconnectionstatechange: null as null | (() => void),
    onicegatheringstatechange: null as null | (() => void),
    createDataChannel: vi.fn(() => channel),
    createOffer: vi.fn(async () => ({ type: 'offer' })),
    createAnswer: vi.fn(async () => ({ type: 'answer' })),
    setLocalDescription: vi.fn(),
    setRemoteDescription: vi.fn(async () => {}),
    addIceCandidate: vi.fn(async () => {}),
    getStats: vi.fn(async () => new Map<string, object>()),
    close: vi.fn(),
  };
  let iceConfig: RTCConfiguration | undefined;
  vi.stubGlobal('RTCPeerConnection', class {
    constructor(config?: RTCConfiguration) {
      iceConfig = config;
      return pc;
    }
  });
  const callbacks = {
    auto,
    signal: vi.fn(async (_signal: GameMatchSignal) => ({ ok: true })),
    onState: vi.fn(),
    onTransport: vi.fn(),
    onFallback: vi.fn(),
    currentRound: () => 1,
  };
  const peer = createGamePeer({ ...session, stunUrls, ...extra }, slot, callbacks)!;
  return { peer, channel, pc, getIceConfig: () => iceConfig, ...callbacks };
}

describe('game peer transport', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('enables TURN only with complete settings and follows the selected pair across migrations', async () => {
    const turnUrls = ['turn:relay.example.test:3478', 'turns:relay.example.test:443?transport=tcp'];
    const stun = 'stun:example.test:3478';
    const incomplete = setup(1, [stun], { turnUrls });
    expect(incomplete.getIceConfig()?.iceServers).toEqual([{ urls: stun }]);
    incomplete.peer.close();
    const { pc, peer, channel, getIceConfig, onTransport } = setup(1, [stun], {
      turnUrls, turnUsername: 'test', turnCredential: 'test-only',
    });
    expect(getIceConfig()?.iceServers).toEqual([
      { urls: stun },
      ...turnUrls.map(urls => ({ urls, username: 'test', credential: 'test-only' })),
    ]);
    const stats = new Map<string, object>([
      ['transport', { type: 'transport', selectedCandidatePairId: 'live' }],
      ['live', { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b' }],
      ['old', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'a', remoteCandidateId: 'a' }],
      ['a', { candidateType: 'host' }], ['b', { candidateType: 'relay' }],
    ]);
    pc.getStats.mockResolvedValue(stats);
    channel.readyState = 'open';
    channel.onopen();
    await vi.advanceTimersByTimeAsync(0);
    expect(onTransport).toHaveBeenLastCalledWith('turn');
    stats.set('b', { candidateType: 'srflx' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onTransport).toHaveBeenLastCalledWith('p2p');
    stats.set('b', { candidateType: 'relay' });
    vi.advanceTimersByTime(5_000);
    peer.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(onTransport).toHaveBeenLastCalledWith('relay');
  });

  it('sends the initial SDP within 80ms and batches late ICE behind its acknowledgement', async () => {
    const { pc, peer, signal } = setup(0, [], { trickleIce: true });
    pc.iceGatheringState = 'gathering';
    let acknowledge!: () => void;
    signal.mockImplementationOnce(() => new Promise(resolve => {
      acknowledge = () => resolve({ ok: true });
    }));
    await vi.advanceTimersByTimeAsync(80);
    expect(signal).toHaveBeenCalledWith(expect.objectContaining({ type: 'offer', sdp: 'local' }));
    for (const candidate of ['candidate:1 typ srflx', 'candidate:1 typ srflx', 'candidate:2 typ relay']) {
      pc.onicecandidate?.({ candidate: { candidate } });
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(signal).toHaveBeenCalledTimes(1);
    acknowledge();
    await vi.advanceTimersByTimeAsync(0);
    expect(signal).toHaveBeenLastCalledWith({
      matchId: 'match', sessionId: 'session', type: 'ice',
      candidates: ['candidate:1 typ srflx', 'candidate:2 typ relay'],
    });
    pc.onicecandidate?.({ candidate: { candidate: 'candidate:3 typ relay' } });
    peer.close();
    await vi.runAllTimersAsync();
    expect(signal).toHaveBeenCalledTimes(2);
  });

  it('waits for remote SDP before adding candidates and survives a rejected address', async () => {
    const { peer, pc } = setup(1, [], { trickleIce: true });
    const ice = { matchId: 'match', sessionId: 'session', type: 'ice' as const, candidates: ['candidate:a', 'candidate:b'] };
    let ready!: () => void;
    pc.setRemoteDescription.mockImplementationOnce(() => new Promise<void>(resolve => { ready = resolve; }));
    pc.addIceCandidate.mockRejectedValueOnce(new Error('unsupported address'));
    const offer = peer.receiveSignal({ matchId: 'match', sessionId: 'session', type: 'offer', sdp: 'remote' });
    const batch = peer.receiveSignal(ice);
    await peer.receiveSignal({ ...ice, sessionId: 'stale' });
    expect(pc.addIceCandidate).not.toHaveBeenCalled();
    ready();
    await Promise.all([offer, batch]);
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(2);
    expect(pc.addIceCandidate).toHaveBeenLastCalledWith({ candidate: 'candidate:b', sdpMLineIndex: 0 });
    expect(pc.close).not.toHaveBeenCalled();
    peer.close();
  });

  it('lets Auto recover from a brief interruption but relays on sustained congestion or silence', () => {
    const { peer, pc, channel, onFallback } = setup(1, [], {}, true);
    channel.readyState = 'open';
    channel.onopen();
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange?.();
    vi.advanceTimersByTime(500);
    pc.iceConnectionState = 'connected';
    pc.oniceconnectionstatechange?.();
    channel.bufferedAmount = 1024;
    expect(peer.send(frame)).toBe(true);
    vi.advanceTimersByTime(760);
    expect(peer.send(frame)).toBe(false);
    expect(onFallback).toHaveBeenCalledWith(expect.objectContaining({ reason: 'peer-congested' }));
    const silent = setup(1, [], {}, true);
    silent.channel.readyState = 'open';
    silent.channel.onopen();
    silent.channel.onmessage({ data: silent.channel.send.mock.calls[0]![0] });
    vi.advanceTimersByTime(2_501);
    expect(silent.peer.send(frame)).toBe(false);
    expect(silent.onFallback).toHaveBeenCalledWith(expect.objectContaining({ reason: 'peer-stalled' }));
  });

  it('batches ICE into the offer, switches from relay to direct and falls back on a stalled channel', async () => {
    const { peer, channel, pc, signal, onTransport, onFallback, getIceConfig } = setup(0, [
      'stun:stun.miwifi.com:3478',
      'stun:stun.cloudflare.com:3478',
    ]);
    expect(getIceConfig()?.iceServers).toEqual([
      { urls: 'stun:stun.miwifi.com:3478' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ]);
    pc.iceGatheringState = 'gathering';
    expect(peer.send(frame)).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(signal).not.toHaveBeenCalled();
    pc.localDescription.sdp = 'with candidates';
    await vi.advanceTimersByTimeAsync(2500);
    expect(signal).toHaveBeenCalledWith({
      matchId: 'match', sessionId: 'session', type: 'offer', sdp: 'with candidates',
    });
    expect(pc.createDataChannel).toHaveBeenCalledWith('state', expect.objectContaining({
      ordered: false, maxRetransmits: 0,
    }));
    channel.readyState = 'open';
    channel.onopen();
    expect(onTransport).toHaveBeenLastCalledWith('p2p');
    const ping = channel.send.mock.calls[0]![0];
    channel.onmessage({ data: ping });
    expect(peer.send(frame)).toBe(true);
    const sentBin = channel.send.mock.calls.find((c) => c[0] instanceof ArrayBuffer && c[0].byteLength === 28)?.[0] as ArrayBuffer;
    expect(sentBin).toBeInstanceOf(ArrayBuffer);
    expect(decodePeerStateBinary(sentBin, 'match', 0)).toEqual({ ...frame, slot: 0, seq: 1 });
    channel.bufferedAmount = 1000;
    const beforeDrop = channel.send.mock.calls.length;
    expect(peer.send(frame)).toBe(true);
    expect(channel.send).toHaveBeenCalledTimes(beforeDrop);
    vi.advanceTimersByTime(6100);
    expect(peer.send(frame)).toBe(false);
    expect(onTransport).toHaveBeenLastCalledWith('relay');
    expect(onFallback).toHaveBeenCalledWith(expect.objectContaining({ reason: 'peer-stalled' }));
    expect(pc.close).toHaveBeenCalledOnce();
  });

  it('finishes ICE gathering shortly after receiving a public srflx candidate', async () => {
    const { pc, signal, onFallback } = setup(0, ['stun:stun.miwifi.com:3478']);
    pc.iceGatheringState = 'gathering';
    await vi.advanceTimersByTimeAsync(50);
    pc.localDescription.sdp = 'with srflx';
    pc.onicecandidate?.({ candidate: { candidate: 'candidate:1 1 udp 1686052607 1.2.3.4 54321 typ srflx' } });
    await vi.advanceTimersByTimeAsync(450);
    expect(signal).toHaveBeenCalledWith({
      matchId: 'match', sessionId: 'session', type: 'offer', sdp: 'with srflx',
    });
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('tolerates brief ICE disconnected state and closes only after grace expires', () => {
    const { pc, channel, onTransport, onFallback } = setup(1);
    channel.readyState = 'open';
    channel.onopen();
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange?.();
    vi.advanceTimersByTime(2000);
    pc.iceConnectionState = 'connected';
    pc.oniceconnectionstatechange?.();
    vi.advanceTimersByTime(3000);
    expect(pc.close).not.toHaveBeenCalled();
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange?.();
    vi.advanceTimersByTime(4100);
    expect(pc.close).toHaveBeenCalledOnce();
    expect(onTransport).toHaveBeenLastCalledWith('relay');
    expect(onFallback).toHaveBeenCalledWith(expect.objectContaining({ reason: 'ice-disconnected' }));
  });

  it('stays bidirectional with a JSON-only peer until binary support is confirmed', () => {
    const { peer, channel, onState } = setup(0);
    channel.readyState = 'open';
    channel.onopen();
    for (let seq = 1; seq <= 8; seq++) {
      vi.advanceTimersByTime(1000);
      channel.onmessage({ data: JSON.stringify({ ...frame, seq }) });
      expect(peer.send(frame)).toBe(true);
      const raw = channel.send.mock.calls.at(-1)![0];
      expect(JSON.parse(raw)).toEqual({ ...frame, seq });
    }
    expect(onState).toHaveBeenCalledTimes(8);
    peer.close();
  });

  it('answers only the current offer and applies only fresh, valid opponent snapshots', async () => {
    const { peer, channel, pc, signal, onState } = setup(1);
    const offer = { matchId: 'match', sessionId: 'session', type: 'offer', sdp: 'remote' } as const;
    await peer.receiveSignal({ ...offer, sessionId: 'old' });
    expect(pc.setRemoteDescription).not.toHaveBeenCalled();
    await peer.receiveSignal(offer);
    await peer.receiveSignal(offer);
    expect(pc.setRemoteDescription).toHaveBeenCalledOnce();
    expect(signal).toHaveBeenCalledWith({ ...offer, type: 'answer', sdp: 'local' });
    channel.onopen();
    const receive = (fields: object) => channel.onmessage?.({ data: JSON.stringify({ ...frame, ...fields }) });
    channel.onmessage?.({ data: 'bad json' });
    receive({ seq: 3, round: 2 });
    receive({ seq: 3, matchId: 'other' });
    receive({ seq: 3, x: 1e6 });
    receive({ seq: 2, slot: 1 });
    receive({ seq: 1 });
    receive({ seq: 2 });
    expect(onState).toHaveBeenCalledOnce();
    expect(onState).toHaveBeenCalledWith({ ...frame, seq: 2, slot: 0 });
    const detachedOnMessage = channel.onmessage;
    peer.close();
    expect(channel.onmessage).toBeNull();
    detachedOnMessage?.({ data: JSON.stringify({ ...frame, seq: 3 }) });
    expect(onState).toHaveBeenCalledOnce();
  });

  it('cleans up on negotiation timeout or exit during ICE gathering', async () => {
    const guest = setup(1);
    vi.advanceTimersByTime(15000);
    expect(guest.onTransport).toHaveBeenLastCalledWith('relay');
    expect(guest.onFallback).toHaveBeenCalledWith(expect.objectContaining({ reason: 'negotiation-timeout' }));
    expect(guest.channel.close).toHaveBeenCalledOnce();
    const host = setup(0);
    host.pc.iceGatheringState = 'gathering';
    await vi.advanceTimersByTimeAsync(100);
    host.peer.close();
    await vi.runAllTimersAsync();
    expect(host.signal).not.toHaveBeenCalled();
    expect(host.pc.close).toHaveBeenCalledOnce();
  });
});
