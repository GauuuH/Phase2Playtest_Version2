/* ============================================================
 * 格子漫游 · Grid Walker —— net.js（SharedRoom 联机层）
 *
 * 复用 DECIDER Phase 2 旧项目（my-project-phase-2）实际运行过的
 * SharedRoom 方案（旧提交 a734abe "Replace BroadcastChannel with MQTT
 * room system so real phones can join"）：
 *
 *   库       : MQTT.js 浏览器包（js/vendor/mqtt.min.js，全局 mqtt）
 *   连接地址 : 公共 MQTT broker（WebSocket），按顺序尝试：
 *              wss://broker.emqx.io:8084/mqtt
 *              wss://broker.hivemq.com:8884/mqtt
 *   初始化   : mqtt.connect(url, { clean:true, reconnectPeriod:3000,
 *              connectTimeout:8000, clientId:随机字符串 })；
 *              单个 broker 9 秒未连上自动切换下一个（与旧项目一致）。
 *   房间机制 : 所有设备订阅同一个 topic "gridwalker/phase2/<ROOM>"，
 *              无 Host——每部手机直接加入同一房间。ROOM 取值：
 *              ?room= URL 参数 → localStorage → 默认 GRIDWALKER。
 *
 * 游戏数据全部通过房间 topic 上的 JSON 消息（qos 0）同步：
 *   hello        新设备上线（带自己的玩家状态）
 *   bye          主动离开
 *   pstate       玩家状态（移动/颜色/携带/交付；同时兼任心跳，1.5s 一条）
 *   cell         占地写入 cells["x,y"] = { o, c }
 *   cells-clear  清空占地（PLAY AGAIN）
 *   obj          Object 状态写入 objects[objId] = { state, by }
 *   objs-clear   清空 Object（PLAY AGAIN）
 *   game         赛制写入 game = { phase, round, startAt }
 *   trace        运动轨迹事件（round + seq + 坐标 + 相对本局开始的时间戳，
 *                每客户端广播自己的真实移动，接收端按 seq 去重、按局号过滤）
 *   room-ping    请求房间快照（刚连上时发）
 *   room-state   房间快照（cells/objects/game/当前局轨迹，带每个键的写入时间戳）
 *
 * 一致性：公共 broker 没有中央裁决，每个写入带 (ts, id) 时间戳，
 * 所有设备用同一规则收敛——先比 ts、再比 id 字符串，较大者胜，
 * 等价于旧 Worker 的“按到达顺序 last-write-wins”（所有设备最终
 * 一致；不冒充原子性）。
 *
 * 在线状态：每 1.5 秒心跳（pstate），4 秒没收到任何消息的玩家从
 * guests 移除（HEARTBEAT_MS / OFFLINE_AFTER_MS 取自旧项目实际值）。
 *
 * 对外接口（sketch.js 使用）：
 *   netInit(opts)  —— 初始化 window.me / window.shared / window.guests
 *   netConnect()   —— 加入房间，返回 Promise；失败 reject(具体原因)
 * ============================================================ */
'use strict';

const _NET = {
  BROKERS: [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ],
  TOPIC_PREFIX: 'gridwalker/phase2/',
  ROOM_KEY: 'gridwalker-room',
  PLAYER_ID_KEY: 'gridwalker-player-id',
  DEFAULT_ROOM: 'GRIDWALKER',
  HEARTBEAT_MS: 1500,        // 心跳间隔（旧项目实际值）
  OFFLINE_AFTER_MS: 4000,    // 离线判定（旧项目实际值）
  BROKER_SWITCH_MS: 9000     // 单个 broker 未响应多久后换下一个（旧项目实际值）
};

let _client = null;          // mqtt 客户端
let _room = '';              // 规范化房间码
let _topic = '';             // 房间 topic
let _myId = '';              // 本机玩家 id
let _closedByUser = false;
let _heartbeatTimer = null;
let _pruneTimer = null;
let _lastBrokerError = '';
let _applyingRemote = false; // 应用远端消息时不回发

