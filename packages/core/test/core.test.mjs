import test from 'node:test';
import assert from 'node:assert/strict';
import { MarkSet, ZorvDoc, ZorvList, ZorvMap } from '../dist/index.js';

test('ZorvDoc insert, delete, delta sync, undo/redo, undo serialize, and compactSnapshotAt', async () => {
  const p1 = await ZorvDoc.create(1n);
  const p2 = await ZorvDoc.create(2n);

  const d1 = p1.insert(0, 'hello world');
  assert.equal(p1.getText(), 'hello world');
  assert.equal(p2.applyDelta(d1) > 0, true);
  assert.equal(p2.getText(), 'hello world');

  const d2 = p1.delete(5, 6);
  assert.equal(p1.getText(), 'hello');
  p2.applyDelta(d2);
  assert.equal(p2.getText(), 'hello');

  const stats = p1.getStats();
  assert.equal(stats.activeChars, 5);
  assert.equal(stats.tombstoneChars, 6);

  const undoBlob = p1.serializeUndo();
  const p1Reload = await ZorvDoc.create(1n);
  p1Reload.applyDelta(p1.encodeDelta());
  assert.equal(p1Reload.deserializeUndo(undoBlob), true);

  const u = p1Reload.undo();
  p2.applyDelta(u);
  assert.equal(p1Reload.getText(), 'hello world');
  assert.equal(p2.getText(), 'hello world');

  const r = p1Reload.redo();
  p2.applyDelta(r);
  assert.equal(p1Reload.getText(), 'hello');
  assert.equal(p2.getText(), 'hello');

  const snap = p1Reload.compactSnapshotAt(p1Reload.getStateVector());
  const p3 = await ZorvDoc.create(3n);
  assert.equal(p3.applyCompactSnapshot(snap), true);
  assert.equal(p3.getText(), 'hello');
  assert.equal(p3.getStats().tombstoneChars, 0);

  p1.destroy();
  p1Reload.destroy();
  p2.destroy();
  p3.destroy();
});

test('ZorvMap, ZorvList, and MarkSet WASM wrappers', async () => {
  const m1 = await ZorvMap.create(1n);
  const m2 = await ZorvMap.create(2n);
  m1.set('k', 'v1');
  m2.set('k', 'v2');
  assert.equal(m1.applyDelta(m2.encodeDelta()), true);
  assert.equal(m1.get('k'), 'v2');

  const l1 = await ZorvList.create(1n);
  const l2 = await ZorvList.create(2n);
  l1.insert(0, 'a');
  l1.insert(1, 'b');
  assert.equal(l2.applyDelta(l1.encodeDelta()), true);
  assert.equal(l2.size(), 2);
  assert.equal(l2.get(1), 'b');

  const doc = await ZorvDoc.create(1n);
  doc.insert(0, 'abcdef');
  const ms1 = await MarkSet.create(1n);
  ms1.addMark({ clientId: 1n, clock: 1 }, { clientId: 1n, clock: 4 }, 'bold', 'true');
  const marks = ms1.getMarksAt(doc, 2);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].attr, 'bold');

  const ms2 = await MarkSet.create(2n);
  assert.equal(ms2.decode(ms1.encode()), true);
  assert.equal(ms2.getMarksAt(doc, 2).length, 1);

  ms1.destroy();
  ms2.destroy();
  doc.destroy();
  l1.destroy();
  l2.destroy();
  m1.destroy();
  m2.destroy();
});

test('ZorvDoc maps UTF-16 indices accurately for non-ASCII and emoji text', async () => {
  const d1 = await ZorvDoc.create(1n);
  const d2 = await ZorvDoc.create(2n);

  d2.applyDelta(d1.insert(0, 'café😀!'));
  assert.equal(d1.getText(), 'café😀!');

  d2.applyDelta(d1.insert(6, 'X'));
  assert.equal(d1.getText(), 'café😀X!');
  assert.equal(d2.getText(), 'café😀X!');

  d2.applyDelta(d1.delete(4, 2));
  assert.equal(d1.getText(), 'caféX!');
  assert.equal(d2.getText(), 'caféX!');

  d2.applyDelta(d1.delete(3, 1));
  assert.equal(d1.getText(), 'cafX!');
  assert.equal(d2.getText(), 'cafX!');

  d2.applyDelta(d1.insert(1, '中'));
  assert.equal(d1.getText(), 'c中afX!');
  d2.applyDelta(d1.insert(2, '—'));
  assert.equal(d1.getText(), 'c中—afX!');
  assert.equal(d2.getText(), 'c中—afX!');

  d1.destroy();
  d2.destroy();
});

