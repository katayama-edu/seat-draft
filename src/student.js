import { signInAnonymously, onAuthStateChanged } from 'firebase/auth';
import {
  doc, collection, getDoc, setDoc, onSnapshot, serverTimestamp,
} from 'firebase/firestore';
import { initFirebase } from './firebase.js';
import { seatAccepts, voteDocId, roundDocId, GENDER_LABEL } from './draft.js';
import {
  sortedItems, membersOf, freeSlots, roomFor, capacityLabel,
} from './survey.js';
import {
  $, esc, seatLabel, renderGrid, showModal, confirmModal, errorModal, watchConnection,
} from './ui.js';

const S = {
  db: null, uid: null, roomId: null,
  room: null, players: {}, me: null,
  myVote: null,      // 現在ラウンドの自分の票（席替えは seatId、希望調査は itemId）
  result: null,      // 直近に公開されたラウンド結果
  selected: null,
  unsubs: [],
};

const isSurvey = () => S.room?.mode === 'survey';
/** 席の名前、または希望調査の項目名 */
const placeLabel = (id) => (isSurvey() ? esc(S.room.items?.[id]?.name ?? '（削除された項目）') : seatLabel(id));
const placeWord = () => (isSurvey() ? '項目' : '席');
/** 自分の席（席替え）または所属（希望調査）。無ければ undefined */
const myPlaceIn = (room) => (room?.mode === 'survey'
  ? room.members?.[S.uid]
  : Object.entries(room?.assignments || {}).find(([, u]) => u === S.uid)?.[0]);

const show = (id) => {
  for (const s of ['#loadingScreen', '#roomScreen', '#joinScreen', '#gameScreen']) $(s).hidden = s !== id;
};

async function main() {
  watchConnection($('#offline'));
  const { auth, db } = await initFirebase();
  S.db = db;
  await signInAnonymously(auth);
  onAuthStateChanged(auth, (u) => { if (u) S.uid = u.uid; });
  S.uid = auth.currentUser.uid;

  const code = (new URLSearchParams(location.search).get('room') || '').toUpperCase();
  if (code) await enterRoom(code);
  else show('#roomScreen');

  $('#roomForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const c = $('#roomCode').value.trim().toUpperCase();
    if (c) await enterRoom(c);
  });
  $('#joinForm').addEventListener('submit', onJoin);
  $('#submitVote').addEventListener('click', onSubmitVote);
}

async function enterRoom(code) {
  const snap = await getDoc(doc(S.db, 'rooms', code));
  if (!snap.exists()) {
    show('#roomScreen');
    await showModal({ title: '部屋が見つかりません', body: `コード「${esc(code)}」の部屋はありません。先生に確認してください。`, tone: 'error' });
    return;
  }
  S.roomId = code;
  history.replaceState(null, '', `?room=${code}`);
  const meSnap = await getDoc(doc(S.db, 'rooms', code, 'players', S.uid));
  if (meSnap.exists()) startGame();
  else {
    $('#joinClass').textContent = snap.data().className || '';
    show('#joinScreen');
  }
}

async function onJoin(e) {
  e.preventDefault();
  const name = $('#joinName').value.trim();
  const gender = new FormData(e.target).get('gender');
  if (!name || !gender) return;
  const ok = await confirmModal('この内容で参加しますか？',
    `名前：<b>${esc(name)}</b><br>性別：<b>${GENDER_LABEL[gender]}</b><br><small>参加後は自分で変更できません（間違えたら先生に伝えてください）</small>`,
    '参加する', 'info');
  if (!ok) return;
  try {
    await setDoc(doc(S.db, 'rooms', S.roomId, 'players', S.uid),
      { name, gender, joinedAt: serverTimestamp() });
    startGame();
  } catch (err) { errorModal(err); }
}

function startGame() {
  show('#gameScreen');
  const roomRef = doc(S.db, 'rooms', S.roomId);
  S.unsubs.push(onSnapshot(roomRef, (snap) => {
    const prev = S.room;
    S.room = snap.data();
    if (!S.room) return;
    if (!prev || prev.drawNo !== S.room.drawNo || prev.round !== S.room.round) {
      watchMyVote();
      S.selected = null;
    } else if (prev.phase === 'voting' && S.room.phase === 'voting') {
      // 投票の途中で先生が席を決めた（集計による確定はラウンドが進むのでここには来ない）
      const before = myPlaceIn(prev);
      const now = myPlaceIn(S.room);
      if (!before && now) {
        showModal(isSurvey()
          ? { title: '決まりました', body: `先生があなたを <b>${placeLabel(now)}</b> に決めました。`, tone: 'success' }
          : { title: '席が決まりました', body: `先生があなたの席を <b>${seatLabel(now)}</b> に決めました。`, tone: 'success' });
      }
    }
    watchResult();
    render();
  }));
  S.unsubs.push(onSnapshot(collection(roomRef, 'players'), (qs) => {
    S.players = Object.fromEntries(qs.docs.map((d) => [d.id, d.data()]));
    S.me = S.players[S.uid] || null;
    render();
  }));
}