let _meBacking = null;       // window.me 的底层对象
let _sharedBacking = null;   // window.shared 的底层对象
let _replacingGame = false;  // window.shared.game 整体替换时，抑制逐字段广播

/* 每个写入键的 LWW 时间戳：key -> { ts, sid } */
const _stampCell = new Map();
const _stampObj = new Map();
let _stampGame = { ts: 0, sid: '' };

/* ---------- 运动轨迹（Movement Traces） ----------
 * · 每个客户端在正式比赛中记录并广播自己的移动事件（t:'trace'，
 *   含局号 round / 玩家 id / 递增序号 seq / 坐标 / 相对本局开始的时间戳），
 *   不依赖低频位置快照推断路径；一条消息约 80 字节，qos 0；
 * · 接收端按 (round, id, seq) 去重，乱序容忍（渲染时按 seq 排序），
 *   局号不符直接丢弃 —— 防止重复/乱序消息与上一局数据混入；
 * · 轨迹统一写入 window.traceAll[round][id] = [ {seq,x,y,ts}, ... ]
 *   （sketch.js 创建与渲染）；room-state 快照携带当前局轨迹，供
 *   重连/中途加入的设备补全。 */

let _traceRound = -1;   // 当前接受轨迹事件的局号

function _traceEnsureStore() {
  if (!window.traceAll) window.traceAll = {};
  return window.traceAll;
}

/* 局号切换（sketch.js 新局重置与远端 game 消息都会触发）：清空轨迹库 */
function _traceOnRoundChange(round) {
  round = Math.floor(Number(round));
  if (!isFinite(round)) round = 0;
  if (round === _traceRound) return;
  _traceRound = round;
  const all = _traceEnsureStore();
  for (const k of Object.keys(all)) delete all[k];
}
window.netTraceSetRound = _traceOnRoundChange;

/* 本机移动 → 广播轨迹事件（未连接时不发，本地记录由 sketch.js 保存） */
function _traceSendLocal(round, seq, x, y, ts) {
  if (_client && _client.connected) {
    _send({ t: 'trace', id: _myId, round: round, seq: seq, x: x, y: y, ts: ts });
  }
}
window.netTraceSend = _traceSendLocal;

/* 本局地图边长（轨迹坐标合法性检查用）：优先取共享状态 shared.game.gridSize
 * （countdown 随参与者名单锁定、随 room-state 全量同步）；缺失时（刚连接、
 * 尚未收到 game 快照）放宽到最大支持边长 64，配合局号过滤避免误丢合法
 * 轨迹；收到快照后恢复精确校验。地图不再固定 24×24，坐标上限必须动态化。 */
function _traceGridLimit() {
  const g = window.shared && window.shared.game;
  if (g && typeof g.gridSize === 'number' && g.gridSize >= 12 && g.gridSize <= 64) {
    return Math.floor(g.gridSize);
  }
  return 64;
}

/* 应用一条远端轨迹事件：局号/字段校验 + 按 seq 去重；返回是否有变化 */
function _applyTrace(msg) {
  if (!msg || msg.id === _myId) return false;
  const round = Math.floor(Number(msg.round));
  if (!isFinite(round) || round !== _traceRound) return false;   // 非本局数据：丢弃
  if (typeof msg.seq !== 'number' || typeof msg.x !== 'number' || typeof msg.y !== 'number') return false;
  const x = Math.floor(msg.x), y = Math.floor(msg.y);
  const limit = _traceGridLimit();
  if (x < 0 || x >= limit || y < 0 || y >= limit) return false;   // 越界（非本局地图尺寸）：丢弃
  const all = _traceEnsureStore();
  const r = all[round] || (all[round] = {});
  const id = String(msg.id);
  const pts = r[id] || (r[id] = []);
  const seq = Math.floor(msg.seq);
  for (let i = 0; i < pts.length; i++) {
    if (pts[i].seq === seq) return false;   // 重复消息（含 room-state 与直播重发）
  }
  pts.push({
    seq: seq,
    x: x,
    y: y,
    ts: (typeof msg.ts === 'number' && msg.ts >= 0) ? Math.round(msg.ts) : 0
  });
  return true;
}

