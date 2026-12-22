import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  freeSlots, surveyTally, openItems, surveyNextRoundState, surveyAutoAssign, capacityLabel,
} from '../src/survey.js';

const G = { m1: 'M', m2: 'M', m3: 'M', f1: 'F', f2: 'F', f3: 'F' };
const genderOf = (u) => G[u];

test('freeSlots: 男女の枠を先に使い、あふれた分は「誰でも」枠を使う', () => {
  assert.deepEqual(freeSlots({ M: 1, F: 1, any: 2 }, ['M', 'M']), { M: 0, F: 1, any: 1 });
  assert.deepEqual(freeSlots({ M: 0, F: 0, any: 5 }, ['M', 'F']), { M: 0, F: 0, any: 3 });
  assert.deepEqual(freeSlots({ M: 1, F: 0, any: 0 }, ['M', 'M']), { M: 0, F: 0, any: 0 });
});

test('capacityLabel', () => {
  assert.equal(capacityLabel({ M: 1, F: 1, any: 0 }), '男1・女1');
  assert.equal(capacityLabel({ M: 0, F: 0, any: 5 }), '5名');
  assert.equal(capacityLabel({ M: 2, F: 0, any: 3 }), '男2・誰でも3');
});

test('surveyTally: 定員内なら全員確定、超えたら競合', () => {
  const items = { a: { M: 0, F: 0, any: 2 }, b: { M: 0, F: 0, any: 5 } };
  const r = surveyTally([
    { uid: 'm1', itemId: 'a' }, { uid: 'm2', itemId: 'a' }, { uid: 'f1', itemId: 'a' },
    { uid: 'f2', itemId: 'b' },
  ], items, {}, genderOf);
  assert.deepEqual(r.settled, [{ uid: 'f2', itemId: 'b' }]);
  assert.deepEqual(r.conflicts, [{ itemId: 'a', uids: ['f1', 'm1', 'm2'], slots: 2 }]);
});

test('surveyTally: 男女別の枠では、収まる性別は確定し、あふれた性別だけ競合', () => {
  const items = { rep: { M: 1, F: 1, any: 0 } };
  const r = surveyTally([
    { uid: 'm1', itemId: 'rep' }, { uid: 'm2', itemId: 'rep' }, { uid: 'f1', itemId: 'rep' },
  ], items, {}, genderOf);
  assert.deepEqual(r.settled, [{ uid: 'f1', itemId: 'rep' }]);
  assert.deepEqual(r.conflicts, [{ itemId: 'rep', uids: ['m1', 'm2'], slots: 1 }]);
});

test('surveyTally: 確定済みのメンバーの分は枠から引く', () => {
  const items = { a: { M: 0, F: 0, any: 2 } };
  const r = surveyTally([{ uid: 'm2', itemId: 'a' }, { uid: 'm3', itemId: 'a' }], items, { m1: 'a' }, genderOf);
  assert.deepEqual(r.settled, []);
  assert.deepEqual(r.conflicts, [{ itemId: 'a', uids: ['m2', 'm3'], slots: 1 }]);
});

test('openItems: 満員の性別と、その性別で競合中の項目は除く', () => {
  const items = { rep: { M: 1, F: 1, any: 0, no: 1 }, clean: { M: 0, F: 0, any: 2, no: 2 } };
  const members = { f1: 'rep' };
  assert.deepEqual(openItems(items, members, genderOf), { M: ['rep', 'clean'], F: ['clean'] });
  const reserved = surveyNextRoundState([{ itemId: 'rep', uids: ['m1', 'm2'], slots: 1 }]).reservedItems;
  assert.deepEqual(openItems(items, members, genderOf, reserved), { M: ['clean'], F: ['clean'] });
});

test('surveyAutoAssign: 競合は当事者から抽選、残りは空き枠へ。定員と男女を守る', () => {
  const players = Object.entries(G).map(([uid, gender]) => ({ uid, gender }));
  const items = { rep: { M: 1, F: 1, any: 0 }, clean: { M: 0, F: 0, any: 3 } };
  let seed = 1;
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const { assigned, unassigned } = surveyAutoAssign({
    players, items, members: { f1: 'rep' },
    conflicts: [{ itemId: 'rep', uids: ['m1', 'm2'], slots: 1 }],
  }, rand);
  const lottery = assigned.filter((a) => a.by === 'lottery');
  assert.equal(lottery.length, 1);
  assert.ok(['m1', 'm2'].includes(lottery[0].uid));
  assert.equal(assigned.filter((a) => a.itemId === 'clean').length, 3);
  assert.equal(unassigned.length, 1);  // 6 人に対して枠は 5
  assert.ok(!assigned.some((a) => a.uid === 'f1'));
});

test('surveyAutoAssign: fillAll=false なら抽選だけ', () => {
  const players = [{ uid: 'm1', gender: 'M' }, { uid: 'm2', gender: 'M' }, { uid: 'f1', gender: 'F' }];
  const items = { a: { M: 0, F: 0, any: 1 }, b: { M: 0, F: 0, any: 5 } };
  const r = surveyAutoAssign({ players, items, members: {}, conflicts: [{ itemId: 'a', uids: ['m1', 'm2'], slots: 1 }], fillAll: false });
  assert.equal(r.assigned.length, 1);
  assert.equal(r.unassigned.length, 2);
});