let voteUnsub = null;
function watchMyVote() {
  voteUnsub?.();
  S.myVote = null;
  const { drawNo, round } = S.room;
  if (!round) return;
  voteUnsub = onSnapshot(doc(S.db, 'rooms', S.roomId, 'votes', voteDocId(drawNo, round, S.uid)), (snap) => {
    const before = S.myVote;
    S.myVote = snap.exists() ? (snap.data().itemId ?? snap.data().seatId) : null;
    render();
    if (before && !S.myVote) {
      // 先生がその席に別の人を配置して票を取り消した。自分の席が決まった場合は別の案内が出る
      setTimeout(() => {
        if (S.room.phase !== 'voting' || S.room.round !== round || myPlaceIn(S.room)) return;
        showModal({
          title: 'もう一度選んでください',
          tone: 'warn',
          body: isSurvey()
            ? `<b>${placeLabel(before)}</b> は先生がメンバーを決めて満員になったため、送信した希望は取り消されました。<br>ほかの項目からもう一度選んで送信してください。`
            : `先生が <b>${seatLabel(before)}</b> に別の人を配置したため、送信した票は取り消されました。<br>空いている席からもう一度選んで送信してください。`,
        });
      }, 800);
    }
  });
}


let resultKey = null;
let resultUnsub = null;
/** 直近に発表された結果を監視する（競合があると確定と同時に次の投票が始まるので、投票中は前回分） */
function latestResultKey() {
  const { phase, drawNo, round } = S.room;
  if (phase === 'finished') return roundDocId(drawNo, 'auto');
  if (phase === 'revealed') return roundDocId(drawNo, round);
  if (phase === 'voting' && round > 1) return roundDocId(drawNo, round - 1);
  return null;
}

function watchResult() {
  const key = latestResultKey();
  if (!key || key === resultKey) return;
  resultKey = key;
  resultUnsub?.();
  resultUnsub = onSnapshot(doc(S.db, 'rooms', S.roomId, 'rounds', key), (snap) => {
    if (!snap.exists()) return;
    S.result = snap.data();
    render();
    announce(key);
  });
}

// --- 結果発表ポップアップ ---------------------------------------------------------

function announce(key) {
  const storeKey = `seen:${S.roomId}:${key}`;
  try { if (localStorage.getItem(storeKey)) return; localStorage.setItem(storeKey, '1'); } catch { /* 表示は続ける */ }

  const r = S.result;
  const survey = isSurvey();
  const w = placeWord();
  const mine = myPlaceIn(S.room);
  const placeOf = (x) => placeLabel(x.itemId ?? x.seatId);
  if (r.kind === 'auto') {
    const a = r.assigned?.find((x) => x.uid === S.uid);
    if (a && survey) {
      showModal({ title: a.by === 'lottery' ? '抽選の結果' : '自動振り分け', body: `あなたは <b>${placeOf(a)}</b> になりました。`, tone: 'success' });
    } else if (a) showModal({ title: '自動振り分け', body: `あなたの席は <b>${placeOf(a)}</b> になりました。`, tone: 'success' });
    else if (mine) {
      showModal(survey
        ? { title: '希望調査 完了！', body: `あなたは <b>${placeLabel(mine)}</b> です。`, tone: 'success' }
        : { title: '席替え完了！', body: `あなたの席は <b>${seatLabel(mine)}</b> です。`, tone: 'success' });
    } else if (survey) showModal({ title: '希望調査 完了', body: '今回は、どの項目にも入っていません。' });
    return;
  }
  const settled = r.settled?.find((x) => x.uid === S.uid);
  const conflict = r.conflicts?.find((c) => c.uids.includes(S.uid));
  // 希望調査は定員があるので「何人まで」も伝える
  const slots = (c) => (survey ? `（残り <b>${c.slots}</b> 枠に ${c.uids.length} 人）` : '');
  if (settled) {
    showModal({ title: '確定！', body: `<b>${placeOf(settled)}</b> に決まりました！`, tone: 'success' });
  } else if (conflict && S.room.phase !== 'voting') {
    showModal({
      title: '競合しました',
      tone: 'warn',
      body: `<b>${placeOf(conflict)}</b> は競合しました${slots(conflict)}。<br>投票は今回で終わりです。${survey
        ? 'このあと先生が決めます（抽選になることがあります）。'
        : '最後に先生が空いている席へ振り分けます。'}`,
    });
  } else if (conflict) {
    const rivals = conflict.uids.filter((u) => u !== S.uid).map((u) => esc(S.players[u]?.name ?? '?')).join('、');
    showModal({
      title: '競合しました',
      tone: 'warn',
      body: `<b>${placeOf(conflict)}</b> で <b>${rivals}</b> さんと競合しました${slots(conflict)}。<br><br>
        じゃんけん等で決めてください。<br>
        ・<b>勝った人</b>：同じ${w}にもう一度投票<br>
        ・<b>負けた人</b>：別の${survey ? '空きのある項目' : '空いている席'}に投票
        ${S.room.phase === 'voting' && S.room.round > r.round
          ? '<br><br>次の投票はもう始まっています。<b>じゃんけんで決まってから</b>送信してください。' : ''}`,
    });
  } else if (!mine && r.round === 1) {
    showModal({ title: '結果発表', body: '今回は投票していませんでした。最後に先生が振り分けます。' });
  }
}

