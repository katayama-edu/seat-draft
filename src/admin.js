import {
  GoogleAuthProvider, signInWithPopup, signInWithCredential, signOut, onAuthStateChanged,
} from 'firebase/auth';
import {
  doc, collection, query, where, getDoc, getDocs, setDoc, updateDoc, deleteField,
  onSnapshot, writeBatch, serverTimestamp, arrayRemove, arrayUnion,
} from 'firebase/firestore';
import qrcode from 'qrcode-generator';
import { initFirebase, isLocal } from './firebase.js';
import {
  SEAT_TYPES, SEAT_TYPE_LABEL, GENDER_LABEL, seatAccepts, settledUids, resizeSeatTypes, tally,
  nextRoundState, nextAction, autoAssign, randomRoomCode, roundDocId, voteDocId,
} from './draft.js';
import {
  capacityLabel, itemCapacity, sortedItems, membersOf, freeSlots, roomFor, itemAccepts, surveyTally,
  surveyNextRoundState, openItems, surveyAutoAssign, newItemId, surveyCapacitySummary,
} from './survey.js';
import {
  $, esc, seatLabel, renderGrid, showModal, confirmModal, errorModal, watchConnection,
} from './ui.js';

const S = {
  auth: null, db: null, user: null,
  roomId: null, room: null, players: {}, votes: [],
  brush: 'M', flip: false,
  unsubs: [],
};

const SCREENS = ['#loadingScreen', '#loginScreen', '#notAdminScreen', '#roomsScreen', '#roomScreen'];
const show = (id) => { for (const s of SCREENS) $(s).hidden = s !== id; };
const roomRef = () => doc(S.db, 'rooms', S.roomId);
const studentUrl = (code) => `${location.origin}/?room=${code}`;
const playerList = () => Object.entries(S.players).map(([uid, p]) => ({ uid, ...p }));
const nameOf = (uid) => esc(S.players[uid]?.name ?? '（退出）');
const isSurvey = () => S.room?.mode === 'survey';
const genderOf = (uid) => S.players[uid]?.gender;
const MODE_LABEL = { seat: '席替え', survey: '希望調査' };
/** 確定済み（席が決まった / 所属が決まった）の uid */
const settledSet = (r = S.room) => new Set(r.mode === 'survey' ? Object.keys(r.members || {}) : settledUids(r.assignments));
const itemName = (id) => esc(S.room.items?.[id]?.name ?? '（削除された項目）');
/** 希望調査の受付状況（性別ごとの受付中の項目）を作り直す */
const computeOpen = (members, reservedItems) => openItems(S.room.items, members, genderOf, reservedItems);

async function main() {
  watchConnection($('#offline'));
  const { auth, db } = await initFirebase();
  Object.assign(S, { auth, db });

  $('#googleLogin').addEventListener('click', () =>
    signInWithPopup(auth, new GoogleAuthProvider()).catch(errorModal));
  // ローカルのエミュレータ実行時だけ、Google を経由しないテスト用ログインを出す
  if (isLocal) {
    $('#emulatorLogin').hidden = false;
    $('#emulatorLogin').addEventListener('click', () => signInWithCredential(auth,
      GoogleAuthProvider.credential(JSON.stringify({ sub: 'local-teacher', email: 'teacher@example.com', email_verified: true }))).catch(errorModal));
  }
  for (const b of document.querySelectorAll('.logout')) b.addEventListener('click', () => signOut(auth));
  $('#createRoom').addEventListener('submit', onCreateRoom);
  $('#backToRooms').addEventListener('click', () => { leaveRoom(); location.search = ''; });
  $('#showQr').addEventListener('click', showQr);
  $('#flip').addEventListener('change', (e) => { S.flip = e.target.checked; render(); });

  onAuthStateChanged(auth, async (user) => {
    leaveRoom();
    S.user = user;
    if (!user) return show('#loginScreen');
    // 匿名ログイン（生徒用）のまま開かれた場合は Google ログインへ
    if (user.isAnonymous) { await signOut(auth); return; }
    const isAdmin = (await getDoc(doc(db, 'admins', user.uid)).catch(() => null))?.exists();
    if (!isAdmin) {
      $('#myUid').textContent = user.uid;
      $('#myEmail').textContent = user.email || '';
      return show('#notAdminScreen');
    }
    const code = new URLSearchParams(location.search).get('room');
    if (code) openRoom(code.toUpperCase());
    else listRooms();
  });
}

// --- 部屋一覧・作成 ------------------------------------------------------------------

async function listRooms() {
  show('#roomsScreen');
  const qs = await getDocs(query(collection(S.db, 'rooms'), where('ownerUid', '==', S.user.uid)));
  const rooms = qs.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0));
  $('#roomList').innerHTML = rooms.length
    ? rooms.map((r) => `<li><a href="?room=${r.id}"><b>${esc(r.className)}</b><span class="muted">${MODE_LABEL[r.mode || 'seat']}・コード ${r.id}・${phaseLabel(r.phase)}</span></a>
        <button class="btn btn-sm btn-danger" data-delete-room="${r.id}" title="この部屋を削除">削除</button></li>`).join('')
    : '<li class="muted">まだ部屋がありません</li>';
  for (const b of document.querySelectorAll('[data-delete-room]')) {
    const room = rooms.find((x) => x.id === b.dataset.deleteRoom);
    b.onclick = async () => { if (await deleteRoom(room.id, room.className)) listRooms(); };
  }
}

const SURVEY_DEFAULTS = {
  items: {}, members: {}, fixedMembers: {}, reservedItems: {}, openItems: { M: [], F: [] },
};

async function onCreateRoom(e) {
  e.preventDefault();
  const className = $('#newClassName').value.trim();
  if (!className) return;
  try {
    let code;
    do { code = randomRoomCode(); } while ((await getDoc(doc(S.db, 'rooms', code))).exists());
    const rows = 6; const cols = 6;
    const mode = document.querySelector('input[name=newMode]:checked')?.value === 'survey' ? 'survey' : 'seat';
    await setDoc(doc(S.db, 'rooms', code), {
      ownerUid: S.user.uid, className, createdAt: serverTimestamp(), mode,
      phase: 'setup', drawNo: 1, round: 0, maxRounds: 3, rows, cols,
      seatTypes: resizeSeatTypes({}, rows, cols), assignments: {}, fixedSeats: {},
      eligibleUids: [], reservedSeats: {}, votedCount: 0, eligibleCount: 0,
      ...SURVEY_DEFAULTS,
    });
    location.search = `?room=${code}`;
  } catch (err) { errorModal(err); }
}

// --- 部屋の監視 -------------------------------------------------------------------

function leaveRoom() {
  for (const u of S.unsubs) u();
  S.unsubs = [];
  S.room = null;
}