test('ZorvMap concurrent key overwrites, deletions, re-insertions, and nested payloads converge', async () => {
  const m1 = await ZorvMap.create(1n);
  const m2 = await ZorvMap.create(2n);

  // Concurrent updates on distinct and overlapping keys
  m1.set('shared', 'from-1');
  m1.set('only-1', JSON.stringify({ nested: { count: 1, tags: ['a'] } }));
  m2.set('shared', 'from-2');
  m2.set('only-2', 'café🚀');

  // Bidirectional delta exchange must converge identically
  const d1 = m1.encodeDelta();
  const d2 = m2.encodeDelta();
  assert.equal(m1.applyDelta(d2), true);
  assert.equal(m2.applyDelta(d1), true);

  assert.equal(m1.get('shared'), m2.get('shared'));
  assert.equal(m1.get('only-1'), m2.get('only-1'));
  assert.equal(m1.get('only-2'), 'café🚀');
  assert.equal(m2.get('only-2'), 'café🚀');

  // Nested payload update + delete/re-set lifecycle
  m1.set('only-1', JSON.stringify({ nested: { count: 2, tags: ['a', 'b'] } }));
  m2.delete('only-2');
  assert.equal(m2.has('only-2'), false);
  assert.equal(m2.get('only-2'), null);

  m1.applyDelta(m2.encodeDelta());
  m2.applyDelta(m1.encodeDelta());
  assert.equal(m1.has('only-2'), false);
  assert.deepEqual(JSON.parse(m2.get('only-1')), { nested: { count: 2, tags: ['a', 'b'] } });

  // Re-setting a previously deleted key
  m2.set('only-2', 'restored');
  m1.applyDelta(m2.encodeDelta());
  assert.equal(m1.has('only-2'), true);
  assert.equal(m1.get('only-2'), 'restored');

  m1.destroy();
  m2.destroy();
});

test('ZorvList boundary insertions, deletions, out-of-bounds guards, and concurrent sync', async () => {
  const l1 = await ZorvList.create(1n);
  const l2 = await ZorvList.create(2n);

  // Empty list boundary checks
  assert.equal(l1.size(), 0);
  assert.equal(l1.get(0), null);
  assert.equal(l1.delete(0), false);

  // Insert at start, end, and middle
  l1.insert(0, 'head');
  l1.insert(1, 'tail');
  l1.insert(1, 'mid');
  assert.equal(l1.size(), 3);
  assert.equal(l1.get(0), 'head');
  assert.equal(l1.get(1), 'mid');
  assert.equal(l1.get(2), 'tail');
  assert.equal(l1.get(3), null);

  // Sync baseline to l2, then perform concurrent boundary edits
  assert.equal(l2.applyDelta(l1.encodeDelta()), true);
  assert.equal(l2.size(), 3);

  l1.insert(0, 'peer1-start');
  l2.insert(l2.size(), 'peer2-end');
  l1.delete(2); // delete 'mid' on l1 (index 2 after peer1-start inserted at 0)

  const delta1 = l1.encodeDelta();
  const delta2 = l2.encodeDelta();
  assert.equal(l1.applyDelta(delta2), true);
  assert.equal(l2.applyDelta(delta1), true);

  assert.equal(l1.size(), l2.size());
  const items1 = Array.from({ length: l1.size() }, (_, i) => l1.get(i));
  const items2 = Array.from({ length: l2.size() }, (_, i) => l2.get(i));
  assert.deepEqual(items1, items2);
  assert.equal(items1.includes('peer1-start'), true);
  assert.equal(items1.includes('peer2-end'), true);
  assert.equal(items1.includes('mid'), false);

  // Delete remaining boundary items down to empty
  while (l1.size() > 0) {
    assert.equal(l1.delete(l1.size() - 1), true);
  }
  assert.equal(l1.size(), 0);
  assert.equal(l1.delete(0), false);

  l1.destroy();
  l2.destroy();
});

test('ZorvDoc binary state vector delta sync converges across peers', async () => {
  const p1 = await ZorvDoc.create(1n);
  const p2 = await ZorvDoc.create(2n);
  const p3 = await ZorvDoc.create(3n);

  p2.applyDelta(p1.insert(0, 'alpha '));
  p3.applyDelta(p1.encodeDelta(p3.getStateVector()));
  assert.equal(p3.getText(), 'alpha ');

  // Offline divergent edits while p3 stays behind
  p1.insert(p1.getText().length, 'beta');
  p2.insert(0, 'start: ');

  // Incremental delta sync via remote state vectors
  const sv2 = p2.getStateVector();
  const sv1 = p1.getStateVector();
  p2.applyDelta(p1.encodeDelta(sv2));
  p1.applyDelta(p2.encodeDelta(sv1));
  assert.equal(p1.getText(), p2.getText());

  // Catch up p3 from p1 using p3's binary state vector
  const deltaForP3 = p1.encodeDelta(p3.getStateVector());
  assert.equal(deltaForP3.byteLength > 0, true);
  p3.applyDelta(deltaForP3);
  assert.equal(p3.getText(), p1.getText());

  // No-op delta applies 0 operations when already synchronized
  assert.equal(p3.applyDelta(p1.encodeDelta(p3.getStateVector())), 0);

  p1.destroy();
  p2.destroy();
  p3.destroy();
});
