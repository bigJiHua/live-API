const { createLiveTurnRegistry } = require('../../src/modules/ai/service/conversation/liveTurns');
function setup(options = {}) {
  let now = 1000;
  const registry = createLiveTurnRegistry({ clock: () => now, ...options });
  const begin = (requestId = 'same-id', userId = 'owner') => registry.begin({ requestId, userId, message: '原话' });
  return { registry, begin, at: value => { now = value; } };
}

test('owner+requestId is independent, duplicate begin does not replace it, and all mutations require the exact execution handle', () => {
  const { registry: r, begin } = setup(), a = begin(), b = begin('same-id', 'other');
  expect(begin()).toBeNull();
  expect(r.attach('same-id', 'owner')).toBe(a); expect(r.attach('same-id', 'other')).toBe(b);
  expect(r.attach('same-id', 'stranger')).toBeNull();
  const forged = { ...a };
  expect(r.record(forged, 'status', {})).toBeNull(); expect(r.record('same-id', 'status', {})).toBeNull();
  expect(r.end(forged, 'error', {})).toBeNull();
  expect(r.updateMetadata(forged, { requestId: 'same-id', conversationId: 'foreign' })).toBeNull();
  const data = { stage: 'running', streamSequence: 999, streamAt: -1 };
  expect(r.record(a, 'status', data).data).toEqual({ stage: 'running', streamSequence: 1, streamAt: 1000 });
  data.stage = 'mutated'; expect(r.replay(a)[0].data.stage).toBe('running');
  expect(r.replay(b)).toEqual([]);
});

test('TTL starts at finishedAt and attach strictly expires finished handles without expelling long-running turns', () => {
  const { registry: r, begin, at } = setup({ ttlMs: 100, maxEntries: 1 }), running = begin(), old = begin('old');
  at(10000); expect(r.attach('same-id', 'owner')).toBe(running);
  r.end(old, 'done', { status: 200 }); // maxEntries only evicts finished, never running
  expect(r.attach('same-id', 'owner')).toBe(running); expect(r.attach('old', 'owner')).toBeNull();
  const fresh = begin('old'); expect(fresh).not.toBe(old);
  expect(r.record(old, 'status', {})).toBeNull(); expect(r.end(old, 'error', {})).toBeNull();
  expect(r.updateMetadata(old, { requestId: 'old', conversationId: 'late' })).toBeNull();
  expect(r.attach('old', 'owner')).toBe(fresh);
  r.end(running, 'done', { status: 200 });
  expect(r.attach('old', 'owner')).toBe(fresh);
  const isolated = setup({ ttlMs: 100 }), t = isolated.begin();
  isolated.at(50000); isolated.registry.end(t, 'done', { status: 200 });
  isolated.at(50099); expect(isolated.registry.attach('same-id', 'owner')).toBe(t);
  isolated.at(50100); expect(isolated.registry.attach('same-id', 'owner')).toBeNull();
});

test('more than 300 events preserve each latest reasoning snapshot/status outside the bounded activity tail and replay is ordered after since', () => {
  const { registry: r, begin, at } = setup(), t = begin();
  r.record(t, 'reasoning_status', { round: 1, status: 'thinking' });
  r.record(t, 'reasoning_delta', { round: 1, sequence: 1, mode: 'snapshot', text: '早期' });
  r.record(t, 'reasoning_delta', { round: 2, sequence: 1, mode: 'snapshot', text: '第二轮' });
  for (let i = 0; i < 350; i++) r.record(t, 'status', { stage: 'running', i });
  at(2000);
  const latest = r.record(t, 'reasoning_delta', { round: 1, sequence: 2, mode: 'snapshot', text: '最新' });
  expect(t.frames).toHaveLength(300); expect(t.snapshots.size).toBe(3);
  const replay = r.replay(t);
  expect(replay.map(f => f.data.streamSequence)).toEqual([...replay.map(f => f.data.streamSequence)].sort((a, b) => a - b));
  expect(replay.filter(f => f.event === 'reasoning_delta').map(f => f.data.text)).toEqual(['第二轮', '最新']);
  expect(replay.some(f => f.event === 'reasoning_status' && f.data.streamAt === 1000)).toBe(true);
  expect(r.replay(t, latest.data.streamSequence - 1)).toEqual([{ event: latest.event, data: { ...latest.data, replay: true } }]);
  expect(r.replay(t, latest.data.streamSequence)).toEqual([]);
});