// --- 描画 ---------------------------------------------------------------------

function myStatus() {
  const room = S.room;
  const mine = myPlaceIn(room);
  if (mine) return { kind: 'settled', seat: mine };
  if (room.phase !== 'voting') return { kind: room.phase };
  if (room.round > 1 && !(room.eligibleUids || []).includes(S.uid)) return { kind: 'waiting' };
  if (S.myVote) return { kind: 'voted' };
  return { kind: 'canVote' };
}

function canPick(seatId) {
  const room = S.room;
  if (isSurvey()) {
    return Boolean(room.reservedItems?.[seatId]?.includes(S.uid) || room.openItems?.[S.me?.gender]?.includes(seatId));
  }
  if (!S.me || room.assignments?.[seatId]) return false;
  if (!seatAccepts(room.seatTypes[seatId], S.me.gender)) return false;
  const reserved = room.reservedSeats?.[seatId];
  return !reserved || reserved.includes(S.uid);
}

function render() {
  const room = S.room;
  if (!room || !S.me) return;
  const st = myStatus();
  const nameOf = (u) => esc(S.players[u]?.name ?? '');

  $('#className').textContent = room.className || '';
  $('#meLabel').textContent = `${S.me.name}（${GENDER_LABEL[S.me.gender]}）`;

  const survey = isSurvey();
  document.body.dataset.mode = survey ? 'survey' : 'seat';
  const banner = $('#banner');
  const roundLabel = room.round ? `第${room.round}回投票` : '';
  const counts = room.phase === 'voting' ? `（送信済み ${room.votedCount ?? 0} / ${room.eligibleCount ?? 0} 人）` : '';
  const msg = {
    settled: [survey ? `あなたは「${S.room.items?.[st.seat]?.name ?? ''}」に決まりました` : `あなたの席は ${seatLabel(st.seat)} です`, 'success'],
    setup: ['先生が準備中です。開始までお待ちください', 'info'],
    locked: ['締め切りました。集計中…', 'info'],
    revealed: ['結果発表！ 次の投票をお待ちください', 'info'],
    finished: [survey ? '希望調査は終了しました' : '席替えは終了しました', 'info'],
    waiting: [`${roundLabel}：競合した人の再投票中です。お待ちください ${counts}`, 'info'],
    voted: [`${roundLabel}：送信済みです（変更できません）。結果発表を待っています ${counts}`, 'info'],
    canVote: [`${roundLabel}：${survey ? '希望する項目' : '座りたい席'}を選んで送信してください ${counts}`, 'action'],
  }[st.kind];
  banner.textContent = msg[0];
  banner.className = `banner banner-${msg[1]}`;

  // 結果発表後は今回の投票先を全員に公開する
  const revealedVotes = {};
  if (room.phase === 'revealed' && S.result?.round === room.round && S.result.drawNo === room.drawNo) {
    for (const v of S.result.votes || []) (revealedVotes[v.itemId ?? v.seatId] ||= []).push(v.uid);
  }

  const voting = st.kind === 'canVote';
  if (survey) renderItems(voting, revealedVotes);
  else renderGrid($('#seatGrid'), room, (id) => {
    const type = room.seatTypes[id];
    if (type === 'none') return { cls: 'seat-off' };
    const owner = room.assignments?.[id];
    if (owner) {
      return {
        cls: `seat-taken ${owner === S.uid ? 'seat-mine' : ''} ${room.fixedSeats?.[id] ? 'seat-fixed' : ''}`,
        html: `<span class="seat-name">${nameOf(owner)}</span>`,
      };
    }
    const cls = [];
    let html = '';
    const reserved = room.reservedSeats?.[id];
    if (reserved && room.phase === 'voting') {
      cls.push('seat-reserved');
      html += `<span class="seat-tag">⚔ 競合中</span><span class="seat-sub">${reserved.map(nameOf).join('・')}</span>`;
    }
    if (revealedVotes[id]) {
      cls.push(revealedVotes[id].length > 1 ? 'seat-conflict' : '');
      html += `<span class="seat-sub">${revealedVotes[id].map(nameOf).join('・')}</span>`;
    }
    if (S.myVote === id) { cls.push('seat-voted'); html += '<span class="seat-tag">送信済み</span>'; }
    if (S.selected === id) cls.push('seat-selected');
    const pickable = voting && canPick(id);
    if (voting && !pickable) cls.push('seat-dim');
    return { cls: cls.join(' '), html, onClick: pickable ? onPick : null };
  });

  $('#voteBar').hidden = !voting;
  $('#selectedLabel').innerHTML = S.selected ? placeLabel(S.selected) : `${placeWord()}を選んでください`;
  $('#submitVote').disabled = !S.selected;
}