/* room-state 里的轨迹批量应用（重连/中途加入补全） */
function _applyTraceBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') return false;
  let changed = false;
  for (const roundKey of Object.keys(bundle)) {
    const r = bundle[roundKey];
    if (!r || typeof r !== 'object') continue;
    for (const id of Object.keys(r)) {
      const pts = r[id];
      if (!Array.isArray(pts)) continue;
      for (const p of pts) {
        if (!p || typeof p !== 'object') continue;
        if (_applyTrace({ id: id, round: Number(roundKey), seq: p.seq, x: p.x, y: p.y, ts: p.ts })) {
          changed = true;
        }
      }
    }
  }
  return changed;
}

/* 当前局轨迹快照（room-state 用） */
function _traceSnapshot() {
  if (_traceRound < 0) return {};
  const all = window.traceAll || {};
  const r = all[_traceRound];
  if (!r || typeof r !== 'object') return {};
  const out = {};
  out[_traceRound] = r;
  return out;
}

function _stampNow() {
  return { ts: Date.now(), sid: _myId };
}

/* a 较新返回正数：比较 (ts, sid)，sid 相同时相等 */
function _cmpStamp(a, b) {
  if (!a) return -1;
  if (!b) return 1;
  if (a.ts !== b.ts) return a.ts - b.ts;
  if (a.sid === b.sid) return 0;
  return a.sid > b.sid ? 1 : -1;
}

function _send(msg) {
  if (_client && _client.connected) {
    _client.publish(_topic, JSON.stringify(msg), { qos: 0 });
  }
}

/* ---------- 房间码 / 玩家 id（机制与旧项目一致） ---------- */

