// 希望調査（委員会・清掃分担など）の純粋ロジック（Firestore に依存しない。ブラウザとテストで共用）
//
// 項目 item = { name, M, F, any, no }
//   M / F : 男子枠・女子枠の人数、any : 男女問わずの枠の人数、no : 並び順
// members = { uid: itemId }（確定した所属）

const GENDERS = ['M', 'F'];

export const itemCapacity = (item) => (item?.M || 0) + (item?.F || 0) + (item?.any || 0);

/** 枠の表示（例：「男1・女1」「5名」「男2・誰でも3」） */
export function capacityLabel(item) {
  const parts = [];
  if (item.M) parts.push(`男${item.M}`);
  if (item.F) parts.push(`女${item.F}`);
  if (item.any) parts.push(parts.length ? `誰でも${item.any}` : `${item.any}名`);
  return parts.join('・') || '0名';
}

/** 項目を並び順で返す [[id, item], ...] */
export const sortedItems = (items) =>
  Object.entries(items || {}).sort(([, a], [, b]) => (a.no ?? 0) - (b.no ?? 0));

/** 項目の確定メンバー（uid 一覧） */
export const membersOf = (members, itemId) =>
  Object.entries(members || {}).filter(([, it]) => it === itemId).map(([u]) => u);

/**
 * 空き枠を数える。男女指定の枠を先に使い、あふれた分が「誰でも」枠を使う。
 * @param {object} item
 * @param {string[]} genders  すでに所属している人の性別
 * @returns {{M:number, F:number, any:number}}
 */
export function freeSlots(item, genders) {
  const free = { any: item.any || 0 };
  for (const g of GENDERS) {
    const n = genders.filter((x) => x === g).length;
    const cap = item[g] || 0;
    free[g] = Math.max(0, cap - n);
    free.any -= Math.max(0, n - cap);
  }
  free.any = Math.max(0, free.any);
  return free;
}

/** その性別の人があと何人入れるか */
export const roomFor = (free, gender) => free[gender] + free.any;

/** 項目に入れる性別か（定員の設定上） */
export const itemAccepts = (item, gender) => (item[gender] || 0) + (item.any || 0) > 0;

/**
 * 1 ラウンド分の希望を集計する。
 * 希望者が空き枠に収まる性別は全員確定、収まらない性別の希望者は競合（じゃんけん）になる。
 * @param {{uid:string, itemId:string}[]} votes
 * @param {object} items
 * @param {object} members
 * @param {(uid:string)=>string} genderOf
 * @returns {{settled:{uid:string,itemId:string}[], conflicts:{itemId:string,uids:string[],slots:number}[]}}
 */
export function surveyTally(votes, items, members, genderOf) {
  const byItem = new Map();
  for (const v of votes) {
    if (!items[v.itemId]) continue;
    if (!byItem.has(v.itemId)) byItem.set(v.itemId, []);
    byItem.get(v.itemId).push(v.uid);
  }
  const settled = [];
  const conflicts = [];
  for (const [itemId, uids] of byItem) {
    const free = freeSlots(items[itemId], membersOf(members, itemId).map(genderOf));
    const want = Object.fromEntries(GENDERS.map((g) => [g, uids.filter((u) => genderOf(u) === g)]));
    const overflow = Object.fromEntries(GENDERS.map((g) => [g, Math.max(0, want[g].length - free[g])]));
    if (overflow.M + overflow.F <= free.any) {
      for (const u of uids) settled.push({ uid: u, itemId });
      continue;
    }
    // 自分の性別の枠だけで収まる性別は確定。あふれた性別の希望者どうしで残りの枠を争う
    const contested = GENDERS.filter((g) => overflow[g] > 0);
    for (const g of GENDERS) {
      if (!contested.includes(g)) for (const u of want[g]) settled.push({ uid: u, itemId });
    }
    const slots = contested.reduce((n, g) => n + free[g], 0) + free.any;
    conflicts.push({ itemId, uids: contested.flatMap((g) => want[g]).sort(), slots });
  }
  return { settled, conflicts };
}