function openRoom(code) {
  S.roomId = code;
  show('#roomScreen');
  S.unsubs.push(onSnapshot(roomRef(), (snap) => {
    if (!snap.exists()) { location.search = ''; return; }
    const prev = S.room;
    S.room = snap.data();
    if (S.room.ownerUid !== S.user.uid) {
      leaveRoom();
      showModal({ title: '権限がありません', body: 'この部屋の担当ではありません。', tone: 'error' }).then(() => { location.search = ''; });
      return;
    }
    if (!prev || prev.drawNo !== S.room.drawNo || prev.round !== S.room.round) watchVotes();
    render();
  }, errorModal));
  S.unsubs.push(onSnapshot(collection(roomRef(), 'players'), (qs) => {
    S.players = Object.fromEntries(qs.docs.map((d) => [d.id, d.data()]));
    render();
  }));
}

let votesUnsub = null;
function watchVotes() {
  votesUnsub?.();
  S.votes = [];
  const { drawNo, round } = S.room;
  const q = query(collection(roomRef(), 'votes'), where('drawNo', '==', drawNo), where('round', '==', round));
  votesUnsub = onSnapshot(q, (qs) => {
    S.votes = qs.docs.map((d) => d.data());
    render();
  });
  S.unsubs.push(() => votesUnsub?.());
}

/** 生徒画面のバナー用に送信数・対象数を部屋へ反映する（変化したときだけ書く） */
function syncCounts() {
  const r = S.room;
  if (r.phase !== 'voting') return;
  const settled = settledSet();
  const eligibleCount = r.round === 1
    ? playerList().filter((p) => !settled.has(p.uid)).length
    : r.eligibleUids.length;
  const votedCount = S.votes.length;
  if (r.votedCount !== votedCount || r.eligibleCount !== eligibleCount) {
    updateDoc(roomRef(), { votedCount, eligibleCount }).catch(() => {});
  }
}

// --- 描画 -------------------------------------------------------------------------

function phaseLabel(p) {
  return { setup: '準備中', voting: '投票受付中', locked: '集計中', revealed: '結果発表中', finished: '終了' }[p] || p;
}

function render() {
  const r = S.room;
  if (!r) return;
  syncCounts();
  const survey = isSurvey();
  document.body.dataset.mode = survey ? 'survey' : 'seat';
  $('#roomTitle').textContent = `${r.className}（${MODE_LABEL[survey ? 'survey' : 'seat']}）`;
  $('#printTitle').textContent = `${r.className} ${survey ? '希望調査の結果' : '座席表'}`;
  $('#roomCodeLabel').textContent = S.roomId;
  $('#roomUrl').textContent = studentUrl(S.roomId);
  $('#roomUrl').href = studentUrl(S.roomId);
  $('#flip').checked = S.flip;

  const banner = $('#banner');
  const round = r.round ? `第${r.round}回投票（最大${r.maxRounds}回）` : '';
  banner.textContent = {
    setup: survey
      ? '準備中：項目と定員を設定し、「投票開始」を押してください'
      : '準備中：座席の属性と固定席を設定し、「投票開始」を押してください',
    voting: `${round}：受付中 ― 送信 ${S.votes.length} / ${r.eligibleCount ?? 0} 人`,
    locked: '集計中…',
    revealed: `${round}：結果発表中`,
    finished: survey ? '希望調査 完了' : '席替え完了',
  }[r.phase];
  banner.className = `banner banner-${r.phase === 'voting' ? 'action' : 'info'}`;

  // 準備中に項目名などを入力している最中は、操作欄を描き直さない（入力が消えないように）
  const editing = r.phase === 'setup' && $('#controls').contains(document.activeElement)
    && document.activeElement.matches('input[type=text], input[type=number]');
  if (editing) { if ($('#capacity')) $('#capacity').innerHTML = capacityText(); } else renderControls();
  if (survey) renderItems(); else renderSeats();
  renderPlayers();
}

function conflictLine(c) {
  return isSurvey()
    ? `<br>⚔ ${itemName(c.itemId)}（残り${c.slots}枠）：${c.uids.map(nameOf).join('・')}`
    : `<br>⚔ ${seatLabel(c.seatId)}：${c.uids.map(nameOf).join('・')}`;
}

function modeSwitch() {
  const mode = isSurvey() ? 'survey' : 'seat';
  return `<div class="row"><span class="muted">モード：</span>
    ${['seat', 'survey'].map((m) => `<label class="chip ${mode === m ? 'on' : ''}">
      <input type="radio" name="mode" value="${m}" ${mode === m ? 'checked' : ''}>${MODE_LABEL[m]}</label>`).join('')}
  </div>`;
}