function _normalizeRoom(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

function _readRoom() {
  let fromUrl = null;
  try { fromUrl = new URLSearchParams(location.search).get('room'); } catch (e) { /* 忽略 */ }
  if (fromUrl && _normalizeRoom(fromUrl)) {
    const code = _normalizeRoom(fromUrl);
    try { localStorage.setItem(_NET.ROOM_KEY, code); } catch (e) { /* 忽略 */ }
    return code;
  }
  let stored = null;
  try { stored = localStorage.getItem(_NET.ROOM_KEY); } catch (e) { /* 忽略 */ }
  if (stored && _normalizeRoom(stored)) return _normalizeRoom(stored);
  return _NET.DEFAULT_ROOM;
}

function _getPlayerId() {
  let id = null;
  try { id = sessionStorage.getItem(_NET.PLAYER_ID_KEY); } catch (e) { /* 忽略 */ }
  if (!id) {
    id = 'p-' + Math.random().toString(36).slice(2, 9);
    try { sessionStorage.setItem(_NET.PLAYER_ID_KEY, id); } catch (e) { /* 忽略 */ }
  }
  return id;
}

/* ---------- 玩家状态（me / guests） ---------- */

function _meSnapshot() {
  return {
    x: _meBacking.x,
    y: _meBacking.y,
    color: _meBacking.color,
    baseX: _meBacking.baseX,
    baseY: _meBacking.baseY,
    carryingObject: _meBacking.carryingObject,
    delivered: _meBacking.delivered,
    ready: !!_meBacking.ready
  };
}

/* pstate 合并发送：moveMe 一次移动会先后写 me.x / me.y / carryingObject
 * 等多个字段，各触发一次广播。这里把 30ms 内的多次写入合并成一条
 * pstate，降低公共 broker 的消息量（丢包更少）；心跳（1.5s）与
 * hello 响应同样走这里，不受影响。 */
let _publishMePending = false;
function _publishMe() {
  if (_publishMePending) return;
  _publishMePending = true;
  setTimeout(function () {
    _publishMePending = false;
    if (_client && _client.connected) {
      _send({ t: 'pstate', id: _myId, me: _meSnapshot() });
    }
  }, 30);
}

function _upsertGuest(s) {
  if (!s || typeof s.x !== 'number' || typeof s.y !== 'number') return;
  const id = String(s.id);
  if (id === _myId) return;
  const gs = window.guests || (window.guests = []);
  let g = null;
  for (let i = 0; i < gs.length; i++) {
    if (String(gs[i].id) === id) { g = gs[i]; break; }
  }
  if (!g) {
    g = { id: id };
    gs.push(g);
  }
  g.x = s.x;
  g.y = s.y;
  g.color = s.color;
  g.baseX = s.baseX;
  g.baseY = s.baseY;
  g.carryingObject = s.carryingObject;
  g.delivered = s.delivered;
  g.ready = !!s.ready;
  g.lastSeen = Date.now();
}

function _removeGuest(id) {
  const gs = window.guests || [];
  for (let i = gs.length - 1; i >= 0; i--) {
    if (String(gs[i].id) === String(id)) gs.splice(i, 1);
  }
}

function _pruneGuests() {
  const gs = window.guests || [];
  const gone = window.guestsOffline || (window.guestsOffline = []);
  const now = Date.now();
  for (let i = gs.length - 1; i >= 0; i--) {
    if (now - (gs[i].lastSeen || 0) > _NET.OFFLINE_AFTER_MS) {
      const g = gs.splice(i, 1)[0];
      // 保留快照：比赛中途断线的参与者仍可参与最终计分
      let dup = null;
      for (let j = 0; j < gone.length; j++) {
        if (String(gone[j].id) === String(g.id)) { dup = j; break; }
      }
      if (dup === null) {
        gone.push({
          id: g.id, x: g.x, y: g.y, color: g.color,
          baseX: g.baseX, baseY: g.baseY,
          carryingObject: g.carryingObject, delivered: g.delivered, ready: g.ready
        });
      }
    }
  }
}

/* ---------- shared 写入与 LWW 应用 ---------- */

function _snapshotGame() {
  const g = _sharedBacking.game;
  return {
    phase: g.phase,
    round: g.round,
    startAt: g.startAt,
    readyAt: g.readyAt,
    participants: g.participants,
    bases: g.bases,
    gridSize: g.gridSize,   // 本局地图边长（countdown 锁定，随 room-state 同步）
    objects: g.objects
  };
}

/* ---------- 写入重发缓冲（qos 0 丢包补偿） ----------
 * 公共 broker 的 qos 0 消息可能丢失：自己最近写出的 cells / objects
 * 条目记入缓冲，600ms 后按原始 (ts, sid) 重发一次。接收端按 LWW
 * 比较时间戳：未被更新过的重发视为同一笔写入，补齐丢掉的着色/状态；
 * 期间若有更新的写入（他人的后写入 / cells-clear / objs-clear），
 * 重发因时间戳更旧被自然拒绝，不会覆盖新值。 */
const _resentCells = new Map();   // key → { value, ts, sid, due }
const _resentObjs = new Map();
let _resentTimer = null;

function _resentPending() {
  const now = Date.now();
  for (const [key, e] of _resentCells) {
    if (now - e.ts > 5000) { _resentCells.delete(key); continue; }   // 过期：由 room-state 全量同步兜底
    if (now < e.due) continue;
    if (_client && _client.connected) {
      _resentCells.delete(key);
      _send({ t: 'cell', id: _myId, key: key, cell: e.value, ts: e.ts, sid: e.sid });
    }
  }
  for (const [key, e] of _resentObjs) {
    if (now - e.ts > 5000) { _resentObjs.delete(key); continue; }
    if (now < e.due) continue;
    if (_client && _client.connected) {
      _resentObjs.delete(key);
      _send({ t: 'obj', id: _myId, key: key, obj: e.value, ts: e.ts, sid: e.sid });
    }
  }
}

/* 本地写 cells[key]（cells Proxy 的 set 陷阱调用） */
function _setCellLocal(key, value) {
  const stamp = _stampNow();
  _stampCell.set(key, stamp);
  _resentCells.set(key, { value: value, ts: stamp.ts, sid: stamp.sid, due: Date.now() + 600 });
  _send({ t: 'cell', id: _myId, key: key, cell: value, ts: stamp.ts, sid: stamp.sid });
}

function _setObjLocal(key, value) {
  const stamp = _stampNow();
  _stampObj.set(key, stamp);
  _resentObjs.set(key, { value: value, ts: stamp.ts, sid: stamp.sid, due: Date.now() + 600 });
  _send({ t: 'obj', id: _myId, key: key, obj: value, ts: stamp.ts, sid: stamp.sid });
}

function _setGameLocal(value) {
  const stamp = _stampNow();
  _stampGame = stamp;
  _send({ t: 'game', id: _myId, game: value, ts: stamp.ts, sid: stamp.sid });
}

/* PLAY AGAIN：window.shared.cells = {} → 清空并广播 */
function _clearCellsLocal() {
  const stamp = _stampNow();
  for (const k of Object.keys(_sharedBacking.cells)) {
    if (_cmpStamp(stamp, _stampCell.get(k)) >= 0) {
      delete _sharedBacking.cells[k];
      _stampCell.set(k, stamp);
      _resentCells.delete(k);   // 已清空的键不再重发（LWW 也会拒绝，这里直接移除）
    }
  }
  _send({ t: 'cells-clear', id: _myId, ts: stamp.ts, sid: stamp.sid });
}

function _clearObjsLocal() {
  const stamp = _stampNow();
  for (const k of Object.keys(_sharedBacking.objects)) {
    if (_cmpStamp(stamp, _stampObj.get(k)) >= 0) {
      delete _sharedBacking.objects[k];
      _stampObj.set(k, stamp);
      _resentObjs.delete(k);
    }
  }
  _send({ t: 'objs-clear', id: _myId, ts: stamp.ts, sid: stamp.sid });
}

/* window.shared.game = {...} 整体替换（START / PLAY AGAIN） */
function _replaceGameLocal(value) {
  _replacingGame = true;
  try {
    const g = _sharedBacking.game;
    for (const k of Object.keys(g)) delete g[k];
    Object.assign(g, value || {});
  } finally { _replacingGame = false; }
  _setGameLocal(_snapshotGame());
}

/* 远端消息应用（LWW，_applyingRemote 期间不回发）。
 * 返回 true 表示本机状态确实发生了变化（用于收敛回广播）。 */

function _applyCell(key, cell, stamp) {
  if (!cell || typeof cell !== 'object') return false;
  if (_cmpStamp(stamp, _stampCell.get(key)) < 0) return false;
  _stampCell.set(key, stamp);
  _applyingRemote = true;
  try { _sharedBacking.cells[key] = cell; } finally { _applyingRemote = false; }
  return true;
}

function _applyObj(key, obj, stamp) {
  if (!obj || typeof obj !== 'object') return false;
  if (_cmpStamp(stamp, _stampObj.get(key)) < 0) return false;
  _stampObj.set(key, stamp);
  _applyingRemote = true;
  try { _sharedBacking.objects[key] = obj; } finally { _applyingRemote = false; }
  return true;
}

function _applyGame(g, stamp) {
  if (!g || typeof g !== 'object') return false;
  if (_cmpStamp(stamp, _stampGame) < 0) return false;
  _stampGame = stamp;
  _applyingRemote = true;
  try {
    const cur = _sharedBacking.game;
    for (const k of Object.keys(cur)) delete cur[k];
    Object.assign(cur, g);
  } finally { _applyingRemote = false; }
  // 局号切换：清空轨迹库（防止上一局轨迹混入），同步轨迹接受局号
  if (g && typeof g.round === 'number') _traceOnRoundChange(g.round);
  return true;
}

function _applyCellsClear(stamp) {
  let changed = false;
  for (const k of Object.keys(_sharedBacking.cells)) {
    if (_cmpStamp(stamp, _stampCell.get(k)) >= 0) {
      _applyingRemote = true;
      try { delete _sharedBacking.cells[k]; } finally { _applyingRemote = false; }
      _stampCell.set(k, stamp);
      changed = true;
    }
  }
  return changed;
}

function _applyObjsClear(stamp) {
  let changed = false;
  for (const k of Object.keys(_sharedBacking.objects)) {
    if (_cmpStamp(stamp, _stampObj.get(k)) >= 0) {
      _applyingRemote = true;
      try { delete _sharedBacking.objects[k]; } finally { _applyingRemote = false; }
      _stampObj.set(k, stamp);
      changed = true;
    }
  }
  return changed;
}

/* 房间快照（cells/objects/game/当前局轨迹 全量 + 时间戳） */
function _roomStateMsg() {
  const cells = [];
  for (const k of Object.keys(_sharedBacking.cells)) {
    const st = _stampCell.get(k) || { ts: 0, sid: '' };
    cells.push([k, _sharedBacking.cells[k], st.ts, st.sid]);
  }
  const objects = [];
  for (const k of Object.keys(_sharedBacking.objects)) {
    const st = _stampObj.get(k) || { ts: 0, sid: '' };
    objects.push([k, _sharedBacking.objects[k], st.ts, st.sid]);
  }
  return {
    t: 'room-state',
    id: _myId,
    cells: cells,
    objects: objects,
    traces: _traceSnapshot(),
    game: { g: _snapshotGame(), ts: _stampGame.ts, sid: _stampGame.sid }
  };
}

/* ---------- 消息分发 ---------- */

function _onMessage(msg) {
  if (!msg || typeof msg.t !== 'string') return;

  if (msg.t === 'room-state') {
    if (msg.id === _myId) return;
    let changed = false;
    if (Array.isArray(msg.cells)) {
      for (const c of msg.cells) {
        if (c && c.length >= 4 && _applyCell(c[0], c[1], { ts: c[2], sid: c[3] })) changed = true;
      }
    }
    if (Array.isArray(msg.objects)) {
      for (const o of msg.objects) {
        if (o && o.length >= 4 && _applyObj(o[0], o[1], { ts: o[2], sid: o[3] })) changed = true;
      }
    }
    if (msg.game && _applyGame(msg.game.g, { ts: msg.game.ts, sid: msg.game.sid })) changed = true;
    if (msg.traces && _applyTraceBundle(msg.traces)) changed = true;
    /* 收敛回广播：若本地状态因该快照发生了变化（例如重连设备带回了
     * 离线期间的本地写入，或本机缺少某些键），把自己的最新状态广播
     * 回去，让所有设备继续收敛。应用后无变化则不再回发（避免循环）。 */
    if (changed) _send(_roomStateMsg());
    return;
  }

  if (msg.id === _myId) return;

  switch (msg.t) {
    case 'hello':
      _upsertGuest(Object.assign({}, msg.me, { id: msg.id }));
      _publishMe();              // 让新设备立刻看到我
      _send(_roomStateMsg());    // 把房间现状同步给新设备
      break;
    case 'pstate':
      _upsertGuest(Object.assign({}, msg.me, { id: msg.id }));
      break;
    case 'bye':
      _removeGuest(msg.id);
      break;
    case 'cell':
      _applyCell(msg.key, msg.cell, { ts: msg.ts, sid: msg.sid });
      break;
    case 'cells-clear':
      _applyCellsClear({ ts: msg.ts, sid: msg.sid });
      break;
    case 'obj':
      _applyObj(msg.key, msg.obj, { ts: msg.ts, sid: msg.sid });
      break;
    case 'objs-clear':
      _applyObjsClear({ ts: msg.ts, sid: msg.sid });
      break;
    case 'game':
      _applyGame(msg.game, { ts: msg.ts, sid: msg.sid });
      break;
    case 'trace':
      _applyTrace(msg);
      break;
    case 'room-ping':
      _send(_roomStateMsg());
      break;
  }
}

/* ---------- 初始化：me / shared / guests ---------- */

function netInit(opts) {
  opts = opts || {};
  _room = _readRoom();
  _topic = _NET.TOPIC_PREFIX + _room;
  _myId = _getPlayerId();

  window.shareRoom = _room;
  window.shareClientId = _myId;
  window.shareStatus = 'idle';
  window.shareError = '';
  window.shareConnected = false;
  window.guests = [];
  window.guestsOffline = [];

  const sharedInit = opts.shared || {};
  const meInit = opts.me || {};

  _meBacking = {
    x: 12, y: 12, color: -1,
    baseX: undefined, baseY: undefined,
    carryingObject: null,
    delivered: 0,
    ready: false
  };
  Object.assign(_meBacking, meInit);

  _sharedBacking = {
    cells: Object.assign({}, sharedInit.cells || {}),
    objects: Object.assign({}, sharedInit.objects || {}),
    game: Object.assign({ phase: 'lobby', round: 0 }, sharedInit.game || {})
  };

  const initStamp = { ts: 0, sid: '' };
  _stampCell.clear();
  _stampObj.clear();
  for (const k of Object.keys(_sharedBacking.cells)) _stampCell.set(k, initStamp);
  for (const k of Object.keys(_sharedBacking.objects)) _stampObj.set(k, initStamp);
  _stampGame = initStamp;

  /* me：任何字段写入自动广播 pstate（含心跳语义） */
  window.me = new Proxy(_meBacking, {
    set(target, prop, value) {
      if (target[prop] === value) return true;
      target[prop] = value;
      _publishMe();
      return true;
    }
  });

  /* shared：cells/objects/game 写入自动广播对应消息 */
  window.shared = new Proxy(_sharedBacking, {
    set(target, prop, value) {
      if (prop === 'cells') { _clearCellsLocal(); return true; }
      if (prop === 'objects') { _clearObjsLocal(); return true; }
      if (prop === 'game') { _replaceGameLocal(value); return true; }
      target[prop] = value;
      return true;
    }
  });

  _sharedBacking.cells = new Proxy(_sharedBacking.cells, {
    set(target, key, value) {
      target[key] = value;                 // 写入底层对象，无递归
      if (!_applyingRemote) _setCellLocal(key, value);
      return true;
    }
  });

  _sharedBacking.objects = new Proxy(_sharedBacking.objects, {
    set(target, key, value) {
      target[key] = value;                 // 写入底层对象，无递归
      if (!_applyingRemote) _setObjLocal(key, value);
      return true;
    }
  });

  _sharedBacking.game = new Proxy(_sharedBacking.game, {
    set(target, key, value) {
      target[key] = value;                 // 写入底层对象，无递归
      if (!_applyingRemote && !_replacingGame) _setGameLocal(_snapshotGame());
      return true;
    }
  });

  if (!_pruneTimer) {
    _pruneTimer = setInterval(_pruneGuests, 1000);
  }
}

/* ---------- 连接：加入房间 ---------- */

function netConnect() {
  return new Promise(function (resolve, reject) {
    if (typeof mqtt === 'undefined') {
      const e = new Error('mqtt.min.js library not loaded');
      window.shareStatus = 'error';
      window.shareError = e.message;
      reject(e);
      return;
    }
    if (typeof WebSocket === 'undefined') {
      const e = new Error('WebSocket not supported by this browser');
      window.shareStatus = 'unsupported';
      window.shareError = e.message;
      reject(e);
      return;
    }

    /* 上一次失败遗留的连接先清理 */
    if (_client) {
      try { _client.end(true); } catch (e) { /* 忽略 */ }
      _client = null;
    }
    _stopTimers();

    window.shareStatus = 'connecting';
    window.shareError = '';
    window.shareConnected = false;
    _closedByUser = false;
    _lastBrokerError = '';
    _brokerIndex = 0;
    _tryBroker(resolve, reject);
  });
}

let _brokerIndex = 0;

function _tryBroker(resolve, reject) {
  if (_closedByUser) return;
  if (_brokerIndex >= _NET.BROKERS.length) {
    const reason = _lastBrokerError ? ' (last error: ' + _lastBrokerError + ')' : '';
    const e = new Error('All public MQTT brokers unreachable' + reason);
    window.shareStatus = 'error';
    window.shareError = e.message;
    reject(e);
    return;
  }

  const url = _NET.BROKERS[_brokerIndex];
  let settled = false;
  let client;
  try {
    client = mqtt.connect(url, {
      clean: true,
      reconnectPeriod: 3000,
      connectTimeout: 8000,
      clientId: 'gridwalker-' + Math.random().toString(36).slice(2, 10)
    });
  } catch (e) {
    _lastBrokerError = (e && e.message) ? e.message : String(e);
    _brokerIndex++;
    _tryBroker(resolve, reject);
    return;
  }
  _client = client;

  /* 单个 broker 太久没响应：切换下一个（与旧项目一致） */
  const switchTimer = setTimeout(function () {
    if (!settled && client && !client.connected) {
      try { client.end(true); } catch (e) { /* 忽略 */ }
      _brokerIndex++;
      _tryBroker(resolve, reject);
    }
  }, _NET.BROKER_SWITCH_MS);

  client.on('connect', function () {
    clearTimeout(switchTimer);
    window.shareStatus = 'connected';
    window.shareConnected = true;
    window.shareError = '';
    client.subscribe(_topic, { qos: 0 });
    /* 重连后同样要重新打招呼 + 请求房间快照 */
    _send({ t: 'hello', id: _myId, me: _meSnapshot() });
    _send({ t: 'room-ping', id: _myId });
    _startTimers();
    if (!settled) {
      settled = true;
      resolve('connected');
    }
  });

  client.on('reconnect', function () {
    if (window.shareStatus !== 'connecting') {
      window.shareStatus = 'connecting';
      window.shareConnected = false;
    }
  });

  client.on('close', function () {
    if (_closedByUser) return;
    window.shareConnected = false;
    if (window.shareStatus === 'connected' || window.shareStatus === 'connecting') {
      window.shareStatus = 'connecting';   // mqtt.js 会自动重连（reconnectPeriod 3s）
    }
  });

  client.on('message', function (topic, payload) {
    if (topic !== _topic) return;
    let msg;
    try { msg = JSON.parse(payload.toString()); } catch (e) { return; }
    _onMessage(msg);
  });

  client.on('error', function (err) {
    _lastBrokerError = (err && err.message) ? err.message : String(err);
    window.shareError = _lastBrokerError;
  });
}

function _startTimers() {
  if (!_heartbeatTimer) {
    _heartbeatTimer = setInterval(_publishMe, _NET.HEARTBEAT_MS);
  }
  if (!_resentTimer) {
    _resentTimer = setInterval(_resentPending, 250);   // cell/obj 写入的重发兜底
  }
}

function _stopTimers() {
  if (_heartbeatTimer) { clearInterval(_heartbeatTimer); _heartbeatTimer = null; }
  if (_resentTimer) { clearInterval(_resentTimer); _resentTimer = null; }
}

/* 离开页面：向房间广播 bye（尽力而为） */
window.addEventListener('pagehide', function () {
  _send({ t: 'bye', id: _myId });
  _stopTimers();
  _closedByUser = true;
  if (_client) {
    try { _client.end(true); } catch (e) { /* 忽略 */ }
    _client = null;
  }
});