/** 競合結果から次ラウンドの投票資格者と予約（競合中の項目）を作る */
export function surveyNextRoundState(conflicts) {
  const reservedItems = {};
  const eligibleUids = [];
  for (const { itemId, uids } of conflicts) {
    reservedItems[itemId] = uids;
    eligibleUids.push(...uids);
  }
  return { reservedItems, eligibleUids };
}

/**
 * 性別ごとに、新しく希望を出せる項目の一覧。
 * 空き枠がない項目と、その性別どうしで競合中の項目は除く（競合の当事者はルール側で別に許可する）。
 * @returns {{M:string[], F:string[]}}
 */
export function openItems(items, members, genderOf, reservedItems = {}) {
  const open = { M: [], F: [] };
  for (const [id, item] of sortedItems(items)) {
    const free = freeSlots(item, membersOf(members, id).map(genderOf));
    const rivalGenders = new Set((reservedItems[id] || []).map(genderOf));
    for (const g of GENDERS) {
      if (roomFor(free, g) > 0 && !rivalGenders.has(g)) open[g].push(id);
    }
  }
  return open;
}

function shuffle(arr, rand) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 最後まで決まらなかった人を振り分ける。
 * 1. 最後の競合は、競合した人の中から抽選で空き枠を埋める
 * 2. fillAll のとき、残った未所属の人を空き枠のある項目へランダムに入れる
 * @returns {{assigned:{uid:string,itemId:string,by:'lottery'|'random'}[], unassigned:string[]}}
 */
export function surveyAutoAssign({ players, items, members, conflicts = [], fillAll = true }, rand = Math.random) {
  const genderOf = Object.fromEntries(players.map((p) => [p.uid, p.gender]));
  const current = { ...members };
  const assigned = [];
  const room = (itemId, g) => {
    if (!items[itemId]) return 0;
    return roomFor(freeSlots(items[itemId], membersOf(current, itemId).map((u) => genderOf[u])), g);
  };
  const place = (uid, itemId, by) => { current[uid] = itemId; assigned.push({ uid, itemId, by }); };

  for (const c of conflicts) {
    for (const u of shuffle(c.uids, rand)) {
      if (genderOf[u] && !current[u] && room(c.itemId, genderOf[u]) > 0) place(u, c.itemId, 'lottery');
    }
  }

  const pending = players.filter((p) => !current[p.uid]);
  if (!fillAll) return { assigned, unassigned: pending.map((p) => p.uid) };

  const unassigned = [];
  const optionsOf = (p) => Object.keys(items).filter((id) => room(id, p.gender) > 0);
  const queue = shuffle(pending, rand).sort((a, b) => optionsOf(a).length - optionsOf(b).length);
  for (const p of queue) {
    const opts = optionsOf(p);
    if (!opts.length) { unassigned.push(p.uid); continue; }
    // 空きの多い項目を優先して、偏りを減らす
    const most = Math.max(...opts.map((id) => room(id, p.gender)));
    const pool = opts.filter((id) => room(id, p.gender) === most);
    place(p.uid, pool[Math.floor(rand() * pool.length)], 'random');
  }
  return { assigned, unassigned };
}

/** 項目 ID（ルールの文字種に合わせて英数字） */
export function newItemId(rand = Math.random) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = 'it';
  for (let i = 0; i < 8; i++) s += chars[Math.floor(rand() * chars.length)];
  return s;
}

/** 定員の過不足（準備画面の表示用） */
export function surveyCapacitySummary(items, members, players) {
  const genderOf = Object.fromEntries(players.map((p) => [p.uid, p.gender]));
  const pending = players.filter((p) => !members?.[p.uid]);
  const slots = { M: 0, F: 0, total: 0 };
  for (const [id, item] of Object.entries(items || {})) {
    const free = freeSlots(item, membersOf(members, id).map((u) => genderOf[u]));
    slots.M += roomFor(free, 'M');
    slots.F += roomFor(free, 'F');
    slots.total += free.M + free.F + free.any;
  }
  const need = { M: pending.filter((p) => p.gender === 'M').length, F: pending.filter((p) => p.gender === 'F').length };
  return { slots, need, pendingCount: pending.length };
}
