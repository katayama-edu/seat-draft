import {
  GoogleAuthProvider, signInWithPopup, signInWithCredential, signOut, onAuthStateChanged,
} from 'firebase/auth';
import {
  doc, collection, query, where, getDoc, getDocs, setDoc, updateDoc, deleteField,
  onSnapshot, writeBatch, serverTimestamp, arrayRemove,
} from 'firebase/firestore';
import qrcode from 'qrcode-generator';
import { initFirebase, isLocal } from './firebase.js';
import {
  SEAT_TYPES, SEAT_TYPE_LABEL, GENDER_LABEL, seatAccepts, settledUids, resizeSeatTypes, tally,
  nextRoundState, nextAction, autoAssign, randomRoomCode, roundDocId, voteDocId,
} from './draft.js';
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
    ? rooms.map((r) => `<li><a href="?room=${r.id}"><b>${esc(r.className)}</b><span class="muted">コード ${r.id}・${phaseLabel(r.phase)}</span></a></li>`).join('')
    : '<li class="muted">まだ部屋がありません</li>';
}

async function onCreateRoom(e) {
  e.preventDefault();
  const className = $('#newClassName').value.trim();
  if (!className) return;
  try {
    let code;
    do { code = randomRoomCode(); } while ((await getDoc(doc(S.db, 'rooms', code))).exists());
    const rows = 6; const cols = 6;
    await setDoc(doc(S.db, 'rooms', code), {
      ownerUid: S.user.uid, className, createdAt: serverTimestamp(),
      phase: 'setup', drawNo: 1, round: 0, maxRounds: 3, rows, cols,
      seatTypes: resizeSeatTypes({}, rows, cols), assignments: {}, fixedSeats: {},
      eligibleUids: [], reservedSeats: {}, votedCount: 0, eligibleCount: 0,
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
  const settled = new Set(settledUids(r.assignments));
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
  $('#roomTitle').textContent = r.className;
  $('#printTitle').textContent = `${r.className} 座席表`;
  $('#roomCodeLabel').textContent = S.roomId;
  $('#roomUrl').textContent = studentUrl(S.roomId);
  $('#roomUrl').href = studentUrl(S.roomId);
  $('#flip').checked = S.flip;

  const banner = $('#banner');
  const round = r.round ? `第${r.round}回投票（最大${r.maxRounds}回）` : '';
  banner.textContent = {
    setup: '準備中：座席の属性と固定席を設定し、「投票開始」を押してください',
    voting: `${round}：受付中 ― 送信 ${S.votes.length} / ${r.eligibleCount ?? 0} 人`,
    locked: '集計中…',
    revealed: `${round}：結果発表中`,
    finished: '席替え完了',
  }[r.phase];
  banner.className = `banner banner-${r.phase === 'voting' ? 'action' : 'info'}`;

  renderControls();
  renderSeats();
  renderPlayers();
}

function renderControls() {
  const r = S.room;
  const el = $('#controls');
  if (r.phase === 'setup') {
    el.innerHTML = `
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
      </div>
      <div class="row"><button class="btn btn-primary btn-lg" id="startVoting">投票開始</button>
        <span class="muted" id="capacity"></span></div>`;
    $('#applySize').onclick = applySize;
    $('#maxRounds').onchange = (e) => updateDoc(roomRef(), { maxRounds: clampInt(e.target.value, 1, 10) });
    for (const i of el.querySelectorAll('input[name=brush]')) i.onchange = (e) => { S.brush = e.target.value; render(); };
    for (const b of el.querySelectorAll('[data-preset]')) b.onclick = () => applyPreset(b.dataset.preset);
    $('#startVoting').onclick = startVoting;
    $('#capacity').innerHTML = capacityText();
  } else if (r.phase === 'voting') {
    const voted = new Set(S.votes.map((v) => v.uid));
    const settled = new Set(settledUids(r.assignments));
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
      <p class="muted">席をクリックすると、⚔ 競合中の席は勝った人を選んで確定、空いている席は生徒や欠席者を配置できます。</p>
      <p class="muted">未送信の人は無視して確定します。${isLast
        ? '今回が最後の投票です。'
        : '競合があれば、確定と同時に次の投票（競合した人のみ）が始まります。'}</p>`;
    $('#closeVoting').onclick = () => closeVoting(false);
    $('#closeAndStop')?.addEventListener('click', () => closeVoting(true));
    if (r.round > 1) {
      loadResult(r.round - 1).then((res) => {
        if (!res || S.room?.phase !== 'voting' || S.room.round !== r.round) return;
        $('#prevResult').innerHTML = `<p>第${res.round}回の結果：確定 <b>${res.settled.length}</b> 人 ／ 競合 <b>${res.conflicts.length}</b> 席
          ${res.conflicts.map((c) => `<br>⚔ ${seatLabel(c.seatId)}：${c.uids.map(nameOf).join('・')}`).join('')}</p>
          <p class="muted">競合した人にはじゃんけんをするよう表示しています。勝った人は同じ席、負けた人は別の席に投票します。</p>`;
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
        <p>第${res.round}回の結果：確定 <b>${res.settled.length}</b> 人 ／ 競合 <b>${res.conflicts.length}</b> 席
          ${res.conflicts.map((c) => `<br>⚔ ${seatLabel(c.seatId)}：${c.uids.map(nameOf).join('・')}`).join('')}</p>
        <p class="muted">投票はここまでです。${res.conflicts.length ? '競合した人も含め、' : ''}未確定の人は自動振り分けで空いている席に配置されます。
          その前に、空いている席をクリックして欠席者などを配置することもできます。</p>
        <div class="row"><button class="btn btn-primary btn-lg" id="finish">残りを自動振り分けして終了</button></div>`;
      $('#finish').addEventListener('click', finish);
    });
  } else if (r.phase === 'finished') {
    el.innerHTML = `
      <div class="row">
        <button class="btn btn-primary" id="print">印刷</button>
        <button class="btn" id="csv">CSV 出力</button>
        <span class="muted">席をクリックすると手動で修正できます（欠席者の名前を入力して配置することもできます）</span>
      </div>
      <div class="row">
        <button class="btn" id="newDraw">新しい席替えを始める（固定席は維持）</button>
        <button class="btn btn-danger" id="deleteRoom">この部屋を削除</button>
      </div>`;
    $('#print').onclick = () => window.print();
    $('#csv').onclick = downloadCsv;
    $('#newDraw').onclick = newDraw;
    $('#deleteRoom').onclick = deleteRoom;
  }
}

function capacityText() {
  const r = S.room;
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
    const status = seatOf[p.uid] ? seatLabel(seatOf[p.uid])
      : r.phase === 'voting' ? (voted.has(p.uid) ? '送信済み' : '未送信') : '未確定';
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
  const ok = await confirmModal('参加者を削除', `<b>${esc(p.name)}</b> さんを削除しますか？<br><small>確定済みの席も空席に戻ります。本人はもう一度参加できます。</small>`, '削除する');
  if (!ok) return;
  const batch = writeBatch(S.db);
  const upd = {};
  for (const [s, u] of Object.entries(S.room.assignments || {})) {
    if (u === uid) { upd[`assignments.${s}`] = deleteField(); upd[`fixedSeats.${s}`] = deleteField(); }
  }
  if (Object.keys(upd).length) batch.update(roomRef(), upd);
  batch.delete(doc(roomRef(), 'players', uid));
  await batch.commit().catch(errorModal);
}

// --- 進行 -------------------------------------------------------------------------

async function startVoting() {
  const ok = await confirmModal('投票を開始しますか？', `${capacityText()}<br><br><small>開始後は座席のレイアウトを変更できません。</small>`, '開始する', 'info');
  if (!ok) return;
  await updateDoc(roomRef(), {
    phase: 'voting', round: 1, eligibleUids: [], reservedSeats: {}, votedCount: 0,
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
    const { drawNo, round, assignments } = S.room;
    const qs = await getDocs(query(collection(roomRef(), 'votes'),
      where('drawNo', '==', drawNo), where('round', '==', round)));
    const votes = qs.docs.map((d) => d.data())
      .filter((v) => !assignments?.[v.seatId] && !settledUids(assignments).includes(v.uid))
      .map((v) => ({ uid: v.uid, seatId: v.seatId }));
    const { settled, conflicts } = tally(votes);

    const batch = writeBatch(S.db);
    const goNext = !stop && nextAction({ round, maxRounds: S.room.maxRounds, conflicts }) === 'nextRound';
    const upd = goNext
      ? {
        phase: 'voting', round: round + 1, ...nextRoundState(conflicts), votedCount: 0,
        eligibleCount: conflicts.reduce((n, c) => n + c.uids.length, 0),
      }
      : { phase: 'revealed', votedCount: votes.length, reservedSeats: {}, eligibleUids: [] };
    for (const s of settled) upd[`assignments.${s.seatId}`] = s.uid;
    batch.update(roomRef(), upd);
    batch.set(doc(roomRef(), 'rounds', roundDocId(drawNo, round)), {
      kind: 'round', drawNo, round, votes, settled, conflicts, at: serverTimestamp(),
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

async function finish() {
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
  const lines = [['列', '番', '名前', '性別', '固定']];
  for (let row = 1; row <= r.rows; row++) {
    for (let col = 1; col <= r.cols; col++) {
      const id = `r${row}c${col}`;
      const p = S.players[r.assignments?.[id]];
      if (r.seatTypes[id] === 'none') continue;
      lines.push([row, col, p?.name ?? '', p ? GENDER_LABEL[p.gender] : '', r.fixedSeats?.[id] ? '○' : '']);
    }
  }
  const csv = lines.map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  a.download = `${r.className}_座席表.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function newDraw() {
  const ok = await confirmModal('新しい席替えを始める',
    '固定席以外の配置をすべて空席に戻し、準備画面に戻ります。参加者はそのまま残ります。', '始める');
  if (!ok) return;
  const r = S.room;
  const assignments = Object.fromEntries(Object.entries(r.assignments || {}).filter(([s]) => r.fixedSeats?.[s]));
  await updateDoc(roomRef(), {
    phase: 'setup', drawNo: r.drawNo + 1, round: 0, assignments,
    reservedSeats: {}, eligibleUids: [], votedCount: 0, eligibleCount: 0,
  }).catch(errorModal);
}

async function deleteRoom() {
  const ok = await confirmModal('部屋を削除', '参加者の名前・投票・結果をすべて削除します。元に戻せません。<br>先に印刷や CSV 出力を済ませてください。', '削除する', 'error');
  if (!ok) return;
  try {
    leaveRoom();
    for (const sub of ['votes', 'rounds', 'players']) {
      const qs = await getDocs(collection(doc(S.db, 'rooms', S.roomId), sub));
      for (let i = 0; i < qs.docs.length; i += 400) {
        const batch = writeBatch(S.db);
        for (const d of qs.docs.slice(i, i + 400)) batch.delete(d.ref);
        await batch.commit();
      }
    }
    const batch = writeBatch(S.db);
    batch.delete(doc(S.db, 'rooms', S.roomId));
    await batch.commit();
    location.search = '';
  } catch (err) { errorModal(err); }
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