test('record/end use one stable sequence and timestamp; terminal replay keeps its package and is included only above the cursor', () => {
  const { registry: r, begin, at } = setup(), t = begin(), events = [];
  r.subscribe(t, frame => events.push(frame));
  const first = r.record(t, 'reasoning_delta', { round: 1, sequence: 42, text: '思考' });
  at(3000); const end = r.end(t, 'done', { status: 200, data: { answer: '答复' }, traceId: 'trace' });
  expect(first.data).toMatchObject({ sequence: 42, streamSequence: 1, streamAt: 1000 });
  expect(end.data).toEqual({ status: 200, data: { answer: '答复' }, traceId: 'trace', streamSequence: 2, streamAt: 3000 });
  expect(events).toEqual([first, end]); expect(t.listeners.size).toBe(0);
  expect(r.replay(t, 1)).toEqual([{ event: 'done', data: { ...end.data, replay: true } }]);
  expect(r.replay(t, 2)).toEqual([]); expect(r.metadata(t)).toMatchObject({ finished: true, lastSequence: end.data.streamSequence });
  expect(r.end(t, 'error', {})).toBeNull(); expect(r.record(t, 'status', {})).toBeNull();
});

test('metadata only changes the current handle after a matching requestId and safely fans out to active subscribers', () => {
  const { registry: r, begin } = setup(), t = begin(), listener = jest.fn();
  r.subscribe(t, listener);
  expect(r.updateMetadata(t, { requestId: 'different', conversationId: 'foreign' })).toBeNull();
  const frame = r.updateMetadata(t, { requestId: t.requestId, conversationId: 'owned' });
  expect(frame.data).toEqual({ contractVersion: 1, requestId: t.requestId, conversationId: 'owned', message: '原话', startedAt: 1000, finished: false, lastSequence: 0 });
  expect(listener).toHaveBeenCalledWith(frame); expect(r.liveFor('owner', 'owned')).toMatchObject({ requestId: t.requestId });
  expect(r.liveFor('other', 'owned')).toBeNull(); expect(t.streamSequence).toBe(0);
});

test('throwing or closed listeners are detached, unsubscribe is idempotent, and no terminal listeners leak', () => {
  const { registry: r, begin } = setup(), t = begin(), good = jest.fn(), bad = jest.fn(() => { throw Error('closed'); }), closed = jest.fn(() => false);
  const stop = r.subscribe(t, good); r.subscribe(t, bad); r.subscribe(t, closed);
  r.record(t, 'status', {}); expect(t.listeners.size).toBe(1);
  r.record(t, 'status', {}); expect(good).toHaveBeenCalledTimes(2); expect(bad).toHaveBeenCalledTimes(1); expect(closed).toHaveBeenCalledTimes(1);
  stop(); stop(); expect(t.listeners.size).toBe(0);
  r.subscribe(t, good); r.end(t, 'error', { status: 503, code: 'SYNTHETIC' }); expect(t.listeners.size).toBe(0);
});

test('all retained frames including snapshots/terminal obey byte and count caps, without truncating terminal packages', () => {
  const { registry: r, begin } = setup({ maxBytes: 500, maxFrames: 3, maxSnapshots: 2 }), t = begin();
  for (let round = 1; round < 10; round++) r.record(t, 'reasoning_delta', { round, sequence: 1, text: '甲'.repeat(20) });
  for (let i = 0; i < 10; i++) r.record(t, 'status', { i, text: '乙'.repeat(20) });
  expect(t.frames.length).toBeLessThanOrEqual(3); expect(t.snapshots.size).toBeLessThanOrEqual(2); expect(t.bufferedBytes).toBeLessThanOrEqual(500);
  r.end(t, 'done', { status: 200, data: { answer: '答复' } });
  expect(t.bufferedBytes).toBeLessThanOrEqual(500); expect(t.finalFrame.data.data.answer).toBe('答复');
  const oversized = begin('oversized'), listener = jest.fn(); r.subscribe(oversized, listener);
  const terminal = r.end(oversized, 'done', { status: 200, data: { answer: '字'.repeat(1000) } });
  expect(listener).toHaveBeenCalledWith(terminal); expect(terminal.data.data.answer).toHaveLength(1000);
  expect(oversized.bufferedBytes).toBe(0); expect(r.attach('oversized', 'owner')).toBeNull();
});