function renderControls() {
  const r = S.room;
  const el = $('#controls');
  const survey = isSurvey();
  const unit = survey ? '項目' : '席';
  if (r.phase === 'setup') {
    el.innerHTML = modeSwitch() + (survey ? surveySetupHtml() : `
      <div class="row">
        <label>縦（列数） <input type="number" id="rows" min="1" max="12" value="${r.rows}"></label>
        <label>横（席数） <input type="number" id="cols" min="1" max="12" value="${r.cols}"></label>
        <button class="btn" id="applySize">サイズ変更</button>
        <label>最大投票回数 <input type="number" id="maxRounds" min="1" max="10" value="${r.maxRounds}"></label>
      </div>
      <div class="row">
        <span class="muted">クリックで設定：</span>
        ${[...SEAT_TYPES, 'fixed'].map((t) => `
          <label class="chip chip-${t} ${S.brush === t ? 'on' : ''}">
            <input type="radio" name="brush" value="${t}" ${S.brush === t ? 'checked' : ''}>
            ${t === 'fixed' ? '固定席に配置（欠席者も可）' : SEAT_TYPE_LABEL[t]}
          </label>`).join('')}
      </div>
      <div class="row">
        <span class="muted">一括：</span>
        <button class="btn btn-sm" data-preset="cols">縦の列で男女交互</button>
        <button class="btn btn-sm" data-preset="checker">市松模様</button>
        <button class="btn btn-sm" data-preset="any">全部「誰でも」</button>
      </div>`) + `
      <div class="row"><button class="btn btn-primary btn-lg" id="startVoting">投票開始</button>
        <span class="muted" id="capacity"></span></div>`;
    for (const i of el.querySelectorAll('input[name=mode]')) i.onchange = (e) => switchMode(e.target.value);
    $('#maxRounds').onchange = (e) => updateDoc(roomRef(), { maxRounds: clampInt(e.target.value, 1, 10) });
    if (survey) bindSurveySetup();
    else {
      $('#applySize').onclick = applySize;
      for (const i of el.querySelectorAll('input[name=brush]')) i.onchange = (e) => { S.brush = e.target.value; render(); };
      for (const b of el.querySelectorAll('[data-preset]')) b.onclick = () => applyPreset(b.dataset.preset);
    }
    $('#startVoting').onclick = startVoting;
    $('#capacity').innerHTML = capacityText();
  } else if (r.phase === 'voting') {
    const voted = new Set(S.votes.map((v) => v.uid));
    const settled = settledSet();
    const targets = r.round === 1
      ? playerList().filter((p) => !settled.has(p.uid)).map((p) => p.uid)
      : r.eligibleUids;
    const notYet = targets.filter((u) => !voted.has(u));
    const isLast = r.round >= r.maxRounds;
    el.innerHTML = `
      <div id="prevResult"></div>
      <div class="row">
        <button class="btn btn-primary btn-lg" id="closeVoting">締め切って結果を確定</button>
        ${r.round > 1 && !isLast ? '<button class="btn" id="closeAndStop">確定して投票を終わりにする</button>' : ''}
      </div>
      <p class="muted">未送信（${notYet.length}人）：${notYet.map(nameOf).join('、') || 'なし'}</p>
      <p class="muted">${survey
        ? '項目をクリックすると、⚔ 競合中の項目は勝った人を選んで確定、それ以外の項目も生徒や欠席者を入れたり外したりできます。'
        : '席をクリックすると、⚔ 競合中の席は勝った人を選んで確定、空いている席は生徒や欠席者を配置できます。'}</p>
      <p class="muted">未送信の人は無視して確定します。${isLast
        ? '今回が最後の投票です。'
        : '競合があれば、確定と同時に次の投票（競合した人のみ）が始まります。'}</p>`;
    $('#closeVoting').onclick = () => closeVoting(false);
    $('#closeAndStop')?.addEventListener('click', () => closeVoting(true));
    if (r.round > 1) {
      loadResult(r.round - 1).then((res) => {
        if (!res || S.room?.phase !== 'voting' || S.room.round !== r.round) return;
        $('#prevResult').innerHTML = `<p>第${res.round}回の結果：確定 <b>${res.settled.length}</b> 人 ／ 競合 <b>${res.conflicts.length}</b> ${unit}
          ${res.conflicts.map(conflictLine).join('')}</p>
          <p class="muted">競合した人にはじゃんけんをするよう表示しています。勝った人は同じ${unit}、負けた人は別の${unit}に投票します。</p>`;
      });
    }
  } else if (r.phase === 'locked') {
    el.innerHTML = `<p>集計中です。画面が進まない場合は <button class="btn btn-sm" id="retryClose">集計をやり直す</button></p>`;
    $('#retryClose').onclick = () => tallyAndReveal();  // 途中で止まった集計をやり直す
  } else if (r.phase === 'revealed') {
    el.innerHTML = '<p class="muted">結果を読み込み中…</p>';
    // 競合があれば確定と同時に次の回へ進むので、ここに来るのは投票を終えたときだけ
    loadResult().then((res) => {
      if (S.room?.phase !== 'revealed' || !res) return;
      el.innerHTML = `
        <p>第${res.round}回の結果：確定 <b>${res.settled.length}</b> 人 ／ 競合 <b>${res.conflicts.length}</b> ${unit}
          ${res.conflicts.map(conflictLine).join('')}</p>
        ${survey ? `
        <p class="muted">投票はここまでです。項目をクリックすると、競合した項目の勝者や欠席者を手動で入れられます。
          ${res.conflicts.length ? '残った競合は、競合した人の中から抽選で決めます。' : ''}</p>
        <div class="row">
          <button class="btn btn-primary btn-lg" id="finish">残りを自動振り分けして終了</button>
          <button class="btn" id="finishLottery">${res.conflicts.length ? '抽選だけして終了（未所属の人は残す）' : '振り分けずに終了'}</button>
        </div>` : `
        <p class="muted">投票はここまでです。${res.conflicts.length ? '競合した人も含め、' : ''}未確定の人は自動振り分けで空いている席に配置されます。
          その前に、空いている席をクリックして欠席者などを配置することもできます。</p>
        <div class="row"><button class="btn btn-primary btn-lg" id="finish">残りを自動振り分けして終了</button></div>`}`;
      $('#finish').addEventListener('click', () => finish(true));
      $('#finishLottery')?.addEventListener('click', () => finish(false));
    });
  } else if (r.phase === 'finished') {
    el.innerHTML = `
      <div class="row">
        <button class="btn btn-primary" id="print">印刷</button>
        <button class="btn" id="csv">CSV 出力</button>
        <span class="muted">${unit}をクリックすると手動で修正できます（欠席者の名前を入力して${survey ? '入れる' : '配置する'}こともできます）</span>
      </div>
      <div class="row">
        <button class="btn" id="newDraw">${survey ? '新しい調査を始める（固定メンバーは維持）' : '新しい席替えを始める（固定席は維持）'}</button>
        <button class="btn btn-danger" id="deleteRoom">この部屋を削除</button>
      </div>`;
    $('#print').onclick = () => window.print();
    $('#csv').onclick = downloadCsv;
    $('#newDraw').onclick = newDraw;
    $('#deleteRoom').onclick = () => deleteRoom();
  }
}

function capacityText() {
  const r = S.room;
  if (isSurvey()) {
    const { slots, need, pendingCount } = surveyCapacitySummary(r.items, r.members, playerList());
    const n = Object.keys(r.items || {}).length;
    const warn = (g) => (need[g] > slots[g] ? ' ⚠ 枠が足りません' : '');
    return `参加 ${playerList().length} 人（未所属 ${pendingCount} 人）／ ${n} 項目・空き枠 合計 ${slots.total}<br>
      男子 ${need.M} 人（入れる枠 ${slots.M}）${warn('M')}　女子 ${need.F} 人（入れる枠 ${slots.F}）${warn('F')}
      ${slots.total < pendingCount ? '<br>※ 枠が人数より少ないので、全員は所属できません（委員会などはこのままで問題ありません）' : ''}`;
  }
  const settled = new Set(settledUids(r.assignments));
  const free = Object.keys(r.seatTypes).filter((s) => r.seatTypes[s] !== 'none' && !r.assignments?.[s]);
  const pending = playerList().filter((p) => !settled.has(p.uid));
  const fit = (g) => free.filter((s) => seatAccepts(r.seatTypes[s], g)).length;
  const need = (g) => pending.filter((p) => p.gender === g).length;
  const warn = (g) => (need(g) > fit(g) ? ' ⚠ 席が足りません' : '');
  return `参加 ${playerList().length} 人 ／ 空席 ${free.length}<br>
    男子 ${need('M')} 人（座れる席 ${fit('M')}）${warn('M')}　女子 ${need('F')} 人（座れる席 ${fit('F')}）${warn('F')}`;
}

function renderSeats() {
  const r = S.room;
  const votesBySeat = {};
  if (r.phase === 'voting') for (const v of S.votes) (votesBySeat[v.seatId] ||= []).push(v.uid);
  const clickable = ['setup', 'voting', 'revealed', 'finished'].includes(r.phase);

  renderGrid($('#seatGrid'), r, (id) => {
    const owner = r.assignments?.[id];
    const cls = [];
    let html = `<span class="seat-type">${SEAT_TYPE_LABEL[r.seatTypes[id]]}</span>`;
    if (owner) {
      cls.push('seat-taken');
      if (r.fixedSeats?.[id]) { cls.push('seat-fixed'); html += '<span class="seat-tag">固定</span>'; }
      html += `<span class="seat-name">${nameOf(owner)}</span>`;
    }
    if (r.reservedSeats?.[id] && r.phase === 'voting') {
      cls.push('seat-reserved');
      html += `<span class="seat-tag">⚔ ${r.reservedSeats[id].map(nameOf).join('・')}</span>`;
    }
    const v = votesBySeat[id];
    if (v) {
      cls.push(v.length > 1 ? 'seat-conflict' : 'seat-voted');
      html += `<span class="seat-votes">${v.map(nameOf).join('<br>')}</span>`;
    }
    return { cls: cls.join(' '), html, onClick: clickable ? onSeatClick : null };
  }, { flip: S.flip });
}