/** 希望調査の項目カード（生徒用） */
function renderItems(voting, revealedVotes) {
  const room = S.room;
  const nameOf = (u) => esc(S.players[u]?.name ?? '');
  const genderOf = (u) => S.players[u]?.gender;
  const board = $('#itemBoard');
  board.innerHTML = sortedItems(room.items).map(([id, it]) => {
    const mem = membersOf(room.members, id);
    const free = freeSlots(it, mem.map(genderOf));
    const left = roomFor(free, S.me.gender);
    const cls = ['item'];
    let html = `<span class="item-head"><span class="item-name">${esc(it.name)}</span><span class="item-cap">${capacityLabel(it)}</span></span>
      <span class="item-members">${mem.map((u) => (u === S.uid ? `<span class="mine">${nameOf(u)}</span>` : nameOf(u))).join('、') || '<span class="muted">―</span>'}</span>`;
    if (mem.includes(S.uid)) cls.push('item-mine');
    if (room.phase !== 'finished') {
      html += `<span class="item-left">${left > 0 ? `${GENDER_LABEL[S.me.gender]}はあと ${left} 人` : `${GENDER_LABEL[S.me.gender]}は入れません`}</span>`;
    }
    if (!left) cls.push('item-full');
    const reserved = room.reservedItems?.[id];
    if (reserved && room.phase === 'voting') {
      cls.push('item-reserved');
      html += `<span class="seat-tag">⚔ 競合中：${reserved.map(nameOf).join('・')}</span>`;
    }
    if (revealedVotes[id]) html += `<span class="seat-sub">希望：${revealedVotes[id].map(nameOf).join('、')}</span>`;
    if (S.myVote === id) { cls.push('item-voted'); html += '<span class="seat-tag">送信済み</span>'; }
    if (S.selected === id) cls.push('item-selected');
    const pickable = voting && canPick(id);
    if (voting && !pickable) cls.push('item-dim');
    return `<button type="button" class="${cls.join(' ')}" data-pick="${id}" ${pickable ? '' : 'disabled'}>${html}</button>`;
  }).join('');
  for (const b of board.querySelectorAll('[data-pick]:not(:disabled)')) b.onclick = () => onPick(b.dataset.pick);
}

function onPick(id) {
  S.selected = S.selected === id ? null : id;
  render();
}

async function onSubmitVote() {
  const seat = S.selected;
  if (!seat) return;
  const ok = await confirmModal(`この${placeWord()}で送信しますか？`,
    `<b>${placeLabel(seat)}</b><br><small>送信後は変更できません。</small>`, '送信する', 'info');
  if (!ok) return;
  const { drawNo, round } = S.room;
  $('#submitVote').disabled = true;
  try {
    await setDoc(doc(S.db, 'rooms', S.roomId, 'votes', voteDocId(drawNo, round, S.uid)), {
      uid: S.uid, drawNo, round, [isSurvey() ? 'itemId' : 'seatId']: seat, createdAt: serverTimestamp(),
    });
    S.selected = null;
  } catch (err) {
    showModal({
      title: '送信できませんでした',
      tone: 'error',
      body: `締め切られたか、その${placeWord()}には投票できません。画面を確認してもう一度選んでください。`,
    });
    render();
  }
}

main().catch((e) => {
  show('#roomScreen');
  errorModal(e);
});
