'use strict';
// 追加181：owner-bound 活流；句柄身份就是本次执行代次，不能按 requestId 写回旧轮次。
// 普通活动保留有界尾环，reasoning 按 round 留最新快照；旁观不会重新调用 provider。
const MAX_FRAMES = 300, MAX_ENTRIES = 60, TTL_MS = 15 * 60 * 1000;
const MAX_BYTES = 2 * 1024 * 1024, MAX_SNAPSHOTS = 128;

function createLiveTurnRegistry({ maxFrames = MAX_FRAMES, maxEntries = MAX_ENTRIES, ttlMs = TTL_MS,
  maxBytes = MAX_BYTES, maxSnapshots = MAX_SNAPSHOTS, clock = Date.now } = {}) {
  const turns = new Map();
  const keyFor = (requestId, userId) => JSON.stringify([userId, requestId]);
  const current = turn => Boolean(turn && turns.get(keyFor(turn.requestId, turn.userId)) === turn);
  const deliver = (turn, frame) => {
    for (const listener of turn.listeners) {
      try { if (listener(frame) === false) turn.listeners.delete(listener); }
      catch (_) { turn.listeners.delete(listener); /* 旁观者异常不污染轮次，也不留死 listener */ }
    }
  };
  function prune() {
    const now = clock();
    for (const [key, turn] of turns) if (turn.finished && now - turn.finishedAt >= ttlMs) turns.delete(key);
    // running 不因条数封顶而被踢掉；只淘汰已完成的保留项，最早完成者优先。
    const finished = [...turns.entries()].filter(([, turn]) => turn.finished).sort((a, b) => a[1].finishedAt - b[1].finishedAt);
    for (const [key] of finished) { if (turns.size <= maxEntries) break; turns.delete(key); }
  }
  const metadata = turn => ({ contractVersion: 1, requestId: turn.requestId, conversationId: turn.conversationId,
    message: turn.message, startedAt: turn.startedAt, finished: turn.finished, lastSequence: turn.streamSequence });
  function frameFor(turn, event, data) {
    try {
      const encoded = JSON.stringify({ ...(data || {}), streamSequence: turn.streamSequence + 1, streamAt: clock() });
      const frame = { event, data: JSON.parse(encoded), bytes: Buffer.byteLength(encoded) + Buffer.byteLength(event) };
      turn.streamSequence++;
      return frame;
    } catch (_) { return null; }
  }
  function trim(turn) {
    while (turn.frames.length > maxFrames || turn.bufferedBytes > maxBytes && turn.frames.length) {
      turn.bufferedBytes -= turn.frames.shift().bytes;
    }
    while (turn.snapshots.size > maxSnapshots || turn.bufferedBytes > maxBytes && turn.snapshots.size) {
      const key = turn.snapshots.keys().next().value;
      turn.bufferedBytes -= turn.snapshots.get(key).bytes; turn.snapshots.delete(key);
    }
  }
  return {
    begin({ requestId, userId, conversationId = null, message = '' }) {
      if (typeof requestId !== 'string' || !requestId || typeof userId !== 'string' || !userId) return null;
      prune();
      const key = keyFor(requestId, userId);
      if (turns.has(key)) return null; // duplicate POST 不接管、不覆盖原执行
      const turn = { requestId, userId, conversationId, message: typeof message === 'string' ? message.slice(0, 1500) : '',
        startedAt: clock(), finishedAt: null, finished: false, frames: [], snapshots: new Map(), bufferedBytes: 0,
        streamSequence: 0, listeners: new Set(), finalFrame: null, replayUnavailable: false };
      turns.set(key, turn);
      prune();
      return turn;
    },
    isCurrent: current,
    metadata,
    updateMetadata(turn, data) {
      if (!current(turn) || turn.finished || data?.requestId !== turn.requestId
        || typeof data.conversationId !== 'string' || !data.conversationId) return null;
      turn.conversationId = data.conversationId;
      const frame = { event: 'turn', data: metadata(turn) };
      deliver(turn, frame);
      return frame;
    },
    record(turn, event, data) {
      if (!current(turn) || turn.finished || typeof event !== 'string' || !event || ['done', 'error', 'turn'].includes(event)) return null;
      const frame = frameFor(turn, event, data);
      if (!frame) return null;
      const snapshotKey = ['reasoning_status', 'reasoning_delta'].includes(event) && Number.isInteger(data?.round) && data.round > 0
        ? `${event}:${data.round}` : null;
      if (snapshotKey) {
        const prior = turn.snapshots.get(snapshotKey);
        if (prior) turn.bufferedBytes -= prior.bytes;
        turn.snapshots.delete(snapshotKey);
        if (frame.bytes <= maxBytes) { turn.snapshots.set(snapshotKey, frame); turn.bufferedBytes += frame.bytes; }
      } else if (frame.bytes <= maxBytes) { turn.frames.push(frame); turn.bufferedBytes += frame.bytes; }
      trim(turn);
      deliver(turn, frame);
      return frame;
    },
    end(turn, event, data) {
      if (!current(turn) || turn.finished || (event !== 'done' && event !== 'error')) return null;
      const frame = frameFor(turn, event, data);
      if (!frame) return null;
      turn.finished = true; turn.finishedAt = clock();
      // 不截断/改包终帧。超过保留字节上限时仍实时交付，迟到者读持久回执。
      if (frame.bytes <= maxBytes) {
        turn.finalFrame = frame; turn.bufferedBytes += frame.bytes; trim(turn);
      } else {
        turn.frames = []; turn.snapshots.clear(); turn.bufferedBytes = 0; turn.replayUnavailable = true;
      }
      deliver(turn, frame);
      turn.listeners.clear();
      prune();
      return frame;
    },
    attach(requestId, userId) {
      prune(); // TTL 从 finishedAt 起算，每次 attach 强校验，不依赖 begin/liveFor 触发清理
      const turn = turns.get(keyFor(requestId, userId));
      return turn && !turn.replayUnavailable ? turn : null;
    },
    replay(turn, since = 0) {
      if (!current(turn)) return [];
      return [...turn.frames, ...turn.snapshots.values(), ...(turn.finalFrame ? [turn.finalFrame] : [])]
        .filter(frame => frame.data.streamSequence > since).sort((a, b) => a.data.streamSequence - b.data.streamSequence)
        .map(frame => ({ event: frame.event, data: { ...frame.data, replay: true } }));
    },
    subscribe(turn, listener) {
      if (!current(turn) || turn.finished || typeof listener !== 'function') return () => {};
      turn.listeners.add(listener);
      return () => turn.listeners.delete(listener);
    },
    // 会话级提示：优先返回仍在运行的轮次，否则返回最近一条可重放的终态轮次。
    liveFor(userId, conversationId) {
      prune();
      let found = null;
      for (const turn of turns.values()) {
        if (turn.userId !== userId || turn.conversationId !== conversationId || turn.replayUnavailable) continue;
        if (!found || (!turn.finished && (found.finished || turn.startedAt > found.startedAt))
          || turn.finished && found.finished && turn.startedAt > found.startedAt) found = turn;
      }
      return found ? metadata(found) : null;
    },
  };
}

module.exports = { createLiveTurnRegistry, MAX_FRAMES, MAX_ENTRIES, TTL_MS, MAX_BYTES, MAX_SNAPSHOTS };