function renderPlayers() {
  const r = S.room;
  const seatOf = Object.fromEntries(Object.entries(r.assignments || {}).filter(([, u]) => u).map(([s, u]) => [u, s]));
  const voted = new Set(S.votes.map((v) => v.uid));
  const list = playerList().sort((a, b) => (a.joinedAt?.seconds ?? 0) - (b.joinedAt?.seconds ?? 0));
  $('#playerCount').textContent = `${list.length} 人`;
  $('#playerList').innerHTML = list.map((p) => {
    const placed = isSurvey() ? (r.members?.[p.uid] ? itemName(r.members[p.uid]) : null)
      : (seatOf[p.uid] ? seatLabel(seatOf[p.uid]) : null);
    const status = placed
      || (r.phase === 'voting' ? (voted.has(p.uid) ? '送信済み' : '未送信') : (isSurvey() ? '未所属' : '未確定'));
    return `<li>
      <span class="pname">${esc(p.name)}${p.absent ? ' <span class="muted">（欠席・先生が入力）</span>' : ''}</span>
      <button class="btn btn-sm gender-${p.gender}" data-gender="${p.uid}" title="クリックで男女を切り替え">${GENDER_LABEL[p.gender]}</button>
      <span class="muted">${status}</span>
      <button class="btn btn-sm btn-ghost" data-remove="${p.uid}" title="削除">✕</button>
    </li>`;
  }).join('') || '<li class="muted">まだ誰も参加していません</li>';
  for (const b of document.querySelectorAll('[data-gender]')) b.onclick = () => toggleGender(b.dataset.gender);
  for (const b of document.querySelectorAll('[data-remove]')) b.onclick = () => removePlayer(b.dataset.remove);
}

// --- 準備 -------------------------------------------------------------------------

const clampInt = (v, min, max) => Math.max(min, Math.min(max, parseInt(v, 10) || min));

async function applySize() {
  const rows = clampInt($('#rows').value, 1, 12);
  const cols = clampInt($('#cols').value, 1, 12);
  const seatTypes = resizeSeatTypes(S.room.seatTypes, rows, cols);
  const keep = (m) => Object.fromEntries(Object.entries(m || {}).filter(([s]) => s in seatTypes));
  await updateDoc(roomRef(), {
    rows, cols, seatTypes, assignments: keep(S.room.assignments), fixedSeats: keep(S.room.fixedSeats),
  }).catch(errorModal);
}

async function applyPreset(kind) {
  const { rows, cols } = S.room;
  const seatTypes = {};
  for (let r = 1; r <= rows; r++) {
    for (let c = 1; c <= cols; c++) {
      const prev = S.room.seatTypes[`r${r}c${c}`];
      seatTypes[`r${r}c${c}`] = prev === 'none' ? 'none'
        : kind === 'any' ? 'any'
          : kind === 'cols' ? (c % 2 ? 'M' : 'F')
            : ((r + c) % 2 ? 'F' : 'M');
    }
  }
  await updateDoc(roomRef(), { seatTypes }).catch(errorModal);
}

async function onSeatClick(id) {
  const r = S.room;
  if (r.phase !== 'setup' || S.brush === 'fixed') return assignManually(id);
  const upd = { [`seatTypes.${id}`]: S.brush };
  if (S.brush === 'none' && r.assignments?.[id]) {
    upd[`assignments.${id}`] = deleteField();
    upd[`fixedSeats.${id}`] = deleteField();
  }
  await updateDoc(roomRef(), upd).catch(errorModal);
}

const NEW_ABSENT = '__absent__';

function absentId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const buf = crypto.getRandomValues(new Uint8Array(20));
  return `absent${[...buf].map((b) => chars[b % chars.length]).join('')}`;
}

/**
 * 席に生徒を配置する。準備中は固定席、それ以外（投票の途中を含む）は手動配置。
 * 参加していない（欠席の）生徒は、先生が名前を入力してその場で配置できる。
 * 投票中に競合席をクリックした場合は、競合した人の中から勝った人を選んで確定する。
 */
async function assignManually(id) {
  const r = S.room;
  const type = r.seatTypes[id];
  if (type === 'none') return;
  const settled = new Set(settledUids(r.assignments));
  const current = r.assignments?.[id];
  const voting = r.phase === 'voting';
  const rivals = voting ? r.reservedSeats?.[id] : null;
  const candidates = playerList()
    .filter((p) => (!settled.has(p.uid) || p.uid === current) && seatAccepts(type, p.gender));
  const votersHere = voting ? S.votes.filter((v) => v.seatId === id).map((v) => v.uid) : [];
  const option = (p) => `<option value="${p.uid}" ${p.uid === current ? 'selected' : ''}>${esc(p.name)}</option>`;
  // 競合席では競合した人を先頭に出す（それ以外の生徒や欠席者も選べる）
  const opts = rivals
    ? `<optgroup label="⚔ 競合した人">${candidates.filter((p) => rivals.includes(p.uid)).map(option).join('')}</optgroup>
       <optgroup label="その他の未確定の生徒">${candidates.filter((p) => !rivals.includes(p.uid)).map(option).join('')}</optgroup>`
    : candidates.map(option).join('');
  const isSetup = r.phase === 'setup';
  const genderRadio = (g) => `<label><input type="radio" name="absentGender" value="${g}"
      ${seatAccepts(type, g) ? '' : 'disabled'} ${type === g || (type === 'any' && g === 'M') ? 'checked' : ''}>${GENDER_LABEL[g]}</label>`;

  const note = rivals
    ? `<p class="muted">⚔ 競合中の席です。じゃんけんに勝った人を選ぶと、その人の席に確定します。負けた人はそのまま別の席に投票できます。
       競合した人以外の生徒や、欠席者（名前を入力）を確定させることもできます。</p>`
    : `<p class="muted">${SEAT_TYPE_LABEL[type]}席に座れる未確定の生徒だけが表示されます。</p>`;
  const warn = votersHere.length
    ? `<p class="muted">⚠ この席には ${votersHere.map(nameOf).join('、')} さんが投票済みです。別の人を配置すると、その票は取り消され、選び直すよう本人の画面に表示されます。</p>`
    : '';
  const modal = showModal({
    title: rivals ? `${seatLabel(id)}（競合中）に配置` : `${seatLabel(id)} に${isSetup ? '固定配置' : '配置'}`,
    body: `<select id="pickPlayer" class="input">
        <option value="">（空席にする）</option>${opts}
        <option value="${NEW_ABSENT}">＋ 欠席者の名前を入力して配置</option>
      </select>
      <div id="absentForm" class="stack" hidden style="margin-top:12px">
        <input id="absentName" type="text" maxlength="20" placeholder="生徒の名前" autocomplete="off">
        <div class="radio-row">${genderRadio('M')}${genderRadio('F')}</div>
      </div>
      ${note}${warn}`,
    buttons: [{ label: 'キャンセル', value: false }, { label: '決定', value: true, primary: true }],
  });
  $('#pickPlayer').addEventListener('change', (e) => {
    $('#absentForm').hidden = e.target.value !== NEW_ABSENT;
    if (!$('#absentForm').hidden) $('#absentName').focus();
  });
  if (!(await modal)) return;

  let uid = $('#pickPlayer').value;
  const batch = writeBatch(S.db);
  if (uid === NEW_ABSENT) {
    const name = $('#absentName').value.trim();
    const gender = document.querySelector('input[name=absentGender]:checked')?.value;
    if (!name || !gender) {
      await showModal({ title: '入力が足りません', body: '欠席者の名前と性別を入力してください。', tone: 'error' });
      return assignManually(id);
    }
    uid = absentId();
    batch.set(doc(roomRef(), 'players', uid), { name, gender, absent: true, joinedAt: serverTimestamp() });
  }
  const upd = uid
    ? { [`assignments.${id}`]: uid, [`fixedSeats.${id}`]: isSetup ? true : deleteField() }
    : { [`assignments.${id}`]: deleteField(), [`fixedSeats.${id}`]: deleteField() };
  if (voting && uid) {
    // 投票の途中で確定させた場合: 競合を解き、この席への票と本人の票を取り消す（取り消された人は選び直せる）
    upd[`reservedSeats.${id}`] = deleteField();
    upd.eligibleUids = arrayRemove(uid);
    const cancel = new Set([...votersHere, ...S.votes.filter((v) => v.uid === uid).map((v) => v.uid)]);
    for (const voter of cancel) batch.delete(doc(roomRef(), 'votes', voteDocId(r.drawNo, r.round, voter)));
  }
  batch.update(roomRef(), upd);
  await batch.commit().catch(errorModal);
}

async function toggleGender(uid) {
  const p = S.players[uid];
  await updateDoc(doc(roomRef(), 'players', uid), { gender: p.gender === 'M' ? 'F' : 'M' }).catch(errorModal);
}

async function removePlayer(uid) {
  const p = S.players[uid];
  const ok = await confirmModal('参加者を削除', `<b>${esc(p.name)}</b> さんを削除しますか？<br><small>確定済みの席・所属も外れます。本人はもう一度参加できます。</small>`, '削除する');
  if (!ok) return;
  const batch = writeBatch(S.db);
  const upd = {};
  for (const [s, u] of Object.entries(S.room.assignments || {})) {
    if (u === uid) { upd[`assignments.${s}`] = deleteField(); upd[`fixedSeats.${s}`] = deleteField(); }
  }
  if (S.room.members?.[uid]) {
    const members = { ...S.room.members };
    delete members[uid];
    upd[`members.${uid}`] = deleteField();
    upd[`fixedMembers.${uid}`] = deleteField();
    upd.openItems = computeOpen(members, S.room.reservedItems);
  }
  if (Object.keys(upd).length) batch.update(roomRef(), upd);
  batch.delete(doc(roomRef(), 'players', uid));
  await batch.commit().catch(errorModal);
}

// --- 進行 -------------------------------------------------------------------------

async function startVoting() {
  const r = S.room;
  if (isSurvey()) {
    const items = sortedItems(r.items);
    const bad = items.filter(([, it]) => !it.name?.trim() || itemCapacity(it) < 1);
    if (!items.length || bad.length) {
      return showModal({ title: '項目を確認してください', tone: 'error',
        body: items.length ? '名前が空の項目か、定員が 0 の項目があります。' : '項目がありません。「＋ 項目を追加」で作ってください。' });
    }
  }
  const ok = await confirmModal('投票を開始しますか？',
    `${capacityText()}<br><br><small>開始後は${isSurvey() ? '項目と定員' : '座席のレイアウト'}を変更できません。</small>`, '開始する', 'info');
  if (!ok) return;
  await updateDoc(roomRef(), {
    phase: 'voting', round: 1, eligibleUids: [], reservedSeats: {}, votedCount: 0,
    ...(isSurvey() ? { reservedItems: {}, openItems: computeOpen(r.members, {}) } : {}),
  }).catch(errorModal);
}

async function closeVoting(stop) {
  const r = S.room;
  const next = !stop && r.round < r.maxRounds
    ? `<br>競合があれば、そのまま第${r.round + 1}回投票（競合した人のみ）を始めます。`
    : '<br>次の投票は行わず、終了の手続きに進みます。';
  const ok = await confirmModal('締め切りますか？', `送信 ${S.votes.length} 人分で結果を確定し、全員に発表します。${next}`, '確定して発表', 'info');
  if (!ok) return;
  await tallyAndReveal({ stop });
}

/**
 * 締め切って集計し、結果を公開する。
 * 競合があり上限回数に達していなければ、同じ書き込みで次ラウンド（競合者のみ）を開始する。
 */
async function tallyAndReveal({ stop = false } = {}) {
  try {
    // 先に締め切ってから集計する（集計中に票が増えないよう、ルールで投票を拒否させる）
    await updateDoc(roomRef(), { phase: 'locked' });
    const { drawNo, round, assignments, items, members } = S.room;
    const survey = isSurvey();
    const qs = await getDocs(query(collection(roomRef(), 'votes'),
      where('drawNo', '==', drawNo), where('round', '==', round)));
    const raw = qs.docs.map((d) => d.data());
    const votes = survey
      ? raw.filter((v) => items?.[v.itemId] && !members?.[v.uid]).map((v) => ({ uid: v.uid, itemId: v.itemId }))
      : raw.filter((v) => !assignments?.[v.seatId] && !settledUids(assignments).includes(v.uid))
        .map((v) => ({ uid: v.uid, seatId: v.seatId }));
    const { settled, conflicts } = survey ? surveyTally(votes, items, members, genderOf) : tally(votes);

    const batch = writeBatch(S.db);
    const goNext = !stop && nextAction({ round, maxRounds: S.room.maxRounds, conflicts }) === 'nextRound';
    const upd = goNext
      ? {
        phase: 'voting', round: round + 1, votedCount: 0,
        ...(survey ? surveyNextRoundState(conflicts) : nextRoundState(conflicts)),
        eligibleCount: conflicts.reduce((n, c) => n + c.uids.length, 0),
      }
      : { phase: 'revealed', votedCount: votes.length, reservedSeats: {}, reservedItems: {}, eligibleUids: [] };
    if (survey) {
      const next = { ...members, ...Object.fromEntries(settled.map((x) => [x.uid, x.itemId])) };
      upd.openItems = computeOpen(next, upd.reservedItems);
      for (const x of settled) upd[`members.${x.uid}`] = x.itemId;
    } else {
      for (const x of settled) upd[`assignments.${x.seatId}`] = x.uid;
    }
    batch.update(roomRef(), upd);
    batch.set(doc(roomRef(), 'rounds', roundDocId(drawNo, round)), {
      kind: 'round', mode: survey ? 'survey' : 'seat', drawNo, round, votes, settled, conflicts, at: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) { errorModal(err); }
}

const resultCache = {};
async function loadResult(round = S.room.round) {
  const key = `${S.roomId}/${roundDocId(S.room.drawNo, round)}`;
  if (!resultCache[key]) {
    const snap = await getDoc(doc(S.db, 'rooms', S.roomId, 'rounds', key.split('/')[1]));
    if (snap.exists()) resultCache[key] = snap.data();
  }
  return resultCache[key] ?? null;
}

async function finish(fillAll = true) {
  if (isSurvey()) return finishSurvey(fillAll);
  const r = S.room;
  const { assigned, unassigned } = autoAssign({
    players: playerList(), seatTypes: r.seatTypes, assignments: r.assignments,
  });
  const body = `未確定の <b>${assigned.length + unassigned.length}</b> 人を空席にランダムで振り分けます。`
    + (unassigned.length ? `<br>⚠ 座れる席がないため <b>${unassigned.map(nameOf).join('、')}</b> は未配置になります（後で手動修正できます）。` : '');
  if (!(await confirmModal('終了して自動振り分け', body, '振り分けて終了', 'info'))) return;

  const batch = writeBatch(S.db);
  const upd = { phase: 'finished', reservedSeats: {}, eligibleUids: [] };
  for (const a of assigned) upd[`assignments.${a.seatId}`] = a.uid;
  batch.update(roomRef(), upd);
  batch.set(doc(roomRef(), 'rounds', roundDocId(r.drawNo, 'auto')), {
    kind: 'auto', drawNo: r.drawNo, assigned, unassigned, at: serverTimestamp(),
  });
  await batch.commit().catch(errorModal);
}

// --- 終了後 -----------------------------------------------------------------------

function downloadCsv() {
  const r = S.room;
  if (isSurvey()) return downloadSurveyCsv();
  const lines = [['列', '番', '名前', '性別', '固定']];
  for (let row = 1; row <= r.rows; row++) {
    for (let col = 1; col <= r.cols; col++) {
      const id = `r${row}c${col}`;
      const p = S.players[r.assignments?.[id]];
      if (r.seatTypes[id] === 'none') continue;
      lines.push([row, col, p?.name ?? '', p ? GENDER_LABEL[p.gender] : '', r.fixedSeats?.[id] ? '○' : '']);
    }
  }
  saveCsv(lines, `${r.className}_座席表.csv`);
}

function saveCsv(lines, filename) {
  const csv = lines.map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function newDraw() {
  const survey = isSurvey();
  const ok = await confirmModal(survey ? '新しい調査を始める' : '新しい席替えを始める', survey
    ? '固定メンバー以外の所属をすべて外し、準備画面に戻ります。項目と参加者はそのまま残ります（準備画面で席替えに切り替えることもできます）。'
    : '固定席以外の配置をすべて空席に戻し、準備画面に戻ります。参加者はそのまま残ります（準備画面で希望調査に切り替えることもできます）。', '始める');
  if (!ok) return;
  const r = S.room;
  const upd = {
    phase: 'setup', drawNo: r.drawNo + 1, round: 0,
    reservedSeats: {}, reservedItems: {}, eligibleUids: [], votedCount: 0, eligibleCount: 0,
  };
  if (survey) upd.members = Object.fromEntries(Object.entries(r.members || {}).filter(([u]) => r.fixedMembers?.[u]));
  else upd.assignments = Object.fromEntries(Object.entries(r.assignments || {}).filter(([s]) => r.fixedSeats?.[s]));
  await updateDoc(roomRef(), upd).catch(errorModal);
}

/** 部屋と、その参加者・投票・結果をすべて削除する。削除したら true */
async function deleteRoom(roomId = S.roomId, className = S.room?.className) {
  const ok = await confirmModal('部屋を削除', `<b>${esc(className)}</b>（コード ${roomId}）を削除しますか？<br>
    参加者の名前・投票・結果をすべて削除します。元に戻せません。<br>先に印刷や CSV 出力を済ませてください。`, '削除する', 'error');
  if (!ok) return false;
  const inRoom = roomId === S.roomId && S.room;
  try {
    if (inRoom) leaveRoom();
    for (const sub of ['votes', 'rounds', 'players']) {
      const qs = await getDocs(collection(doc(S.db, 'rooms', roomId), sub));
      for (let i = 0; i < qs.docs.length; i += 400) {
        const batch = writeBatch(S.db);
        for (const d of qs.docs.slice(i, i + 400)) batch.delete(d.ref);
        await batch.commit();
      }
    }
    const batch = writeBatch(S.db);
    batch.delete(doc(S.db, 'rooms', roomId));
    await batch.commit();
    if (inRoom) location.search = '';
    return true;
  } catch (err) { errorModal(err); return false; }
}

// --- 希望調査 ---------------------------------------------------------------------

async function switchMode(mode) {
  const r = S.room;
  const upd = { mode };
  // 希望調査の項目が無い古い部屋にも、必要な項目を用意する
  for (const [k, v] of Object.entries(SURVEY_DEFAULTS)) if (r[k] === undefined) upd[k] = v;
  await updateDoc(roomRef(), upd).catch(errorModal);
}

function surveySetupHtml() {
  const r = S.room;
  const rows = sortedItems(r.items).map(([id, it]) => `
    <tr data-item="${id}">
      <td><input type="text" data-f="name" maxlength="20" value="${esc(it.name)}" placeholder="項目名（例：学級代表）"></td>
      <td><input type="number" data-f="M" min="0" max="40" value="${it.M || 0}"></td>
      <td><input type="number" data-f="F" min="0" max="40" value="${it.F || 0}"></td>
      <td><input type="number" data-f="any" min="0" max="40" value="${it.any || 0}"></td>
      <td><button class="btn btn-sm btn-ghost" data-del="${id}" title="この項目を削除">✕</button></td>
    </tr>`).join('');
  return `
    <div class="row">
      <label>最大投票回数 <input type="number" id="maxRounds" min="1" max="10" value="${r.maxRounds}"></label>
    </div>
    <table class="items-editor">
      <thead><tr><th>項目名</th><th>男子枠</th><th>女子枠</th><th>男女問わず</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="muted">まだ項目がありません</td></tr>'}</tbody>
    </table>
    <div class="row">
      <button class="btn" id="addItem">＋ 項目を追加</button>
      <span class="muted">例：学級代表 → 男子1・女子1 ／ 教室清掃 → 男女問わず5</span>
    </div>
    <p class="muted">下の項目カードをクリックすると、あらかじめ決まっている人（欠席者も可）を固定メンバーとして入れられます。</p>`;
}

function bindSurveySetup() {
  const el = $('#controls');
  for (const input of el.querySelectorAll('[data-item] input')) {
    input.onchange = () => {
      const id = input.closest('[data-item]').dataset.item;
      const f = input.dataset.f;
      const value = f === 'name' ? input.value.trim().slice(0, 20) : clampInt(input.value, 0, 40);
      updateDoc(roomRef(), { [`items.${id}.${f}`]: value }).catch(errorModal);
    };
  }
  for (const b of el.querySelectorAll('[data-del]')) b.onclick = () => deleteItem(b.dataset.del);
  $('#addItem').onclick = async () => {
    const id = newItemId();
    const no = Math.max(0, ...Object.values(S.room.items || {}).map((it) => it.no ?? 0)) + 1;
    S.focusItem = id;
    await updateDoc(roomRef(), { [`items.${id}`]: { name: '', M: 0, F: 0, any: 1, no } }).catch(errorModal);
  };
  if (S.focusItem) {
    el.querySelector(`[data-item="${S.focusItem}"] input[data-f=name]`)?.focus();
    S.focusItem = null;
  }
}

async function deleteItem(id) {
  const r = S.room;
  const names = membersOf(r.members, id);
  if (names.length || r.items[id]?.name) {
    const ok = await confirmModal('項目を削除', `<b>${itemName(id) || '（名前なし）'}</b> を削除しますか？
      ${names.length ? `<br><small>固定メンバー（${names.map(nameOf).join('、')}）も外れます。</small>` : ''}`, '削除する');
    if (!ok) return;
  }
  const upd = { [`items.${id}`]: deleteField() };
  for (const u of names) { upd[`members.${u}`] = deleteField(); upd[`fixedMembers.${u}`] = deleteField(); }
  await updateDoc(roomRef(), upd).catch(errorModal);
}

function renderItems() {
  const r = S.room;
  const voting = r.phase === 'voting';
  const votesByItem = {};
  if (voting) for (const v of S.votes) (votesByItem[v.itemId] ||= []).push(v.uid);
  // 今の票で締め切ったときに競合になる項目（教員向けの目安）
  const preview = voting
    ? new Set(surveyTally(S.votes.filter((v) => !r.members?.[v.uid]), r.items || {}, r.members, genderOf).conflicts.map((c) => c.itemId))
    : new Set();
  const clickable = ['setup', 'voting', 'revealed', 'finished'].includes(r.phase);
  const items = sortedItems(r.items);
  const board = $('#itemBoard');
  board.innerHTML = items.map(([id, it]) => {
    const mem = membersOf(r.members, id);
    const free = freeSlots(it, mem.map(genderOf));
    const total = free.M + free.F + free.any;
    const cls = ['item'];
    if (!total) cls.push('item-full');
    const rivals = voting ? r.reservedItems?.[id] : null;
    if (rivals) cls.push('item-reserved');
    if (preview.has(id)) cls.push('item-conflict');
    const gendered = it.M || it.F;
    const v = votesByItem[id];
    return `<button type="button" class="${cls.join(' ')}" data-open="${id}" ${clickable ? '' : 'disabled'}>
      <span class="item-head"><span class="item-name">${esc(it.name) || '（名前なし）'}</span><span class="item-cap">${capacityLabel(it)}</span></span>
      <span class="item-members">${mem.map((u) => `${nameOf(u)}${r.fixedMembers?.[u] ? '<small class="muted">（固定）</small>' : ''}`).join('、') || '<span class="muted">―</span>'}</span>
      <span class="item-left no-print">${total ? `空き ${total}${gendered ? `（男子は${roomFor(free, 'M')}・女子は${roomFor(free, 'F')}まで）` : ''}` : '満員'}</span>
      ${rivals ? `<span class="seat-tag no-print">⚔ 競合中：${rivals.map(nameOf).join('・')}</span>` : ''}
      ${v ? `<span class="seat-votes no-print">希望：${v.map(nameOf).join('、')}</span>` : ''}
    </button>`;
  }).join('') || '<p class="muted">項目がありません</p>';
  for (const b of board.querySelectorAll('[data-open]')) b.onclick = () => assignToItem(b.dataset.open);

  // 未所属の人（終了後の確認・印刷用）
  if (r.phase === 'finished') {
    const left = playerList().filter((p) => !r.members?.[p.uid]);
    if (left.length) board.insertAdjacentHTML('beforeend', `<div class="item item-full"><span class="item-name">未所属</span>
      <span class="item-members">${left.map((p) => esc(p.name)).join('、')}</span></div>`);
  }
}

/** 二人以上を入れたときに定員を超えるか */
function overCapacity(item, genders) {
  const n = (g) => genders.filter((x) => x === g).length;
  return Math.max(0, n('M') - (item.M || 0)) + Math.max(0, n('F') - (item.F || 0)) > (item.any || 0);
}

/**
 * 項目のメンバーを手動で変える。準備中は固定メンバー、それ以外（投票の途中を含む）は手動の確定。
 * 競合中の項目では、競合した人を先頭に出す（じゃんけんの勝者を選んで確定できる）。
 */
async function assignToItem(id) {
  const r = S.room;
  const item = r.items?.[id];
  if (!item) return;
  const isSetup = r.phase === 'setup';
  const voting = r.phase === 'voting';
  const current = membersOf(r.members, id);
  const rivals = voting ? (r.reservedItems?.[id] || []) : [];
  const settled = settledSet();
  const candidates = playerList().filter((p) => !settled.has(p.uid) && itemAccepts(item, p.gender));
  const votersHere = voting ? S.votes.filter((v) => v.itemId === id).map((v) => v.uid) : [];
  const check = (p, tag = '') => `<label class="pick"><input type="checkbox" data-add="${p.uid}">
    ${esc(p.name)} <small class="muted">${GENDER_LABEL[p.gender]}${tag}</small></label>`;
  const rivalList = candidates.filter((p) => rivals.includes(p.uid));
  const others = candidates.filter((p) => !rivals.includes(p.uid))
    .sort((a, b) => Number(votersHere.includes(b.uid)) - Number(votersHere.includes(a.uid)));
  const defaultG = itemAccepts(item, 'M') ? 'M' : 'F';
  const genderRadio = (g) => `<label><input type="radio" name="absentGender" value="${g}"
      ${itemAccepts(item, g) ? '' : 'disabled'} ${g === defaultG ? 'checked' : ''}>${GENDER_LABEL[g]}</label>`;

  const modal = showModal({
    title: `${item.name || '（名前なし）'}（${capacityLabel(item)}）${rivals.length ? '・競合中' : ''}`,
    body: `
      <div class="pick-list">
        <b>${isSetup ? '固定メンバー' : 'メンバー'}</b>
        ${current.map((u) => `<label class="pick"><input type="checkbox" data-rm="${u}"> 外す：${nameOf(u)}
          <small class="muted">${GENDER_LABEL[genderOf(u)] ?? ''}${r.fixedMembers?.[u] ? '・固定' : ''}</small></label>`).join('') || '<p class="muted">まだいません</p>'}
        ${rivalList.length ? `<b>⚔ 競合した人（勝った人にチェック）</b>${rivalList.map((p) => check(p)).join('')}` : ''}
        <b>${rivalList.length ? 'その他の未所属の生徒' : '入れる人を選ぶ'}</b>
        ${others.map((p) => check(p, votersHere.includes(p.uid) ? '・この項目を希望' : '')).join('') || '<p class="muted">入れられる未所属の生徒はいません</p>'}
      </div>
      <details id="absentBox" style="margin-top:10px"><summary>＋ 欠席者の名前を入力して入れる</summary>
        <div class="stack" style="margin-top:8px">
          <input id="absentName" type="text" maxlength="20" placeholder="生徒の名前" autocomplete="off">
          <div class="radio-row">${genderRadio('M')}${genderRadio('F')}</div>
        </div>
      </details>
      ${rivals.length ? '<p class="muted">勝った人を選んで決定すると確定します。負けた人はそのまま別の項目に投票できます。</p>' : ''}
      ${voting ? '<p class="muted">満員になった性別でこの項目を希望していた人の票は取り消され、選び直すよう本人の画面に表示されます。</p>' : ''}`,
    buttons: [{ label: 'キャンセル', value: false }, { label: '決定', value: true, primary: true }],
  });
  if (!(await modal)) return;

  const removed = [...document.querySelectorAll('[data-rm]:checked')].map((i) => i.dataset.rm);
  const added = [...document.querySelectorAll('[data-add]:checked')].map((i) => i.dataset.add);
  const absentName = $('#absentName').value.trim();
  const absentGender = document.querySelector('input[name=absentGender]:checked')?.value;
  if (absentName && !absentGender) {
    await showModal({ title: '入力が足りません', body: '欠席者の性別を選んでください。', tone: 'error' });
    return assignToItem(id);
  }
  const batch = writeBatch(S.db);
  const genders = Object.fromEntries(Object.entries(S.players).map(([u, p]) => [u, p.gender]));
  if (absentName) {
    const uid = absentId();
    batch.set(doc(roomRef(), 'players', uid), { name: absentName, gender: absentGender, absent: true, joinedAt: serverTimestamp() });
    genders[uid] = absentGender;
    added.push(uid);
  }
  if (!removed.length && !added.length) return;

  const after = [...current.filter((u) => !removed.includes(u)), ...added];
  if (overCapacity(item, after.map((u) => genders[u]))) {
    const ok = await confirmModal('定員を超えます', `<b>${esc(item.name)}</b> の定員（${capacityLabel(item)}）を超えますが、このまま入れますか？`, '入れる');
    if (!ok) return;
  }

  const members = { ...r.members };
  const upd = {};
  for (const u of removed) {
    delete members[u];
    upd[`members.${u}`] = deleteField();
    upd[`fixedMembers.${u}`] = deleteField();
  }
  for (const u of added) {
    members[u] = id;
    upd[`members.${u}`] = id;
    upd[`fixedMembers.${u}`] = isSetup ? true : deleteField();
  }
  if (voting) {
    const gOf = (u) => genders[u];
    // 外した人は選び直せるように投票資格を戻し、入れた人の資格と票は取り消す
    const eligible = new Set(r.eligibleUids || []);
    for (const u of added) eligible.delete(u);
    if (r.round > 1) for (const u of removed) eligible.add(u);
    upd.eligibleUids = [...eligible];
    // 競合中の項目: 確定した人を除き、まだ入れる余地のある当事者だけを残す
    const reservedItems = {};
    for (const [it, uids] of Object.entries(r.reservedItems || {})) {
      const free = freeSlots(r.items[it], membersOf(members, it).map(gOf));
      const rest = uids.filter((u) => !members[u] && roomFor(free, gOf(u)) > 0);
      if (rest.length) reservedItems[it] = rest;
    }
    upd.reservedItems = reservedItems;
    upd.openItems = openItems(r.items, members, gOf, reservedItems);
    const free = freeSlots(item, membersOf(members, id).map(gOf));
    const cancel = new Set(S.votes.filter((v) => added.includes(v.uid)).map((v) => v.uid));
    for (const v of S.votes) {
      if (v.itemId === id && !members[v.uid] && roomFor(free, gOf(v.uid)) <= 0) cancel.add(v.uid);
    }
    for (const u of cancel) batch.delete(doc(roomRef(), 'votes', voteDocId(r.drawNo, r.round, u)));
  }
  batch.update(roomRef(), upd);
  await batch.commit().catch(errorModal);
}

async function finishSurvey(fillAll) {
  const r = S.room;
  const res = await loadResult();
  const conflicts = (res?.conflicts || []).filter((c) => r.items?.[c.itemId]);
  const { assigned, unassigned } = surveyAutoAssign({
    players: playerList(), items: r.items, members: r.members, conflicts, fillAll,
  });
  const lottery = assigned.filter((a) => a.by === 'lottery');
  const random = assigned.filter((a) => a.by === 'random');
  const body = [
    lottery.length ? `競合した項目を抽選で決めます（${lottery.length} 人）。` : '',
    fillAll ? `未所属の <b>${random.length + unassigned.length}</b> 人を、空き枠のある項目にランダムで入れます。` : '',
    unassigned.length ? `<br>${fillAll ? '⚠ 空き枠がないため' : ''} <b>${unassigned.map(nameOf).join('、')}</b> は未所属のままになります（後で手動修正できます）。` : '',
  ].join('') || '終了します。';
  if (!(await confirmModal('希望調査を終了', body, '終了する', 'info'))) return;

  const batch = writeBatch(S.db);
  const upd = { phase: 'finished', reservedItems: {}, eligibleUids: [] };
  for (const a of assigned) upd[`members.${a.uid}`] = a.itemId;
  batch.update(roomRef(), upd);
  batch.set(doc(roomRef(), 'rounds', roundDocId(r.drawNo, 'auto')), {
    kind: 'auto', mode: 'survey', drawNo: r.drawNo, assigned, unassigned, at: serverTimestamp(),
  });
  await batch.commit().catch(errorModal);
}

function downloadSurveyCsv() {
  const r = S.room;
  const lines = [['項目', '枠', '名前', '性別', '固定']];
  for (const [id, it] of sortedItems(r.items)) {
    const mem = membersOf(r.members, id);
    if (!mem.length) lines.push([it.name, capacityLabel(it), '', '', '']);
    for (const u of mem) {
      const p = S.players[u];
      lines.push([it.name, capacityLabel(it), p?.name ?? '', p ? GENDER_LABEL[p.gender] : '', r.fixedMembers?.[u] ? '○' : '']);
    }
  }
  for (const p of playerList().filter((x) => !r.members?.[x.uid])) lines.push(['（未所属）', '', p.name, GENDER_LABEL[p.gender], '']);
  saveCsv(lines, `${r.className}_希望調査.csv`);
}

function showQr() {
  const url = studentUrl(S.roomId);
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  showModal({
    title: `参加コード ${S.roomId}`,
    body: `<div class="qr">${qr.createSvgTag({ cellSize: 10, margin: 2, scalable: true })}</div>
      <p class="qr-url">${esc(url)}</p>`,
  });
}

main().catch(errorModal);
