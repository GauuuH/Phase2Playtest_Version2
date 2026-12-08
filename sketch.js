/* ============================================================
 * 格子漫游 · Grid Walker —— sketch.js
 *
 * 动态地图 + Camera Follow（只跟随自己的角色）
 * 手机竖屏游戏，电脑仅用于开发调试
 * 地图尺寸 26×26 ~ 52×52 按本局锁定参与者人数查表（见 gridSizeFor /
 * shared.game.gridSize），单格像素大小与玩法不变。
 *
 * ── 多人架构（SharedRoom / MQTT，复用 DECIDER Phase2 旧项目方案） ──
 * 没有“电脑 Host 大屏”：每部手机运行同一个页面，直接加入同一个共享
 * 房间（公共 MQTT broker 上的 topic），摄像机只跟随自己的角色。
 * 联机层在 js/net.js，完全复用旧项目（my-project-phase-2）实际运行过的
 * SharedRoom 机制：
 *   · 库与地址：js/vendor/mqtt.min.js（MQTT.js）→ wss://broker.emqx.io:8084/mqtt
 *     → wss://broker.hivemq.com:8884/mqtt（顺序尝试，与旧项目一致）；
 *   · 房间机制：所有设备订阅 topic "gridwalker/phase2/<ROOM>"，
 *     ROOM 取 ?room= URL 参数 → localStorage → 默认 GRIDWALKER；
 *   · 初始化：mqtt.connect(url, { clean:true, reconnectPeriod:3000,
 *     connectTimeout:8000, clientId:随机 })，单个 broker 9 秒未连上换下一个。
 *
 *   me     —— 本机玩家的状态（x, y, color, baseX/baseY, carryingObject,
 *             delivered）。写入 me 时 net.js 自动以 pstate 消息广播给房间
 *             里其他手机（同时兼任心跳，1.5 秒一条）；断线期间改动保存在
 *             本地，重连时随 hello 消息补发。
 *   guests —— 其他在线玩家的 me 快照数组（每个带 id），由 net.js 维护：
 *             收到 pstate/hello 即加入或更新，4 秒没收到任何消息的玩家
 *             自动移除（值取自旧项目 OFFLINE_AFTER_MS）。
 *   shared —— 房间级状态（cells / objects / game），net.js 用 Proxy 监听
 *             写入：每个写入带 (ts, id) 时间戳广播，所有设备按同一规则
 *             （先比 ts 再比 id）收敛到同一份值，等价于旧 Worker 的
 *             按到达顺序 last-write-wins。
 *
 * 关键约定（避免设备间互相覆盖）：
 *   · 每台手机只写自己的 me，绝不写别人的状态；
 *   · 位置冲突天然不存在：每个玩家的坐标只属于他自己的 me；
 *   · 颜色/出生点：新玩家连接后从共享可见的 guests 里找第一个空闲颜色，
 *     出生点由颜色下标确定（所有设备用同一张表，结果一致）；
 *     若两人同时拿到同色，id 字典序大的那台让位重选，自动收敛。
 *
 * ── 占地（Territory）同步 ──
 * 方案：shared.cells["x,y"] = { o: 玩家ID, c: 颜色下标 }
 *   · 每次移动只写实际进入的格子（顶墙不动不写）→ 站立不重复触发；
 *   · 同一格同时占领：各设备按 (ts, id) 统一裁决，所有手机最终显示
 *     同一结果（一致性优先，不冒充原子性）；
 *   · 主人 ID 与颜色同一条记录一起写，不存在字段撕裂；
 *   · 中途加入/重连：hello / room-ping 会触发其他设备回发完整
 *     room-state（cells/objects/game 全量快照），立即拿到完整地图。
 * 未连接服务器时不做本地占地（加入后地图以服务器为准，避免各设备不一致）。
 *
 * ── Object（拾取/携带/交付）同步 ──
 * 状态：shared.objects[objId] = { state: 'ground'|'carried'|'delivered', by: 携带者ID }
 *   · 拾取 = 写 { state:'carried', by:我的ID }；交付 = 写 { state:'delivered', by:我的ID }；
 *   · 每台手机只写自己参与的转移，绝不替别人改状态；
 *   · 自己携带什么放在 me.carryingObject（Object ID 或 null），随 me 广播。
 *
 * 【关于“同时拾取同一 Object 只有一人成功”（要求 10）的如实说明】
 *   MQTT 公共 broker 没有 CAS（原子比较交换）或专门的服务端裁决。它提供的
 *   保证是：所有设备都会收到相同的消息，并按同一规则（写入时间戳 (ts, id)
 *   较大者胜）收敛到同一份值——等价于旧 Worker 的按到达顺序 last-write-wins。
 *   因此本实现采用「宣告 + 回滚」：
 *     1. 双方都可能先写出 { carried, by:自己 } 并短暂以为自己成功；
 *     2. 各设备用 (ts, id) 定出唯一赢家（写入 shared.objects[objId].by）；
 *     3. 输家看到 by ≠ 自己 → 自动放下（resolveObjectConflicts，每帧检查）。
 *   结果：所有设备最终一致，只有一个携带者；但存在亚秒级的“双携带”过渡窗口。
 *   这不是严格意义上的互斥锁，是“统一裁决规则 + 客户端回滚”的最终一致性方案
 *   ——如实记录，不冒充原子操作。
 *
 * ── 基地与交付 ──
 *   每个玩家的基地 = 由出生锚点（me.baseX / me.baseY，加入时写入并随 me
 *   同步）铺开的 6 格区域（baseCellsFor()：角点 3×2 块、边缘沿边 3 格 ×
 *   纵深 2 格，所有设备同规则）。基地 6 格默认即主人色（纯视觉渲染）、
 *   不可被占领、不计分；带呼吸发光效果，携带 Object 时自己基地进一步
 *   高亮、其他基地压暗。
 *   携带 Object 走回自己基地任意一格 → 自动交付：objects[objId] 标记
 *   delivered，清空 carryingObject，me.delivered +1，恢复占地能力。
 *   delivered 的 Object 不再刷新（刷新规则以后再定）。
 *
 * ── 预留：双指抢夺接口 ──
 *   claimObject(objId) 即所有权转移入口：把 by 写成新携带者即可，
 *   原携带者会在 resolveObjectConflicts() 中自动放下。将来在输入层
 *   （双指手势）调用即可，无需改同步逻辑。本阶段不接线。
 *
 * ── 抢夺（已实现）──
 *   双指同时点击画布（<350ms）→ trySteal()：必须空手、目标携带者
 *   曼哈顿距离 ≤ 1、目标 Object 仍为 carried，才写所有权转移；
 *   1.5s 冷却；成功/失败/距离/冷却都有屏幕反馈。
 *   · 携带者移动减速：携带时倾斜间隔 270ms + 最小移动间隔 250ms
 *     （空手倾斜移动 180ms/格），空手追抢者约快 1.5 倍，保证追得上；
 *   · 携带者视觉标识（全体玩家可见）：金色高亮脉冲光环 + 头顶
 *     “CARRYING 📺” 标签，明确标示该玩家处于可以被 Steal 的状态。
 *   并发（不冒充原子性）：各设备按 (ts, id) 统一裁决出唯一 by，输家自动放下；
 *   已交付的 Object 由交付者本会话守护（assertDelivered），
 *   被迟到的抢夺宣告复活时重新写回 delivered。
 *
 * ── 赛制：READY 准备 → 3 秒倒计时 → 120 秒比赛 / 计分 / 排名 ──
 *   shared.game = { phase: 'lobby'|'countdown'|'running'|'ended', round, startAt,
 *                   readyAt, participants[], objects[] }
 *   · READY：每位玩家切换 me.ready（随 pstate 广播）；等待阶段显示
 *     Ready: n/m。至少 2 名玩家且全员就绪后自动进入 countdown。
 *   · countdown 的确定性启动（公共 broker 无原子事务，见下）：
 *       1) 只有「全员就绪」的上升沿（false→true）且 phase=lobby 才写
 *          { countdown, round, readyAt, participants }——多台同时写入时
 *          由 (ts,id) LWW 收敛出唯一的 readyAt 与参与者名单；
 *       2) 倒计时 3 秒期间任一玩家取消准备 / 断线 / 新玩家加入（默认
 *          Not Ready）→ 任一设备检测到「非全员就绪」就写回 lobby 取消；
 *       3) 倒计时归零 → 任何设备写 { running, round, startAt, participants,
 *          objects[] }（与 countdown 同一名单，多写幂等，LWW 收敛）；
 *       4) 所有写入都是「阶段转换」（先改本地阶段再广播），不会因消息
 *          延迟重复触发；取消后需重新出现全员就绪上升沿才会再次倒计时。
 *   · 比赛开始时锁定参与者名单：中途加入者不在名单内 → 观战（不能移动、
 *     占地、拾取、抢夺、交付，也不参与计分）；下一局重新准备。
 *   · 倒计时同步：每台设备在首次看到 running(N) 时以“本地收到时刻”起算
 *     120 秒（消除设备时钟差，各设备等长计时；开赛误差 ≈ 网络延迟）；
 *     迟到加入/重载时 startAt 已过去较久 → 改用 startAt 反推剩余时间；
 *   · 结束：任何设备倒计时归零都写 { ended }（多台同时写同一值，
 *     各设备按 (ts, id) 统一裁决收敛，先写先冻结）；所有操作在非 running 阶段被冻结；
 *   · 计分（结束时从共享状态计算，所有设备结果一致，只算本局参与者）：
 *     最终领地每格 +1（基地 6 格除外，不计分）；交付 Object 每个 +30；
 *     结束时仍携带每个 +15；比赛中不显示任何人的总分/排名，
 *     结束后才显示完整地图与明细；
 *   · 并发冲突（同时 READY / 同时结束 / 同时 PLAY AGAIN）：
 *     同 key 覆盖 + 局号去重（每台设备每个局号只重置/锁定一次），
 *     最终都收敛到同一份 game 状态。
 *
 * ── ROBOT 虚拟玩家（自动补位）──
 *   · 恰好 2 名真人时自动补齐 7 台 ROBOT 至 9 名参与者（见 ROBOT_*
 *     常量与「ROBOT 虚拟玩家」代码段）：ROBOT 与真人完全同规则比赛
 *     （移动/占地/拾取/交付/被抢夺），无任何机器人标识；
 *   · 行为 = (局号, 编号, 基地, Object 布局) 的种子化确定性模拟 +
 *     共享 startAt 时钟，所有设备独立算出同一走位，动作经 LWW 收敛。
 *
 * ── Object 布局（动态数量 + 公平性约束随机，见 generateObjectLayout） ──
 *   · 数量按本局参与者人数查表（2~13 个），比赛开始时生成并写入
 *     shared.game.objects（同一局所有设备看到完全相同的 id/emoji/坐标）；
 *   · 位置依据本局真实基地分配（bases）生成：不落入/不紧贴任何基地，
 *     Object 之间保持最小间距；多份候选布局按「各玩家到最近 Object 的
 *     曼哈顿距离」公平性择优后随机挑选 —— 减少初始获取机会差距，且每局不同；
 *   · 所有设备用同一确定性算法（种子 = 局号 + 基地分布）生成同一布局，
 *     并随 running 写入共享状态，绝不由每台手机各自随机；
 *     PLAY AGAIN 后按新基地/人数重新生成；
 *   · Emoji 仅作视觉：id → OBJECT_EMOJIS 下标映射，不进入同步逻辑。
 *
 * ── Movement Traces（比赛结束视觉系统） ──
 *   · 每局从 running 开始记录所有参与者的真实移动轨迹（起点 + 每步实际
 *     进入的新格子，ts 相对本局开始），本地保存于 traceAll[round][id]；
 *   · 联机：每个客户端记录并广播自己的移动事件（t:'trace'，含局号、
 *     玩家 ID、递增序号、坐标、时间戳；约 80 字节/条、qos 0），接收端
 *     按 (round,id,seq) 去重、乱序容忍、局号过滤；坐标合法性检查按本局
 *     gridSize 动态判定（不再是固定的 23 上限）；room-state 快照携带
 *     本局轨迹供重连设备补全 —— 不依赖低频位置快照推断路径；
 *   · ended → 隐藏全部游戏 UI，纯色深色背景（#171B22）上把当前地图
 *     （GRID×GRID，26×26 ~ 52×52）等比例完整映射到屏幕，按统一时间轴
 *     把整局约 120 秒移动历史压缩成 ~8 秒轨迹重绘动画（仅水平/垂直线段、
 *     玩家本色、轻微透明叠加），动画结束保留静态艺术画面；RESULTS 按钮
 *     查看原排行榜，PLAY AGAIN 不变；
 *   · 新一局自动清空轨迹数据，杜绝不同 Round 轨迹混合。
 *
 * ── 操作方式（手机） ──
 *   · Swipe & Hold：按住屏幕向上/向下滑动 → 纵向持续移动（松开立即停止）；
 *     与左右倾斜可同时生效（斜向移动），双轴同时输入不会加快总步频
 *   · Tilt ：左右倾斜横向移动（死区 + 定间隔），权限自动请求、
 *            以首次读数自动校准中立角（无 CALIBRATE 按钮）
 *   · Two-Finger Tap：抢夺其他玩家携带的 Object（不会被误判为滑动）
 *   · JOIN / READY：加入房间 / 切换准备状态（同时也是传感器授权入口）
 * ── 操作方式（桌面调试） ──
 *   · 方向键 / WASD
 * ============================================================ */

'use strict';

/* 手机端初始化防护：任何未捕获的 JS 错误显示在底部状态行 */
window.addEventListener('error', (e) => {
  try {
    const el = document.getElementById('net-status');
    if (el) el.textContent = 'JS Error: ' + (e.message || 'unknown error');
  } catch (x) { /* 忽略 */ }
});

/* ---------------- 诊断模式 (?debug=local 或 #debug=local) ----------------
 * 完全排除联机影响：不调用 netInit()/netConnect()、不访问 broker；
 * isShareConfigured() 返回 false → 所有逻辑自然走本地单机分支。
 * 状态行显示帧计数（证明 draw() 在跑），JOIN/CALIBRATE 点击给出明确反馈。 */
const debugState = {
  mode: false,
  message: ''
};

function isDebugLocal() {
  try {
    if (sessionStorage.getItem('debug') === 'local') return true;
  } catch (e) { /* 忽略 */ }
  try {
    if (new URLSearchParams(location.search).get('debug') === 'local') return true;
  } catch (e) { /* 忽略 */ }
  try {
    if (/debug=local/.test(location.hash)) return true;
  } catch (e) { /* 忽略 */ }
  return false;
}
debugState.mode = isDebugLocal();

/* ---------------- 世界配置（地图尺寸按本局参与者人数动态化） ----------------
 * · 单格像素 CELL 固定不变：地图扩大后正常游戏中的格子视觉大小不变，
 *   Camera Follow 仍只显示角色附近区域（不把整图缩进手机屏幕）；
 * · 地图边长 GRID 为模块级变量：每局开始（countdown 锁定参与者名单）时
 *   写入 shared.game.gridSize 并同步到本机，整个 Round 保持不变；
 * · 所有用到 GRID / WORLD_W / WORLD_H 的功能（移动边界、摄像机、地砖、
 *   占地计分、Object 布局、基地分配、结算地图、Movement Traces）都
 *   读取当前值，自动适配 26×26 ~ 52×52 的全部尺寸。 */
const CELL   = 40;            // 每格像素（视觉大小恒定）
const MIN_GRID = 26;          // 最小地图（2~3 人）：26 × 26
const MAX_GRID = 52;          // 最大地图（26~30 人）：52 × 52
let GRID   = MIN_GRID;        // 当前地图边长（每局锁定，整局不变）
let WORLD_W = GRID * CELL;    // 地图总宽（像素）
let WORLD_H = GRID * CELL;    // 地图总高（像素）

/* 地图边长按本局锁定的参与者人数查表（与 Object 数量表同源） */
function gridSizeFor(playerCount) {
  if (playerCount <= 3) return 26;
  if (playerCount <= 6) return 28;
  if (playerCount <= 9) return 32;
  if (playerCount <= 12) return 36;
  if (playerCount <= 15) return 40;
  if (playerCount <= 20) return 44;
  if (playerCount <= 25) return 48;
  return 52;
}

/* 切换本机地图尺寸（WORLD_W / WORLD_H 同步更新）。
 * 只在同步本局共享状态时调用，见 syncGridFromShared()。 */
function setGridSize(n) {
  if (typeof n !== 'number' || !isFinite(n)) n = MIN_GRID;
  n = Math.max(MIN_GRID, Math.min(MAX_GRID, Math.round(n)));
  if (n === GRID) return;
  GRID = n;
  WORLD_W = GRID * CELL;
  WORLD_H = GRID * CELL;
}

/* 本局地图尺寸的权威来源 = shared.game.gridSize（随参与者名单在 countdown
 * 一起锁定并写入 running）。缺失时退回「本局锁定参与者人数查表」，
 * 参与者名单也缺失（lobby / PLAY AGAIN 后）→ 最小地图。绝不使用实时
 * 在线人数，保证断线/重连/中途加入都不会改变进行中的地图，且所有
 * 设备最终使用完全相同的尺寸；收到旧局数据会被 (ts,id) 裁决丢弃，
 * 不会反向修改当前地图。 */
function targetGridSize() {
  const g = window.shared.game;
  if (g && typeof g.gridSize === 'number') return g.gridSize;
  const ids = gameParticipants();
  if (ids.length > 0) return gridSizeFor(ids.length);
  return MIN_GRID;
}

function syncGridFromShared() {
  setGridSize(targetGridSize());
}

/* 默认出生点 = 地图中心格（首次进入 / PLAY AGAIN 后等待时的站立位置） */
function gridCenter() {
  return Math.floor(GRID / 2);
}
/* 开赛前默认出生格（模块加载时按最小地图锁定，与 netInit/initLocalState
 * 的初始坐标一致；applyMyBase 用它判断「仍站在默认出生点」的观战/重载者） */
const SPAWN_DEFAULT_X = gridCenter();
const SPAWN_DEFAULT_Y = gridCenter();

/* ---------------- 操作配置 ---------------- */
const SWIPE_DIST   = 30;    // 滑动判定距离（px）
const SWIPE_IN_DIST = 18;   // 滑动返回阈值（px，迟滞）：按住时手指退回该距离内 → 纵向暂停
const TILT_DEADZONE = 5;    // 倾斜死区（°），防止手抖误触发
const TILT_INTERVAL = 180;  // 单轴连续移动的固定间隔（ms）：倾斜越过死区 / 按住滑动越过阈值后
const TILT_SIGN = 1;        // 个别设备若左右方向颠倒，改成 -1

/* ---------------- 赛制配置 ---------------- */
let GAME_DURATION = 120000;  // 每局时长（ms）= 120 秒；测试时可临时改短
const SCORE_CELL = 1;        // 最终领地每格 1 分
const SCORE_DELIVERED = 30;  // 交付一个 Object 30 分
const SCORE_CARRIED = 15;    // 结束时仍携带一个 Object 15 分
const READY_COUNTDOWN_MS = 3000;   // 全员就绪后的统一开赛倒计时（3 秒）
const READY_MIN_PLAYERS = 2;       // 联机模式至少 2 人才能开始

/* ---------------- 移动平滑（视觉坐标，逻辑坐标仍是整数格） ---------------- */
const MOVE_SMOOTH_K = 20;   // 玩家视觉位置追赶速率（1/s），约 90% 收敛 ≈ 115ms，
                            // 连续走格（180ms/格）时视觉位置紧跟逻辑格，步间过渡更连贯
const CAM_SMOOTH_K  = 28;   // 摄像机平滑速率（1/s）：紧贴视觉坐标（≈ 82ms 收敛 90%），
                            // 连续移动稳态滞后 ≈ v/k ≈ 8px，无明显追逐感、无抖动

/* ---------------- 角色贴图（像素小人：所有玩家共用三张图，各染自己的玩家色） ---------------- */
const CHAR_BODY = [255, 0, 255];        // 预处理时填入的“身体标记色”，运行时替换为玩家色
const CHAR_SIZE = CELL * 0.92;          // 贴图边长（等比缩放，整图放进一格内）
const CHAR_FEET_OFFSET = -CELL * 0.13;  // 脚部对齐影子位置的垂直偏移
const CHAR_POSE_EPS = 0.25;             // 横向位移阈值（px/帧），低于视为静止 → idle
let charImgIdle = null;                 // 三张贴图（setup 内异步加载，失败不致命）
let charImgLeft = null;
let charImgRight = null;
const charTintCache = new Map();        // 'pose:colorIdx' -> 染好玩家色的 p5.Image
const lastSelfRender = { x: 0, y: 0 };  // 本机角色上一帧视觉坐标（朝向判定）

/* ---------------- 联机配置（SharedRoom / MQTT，实现见 js/net.js） ---------------- */
const SHARE_CONFIG = {
  room: 'GRIDWALKER'   // 房间名：同一房间的手机互相可见（?room= URL 参数可覆盖）
};

const MAX_PLAYERS = 30;   // 设计容量：最多 30 名玩家（需实际压力测试）

/* 30 种玩家颜色（下标 = 颜色编号，全部设备一致）：前 7 个保持原样，
 * 其余按色相环铺开并交替明度，保证相邻编号视觉可区分 */
const PALETTE = [
  [255, 118, 87],    // 0 珊瑚红
  [255, 199, 89],    // 1 琥珀
  [111, 194, 255],   // 2 天蓝
  [151, 220, 121],   // 3 草绿
  [206, 131, 255],   // 4 紫
  [255, 140, 199],   // 5 粉
  [117, 230, 218],   // 6 青
  [255, 90, 60],     // 7 红橙
  [90, 130, 255],    // 8 蓝
  [70, 200, 120],    // 9 绿
  [255, 210, 80],    // 10 金黄
  [200, 100, 255],   // 11 蓝紫
  [255, 100, 150],   // 12 玫红
  [100, 200, 220],   // 13 湖蓝
  [180, 150, 255],   // 14 淡紫
  [255, 160, 100],   // 15 杏橙
  [150, 220, 90],    // 16 黄绿
  [120, 160, 255],   // 17 天蓝 2
  [240, 110, 200],   // 18 品红
  [90, 220, 190],    // 19 海绿
  [220, 130, 70],    // 20 棕橙
  [130, 100, 200],   // 21 紫 2
  [200, 210, 90],    // 22 橄榄
  [90, 190, 250],    // 23 浅蓝
  [230, 150, 130],   // 24 肉粉
  [110, 190, 130],   // 25 灰绿
  [200, 120, 220],   // 26 兰紫
  [150, 130, 90],    // 27 卡其
  [120, 220, 160],   // 28 薄荷
  [240, 180, 120]    // 29 浅橙
];

/* ---------------- 地图视觉（Modern Minimalist · Premium Dark UI） ---------------- */
const MAP_BG        = '#252A32';   // 地图背景 / 格子间隙
const NEUTRAL_TILE  = [52, 58, 67];   // 中立地砖 #343A43
const TILE_BORDER   = [68, 75, 86];   // 地砖边框 #444B56
const TILE_R        = 4;              // 地砖圆角（3–5px）
const CELL_TAKE_MS  = 150;            // 领地易主颜色过渡时长（120–180ms）

/* 玩家颜色 → 地砖色：略微降低饱和度并与灰底调和，鲜明但不刺眼 */
function tileColorOfIdx(colorIdx) {
  const p = PALETTE[((colorIdx % PALETTE.length) + PALETTE.length) % PALETTE.length];
  return [
    Math.round(p[0] * 0.76 + NEUTRAL_TILE[0] * 0.24),
    Math.round(p[1] * 0.76 + NEUTRAL_TILE[1] * 0.24),
    Math.round(p[2] * 0.76 + NEUTRAL_TILE[2] * 0.24)
  ];
}

/* Object 视觉：唯一 ID（o1..o16）→ Emoji 下标固定映射，所有设备一致。
 * Emoji 仅作为视觉资源，不进入同步逻辑。 */
const OBJECT_EMOJIS = [
  '📺', '📻', '📷', '🎮', '💻', '📱', '🎸',
  '🧸', '📼', '💿', '📚', '🕹️', '🎧',
  '🎥', '💾', '📟'
];

/* 动态 Object 数量：按本局参与玩家人数查表（与地图尺寸表配套） */
function objectCountFor(playerCount) {
  if (playerCount <= 3) return 3;
  if (playerCount <= 6) return 5;
  if (playerCount <= 9) return 6;
  if (playerCount <= 12) return 8;
  if (playerCount <= 15) return 10;
  if (playerCount <= 20) return 12;
  if (playerCount <= 25) return 14;
  return 16;
}

/* 带种子 PRNG（mulberry32）：布局生成可复现，但实际以共享状态为准 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ============================================================
 * Object 布局生成 —— 公平性约束的随机布局
 * · 数量按本局参与人数查表（objectCountFor，3~16 个）；
 * · 位置依据本局真实基地分配（bases）生成：所有基地 6 格及其
 *   紧邻格（曼哈顿距离 ≤ OBJ_BASE_CLEAR）禁止生成；
 * · Object 之间保持最小曼哈顿距离（OBJ_MIN_DIST），避免扎堆；
 * · 每局采样多份候选布局，按「各玩家到最近 Object 的曼哈顿距离」
 *   公平性排序（差距小优先 → 最远距离小优先 → Object 间距大优先），
 *   在最优差距 + 容差内的候选中随机取一份 —— 公平且保留随机性，
 *   且每局位置不同；
 * · 种子 = 局号 + 地图边长 + 基地坐标：同一局所有设备算出完全相同的
 *   布局，并随 running 一起写入 shared.game.objects（权威状态），
 *   绝不由每台设备各自随机；
 * · 地图边长 grid 由本局 gridSize 传入：候选格覆盖整张动态地图
 *   （不再是固定 24×24 的中部范围）；Object 变多后若最小距离约束
 *   过严导致采样困难，会逐步放宽间距（≥ 2 兜底）并最终回退为
 *   任意不重叠格子，布局生成不会失败；
 * · Object 仍是公共资源：不按玩家固定分配，拾取/携带/抢夺/交付/计分规则不变。
 * ============================================================ */
const OBJ_MIN_DIST   = 6;   // Object 间最小曼哈顿距离（避免多个 Object 挤在一起）
const OBJ_BASE_CLEAR = 1;   // 与基地 6 格的最近曼哈顿距离（不落入 / 不紧贴基地）
const OBJ_CANDIDATES = 128; // 每局候选布局数量
const OBJ_SPREAD_TOL = 1;   // 公平性容差（格）：在最优差距 +1 格内随机挑选，保留随机性

/* 曼哈顿距离（格子路径距离） */
function manhattanDist(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

/* 基地锚点列表（按玩家 ID 字典序 → 所有设备同一顺序） */
function baseAnchors(bases) {
  const anchors = [];
  if (bases && typeof bases === 'object') {
    const ids = Object.keys(bases).sort();
    for (const id of ids) {
      const b = bases[id];
      if (b && typeof b.x === 'number' && typeof b.y === 'number') {
        anchors.push({ x: b.x, y: b.y });
      }
    }
  }
  return anchors;
}

function generateObjectLayout(round, bases, playerCount, grid) {
  const g = (typeof grid === 'number' && isFinite(grid)) ? Math.round(grid) : GRID;
  const count = objectCountFor(playerCount);
  const anchors = baseAnchors(bases);

  // 种子混合局号、地图边长与基地分布：同一局一致、不同局必然不同
  let seed = ((Math.floor(round) * 7919 + anchors.length * 131 + g * 17) | 0) >>> 0;
  for (const a of anchors) {
    seed = (Math.imul(seed, 33) ^ (a.x * g + a.y)) >>> 0;
  }
  const rng = mulberry32(seed);

  // 候选格子：排除所有基地 6 格及其紧邻格；无基地信息（异常兜底）时
  // 退回地图中部区域（四周留出约 1/8 边距，天然避开四周出生点，
  // 边距随地图尺寸缩放，不再固定 24×24 的 [3,20] 范围）
  const blocked = new Set();
  for (const a of anchors) {
    for (const c of baseCellsFor(a, g)) {
      for (let dy = -OBJ_BASE_CLEAR; dy <= OBJ_BASE_CLEAR; dy++) {
        for (let dx = -OBJ_BASE_CLEAR; dx <= OBJ_BASE_CLEAR; dx++) {
          const x = c.x + dx, y = c.y + dy;
          if (x >= 0 && x < g && y >= 0 && y < g) blocked.add(x + ',' + y);
        }
      }
    }
  }
  const allowed = [];
  for (let y = 0; y < g; y++) {
    for (let x = 0; x < g; x++) {
      if (blocked.has(x + ',' + y)) continue;
      if (anchors.length === 0) {
        const m = Math.max(2, Math.floor(g / 8));
        if (x < m || x > g - 1 - m || y < m || y > g - 1 - m) continue;
      }
      allowed.push({ x: x, y: y });
    }
  }

  // 采样一份候选布局：洗牌后贪心选取，满足两两最小距离；失败返回 null（放宽重试）
  function sampleLayout(minDist) {
    const cells = allowed.slice();
    for (let i = cells.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = cells[i]; cells[i] = cells[j]; cells[j] = t;
    }
    const picked = [];
    for (const c of cells) {
      let ok = true;
      for (const p of picked) {
        if (manhattanDist(c, p) < minDist) { ok = false; break; }
      }
      if (ok) {
        picked.push(c);
        if (picked.length >= count) return picked;
      }
    }
    return null;
  }

  // 最远点采样：尽量把 Object 摊开到整张地图（含靠近边缘的位置），
  // 生成「分散式」候选 —— 对四周基地的公平距离更容易达到
  function sampleLayoutFPS(minDist) {
    const cells = allowed.slice();
    for (let i = cells.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = cells[i]; cells[i] = cells[j]; cells[j] = t;
    }
    const picked = [cells[0]];
    let guard = 0;
    while (picked.length < count && guard++ < cells.length * 4) {
      // 从随机子集中挑「到已选 Object 最小距离」最大的格子（并列随机）
      const subsetSize = Math.min(cells.length, 32);
      let best = null, bestScore = -1;
      const used = new Set();
      for (let k = 0; k < subsetSize; k++) {
        let i;
        do { i = Math.floor(rng() * cells.length); } while (used.has(i) && used.size < cells.length);
        if (used.has(i)) continue;
        used.add(i);
        const c = cells[i];
        let tooClose = false, m = Infinity;
        for (const p of picked) {
          const d = manhattanDist(c, p);
          if (d < minDist) { tooClose = true; break; }
          if (d < m) m = d;
        }
        if (tooClose) continue;
        if (m > bestScore) { bestScore = m; best = c; }
      }
      if (!best) break;
      picked.push(best);
    }
    return picked.length === count ? picked : null;
  }

  // 公平性引导采样：逐个放 Object，每步从随机子集中挑「使各玩家到最近
  // Object 距离的差距最小」的格子 —— 直接产出公平候选（保持随机子集与
  // 并列随机，布局仍具多样性）
  function sampleLayoutFair(minDist) {
    const picked = [];
    const best = anchors.map(() => Infinity);   // 各玩家当前最近 Object 距离
    const cells = allowed.slice();
    let guard = 0;
    while (picked.length < count && guard++ < cells.length * 6) {
      const subsetSize = Math.min(cells.length, 24);
      const used = new Set();
      let bestC = null, bestSpread = Infinity, bestWorst = Infinity, bestGap = -1;
      for (let k = 0; k < subsetSize; k++) {
        let i;
        do { i = Math.floor(rng() * cells.length); } while (used.has(i) && used.size < cells.length);
        if (used.has(i)) continue;
        used.add(i);
        const c = cells[i];
        let tooClose = false, gap = Infinity;
        for (const p of picked) {
          const d = manhattanDist(c, p);
          if (d < minDist) { tooClose = true; break; }
          if (d < gap) gap = d;
        }
        if (tooClose) continue;
        let mn = Infinity, mx = -Infinity;
        for (let a = 0; a < anchors.length; a++) {
          const d = Math.min(best[a], manhattanDist(anchors[a], c));
          if (d < mn) mn = d;
          if (d > mx) mx = d;
        }
        const spread = mx - mn;
        if (spread < bestSpread ||
            (spread === bestSpread && (mx < bestWorst || (mx === bestWorst && gap > bestGap)))) {
          bestSpread = spread; bestWorst = mx; bestGap = gap; bestC = c;
        }
      }
      if (!bestC) break;
      picked.push(bestC);
      for (let a = 0; a < anchors.length; a++) {
        const d = manhattanDist(anchors[a], bestC);
        if (d < best[a]) best[a] = d;
      }
    }
    return picked.length === count ? picked : null;
  }

  // 公平性统计：各玩家到最近 Object 的曼哈顿距离 → 差距 / 最远 / 总和 + Object 间最小距离
  function layoutStats(cells) {
    const ds = anchors.map((a) => {
      let best = Infinity;
      for (const c of cells) {
        const d = manhattanDist(a, c);
        if (d < best) best = d;
      }
      return best;
    });
    let spread = 0, worst = 0, sum = 0, objMin = Infinity;
    for (const d of ds) { sum += d; if (d > worst) worst = d; }
    for (let i = 0; i < ds.length; i++) {
      for (let j = i + 1; j < ds.length; j++) {
        const diff = Math.abs(ds[i] - ds[j]);
        if (diff > spread) spread = diff;
      }
    }
    for (let i = 0; i < cells.length; i++) {
      for (let j = i + 1; j < cells.length; j++) {
        const d = manhattanDist(cells[i], cells[j]);
        if (d < objMin) objMin = d;
      }
    }
    return { spread: spread, worst: worst, sum: sum, objMin: objMin };
  }

  // 生成候选：三种采样（随机贪心 / 最远点 / 公平性引导）循环，优先用完整
  // 最小距离约束；采样困难时逐步放宽（间距 ≥ 2 兜底）
  const cands = [];
  let minDist = OBJ_MIN_DIST;
  for (let attempt = 0; cands.length < OBJ_CANDIDATES && attempt < 1200; attempt++) {
    let cells = null;
    if (attempt % 3 === 0) cells = sampleLayout(minDist);
    else if (attempt % 3 === 1) cells = sampleLayoutFPS(minDist);
    else cells = sampleLayoutFair(minDist);
    if (cells) {
      cands.push({ cells: cells, stats: layoutStats(cells) });
    } else if (minDist > 2 && attempt > 0 && attempt % 120 === 0) {
      minDist--;
    }
  }
  // 兜底（几乎不可能触发）：任意不重叠随机格子
  if (cands.length === 0) {
    const cells = allowed.slice();
    for (let i = cells.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = cells[i]; cells[i] = cells[j]; cells[j] = t;
    }
    const picked = cells.slice(0, count);
    cands.push({ cells: picked, stats: layoutStats(picked) });
  }

  // 公平性排序：差距小 → 最远距离小 → Object 间距大 → 总距离小
  cands.sort((a, b) => {
    const A = a.stats, B = b.stats;
    if (A.spread !== B.spread) return A.spread - B.spread;
    if (A.worst !== B.worst) return A.worst - B.worst;
    if (A.objMin !== B.objMin) return B.objMin - A.objMin;
    return A.sum - B.sum;
  });

  // 在「最优差距 + 容差」内的候选中随机取一份（既公平，又保证每局不同）
  const bestSpread = cands[0].stats.spread;
  let bandEnd = 0;
  for (let i = 0; i < cands.length; i++) {
    if (cands[i].stats.spread <= bestSpread + OBJ_SPREAD_TOL) bandEnd = i;
  }
  const chosen = cands[Math.floor(rng() * (bandEnd + 1))].cells;

  return chosen.map((c, i) => ({
    id: 'o' + (i + 1),
    emoji: OBJECT_EMOJIS[i % OBJECT_EMOJIS.length],
    x: c.x,
    y: c.y
  }));
}

/* ============================================================
 * 基地分配 —— 与颜色/身份解耦，随本局人数与地图尺寸动态计算
 * 输入：按唯一玩家 ID 字典序排序的本局参与者名单（来自共享状态，
 *       绝不依赖各设备本地 guests 数组顺序）+ 本局地图边长 grid
 * 输出：{ playerId: {x, y} }，所有设备用同一算法得到完全相同的结果，
 *       并随 countdown 一起写入 shared.game.bases 作为权威状态。
 * 布局：2 人左右水平对称；4 人四角；8 人四角+四边中点；
 *       其他人数沿地图外圈（4*(grid-2) 个边缘格）均匀取点，互不重叠；
 * 所有坐标由 grid 动态计算，任何尺寸下基地 6 格都在地图边界内。
 * ============================================================ */
function perimeterCellList(grid) {
  const g = (typeof grid === 'number' && isFinite(grid)) ? Math.round(grid) : GRID;
  const cells = [];
  for (let x = 1; x <= g - 2; x++) cells.push({ x: x, y: 0 });
  for (let y = 1; y <= g - 2; y++) cells.push({ x: g - 1, y: y });
  for (let x = g - 2; x >= 1; x--) cells.push({ x: x, y: g - 1 });
  for (let y = g - 2; y >= 1; y--) cells.push({ x: 0, y: y });
  return cells;   // 4*(g-2) 个边缘格（不含四角）
}

function computeBases(sortedIds, grid) {
  const g = (typeof grid === 'number' && isFinite(grid)) ? Math.round(grid) : GRID;
  const last = g - 1;
  const mid = Math.floor(g / 2);
  const bases = {};
  const n = (sortedIds || []).length;
  if (n <= 0) return bases;
  if (n === 2) {
    // 两名玩家：最左 / 最右，水平对称
    bases[sortedIds[0]] = { x: 0, y: mid };
    bases[sortedIds[1]] = { x: last, y: mid };
  } else if (n === 4) {
    // 四名玩家：四个角落
    bases[sortedIds[0]] = { x: 0, y: 0 };
    bases[sortedIds[1]] = { x: last, y: 0 };
    bases[sortedIds[2]] = { x: 0, y: last };
    bases[sortedIds[3]] = { x: last, y: last };
  } else if (n === 8) {
    // 八名玩家：四角 + 四条边中点
    const pts = [
      { x: 0, y: 0 }, { x: last, y: 0 }, { x: 0, y: last }, { x: last, y: last },
      { x: mid, y: 0 }, { x: last, y: mid }, { x: mid, y: last }, { x: 0, y: mid }
    ];
    for (let i = 0; i < 8; i++) bases[sortedIds[i]] = pts[i];
  } else {
    // 其他人数：沿外圈均匀取点
    const P = perimeterCellList(g);
    for (let i = 0; i < n; i++) {
      bases[sortedIds[i]] = P[Math.floor((i * P.length) / n)];
    }
  }
  return bases;
}

/* ============================================================
 * 基地 6 格几何 —— 每个玩家的基地不再是一块方格，而是 6 块方格：
 *   · 锚点（shared.game.bases / me.baseX,baseY）→ 6 格区域；
 *   · 角点：3×2 块向内铺开；顶/底边：沿边 3 格宽 × 向内 2 格深；
 *     左/右边：沿边 3 格高 × 向内 2 格深；内部锚点（单机默认中心点）
 *     向右下铺开并夹紧在边界内；
 *   · 所有设备对同一锚点得到完全相同的结果；
 *   · 基地 6 格默认即主人色（渲染层直接覆盖）、不可被占领（captureCell
 *     跳过）、不计分（scoreOf 排除）。
 * ============================================================ */
function baseCellsFor(b, grid) {
  if (!b || typeof b.x !== 'number' || typeof b.y !== 'number') return [];
  const g = (typeof grid === 'number' && isFinite(grid)) ? Math.round(grid) : GRID;
  const ax = b.x, ay = b.y;
  const cells = [];

  // 角点：3×2 块，向内铺开
  if ((ax === 0 || ax === g - 1) && (ay === 0 || ay === g - 1)) {
    const x0 = ax === 0 ? 0 : g - 3;
    const y0 = ay === 0 ? 0 : g - 2;
    for (let dx = 0; dx < 3; dx++) {
      for (let dy = 0; dy < 2; dy++) cells.push({ x: x0 + dx, y: y0 + dy });
    }
    return cells;
  }
  // 顶/底边：沿边 3 格宽 × 向内 2 格深
  if (ay === 0 || ay === g - 1) {
    const y1 = ay === 0 ? 1 : g - 2;
    for (let k = -1; k <= 1; k++) {
      const x = ax + k;
      if (x < 0 || x >= g) continue;
      cells.push({ x: x, y: ay });
      cells.push({ x: x, y: y1 });
    }
    return cells;
  }
  // 左/右边：沿边 3 格高 × 向内 2 格深
  if (ax === 0 || ax === g - 1) {
    const x1 = ax === 0 ? 1 : g - 2;
    for (let k = -1; k <= 1; k++) {
      const y = ay + k;
      if (y < 0 || y >= g) continue;
      cells.push({ x: ax, y: y });
      cells.push({ x: x1, y: y });
    }
    return cells;
  }
  // 内部锚点：3×2 向右下铺开并夹紧在边界内
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = 0; dy <= 1; dy++) {
      cells.push({
        x: Math.max(0, Math.min(g - 1, ax + dx)),
        y: Math.max(0, Math.min(g - 1, ay + dy))
      });
    }
  }
  return cells;
}

/* 基地格占用表（"x,y" → 主人 id）：按 shared.game.bases 惰性重建；
 * 缓存键同时包含 bases 引用与当前地图边长（换局换图时强制重建）；
 * 无共享基地（单机/诊断/旧状态）时退回 me / guests 的 baseX/baseY
 * 锚点铺开的 6 格，保证所有逻辑（占地跳过/计分排除/交付判定）一致。 */
let baseCellsRef = null;
let baseCellGrid = -1;
let baseCellMap = new Map();
function ensureBaseCellMap() {
  const g = window.shared.game;
  const bases = (g && g.bases && typeof g.bases === 'object') ? g.bases : null;
  if (bases === baseCellsRef && GRID === baseCellGrid) return baseCellMap;
  baseCellsRef = bases;
  baseCellGrid = GRID;
  const map = new Map();
  if (bases && Object.keys(bases).length > 0) {
    for (const id of Object.keys(bases)) {
      for (const c of baseCellsFor(bases[id])) {
        map.set(c.x + ',' + c.y, String(id));
      }
    }
  } else {
    // 兜底：以出生锚点铺开的 6 格作为基地（单机/诊断）
    if (me.baseX != null && me.baseY != null) {
      for (const c of baseCellsFor({ x: me.baseX, y: me.baseY })) {
        map.set(c.x + ',' + c.y, myOwnerId());
      }
    }
    const gs = window.guests || [];
    for (const gt of gs) {
      if (gt.baseX == null || gt.baseY == null) continue;
      for (const c of baseCellsFor({ x: gt.baseX, y: gt.baseY })) {
        map.set(c.x + ',' + c.y, String(gt.id));
      }
    }
  }
  baseCellMap = map;
  return map;
}

/* 该格属于谁的基地（不属于任何基地 → null） */
function baseOwnerAt(x, y) {
  return ensureBaseCellMap().get(x + ',' + y) || null;
}

/* 该格是否属于我的基地（交付判定：走回自己基地任意一格即交付） */
function isMyBaseCell(x, y) {
  return baseOwnerAt(x, y) === myOwnerId();
}

/* 一组格子的包围盒中心（世界像素）；空数组 → null */
function cellsCenterPx(cells) {
  if (!cells || cells.length === 0) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of cells) {
    if (c.x < x0) x0 = c.x;
    if (c.x > x1) x1 = c.x;
    if (c.y < y0) y0 = c.y;
    if (c.y > y1) y1 = c.y;
  }
  return { x: (x0 + x1 + 1) / 2 * CELL, y: (y0 + y1 + 1) / 2 * CELL };
}

/* 自己基地 6 格的包围盒中心（世界像素，指向基地的箭头/标签用） */
function myBaseCenterPx() {
  const c = cellsCenterPx(baseCellsFor({ x: me.baseX, y: me.baseY }));
  if (c) return c;
  return { x: (me.baseX + 0.5) * CELL, y: (me.baseY + 0.5) * CELL };
}

/* ---------------- 游戏状态（摄像机等本地状态） ---------------- */
/* 玩家状态不在本地对象里：自己在 net.js 维护的 me 里，他人在 guests 里 */
const gameState = {
  camera: { x: 0, y: 0 },       // 摄像机左上角的世界坐标（像素）
  render: { x: 0, y: 0 }        // 本机角色的视觉坐标（像素，平滑过渡用）
};

/* ---------------- 赛制本地状态（不同步，纯本机） ---------------- */
const game = {
  localRound: -1,       // 本机已锁定的局号
  lastPhase: null,      // 本机上次看到的阶段（用于锁定 running 的进入沿）
  localStartAt: 0,      // 本机倒计时起点（本地时钟，收到 running 时锁定）
  lastResetRound: -1,   // 已执行自我重置的局号（每局只重置一次）
  scores: null,         // 结束后每帧从共享状态重算（冻结期保持最新）
  lastAllReady: null,   // 全员就绪上升沿检测（false→true 才触发倒计时）
  goFlashUntil: 0       // running 刚开始时显示 GO! 的时间戳
};

/* ---------------- 倾斜传感器状态 ---------------- */
const sensors = {
  needPermission: false,   // iOS 13+：需用户手势请求授权
  permissionAsked: false,
  denied: false,           // 授权被拒绝 → HUD 提示，不报错
  available: false,        // 是否收到过传感器数据
  latest: null,            // 最近一次左右倾斜角度（°）
  neutral: null,           // 校准后的中立角度（°）
  calibrated: false,
  pendingCalibrate: false  // 等第一条数据到达后自动校准
};

/* ============================================================
 * 联机工具
 * ============================================================ */
function isShareConfigured() {
  if (debugState.mode) return false;   // 诊断模式：不联机、不访问服务器
  if (SHARE_CONFIG.room && SHARE_CONFIG.room.trim()) return true;
  return false;
}

function isConnected() {
  return window.shareConnected === true;
}

function getMyId() {
  return String(window.shareClientId || '');
}

// 写入共享状态时用的“我的身份”：联机 = 服务器分配 ID；单机模式 = 'local'
function myOwnerId() {
  return isShareConfigured() ? String(window.shareClientId || '') : 'local';
}

function onlineCount() {
  if (!isConnected()) return 1;
  return 1 + (Array.isArray(window.guests) ? window.guests.length : 0);
}

/* ============================================================
 * 赛制 —— 阶段 / 倒计时 / 计分
 * ============================================================ */
function gamePhase() {
  const g = window.shared.game;
  if (!g) return 'lobby';
  const p = g.phase;
  return (p === 'running' || p === 'ended' || p === 'countdown') ? p : 'lobby';
}

function gameRound() {
  const g = window.shared.game;
  return g && typeof g.round === 'number' ? g.round : 0;
}

function gameIsRunning() {
  return gamePhase() === 'running';
}

/* 本局参与者名单（共享状态，比赛开始时锁定） */
function gameParticipants() {
  const g = window.shared.game;
  if (g && Array.isArray(g.participants) && g.participants.length > 0) {
    return g.participants.map(String);
  }
  return [];
}

/* 我是本局参与者吗（决定能否移动/计分） */
function amIParticipant() {
  if (!isShareConfigured()) return true;   // 单机/诊断：无观战概念
  const ids = gameParticipants();
  if (ids.length === 0) return true;       // 尚未锁定名单（lobby）：都在
  return ids.indexOf(myOwnerId()) >= 0;
}

/* 观战者：比赛中途加入、不在本局参与者名单内 */
function isSpectator() {
  if (!isShareConfigured()) return false;
  return gamePhase() === 'running' && !amIParticipant();
}

/* 当前在线玩家 id 列表（自己 + guests，按字典序排序，各设备一致） */
function currentParticipantIds() {
  const ids = [myOwnerId()];
  const gs = window.guests || [];
  for (const g of gs) {
    if (String(g.id)) ids.push(String(g.id));
  }
  ids.sort();
  return ids;
}

/* 全员就绪判定：自己 + 所有在线玩家都 READY，且（联机时）至少 2 人 */
function allPlayersReady() {
  if (!me.ready) return false;
  const gs = window.guests || [];
  for (const g of gs) {
    if (!g.ready) return false;
  }
  if (isShareConfigured() && onlineCount() < READY_MIN_PLAYERS) return false;
  return true;
}

function readyCount() {
  let n = me.ready ? 1 : 0;
  const gs = window.guests || [];
  for (const g of gs) if (g.ready) n++;
  return n;
}

/* 每帧：把共享状态里的基地分配应用到本机（me.baseX/baseY + 开赛前落位）。
 * 基地在 countdown 写入共享状态后锁定；比赛中断线/重连不影响其他玩家，
 * 重连参与者若仍在默认出生位置则回到自己的基地。 */
function applyMyBase() {
  const g = window.shared.game;
  if (!g || !g.bases || typeof g.bases !== 'object') return;
  const b = g.bases[myOwnerId()];
  if (!b || typeof b.x !== 'number' || typeof b.y !== 'number') return;
  if (me.baseX === b.x && me.baseY === b.y) return;

  me.baseX = b.x;
  me.baseY = b.y;

  const p = gamePhase();
  const freshDefault = me.x === SPAWN_DEFAULT_X && me.y === SPAWN_DEFAULT_Y;
  if (p === 'lobby' || p === 'countdown' || (p === 'running' && freshDefault)) {
    me.x = b.x;
    me.y = b.y;
    gameState.render.x = (b.x + 0.5) * CELL;
    gameState.render.y = (b.y + 0.5) * CELL;
    lastSelfRender.x = gameState.render.x;   // 同步朝向判定基准
    lastSelfRender.y = gameState.render.y;
    snapCameraToPlayer();   // 摄像机随落位立即到位，不跨图滑行
  }
}

/* 按玩家 id 找当前颜色下标：自己 → guests → 离线快照 */
function colorIdxOfPlayer(id) {
  if (String(id) === myOwnerId()) {
    return (typeof me.color === 'number' && me.color >= 0) ? me.color : -1;
  }
  const gs = window.guests || [];
  for (const g of gs) {
    if (String(g.id) === String(id)) {
      return (typeof g.color === 'number' && g.color >= 0) ? g.color : -1;
    }
  }
  const off = window.guestsOffline || [];
  for (const o of off) {
    if (String(o.id) === String(id)) {
      return (typeof o.color === 'number' && o.color >= 0) ? o.color : -1;
    }
  }
  const rc = robotColorIdxOf(id);   // ROBOT 参与者：颜色由编号确定（P3..P9）
  if (rc >= 0) return rc;
  return -1;
}

function playerColorById(id) {
  return colorOf(colorIdxOfPlayer(id));
}

function remainingMs() {
  if (!gameIsRunning()) return GAME_DURATION;
  if (game.localStartAt > 0) {
    return Math.max(0, GAME_DURATION - (Date.now() - game.localStartAt));
  }
  const g = window.shared.game;
  if (g && typeof g.startAt === 'number') {
    return Math.max(0, GAME_DURATION - (Date.now() - g.startAt));
  }
  return GAME_DURATION;
}

// 自我重置（PLAY AGAIN / 新局）：各设备只改自己的 me
function resetMyPlayer() {
  // 把带走的 Object 放回地面（重载/迟到加入的孤儿 Object 保护）
  if (me.carryingObject) {
    const st = window.shared.objects && window.shared.objects[me.carryingObject];
    if (st && st.state === 'carried' && st.by === myOwnerId()) {
      window.shared.objects[me.carryingObject] = { state: 'ground' };
    }
  }
  // 落位：共享基地存在（countdown/running）→ 回到自己的基地；
  // 尚无基地（PLAY AGAIN 后的 lobby / 首次进入）→ 清空旧基地锚点并站到
  // 当前地图中心，避免上一局（更大/更小的地图）旧坐标落出地图边界。
  const g0 = window.shared.game;
  const bases0 = (g0 && g0.bases && typeof g0.bases === 'object' && Object.keys(g0.bases).length > 0)
    ? g0.bases : null;
  if (bases0 && bases0[myOwnerId()]) {
    me.baseX = bases0[myOwnerId()].x;
    me.baseY = bases0[myOwnerId()].y;
  } else {
    me.baseX = null;
    me.baseY = null;
  }
  me.x = constrain(me.baseX != null ? me.baseX : gridCenter(), 0, GRID - 1);
  me.y = constrain(me.baseY != null ? me.baseY : gridCenter(), 0, GRID - 1);
  me.carryingObject = null;
  me.delivered = 0;
  me.ready = false;              // 新一局：所有人恢复 Not Ready
  steal.deliveredByMe.clear();
  window.guestsOffline = [];     // 清掉上一局的离线快照
  game.scores = null;
  game.localStartAt = 0;
  game.lastAllReady = null;
  game.goFlashUntil = 0;
  lastCarryMoveAt = 0;          // 重置携带移动减速计时
  lastObjStates = null;         // 重置交付特效检测
  fx.rings.length = 0;          // 清掉上一局的视觉特效
  fx.bursts.length = 0;
  fx.floats.length = 0;
  traceClearStore();            // 清理上一局运动轨迹（避免不同 Round 轨迹混合）
  // 视觉坐标直接落位到基地（回基地不跨图滑行），摄像机同步立即到位
  gameState.render.x = (me.baseX != null ? me.baseX : me.x) * CELL + CELL / 2;
  gameState.render.y = (me.baseY != null ? me.baseY : me.y) * CELL + CELL / 2;
  lastSelfRender.x = gameState.render.x;   // 同步朝向判定基准，避免落位瞬间误判
  lastSelfRender.y = gameState.render.y;
  snapCameraToPlayer();
}

// 每帧调用：局号推进 / 倒计时锁定 / 结束 / 计分
function updateGameFlow() {
  if (!window.shared.game) window.shared.game = { phase: 'lobby', round: 0 };
  syncGridFromShared();   // 先同步本局地图尺寸（shared.game.gridSize 为权威值）
  const g = window.shared.game;
  const round = typeof g.round === 'number' ? g.round : 0;
  const phase = gamePhase();

  // 新一局（lobby / countdown / running）→ 每台设备自我重置一次（同时处理
  // PLAY AGAIN 与中途加入的竞态：以最终看到的局号为准，只重置一次）
  if (phase !== 'ended' && round !== game.lastResetRound) {
    game.lastResetRound = round;
    resetMyPlayer();
  }

  // 进入 running（以“阶段沿”为准，而不是局号：PLAY AGAIN 换局后
  // 阶段从 lobby → countdown → running 也必须重新锁定）
  if (phase === 'running' && game.lastPhase !== 'running') {
    game.lastPhase = 'running';
    game.localRound = round;
    game.goFlashUntil = Date.now() + 900;   // 开局显示 GO!
    // 正常开赛：以“本地收到时刻”起算，消除设备时钟差（各设备等长计时）；
    // 迟到加入 / 重载：startAt 已过去较久 → 用 startAt 反推剩余时间
    const late = typeof g.startAt === 'number' && Date.now() - g.startAt > 1500;
    game.localStartAt = late ? g.startAt : Date.now();
    // 开赛瞬间：占下自己的出生格。联机模式下出生格属于基地 6 格区域
    // （不可占领、不计分），captureCell 内部会自动跳过；单机/诊断模式
    // 保持原有的出生格占地行为。观战者不占地。
    if (!isSpectator() && me.baseX != null && me.baseY != null) captureCell(me.baseX, me.baseY);
    // 运动轨迹：本局序号归零，记录起始位置（ts=0，轨迹完整）
    traceSeq.reset();
    tracePush(me.baseX != null ? me.baseX : me.x, me.baseY != null ? me.baseY : me.y, 0);
  } else if (phase !== 'running') {
    game.lastPhase = phase;
    game.localRound = round;
  }

  // 倒计时归零 → 写 ended（多台同时写同一值，(ts,id) 统一裁决，先写先冻结）
  const online = !isShareConfigured() || isConnected();
  if (phase === 'running' && online && remainingMs() <= 0) {
    window.shared.game.phase = 'ended';
  }

  // 结束后每帧从共享状态重算（冻结期若有迟到的裁决补丁，结果保持最新）
  if (phase === 'ended') {
    game.scores = computeScores();
  }
}

/* ============================================================
 * READY 流程 —— 确定性开赛仲裁（公共 MQTT broker 无原子事务）
 *   全员就绪上升沿（false→true，且 phase=lobby）→ 写 countdown；
 *   countdown 期间非全员就绪 → 写 lobby 取消；
 *   countdown 归零 → 写 running（参与者名单沿用 countdown 的名单）。
 *   每一步都是阶段转换：先改本地 phase 再广播，(ts,id) LWW 收敛，
 *   不会因消息延迟重复触发（取消后必须重新出现上升沿才会再倒计时）。
 *   地图尺寸 gridSize 在 countdown 随参与者名单一起锁定（按人数查表），
 *   running 沿用同一值 —— 整个 Round 不变；PLAY AGAIN 后按新人数重新选择。
 * ============================================================ */
function updateReadyFlow() {
  if (isShareConfigured() && !isConnected()) return;   // 未连接：不参与仲裁
  const g = window.shared.game;
  const round = gameRound();
  const p = gamePhase();

  if (p === 'lobby') {
    const allReady = allPlayersReady();
    if (allReady && game.lastAllReady !== true) {
      game.lastAllReady = true;   // 上升沿：只写一次
      const ids = robotFillIds(currentParticipantIds());   // 恰好 2 名真人 → 补齐 ROBOT 至 9 人
      const gs = gridSizeFor(ids.length);   // 地图尺寸随参与者名单一起锁定
      window.shared.game = {
        phase: 'countdown',
        round: round,
        readyAt: Date.now(),
        participants: ids,
        bases: computeBases(ids, gs),       // 基地分配按本局地图尺寸计算
        gridSize: gs
      };
      syncGridFromShared();       // 立即切换本机地图（基地/落位同帧使用新尺寸）
    } else if (!allReady) {
      game.lastAllReady = false;
    }
    return;
  }

  if (p === 'countdown') {
    const readyAt = (typeof g.readyAt === 'number') ? g.readyAt : Date.now();
    const remain = READY_COUNTDOWN_MS - (Date.now() - readyAt);

    // 取消：有人取消准备 / 断线 / 新玩家加入（默认 Not Ready）
    if (!allPlayersReady()) {
      game.lastAllReady = false;
      window.shared.game = { phase: 'lobby', round: round, participants: [], bases: {} };
      syncGridFromShared();       // 回到最小地图（lobby 默认尺寸）
      return;
    }

    // 到点：统一开赛。多台同时写 running（同一 round、同一名单/基地/地图尺寸），
    // (ts,id) LWW 收敛出唯一 startAt 与 Object 布局
    if (remain <= 0) {
      const ids = (g.participants && g.participants.length > 0)
        ? g.participants.map(String)
        : robotFillIds(currentParticipantIds());
      const gs = (typeof g.gridSize === 'number' && isFinite(g.gridSize))
        ? g.gridSize : gridSizeFor(ids.length);   // 地图尺寸沿用 countdown 锁定的值
      const bases = (g.bases && typeof g.bases === 'object')
        ? g.bases
        : computeBases(ids.slice().sort(), gs);
      window.shared.game = {
        phase: 'running',
        round: round,
        startAt: Date.now(),
        participants: ids,
        bases: bases,
        gridSize: gs,
        objects: generateObjectLayout(round, bases, ids.length, gs)   // 依据本局真实基地分布与地图尺寸生成
      };
      syncGridFromShared();
    }
    return;
  }

  // running / ended：记录当前就绪态（用于下一局 lobby 的上升沿检测）
  if (p === 'ended') {
    game.lastAllReady = false;
  }
}

function scoreOf(p) {
  let cells = 0;
  const cmap = window.shared.cells || {};
  ensureBaseCellMap();   // 基地 6 格不计分（防御：旧状态可能残留基地格占领记录）
  for (const k in cmap) {
    if (cmap[k] && cmap[k].o === p.id && !baseCellMap.has(k)) cells++;
  }
  let carried = 0;
  const objs = window.shared.objects || {};
  for (const k in objs) {
    const o = objs[k];
    if (o && o.state === 'carried' && o.by === p.id) carried++;
  }
  const delivered = typeof p.delivered === 'number' ? p.delivered : 0;
  return {
    id: p.id,
    color: typeof p.color === 'number' ? p.color : 0,
    cells,
    delivered,
    carried,
    total: cells * SCORE_CELL + delivered * SCORE_DELIVERED + carried * SCORE_CARRIED
  };
}

/* 按 id 找玩家快照：先自己，再在线 guests，最后离线快照（比赛中断线的参与者） */
function playerSnapshotFor(id) {
  if (isRobotId(id)) {
    // ROBOT 参与者：颜色/交付数由确定性规则与共享状态推导，与真人一样参与计分
    return {
      id: String(id),
      color: robotColorIdxOf(id),
      delivered: robotDeliveredCount(id)
    };
  }
  if (String(id) === myOwnerId()) {
    return { id: String(id), color: me.color, delivered: me.delivered };
  }
  const gs = window.guests || [];
  for (const g of gs) {
    if (String(g.id) === String(id)) {
      return { id: String(id), color: g.color, delivered: g.delivered };
    }
  }
  const off = window.guestsOffline || [];
  for (const o of off) {
    if (String(o.id) === String(id)) {
      return { id: String(id), color: o.color, delivered: o.delivered };
    }
  }
  return null;
}

/* 只给本局参与者计分（中途加入的观战者不参与本局排名） */
function computeScores() {
  const ids = gameParticipants();
  if (ids.length === 0) return [];
  const list = [];
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const p = playerSnapshotFor(id);
    if (!p) continue;
    if (typeof p.color !== 'number' || p.color < 0) p.color = 0;
    list.push(scoreOf(p));
  }
  list.sort((a, b) => b.total - a.total || a.color - b.color);   // 同分按颜色下标稳定排序，各设备排名一致
  return list;
}

// HUD 用：阶段 / 倒计时
function gameStatusText() {
  const p = gamePhase();
  if (p === 'running') return 'Time: ' + Math.ceil(remainingMs() / 1000) + 's';
  if (p === 'ended') return "Time's Up";
  if (p === 'countdown') return 'Starting…';
  return 'Waiting for Players';
}

/* ============================================================
 * 移动逻辑 —— 唯一入口，与输入方式无关
 * 只写自己的 me；边界检查在这里做（0 ~ GRID-1）。
 * 每次移动只处理“实际进入”的格子：顶墙没动时不触发占地/拾取。
 * 携带 Object 的玩家移动减速：倾斜间隔 270ms（空手 180ms/格）+
 * 两次移动最小间隔 250ms（覆盖滑动/键盘）——空手追抢者约比携带者
 * 快 1.5 倍，保证追得上。
 * ============================================================ */
const CARRY_MOVE_INTERVAL = 250;   // 携带 Object 时两次移动的最小间隔（ms，覆盖滑动/键盘）
const CARRY_TILT_INTERVAL = 270;   // 携带 Object 时倾斜移动间隔（空手 180ms → 约 1.5 倍慢）
let lastCarryMoveAt = 0;

/* ============================================================
 * 运动轨迹记录（Movement Traces）—— 数据层
 * · 全局轨迹库 window.traceAll[round][playerId] = [ {seq, x, y, ts}, ... ]：
 *    每局从 0 编号（起点 seq 0 / ts 0），只在实际进入新格子时记录；
 *    ts = 相对本局开始（shared.game.startAt）的毫秒时间戳；
 * · 联机：每次移动经 netTraceSend() 广播轻量 trace 事件（net.js 负责
 *    去重 / 乱序容忍 / 局号过滤），所有设备最终看到同一份轨迹；
 * · 新一局开始时整体清空，杜绝不同 Round 的轨迹混合。
 * ============================================================ */
window.traceAll = window.traceAll || {};   // round → playerId → 轨迹点数组
const traceSeq = { next: 0, reset: function () { this.next = 0; } };

/* 相对本局开始的时间戳（以共享 startAt 为基准，各设备同一时间轴） */
function traceTimestamp() {
  const g = window.shared.game;
  const base = (g && typeof g.startAt === 'number' && g.startAt > 0)
    ? g.startAt : (game.localStartAt || Date.now());
  return Math.max(0, Math.round(Date.now() - base));
}

/* 记录本机一个轨迹点（仅在正式比赛中、且确实进入新格子时调用） */
function tracePush(x, y, ts) {
  const g = window.shared.game;
  if (!g || g.phase !== 'running') return;   // 只在比赛中记录（结束/大厅不记录）
  if (isSpectator()) return;
  const round = typeof g.round === 'number' ? g.round : 0;
  const mine = myOwnerId();
  if (!mine) return;
  const all = window.traceAll || (window.traceAll = {});
  const r = all[round] || (all[round] = {});
  const pts = r[mine] || (r[mine] = []);
  pts.push({ seq: traceSeq.next, x: x, y: y, ts: ts });
  if (typeof netTraceSend === 'function') {
    netTraceSend(round, traceSeq.next, x, y, ts);   // 广播自己的移动事件（轻量）
  }
  traceSeq.next++;
}

/* 新一局：清空全部轨迹并同步联机层的局号 */
function traceClearStore() {
  const all = window.traceAll || (window.traceAll = {});
  for (const k of Object.keys(all)) delete all[k];
  traceSeq.reset();
  if (typeof netTraceSetRound === 'function') netTraceSetRound(gameRound());
}

function moveMe(dx, dy) {
  if (!gameIsRunning()) return;   // 比赛未开始 / 已结束：冻结，不能移动
  if (isSpectator()) return;      // 中途加入的观战者不能移动/占地/拾取
  if (me.carryingObject) {        // 携带减速：未到间隔的移动请求直接丢弃
    const now = millis();
    if (now - lastCarryMoveAt < CARRY_MOVE_INTERVAL) return;
    lastCarryMoveAt = now;
  }
  const nx = constrain(me.x + dx, 0, GRID - 1);
  const ny = constrain(me.y + dy, 0, GRID - 1);
  if (nx === me.x && ny === me.y) return;   // 没动（顶墙）：不占地、不拾取
  me.x = nx;   // 已连接：自动同步；未连接：本地保存，连接时随 hello 补发
  me.y = ny;
  captureCell(nx, ny);   // 空手时占领（携带 Object 时内部跳过）
  tryPickup(nx, ny);     // 空手进入 Object 格 → 自动尝试拾取
  tryDeliver(nx, ny);    // 携带回到自己基地 → 自动交付
  tracePush(nx, ny, traceTimestamp());   // 运动轨迹：只记录实际进入的新格子
}

/* ============================================================
 * 占地 —— shared.cells["x,y"] = { o: 玩家ID, c: 颜色下标 }
 * 规则：
 *   · 空手玩家进入格子 → 格子归其所有（owner 初始为 null = 无此 key）
 *   · 进入他人格子 → 所有权立即转移（同 key 覆盖，服务器裁决顺序）
 *   · 携带 Object 的玩家移动不占领、不抢占任何格子；原有领地保留
 * ============================================================ */
function captureCell(x, y) {
  if (!gameIsRunning()) return;   // 比赛未开始 / 已结束：不占地
  if (me.carryingObject) return;  // 携带 Object 时不能占领
  if (baseOwnerAt(x, y)) return;  // 基地 6 格不可占领（始终归基地主人）

  const key  = x + ',' + y;
  const mine = myOwnerId();
  if (!mine) return;               // 还没连上服务器：不写本地占地（以服务器地图为准）

  const cells = window.shared.cells || (window.shared.cells = {});
  const cur = cells[key];
  if (cur && cur.o === mine) return;   // 已属于自己：不重复触发

  // 写入共享状态 → net.js 自动广播给所有手机（(ts,id) 统一裁决）
  cells[key] = {
    o: mine,
    c: (typeof me.color === 'number' && me.color >= 0) ? me.color : 0
  };
}

function cellOwner(x, y) {
  const cells = window.shared.cells;
  if (!cells) return null;
  return cells[x + ',' + y] || null;
}

// HUD 用：自己拥有的格子数量（仅本机显示，无全局排名）
function myCellCount() {
  const mine = myOwnerId();
  if (!mine) return 0;
  const cells = window.shared.cells || {};
  let n = 0;
  for (const key in cells) {
    const c = cells[key];
    if (c && c.o === mine) n++;
  }
  return n;
}

/* ============================================================
 * Object 系统 —— shared.objects[objId] = { state, by }
 *   state: 'ground'（在地上）| 'carried'（被携带）| 'delivered'（已交付）
 *   by    : 当前携带者 ID（ground 时无此字段）
 * 布局（id / emoji / 坐标）在 shared.game.objects，比赛开始时生成并锁定。
 * ============================================================ */

/* 本局 Object 布局（共享状态，所有设备一致） */
function gameObjects() {
  const g = window.shared.game;
  if (g && Array.isArray(g.objects)) return g.objects;
  return [];
}

function objectById(id) {
  const objs = gameObjects();
  for (const o of objs) {
    if (o.id === id) return o;
  }
  return null;
}

/* Object ID → Emoji（id 的编号与 OBJECT_EMOJIS 下标固定映射，
 * 不同设备对同一 ID 必然显示相同 Emoji；仅视觉，不参与同步） */
function objectEmoji(id) {
  const o = objectById(id);
  if (o && typeof o.emoji === 'string' && o.emoji.length > 0) return o.emoji;
  const m = /^o(\d+)$/.exec(String(id));
  const idx = m ? (parseInt(m[1], 10) - 1) : 0;
  return OBJECT_EMOJIS[((idx % OBJECT_EMOJIS.length) + OBJECT_EMOJIS.length) % OBJECT_EMOJIS.length];
}

// 每帧调用：按本局布局补齐/清理 Object 条目（中途加入/断线重连时自愈）
function healObjects() {
  if (!window.shared.objects) window.shared.objects = {};
  const objs = gameObjects();
  const ids = new Set();
  for (const o of objs) {
    ids.add(o.id);
    if (!window.shared.objects[o.id]) {
      window.shared.objects[o.id] = { state: 'ground' };
    }
  }
  // 清理不在本局布局里的陈旧条目（只做本地清理，不广播）
  for (const k of Object.keys(window.shared.objects)) {
    if (!ids.has(k)) delete window.shared.objects[k];
  }
}

function objectAt(x, y) {
  const objs = gameObjects();
  for (const o of objs) {
    if (o.x === x && o.y === y) return o;
  }
  return null;
}

// 空手玩家进入 Object 所在格时自动尝试拾取
function tryPickup(x, y) {
  if (me.carryingObject) return;      // 最多携带一个
  const obj = objectAt(x, y);
  if (!obj) return;
  const st = window.shared.objects && window.shared.objects[obj.id];
  if (!st || st.state !== 'ground') return;   // 已被人拿走 / 已交付
  claimObject(obj.id);
  setStealFeedback('Object Collected · ' + objectEmoji(obj.id) + ' ' + obj.id, FEEDBACK_OK);
}

/* 拾取宣告（同时是双指抢夺的转移入口）：
 * 写入 { carried, by:我的ID }；若同时有人抢同一 Object，
 * 各设备按 (ts, id) 统一裁决出唯一 by，输家由 resolveObjectConflicts() 自动放下。 */
function claimObject(objId) {
  const mine = myOwnerId();
  if (!mine) return;
  if (!objectById(objId)) return;   // 不在本局布局：忽略陈旧宣告
  if (!window.shared.objects) window.shared.objects = {};
  window.shared.objects[objId] = { state: 'carried', by: mine };
  me.carryingObject = objId;   // 记录 Object ID（不是 true/false）
}

// 携带 Object 回到自己的基地格 → 自动交付
function tryDeliver(x, y) {
  if (!me.carryingObject) return;
  if (me.baseX == null || me.baseY == null) return;
  if (!isMyBaseCell(x, y)) return;   // 只在自己基地 6 格内交付

  const objId = me.carryingObject;
  const st = window.shared.objects && window.shared.objects[objId];
  if (!st || st.state !== 'carried' || st.by !== myOwnerId()) {
    // 我其实没抢到（裁决输给了别人）→ 放下即可，不交付
    me.carryingObject = null;
    return;
  }
  if (!objectById(objId)) {
    // 携带的是上一局的陈旧 Object（新局布局已变）→ 直接放下
    me.carryingObject = null;
    return;
  }
  window.shared.objects[objId] = { state: 'delivered', by: myOwnerId() };
  me.carryingObject = null;                     // 清空 → 恢复占地能力
  me.delivered = (typeof me.delivered === 'number' ? me.delivered : 0) + 1;
  steal.deliveredByMe.add(objId);               // 守护：防止被迟到的抢夺宣告复活
  setStealFeedback('Object Delivered! +30', FEEDBACK_OK);
}

// 每帧调用：裁决回滚 —— 若我携带的 Object 的 by 已不是我（服务器判定别人
// 拾取/抢夺成功），自动放下，保证所有设备最终一致、只有一个携带者
function resolveObjectConflicts() {
  if (!me.carryingObject) return;
  const st = window.shared.objects && window.shared.objects[me.carryingObject];
  if (!st) return;
  if (st.state === 'delivered') {
    me.carryingObject = null;   // 已被交付 → 放下
    return;
  }
  if (st.state === 'carried' && st.by !== myOwnerId()) {
    const lost = me.carryingObject;
    me.carryingObject = null;   // 被抢 / 抢拾输了 → 放下，恢复占地能力
    setStealFeedback('Lost ' + lost + '!', FEEDBACK_FAIL);
  }
}

/* ============================================================
 * 抢夺（Steal）—— 双指同时点击游戏画面
 * 规则：
 *   · 只有与携带 Object 的玩家曼哈顿距离 ≤ 1 格才能抢；
 *   · 抢夺者必须空手；不能抢自己；
 *   · 成功 = 复用 claimObject()（Object 所有权转移）：
 *     原携带者在 resolveObjectConflicts() 里自动放下并恢复占地；
 *   · 1.5s 冷却（每次尝试都进入冷却，防止无限来回抢）；
 *   · 双指点击不触发 Swipe（滑动手势在第二根手指落下时作废）、
 *     不触发缩放（画布 touch-action: none + gesturestart 拦截）。
 * 并发说明（不冒充原子性）：双方同时抢同一携带者时，各设备按 (ts, id)
 * 定出唯一 by，输家自动放下（同抢拾的“宣告 + 回滚”机制）。
 * ============================================================ */
const STEAL_COOLDOWN = 1500;   // 抢夺冷却（ms）

const FEEDBACK_OK   = [255, 209, 102];   // 金色：成功
const FEEDBACK_FAIL = [255, 112, 102];   // 红色：失败
const FEEDBACK_COOL = [185, 195, 215];   // 灰蓝：冷却

const steal = {
  cooldownUntil: 0,
  feedback: null,                 // { text, color, until }
  deliveredByMe: new Set()        // 我交付过的 Object（本会话，守护已交付状态）
};

// 双指点按状态：pointerId → 按下时间
const twoFinger = { pointers: new Map(), fired: false };

function setStealFeedback(text, color) {
  steal.feedback = { text, color, until: millis() + 1300 };
}

// 最近的携带者（不含自己；含 ROBOT 携带者 —— 抢夺规则完全相同）
function nearestCarrier() {
  let best = null, bestD = Infinity;
  const gs = window.guests || [];
  for (const g of gs) {
    if (!g.carryingObject) continue;
    const d = Math.abs(g.x - me.x) + Math.abs(g.y - me.y);   // 曼哈顿距离
    if (d < bestD) { bestD = d; best = g; }
  }
  if (robotSim.plans) {
    for (const id of robotSim.plans.keys()) {
      const objId = robotCarrying(id);
      if (!objId) continue;
      const pos = robotPosCell(id);
      if (!pos) continue;
      const d = Math.abs(pos.x - me.x) + Math.abs(pos.y - me.y);
      if (d < bestD) {
        bestD = d;
        best = { id: id, x: pos.x, y: pos.y, carryingObject: objId };
      }
    }
  }
  return best ? { g: best, d: bestD } : null;
}

// 一次抢夺尝试（由双指点击触发）
function trySteal() {
  const now = millis();
  if (now < steal.cooldownUntil) {
    setStealFeedback('Cooldown…', FEEDBACK_COOL);
    return;
  }
  steal.cooldownUntil = now + STEAL_COOLDOWN;   // 每次尝试都进入冷却

  if (isShareConfigured() && !isConnected()) {
    setStealFeedback('Not Connected', FEEDBACK_FAIL);
    return;
  }
  if (!gameIsRunning()) {
    setStealFeedback('Game not started', FEEDBACK_FAIL);
    return;
  }
  if (isSpectator()) {
    setStealFeedback('Spectator · cannot steal', FEEDBACK_FAIL);
    return;
  }
  if (me.carryingObject) {
    setStealFeedback('Hands Full', FEEDBACK_FAIL);
    return;
  }
  const t = nearestCarrier();
  if (!t) {
    setStealFeedback('No carrier nearby', FEEDBACK_FAIL);
    return;
  }
  if (t.d > 1) {
    setStealFeedback('Too Far · need adjacent tile', FEEDBACK_FAIL);
    return;
  }
  const objId = t.g.carryingObject;
  const st = window.shared.objects && window.shared.objects[objId];
  if (!st || st.state !== 'carried') {
    setStealFeedback('Object no longer carried', FEEDBACK_FAIL);   // 已被交付/转移
    return;
  }
  claimObject(objId);   // 所有权转移：原携带者会自动放下
  setStealFeedback('Object Stolen · ' + objectEmoji(objId) + ' ' + objId + '!', FEEDBACK_OK);
}

// 每帧调用：守护“已交付”状态 —— 若我交付过的 Object 被迟到的抢夺宣告
// 复活成 carried，就重新写回 delivered（抢夺者会因此自动放下）。
// 这是对“已交付 Object 不允许被复活”的最终一致性保障；我离线后此守护
// 随之消失，属已知限制。
function assertDelivered() {
  if (steal.deliveredByMe.size === 0) return;
  for (const objId of steal.deliveredByMe) {
    const st = window.shared.objects && window.shared.objects[objId];
    if (st && st.state === 'carried') {
      window.shared.objects[objId] = { state: 'delivered', by: myOwnerId() };
    }
  }
}

// 抢夺/冷却/失败反馈浮层
function drawStealFeedback() {
  if (!steal.feedback) return;
  if (millis() > steal.feedback.until) {
    steal.feedback = null;
    return;
  }
  const a = constrain((steal.feedback.until - millis()) / 300, 0, 1);
  const w = 210, h = 36;
  const cx = width / 2, cy = height * 0.32;
  noStroke();
  fill(0, 0, 0, 130 * a);
  rect(cx - w / 2, cy - h / 2, w, h, 10);
  fill(steal.feedback.color[0], steal.feedback.color[1], steal.feedback.color[2], 255 * a);
  textSize(15);
  textAlign(CENTER, CENTER);
  text(steal.feedback.text, cx, cy);
}

/* 携带 Object 时的持续底部横幅：提醒把 Object 带回自己的基地。
 * 只要手上拿着 Object 就一直显示（拾取成功即出现，交付/被抢后消失）。 */
function drawCarryBanner() {
  if (!me.carryingObject) return;
  const now = millis();
  const pulse = 0.5 + 0.5 * Math.sin(now / 480);
  const txt = 'Bring it back to your BASE for 30 Points!';
  textSize(15);
  const tw = textWidth(txt) + 30;
  const th = 36;
  const x = (width - tw) / 2;
  const y = height - th - 22;
  noStroke();
  fill(18, 24, 34, 220);
  rect(x, y, tw, th, 18);
  noFill();
  stroke(255, 209, 102, 120 + 110 * pulse);
  strokeWeight(1.5);
  rect(x, y, tw, th, 18);
  noStroke();
  fill(255, 213, 110);
  textAlign(CENTER, CENTER);
  text(txt, width / 2, y + th / 2 + 0.5);
}

/* 空手玩家靠近携带者（曼哈顿距离 ≤ 1，即可抢夺距离）时的持续底部提示：
 * 教玩家此时可以用双指点击抢夺。与携带横幅互斥（空手才显示）。 */
function drawStealHint() {
  if (!gameIsRunning() || isSpectator() || me.carryingObject) return;
  const t = nearestCarrier();
  if (!t || t.d > 1) return;
  const now = millis();
  const pulse = 0.5 + 0.5 * Math.sin(now / 420);
  const txt = 'Two-finger tap to steal';
  textSize(14);
  const tw = textWidth(txt) + 28;
  const th = 32;
  const x = (width - tw) / 2;
  const y = height - th - 24;
  noStroke();
  fill(16, 24, 34, 215);
  rect(x, y, tw, th, 16);
  noFill();
  stroke(150, 205, 255, 110 + 110 * pulse);
  strokeWeight(1.5);
  rect(x, y, tw, th, 16);
  noStroke();
  fill(175, 220, 255);
  textAlign(CENTER, CENTER);
  text(txt, width / 2, y + th / 2 + 0.5);
}

/* ============================================================
 * ROBOT 虚拟玩家 —— 自动补位（仅恰好 2 名真人时启用）
 * · 补齐到 9 名参与者：7 台 ROBOT 与真人完全同规则参与比赛 ——
 *   移动、占地、拾取 Object、带回基地交付、可以被抢夺；不主动抢夺；
 *   没有任何“机器人”标识：颜色/编号/基地/HUD 人数/结算排行榜/轨迹
 *   全部与真人一致（ROBOT 编号 P3..P9，与真人 P1/P2 连续）。
 * · 确定性模拟：每个 ROBOT 的行为 = (局号, ROBOT 编号, 基地, Object
 *   布局) 的种子化纯函数 + 共享 startAt 时钟 —— 所有设备独立算出
 *   完全相同的走位；动作（占地/拾取/交付）写入 shared.cells /
 *   shared.objects，经 (ts,id) LWW 收敛，与真人写入同一套机制。
 *   · 走位决策只依赖本局固定的基地与 Object 布局（不读 cells/玩家
 *     位置），设备间时钟差最多造成亚秒级显示差，不会产生逻辑分歧；
 *   · 走位 = 基地出发 → 依种子顺序逐个寻访 Object → 回基地（若仍
 *     持有则交付）→ 休息 → 下一个；全部寻访完后在界内随机游走
 *     持续占地，直到比赛结束；
 *   · 步频 320ms/格（真人空手 180ms、携带 250ms）＋ 开局 2–6s /
 *     交付后 3–7s 的种子化休息 —— 行为像普通玩家、整体可被真人击败；
 *   · 迟到加入/重连的设备不补写历史动作（避免复活已交付的 Object）。
 * ============================================================ */
const ROBOT_ENABLED = true;          // 总开关
const ROBOT_MIN_HUMANS = 2;          // 恰好多少名真人时触发补位
const ROBOT_TOTAL_PLAYERS = 9;       // 补齐后的总参与人数
const ROBOT_MOVE_MS = 320;           // 每步间隔（ms）
const ROBOT_ID_PREFIX = 'robot-';

function isRobotId(id) {
  return /^robot-\d+$/.test(String(id));
}

function robotCount() {
  return Math.max(0, ROBOT_TOTAL_PLAYERS - ROBOT_MIN_HUMANS);
}

/* 补齐 ROBOT：恰好 2 名真人 → 补到 9 人；其余人数保持原样。
 * 结果按 ID 排序（'p-' < 'robot-'，真人排前），所有设备一致。 */
function robotFillIds(ids) {
  const humans = [];
  for (const id of ids || []) {
    if (!isRobotId(id)) humans.push(String(id));
  }
  if (!ROBOT_ENABLED || !isShareConfigured()) return ids;
  if (humans.length !== ROBOT_MIN_HUMANS) return ids;
  const out = humans.slice();
  for (let k = 1; k <= robotCount(); k++) out.push(ROBOT_ID_PREFIX + k);
  out.sort();
  return out;
}

/* ROBOT 颜色：robot-k → 颜色下标 k+1（即 P3..P9），紧跟两名真人（P1/P2）之后 */
function robotColorIdxOf(id) {
  const m = /^robot-(\d+)$/.exec(String(id));
  if (!m) return -1;
  const k = parseInt(m[1], 10);
  if (k < 1 || k > robotCount()) return -1;
  return k + 1;
}

/* 真人颜色分配需要避开 ROBOT 颜色吗（参与者里有 ROBOT，或开赛前恰 2 名真人） */
function robotColorReserved() {
  const ids = gameParticipants();
  for (const id of ids) {
    if (isRobotId(id)) return true;
  }
  return isShareConfigured() && onlineCount() === ROBOT_MIN_HUMANS;
}

/* ROBOT 当前携带的 Object ID（由共享状态推导，所有设备一致）；未携带 → null */
function robotCarrying(robotId) {
  const objs = window.shared.objects || {};
  for (const k in objs) {
    const o = objs[k];
    if (o && o.state === 'carried' && String(o.by) === String(robotId)) return k;
  }
  return null;
}

/* ROBOT 已交付数量（由共享状态推导，结算计分用） */
function robotDeliveredCount(robotId) {
  const objs = window.shared.objects || {};
  let n = 0;
  for (const k in objs) {
    const o = objs[k];
    if (o && o.state === 'delivered' && String(o.by) === String(robotId)) n++;
  }
  return n;
}

/* 生成一个 ROBOT 的本局行动计划（种子化：同局所有设备结果一致） */
function makeRobotPlan(robotId, round, base) {
  const objs = gameObjects();
  const m = /^robot-(\d+)$/.exec(String(robotId));
  const kn = m ? parseInt(m[1], 10) : 1;
  let seed = ((Math.floor(round) * 104729 + kn * 7919 + base.x * 131 + base.y) | 0) >>> 0;
  const rng = mulberry32(seed);
  const order = objs.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = order[i]; order[i] = order[j]; order[j] = t;
  }
  return {
    seed: seed,
    base: { x: base.x, y: base.y },
    targets: order.map((i) => ({ x: objs[i].x, y: objs[i].y, objId: objs[i].id })),
    initWait: 6 + Math.floor(rng() * 13),   // 开局停顿 ~2s–6s
    restWait: 9 + Math.floor(rng() * 13)    // 交付后休息 ~3s–7s
  };
}

/* 确定性回放：计算 ROBOT 到第 step 步（0 起步）为止的格子位置与动作事件。
 * 纯函数（只依赖 plan 与 step），所有设备结果完全相同。 */
function robotReplay(plan, step) {
  step = Math.max(0, Math.floor(step));
  const rng = mulberry32((plan.seed ^ 0x9E3779B9) >>> 0);   // 独立于计划生成的随机流
  let x = plan.base.x, y = plan.base.y;
  let phase = 'init';
  let remain = plan.initWait;
  let t = 0;
  let tx = 0, ty = 0;
  let axisX = true;
  let wDir = 0, wLen = 0;
  const events = [];
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (let s = 1; s <= step; s++) {
    let moved = false;
    if (phase === 'init') {
      if (remain > 0) remain--;
      else if (plan.targets.length > 0) {
        phase = 'seek'; t = 0; axisX = rng() < 0.5;
        tx = plan.targets[0].x; ty = plan.targets[0].y;
      } else { phase = 'wander'; wLen = 0; }
    } else if (phase === 'seek') {
      const dx = tx - x, dy = ty - y;
      if (dx !== 0 && dy !== 0) { if (axisX) x += dx > 0 ? 1 : -1; else y += dy > 0 ? 1 : -1; }
      else if (dx !== 0) x += dx > 0 ? 1 : -1;
      else if (dy !== 0) y += dy > 0 ? 1 : -1;
      moved = true;
      if (x === tx && y === ty) {
        events.push({ step: s, type: 'pickup', objId: plan.targets[t].objId });
        phase = 'return'; tx = plan.base.x; ty = plan.base.y; axisX = rng() < 0.5;
      }
    } else if (phase === 'return') {
      const dx = plan.base.x - x, dy = plan.base.y - y;
      if (dx !== 0 && dy !== 0) { if (axisX) x += dx > 0 ? 1 : -1; else y += dy > 0 ? 1 : -1; }
      else if (dx !== 0) x += dx > 0 ? 1 : -1;
      else if (dy !== 0) y += dy > 0 ? 1 : -1;
      moved = true;
      if (x === plan.base.x && y === plan.base.y) {
        events.push({ step: s, type: 'deliver' });
        phase = 'rest'; remain = plan.restWait;
      }
    } else if (phase === 'rest') {
      if (remain > 0) remain--;
      else {
        t++;
        if (t < plan.targets.length) {
          phase = 'seek'; axisX = rng() < 0.5;
          tx = plan.targets[t].x; ty = plan.targets[t].y;
        } else { phase = 'wander'; wLen = 0; }
      }
    } else { // wander：界内随机游走，持续占地
      if (wLen === 0) {
        wDir = Math.floor(rng() * 4);
        wLen = 3 + Math.floor(rng() * 8);   // 每段 3–10 格
      }
      const nx = x + DIRS[wDir][0], ny = y + DIRS[wDir][1];
      if (nx < 0 || nx >= GRID || ny < 0 || ny >= GRID) wLen = 0;   // 撞墙换方向
      else { x = nx; y = ny; wLen--; moved = true; }
    }
    if (moved) events.push({ step: s, type: 'move', x: x, y: y });
  }
  return { x: x, y: y, events: events };
}

/* ROBOT 模拟运行时状态（每局重建） */
const robotSim = {
  cacheRound: -1,
  plans: null,          // Map robotId → plan（本局）
  lastStep: new Map()   // robotId → 已推进到的步数（不补写历史动作）
};

/* 共享时钟 → 当前步数（以 shared.game.startAt 为基准，所有设备一致） */
function robotStepClock() {
  const g = window.shared.game;
  if (!g || typeof g.startAt !== 'number') return -1;
  return Math.max(0, Math.floor((Date.now() - g.startAt) / ROBOT_MOVE_MS));
}

/* 按本局状态构建 ROBOT 计划（Object 布局生成后；换局自动重建） */
function ensureRobotPlans() {
  const round = gameRound();
  const hasObjects = gameObjects().length > 0;
  if (robotSim.cacheRound === round && robotSim.plans &&
      (robotSim.plans.size > 0 || !hasObjects)) return;
  robotSim.cacheRound = round;
  robotSim.plans = new Map();
  robotSim.lastStep = new Map();
  if (!hasObjects) return;   // countdown：布局未生成，先在基地站位
  const g = window.shared.game;
  const cur = robotStepClock();
  const ids = gameParticipants();
  for (const id of ids) {
    if (!isRobotId(id)) continue;
    const base = (g.bases && g.bases[id]) || null;
    if (!base || typeof base.x !== 'number' || typeof base.y !== 'number') continue;
    robotSim.plans.set(id, makeRobotPlan(id, round, base));
    robotSim.lastStep.set(id, cur >= 0 ? cur : 0);   // 新加入不补写历史
  }
}

/* 每帧推进 ROBOT 模拟：跨过的步数内执行动作事件（占地/拾取/交付）。
 * 所有设备执行同一确定性序列，写入同一值，经 LWW 收敛。 */
function updateRobots() {
  if (!gameIsRunning()) return;
  const g = window.shared.game;
  if (!g || typeof g.startAt !== 'number') return;
  ensureRobotPlans();
  if (!robotSim.plans || robotSim.plans.size === 0) return;
  const cur = robotStepClock();
  for (const entry of robotSim.plans) {
    const id = entry[0], plan = entry[1];
    const prev = robotSim.lastStep.get(id);
    if (typeof prev !== 'number' || prev >= cur) continue;
    const rep = robotReplay(plan, cur);
    for (const ev of rep.events) {
      if (ev.step <= prev) continue;
      if (ev.type === 'move') {
        robotCaptureCell(id, ev.x, ev.y);
      } else if (ev.type === 'pickup') {
        robotTryPickup(id, ev.objId);
      } else if (ev.type === 'deliver') {
        robotTryDeliver(id);
      }
    }
    robotSim.lastStep.set(id, cur);
  }
}

/* ROBOT 占地：与真人同一规则（比赛进行中、未携带、非基地格；已属自己则跳过） */
function robotCaptureCell(robotId, x, y) {
  if (!gameIsRunning()) return;
  if (robotCarrying(robotId)) return;         // 携带时移动不占地
  if (baseOwnerAt(x, y)) return;              // 基地 6 格不可占领
  const cells = window.shared.cells || (window.shared.cells = {});
  const key = x + ',' + y;
  const cur = cells[key];
  if (cur && cur.o === robotId) return;       // 已属于自己：不重复写（减少广播量）
  cells[key] = { o: robotId, c: robotColorIdxOf(robotId) };
}

/* ROBOT 拾取：与真人 tryPickup 同规则（仍在地上、且手上为空才拿；冲突由 (ts,id) 收敛） */
function robotTryPickup(robotId, objId) {
  if (!objectById(objId)) return;
  if (robotCarrying(robotId)) return;         // 最多携带一个（与真人一致）
  const objs = window.shared.objects || (window.shared.objects = {});
  const st = objs[objId];
  if (st && st.state !== 'ground') return;    // 已被拿走/交付：不动
  objs[objId] = { state: 'carried', by: robotId };
}

/* ROBOT 交付：走到自己基地格时若仍持有 → 写 delivered（LWW 收敛） */
function robotTryDeliver(robotId) {
  const objId = robotCarrying(robotId);
  if (!objId) return;
  const objs = window.shared.objects || (window.shared.objects = {});
  const st = objs[objId];
  if (!st || st.state !== 'carried' || String(st.by) !== String(robotId)) return;
  objs[objId] = { state: 'delivered', by: robotId };
}

/* ROBOT 当前渲染信息：格子坐标（含步间插值）、朝向、携带物 */
function robotRenderInfo(robotId) {
  const g = window.shared.game;
  const base = (g && g.bases && g.bases[robotId]) || null;
  if (!base || typeof base.x !== 'number') return null;
  let x = base.x, y = base.y, pose = 'idle';
  if (gameIsRunning() && typeof g.startAt === 'number' &&
      robotSim.plans && robotSim.plans.has(robotId)) {
    const plan = robotSim.plans.get(robotId);
    const k = Math.max(0, (Date.now() - g.startAt) / ROBOT_MOVE_MS);
    const s = Math.floor(k);
    const a = robotReplay(plan, s);
    const b = robotReplay(plan, s + 1);
    const f = k - s;
    x = a.x + (b.x - a.x) * f;
    y = a.y + (b.y - a.y) * f;
    if (b.x < a.x) pose = 'left';
    else if (b.x > a.x) pose = 'right';
  }
  return { x: x, y: y, pose: pose, carrying: robotCarrying(robotId), colorIdx: robotColorIdxOf(robotId) };
}

/* ROBOT 当前逻辑格（抢夺距离判定用，取整格） */
function robotPosCell(robotId) {
  const g = window.shared.game;
  const base = (g && g.bases && g.bases[robotId]) || null;
  if (!base || typeof base.x !== 'number') return null;
  if (!gameIsRunning() || typeof g.startAt !== 'number') return { x: base.x, y: base.y };
  if (!robotSim.plans || !robotSim.plans.has(robotId)) return { x: base.x, y: base.y };
  const s = Math.max(0, Math.floor((Date.now() - g.startAt) / ROBOT_MOVE_MS));
  const rep = robotReplay(robotSim.plans.get(robotId), s);
  return { x: rep.x, y: rep.y };
}

/* 绘制 ROBOT（与真人完全相同的角色渲染：编号徽章、携带光环与标签） */
function drawRobots() {
  if (!robotSim.plans && gameObjects().length > 0) ensureRobotPlans();
  const ids = gameParticipants();
  for (const id of ids) {
    if (!isRobotId(id)) continue;
    const info = robotRenderInfo(id);
    if (!info || info.colorIdx < 0) continue;
    drawOnePlayer(
      (info.x + 0.5) * CELL, (info.y + 0.5) * CELL,
      colorOf(info.colorIdx), info.carrying, info.colorIdx, false, info.pose
    );
  }
}

/* ROBOT 轨迹（确定性生成，与真人同一时间轴；只保留格子变化点） */
function robotTracePoints(robotId, maxStep) {
  const g = window.shared.game;
  const base = (g && g.bases && g.bases[robotId]) || null;
  if (!base) return [];
  if (!robotSim.plans || !robotSim.plans.has(robotId)) return [];
  const rep = robotReplay(robotSim.plans.get(robotId), maxStep);
  const pts = [{ seq: 0, x: base.x, y: base.y, ts: 0 }];
  let seq = 0;
  for (const ev of rep.events) {
    if (ev.type !== 'move') continue;
    const last = pts[pts.length - 1];
    if (ev.x === last.x && ev.y === last.y) continue;
    seq++;
    pts.push({ seq: seq, x: ev.x, y: ev.y, ts: ev.step * ROBOT_MOVE_MS });
  }
  return pts;
}

/* ============================================================
 * FINAL RESULTS —— 独立 HTML/CSS 覆盖层（Premium Dark UI）
 * · 覆盖在 Canvas 上方，不透明深灰背景，文字高对比；
 * · 放大的完整地图（GRID×GRID，正方形、约 92% 屏宽、与主画面一致的
 *   商务灰倒角地砖风格）；
 * · 排行榜支持纵向滚动，排名/颜色/编号/总分一眼可读，自己高亮；
 * · PLAY AGAIN 固定在面板底部，不会被滚动内容遮挡。
 * ============================================================ */
let resultsShown = false;

function updateResultsOverlay() {
  const overlay = document.getElementById('results-overlay');
  if (!overlay) return;
  if (gamePhase() === 'ended' && !tracesModeActive()) {
    // 轨迹模式之外的兜底：保持原有的自动显示行为
    if (!resultsShown) {
      resultsShown = true;
      overlay.hidden = false;      // 先显示再构建：布局尺寸此时才可测量
      buildResultsOverlay();
    }
  } else {
    if (resultsShown) {
      resultsShown = false;
      overlay.hidden = true;
    }
  }
}

function buildResultsOverlay() {
  renderResultsMap();
  renderResultsList();
}

/* 放大地图：2D canvas 直接绘制（与主画面同一套地砖配色与倒角） */
function renderResultsMap() {
  const canvas = document.getElementById('results-map');
  const wrap = document.getElementById('results-map-wrap');
  if (!canvas || !wrap) return;
  const size = Math.floor(wrap.clientWidth);
  if (size <= 0) return;
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1;
  canvas.width = size * dpr;
  canvas.height = size * dpr;
  canvas.style.width = size + 'px';
  canvas.style.height = size + 'px';
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = MAP_BG;
  ctx.fillRect(0, 0, size, size);

  const ts = size / GRID;   // 每格像素
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const cell = cellOwner(x, y);
      const idx = cell ? colorIdxOfPlayer(cell.o) : -1;
      const col = (cell && idx >= 0) ? tileColorOfIdx(idx) : NEUTRAL_TILE;
      drawTileBevel2D(ctx, x * ts + 0.5, y * ts + 0.5, ts - 1, ts - 1, col, Math.max(2, ts * 0.1));
    }
  }

  // 基地 6 格：涂基地主人色（与主画面一致的“默认主人色”视觉）
  const g = window.shared.game;
  const bases = (g && g.bases && typeof g.bases === 'object') ? g.bases : null;
  if (bases) {
    for (const id of Object.keys(bases)) {
      const b = bases[id];
      if (!b || typeof b.x !== 'number' || typeof b.y !== 'number') continue;
      const idx = colorIdxOfPlayer(id);
      if (idx < 0) continue;
      const col = tileColorOfIdx(idx);
      for (const c of baseCellsFor(b)) {
        drawTileBevel2D(ctx, c.x * ts + 0.5, c.y * ts + 0.5, ts - 1, ts - 1, col, Math.max(2, ts * 0.1));
      }
    }
  }
}

/* 2D 版倒角地砖（供结算地图用，与 p5 版视觉一致） */
function drawTileBevel2D(ctx, x, y, w, h, col, r) {
  ctx.fillStyle = 'rgb(' + col[0] + ',' + col[1] + ',' + col[2] + ')';
  roundRect2D(ctx, x, y, w, h, r);
  ctx.fill();

  ctx.fillStyle = 'rgba(255,255,255,0.10)';
  roundRect2D(ctx, x + 1, y + 1, w - 2, h * 0.18, Math.max(1, r - 1));
  ctx.fill();
  ctx.fillStyle = 'rgba(0,0,0,0.13)';
  roundRect2D(ctx, x + 1, y + h - 1 - h * 0.18, w - 2, h * 0.18, Math.max(1, r - 1));
  ctx.fill();

  ctx.strokeStyle = 'rgba(68,75,86,0.5)';
  ctx.lineWidth = 0.5;
  roundRect2D(ctx, x + 0.5, y + 0.5, w - 1, h - 1, r);
  ctx.stroke();
}

function roundRect2D(ctx, x, y, w, h, r) {
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  // 兜底：手绘圆角矩形
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderResultsList() {
  const listEl = document.getElementById('results-list');
  if (!listEl) return;
  const sc = game.scores || [];
  let html = '';
  for (let i = 0; i < sc.length; i++) {
    const p = sc[i];
    const col = PALETTE[p.color % PALETTE.length];
    const isMe = p.id === myOwnerId();
    const name = 'P' + (p.color + 1) + (isMe ? ' <span class="me-tag">YOU</span>' : '');
    html +=
      '<div class="rrow' + (isMe ? ' me' : '') + '">' +
        '<div class="rrank">' + (i + 1) + '</div>' +
        '<div class="rdot" style="background:rgb(' + col[0] + ',' + col[1] + ',' + col[2] + ')"></div>' +
        '<div class="rname">' + name + '</div>' +
        '<div class="rtotal">' + p.total + ' <span style="font-size:12px;color:#c6ccd8">pts</span></div>' +
      '</div>' +
      '<div class="rdetail">Territory ' + p.cells + ' &nbsp;·&nbsp; Delivered ' + p.delivered +
        ' &nbsp;·&nbsp; Carried ' + p.carried + '</div>';
  }
  listEl.innerHTML = html;
}

// 双指同时点击画布（< 350ms 内两根手指都按下）→ 触发一次抢夺尝试
function bindTwoFingerTap(canvasEl) {
  canvasEl.addEventListener('pointerdown', (e) => {
    twoFinger.pointers.set(e.pointerId, { t0: performance.now() });
    if (twoFinger.pointers.size === 2 && !twoFinger.fired) {
      const times = Array.from(twoFinger.pointers.values()).map((p) => p.t0);
      if (Math.max(...times) - Math.min(...times) < 350) {
        twoFinger.fired = true;   // 手势结束（全部抬起）前只触发一次
        trySteal();
      }
    }
  });
  const release = (e) => {
    twoFinger.pointers.delete(e.pointerId);
    if (twoFinger.pointers.size === 0) twoFinger.fired = false;
  };
  canvasEl.addEventListener('pointerup', release);
  canvasEl.addEventListener('pointercancel', release);
}

/* ============================================================
 * 颜色分配（每帧调用，仅在已连接时生效）
 * · 颜色从 30 色调色板中取第一个空闲色（确定性规则）；
 * · 冲突解决：两台同时拿到同色时，玩家 ID 字典序小者保留、大者让位
 *   重选——所有设备收敛到同一结果，不依赖随机；
 * · 比赛中冻结：参与者一旦开赛颜色不再变化（保证同一局颜色/编号稳定），
 *   观战者仍可正常解决冲突；
 * · 出生位置不再与颜色绑定：初始站在地图中央，开赛前由基地分配落位。
 * ============================================================ */
function ensureMyColor() {
  if (!isConnected()) return;
  const myId = getMyId();
  const gs = window.guests || [];
  const myColor = typeof me.color === 'number' ? me.color : -1;

  // 比赛中冻结参与者的颜色（保证同一局内颜色/编号稳定）
  if (gameIsRunning() && myColor >= 0 && amIParticipant()) return;

  // 已有颜色且不冲突 → 不动（冲突 = 与其他真人同色，或与已预留的 ROBOT 颜色撞车）
  if (myColor >= 0 && myColor < PALETTE.length) {
    const clash = gs.find(g => g.color === myColor && String(g.id) > myId);
    const robotClash = robotColorReserved() && myColor >= 2 && myColor <= robotCount() + 1;
    if (!clash && !robotClash) return;
  }

  // 新玩家分配 / 冲突让位：找第一个空闲颜色（未分配 -1 和越界值不算占用）
  const used = new Set();
  for (const g of gs) {
    if (typeof g.color === 'number' && g.color >= 0 && g.color < PALETTE.length) {
      used.add(g.color);
    }
  }
  // ROBOT 补位时为其预留颜色（P3..P9），保证真人（P1/P2）与 ROBOT 编号不冲突
  if (robotColorReserved()) {
    for (let k = 1; k <= robotCount(); k++) used.add(k + 1);
  }
  let idx = 0;
  while (used.has(idx) && idx < PALETTE.length) idx++;
  idx = idx % PALETTE.length;

  me.color = idx;
  // 位置与基地不再在这里设置：新玩家站在地图中央等待，开赛前由
  // shared.game.bases 统一落位（applyMyBase）。
}

/* ============================================================
 * 摄像机与视觉坐标 —— Camera Follow（只跟随自己的角色 me）
 * 逻辑坐标 me.x/me.y 保持整数格（占地/拾取/抢夺/交付的判断基础）；
 * 视觉坐标 gameState.render 用指数平滑追赶目标格：
 *   render += (target - render) * (1 - e^(-k·dt))
 * 基于 deltaTime，与帧率无关；k=16 时约 145ms 收敛 90%（120–160ms
 * 目标区间），ease-out 缓动，连续移动自然衔接、无逐格停顿。
 * 摄像机跟随视觉坐标（不是整数格），同样用指数平滑 + deltaTime；
 * 收敛速率比视觉坐标更快（k=24 ≈ 96ms 收敛 90%），紧贴玩家、没有
 * “慢慢追”的滞后感；连续移动时稳态滞后 ≈ v/k（约 9px，不到 1/4 格）。
 * 目标先经 clampCam 按地图边界钳制 → 摄像机永不越界、不出空地
 * （画布宽于地图时水平居中，高于地图时垂直居中，各种屏幕比例自适应）。
 * 落位 / 换局 / 重生（setup / applyMyBase / resetMyPlayer）调用
 * snapCameraToPlayer() 让摄像机立即到位，不跨图滑行。
 * 其他玩家的位置同样在本地插值（网络只发逻辑坐标，不发视觉坐标）。
 * ============================================================ */
function frameDelta() {
  // p5 的 deltaTime（毫秒），钳制上限避免切后台回来时的大跳变
  return Math.min((typeof deltaTime === 'number' && deltaTime > 0 ? deltaTime : 16.7), 50) / 1000;
}

function smoothStep(cur, target, k, dt) {
  return cur + (target - cur) * (1 - Math.exp(-k * dt));
}

/* 每帧：本机角色 + 所有 guests 的视觉坐标向逻辑格平滑追赶 */
function updateRender(dt) {
  const tx = (me.x + 0.5) * CELL;
  const ty = (me.y + 0.5) * CELL;
  gameState.render.x = smoothStep(gameState.render.x, tx, MOVE_SMOOTH_K, dt);
  gameState.render.y = smoothStep(gameState.render.y, ty, MOVE_SMOOTH_K, dt);

  const gs = window.guests || [];
  for (const g of gs) {
    if (typeof g.rx !== 'number' || typeof g.ry !== 'number') {
      g.rx = (g.x + 0.5) * CELL;
      g.ry = (g.y + 0.5) * CELL;
      continue;
    }
    g.rx = smoothStep(g.rx, (g.x + 0.5) * CELL, MOVE_SMOOTH_K, dt);
    g.ry = smoothStep(g.ry, (g.y + 0.5) * CELL, MOVE_SMOOTH_K, dt);
  }
}

function clampCam(tx, ty) {
  return {
    x: WORLD_W <= width  ? (WORLD_W - width)  / 2 : constrain(tx, 0, WORLD_W - width),
    y: WORLD_H <= height ? (WORLD_H - height) / 2 : constrain(ty, 0, WORLD_H - height)
  };
}

function camTarget() {
  return {
    x: gameState.render.x - width / 2,
    y: gameState.render.y - height / 2
  };
}

function updateCamera(dt) {
  const cam = gameState.camera;
  const t = clampCam(camTarget().x, camTarget().y);
  cam.x = smoothStep(cam.x, t.x, CAM_SMOOTH_K, dt);   // 平滑跟随视觉坐标
  cam.y = smoothStep(cam.y, t.y, CAM_SMOOTH_K, dt);
}

/* 摄像机立即落到玩家视觉位置（按地图边界钳制）：
 * 用于初始落位 / 基地落位 / 换局重生——摄像机不跨图滑行。 */
function snapCameraToPlayer() {
  const t = clampCam(camTarget().x, camTarget().y);
  gameState.camera.x = t.x;
  gameState.camera.y = t.y;
}

/* ============================================================
 * 倾斜传感器 —— 自动授权 / 自动校准 / 死区 / 定间隔移动
 * · 无需 CALIBRATE 按钮：首次读到传感器数据即以当前握持角度作为
 *   中立角自动校准（不会产生突然移动）；
 * · iOS 需要授权的设备：在用户点击 JOIN / READY 的用户手势里自动
 *   调用 requestPermission()（只自动请求一次，不反复弹出）；
 *   被拒绝后，再次点击 READY 会作为“重新授权入口”重试；
 * · 权限失败不影响 JOIN / 联机 / 滑动操作。
 * ============================================================ */
function needsSensorPermission() {
  return (
    typeof DeviceOrientationEvent !== 'undefined' &&
    typeof DeviceOrientationEvent.requestPermission === 'function'
  );
}

// 当前屏幕方向：0 竖屏，90 / -90 横屏
function screenAngle() {
  if (window.screen && screen.orientation && typeof screen.orientation.angle === 'number') {
    return screen.orientation.angle;
  }
  return typeof window.orientation === 'number' ? window.orientation : 0;
}

function onDeviceOrientation(e) {
  const g = e.gamma, b = e.beta;
  if (g == null || b == null || isNaN(g) || isNaN(b)) return;

  const angle = Math.abs(screenAngle());
  const tilt = (angle === 90 || angle === 270) ? -b : g;  // 横屏时轴对调（降级）

  const first = sensors.latest == null;
  sensors.latest = tilt * TILT_SIGN;
  sensors.available = true;

  // 首次读数（或授权后等待数据）→ 以当前握持角度自动校准：
  // 校准瞬间绝不会触发移动（下一帧方向按新中立角重算，自动归零）
  if (first || sensors.pendingCalibrate) {
    sensors.pendingCalibrate = false;
    sensors.neutral = sensors.latest;
    sensors.calibrated = true;
  }
}

/* 以当前姿态自动校准（仅内部调用） */
function autoCalibrate() {
  if (sensors.latest != null) {
    sensors.neutral = sensors.latest;
    sensors.calibrated = true;
  } else {
    sensors.pendingCalibrate = true;   // 还没数据：等第一条读数到达再校准
  }
}

function requestMotionPermission() {
  try {
    DeviceOrientationEvent.requestPermission()
      .then((state) => {
        if (state === 'granted') {
          sensors.denied = false;
          autoCalibrate();
          flashStatus('Motion Access Allowed', 2000);
        } else {
          sensors.denied = true;
          flashStatus('Motion Access Denied', 3000);
        }
      })
      .catch(() => {
        sensors.denied = true;
        flashStatus('Motion Access Denied', 3000);
      });
  } catch (err) {
    sensors.permissionAsked = false;   // 异常：保留下次手势再试的机会
  }
}

/* 在用户手势（JOIN / READY 点击）内调用：
 * · 首次：自动请求授权（只自动请求一次，绝不反复弹出）；
 * · 已被拒绝：用户主动点击 READY 即“重新授权入口”（iOS 若系统层面
 *   已永久拒绝，重复调用会直接返回 denied，需用户在系统设置里开启）。 */
function ensureMotionPermission() {
  if (debugState.mode) return;
  if (!needsSensorPermission()) return;   // Android/桌面：无需授权，直接监听
  if (!sensors.permissionAsked) {
    sensors.permissionAsked = true;
    requestMotionPermission();
  } else if (sensors.denied) {
    requestMotionPermission();
  }
}

/* ============================================================
 * 移动协调器 —— 水平（倾斜）+ 纵向（按住滑动）双轴输入
 * · 两个方向独立判定、独立冷却；当两轴同时激活时每轴间隔翻倍，
 *   总步频与单轴完全一致 —— 斜向移动不会比直线移动快（无异常加速）；
 * · 每帧至多执行一步移动：两轴同时到点时交替执行，杜绝同帧双动/跳格；
 * · 方向从 0 → ±1（越过死区/滑动阈值）立即走一格，之后按间隔连续走，
 *   回到中立立即停止；所有移动仍经 moveMe 逐格执行，
 *   占地 / Object 拾取 / 交付 / 顶墙判定全部保留；
 * · 携带 Object 时：每轴间隔改用 CARRY_TILT_INTERVAL（270ms），
 *   且 moveMe 内部 250ms 全局闸门继续生效 —— 双轴同时输入也无法绕过减速。
 * ============================================================ */
const moveInput = {
  hDir: 0,       // 当前水平方向：-1 左 / 0 停 / 1 右
  vDir: 0,       // 当前纵向方向：-1 上 / 0 停 / 1 下
  hLastAt: 0,    // 上次水平移动时刻（millis）
  vLastAt: 0,    // 上次纵向移动时刻（millis）
  lastAxis: 'v'  // 同帧双就绪时的交替顺序
};

/* 当前单轴移动间隔：双轴同时激活时翻倍（总步频不变，避免斜向加速）；
 * 携带 Object 时使用 CARRY_TILT_INTERVAL 减速 */
function moveInterval() {
  const base = me.carryingObject ? CARRY_TILT_INTERVAL : TILT_INTERVAL;
  return (moveInput.hDir !== 0 && moveInput.vDir !== 0) ? base * 2 : base;
}

/* 方向刚越过阈值时的「立即走一格」脉冲：按最大间隔（双轴模式的 2×base）
 * 回拨冷却，保证无论单轴/双轴都立即就绪 */
function pulseInterval() {
  return (me.carryingObject ? CARRY_TILT_INTERVAL : TILT_INTERVAL) * 2;
}

/* 执行一步移动（记录时间，交给 moveMe 逐格执行），并把另一轴的
 * 到点时间与本次移动对齐：若另一轴也激活且将在半个周期内到点，
 * 顺延到本步后半个周期 —— 双轴均匀交替，节奏平滑、总步频不变、
 * 不会出现两轴几乎同时走格造成的停顿-爆发节奏或异常加速 */
function moveStep(axis, now) {
  moveInput.lastAxis = axis;
  if (axis === 'h') {
    moveInput.hLastAt = now;
    moveMe(moveInput.hDir, 0);
  } else {
    moveInput.vLastAt = now;
    moveMe(0, moveInput.vDir);
  }
  const other = axis === 'h' ? 'v' : 'h';
  const otherOn = other === 'h' ? moveInput.hDir !== 0 : moveInput.vDir !== 0;
  if (!otherOn) return;
  const half = Math.floor(moveInterval() / 2);          // 双轴模式间隔的一半（单轴 base 值）
  const otherLast = other === 'h' ? moveInput.hLastAt : moveInput.vLastAt;
  if (otherLast < now - half) {                          // 另一轴将在 now+half 之前到点 → 顺延
    if (other === 'h') moveInput.hLastAt = now - half;
    else moveInput.vLastAt = now - half;
  }
}

// 每帧调用：解析双轴输入方向，协调频率后逐格移动
function updateMovement() {
  // ── 水平方向（倾斜传感器） ──
  let hDir = 0;
  if (!isSpectator() && sensors.calibrated && sensors.latest != null) {
    const d = sensors.latest - sensors.neutral;
    hDir = d > TILT_DEADZONE ? 1 : d < -TILT_DEADZONE ? -1 : 0;
  }
  if (hDir !== moveInput.hDir) {
    moveInput.hDir = hDir;
    if (hDir !== 0) moveInput.hLastAt = millis() - pulseInterval();   // 越过死区：立即走一格
  }

  // ── 纵向方向（按住滑动：swipeHold 由 bindSwipe 维护） ──
  const vDir = (!isSpectator() && swipeHold.active && swipeHold.committed) ? swipeHold.dir : 0;
  if (vDir !== moveInput.vDir) {
    moveInput.vDir = vDir;
    if (vDir !== 0) moveInput.vLastAt = millis() - pulseInterval();   // 刚越过阈值：立即走一格
  }

  // ── 执行：每帧至多一步（两轴同时就绪 → 交替，另一轴顺延到下一帧） ──
  if (moveInput.hDir === 0 && moveInput.vDir === 0) return;
  const now = millis();
  const int = moveInterval();
  const hReady = moveInput.hDir !== 0 && now - moveInput.hLastAt >= int;
  const vReady = moveInput.vDir !== 0 && now - moveInput.vLastAt >= int;
  if (hReady && vReady) {
    moveStep(moveInput.lastAxis === 'h' ? 'v' : 'h', now);
  } else if (hReady) {
    moveStep('h', now);
  } else if (vReady) {
    moveStep('v', now);
  }
}

// 尽力锁定竖屏；不支持则静默忽略（布局本身自适应）
function tryLockPortrait() {
  try {
    if (screen.orientation && screen.orientation.lock) {
      screen.orientation.lock('portrait').catch(() => {});
    }
  } catch (err) { /* 忽略 */ }
}

/* ============================================================
 * 渲染 —— 只负责画，不负责改数据
 * 地砖风格：中性商务灰 + 轻微倒角（顶部/左侧高光、底部/右侧阴影）
 * + 3–5px 圆角 + 1px 间隙。被占领的地砖保持同一套倒角，仅底色换成
 * 玩家的调和色；所有权变化时做 150ms 颜色过渡（纯视觉，不触碰
 * 共享状态，不影响同步）。
 * 视觉特效（纯本地渲染，不进同步状态）：占领时同色扩散圈、
 * 交付时粒子爆发 + “+30” 浮动数字、基地多层柔边光晕（呼吸）。
 * ============================================================ */

/* 每格领地易主的视觉过渡状态（key → {from,to,t0,dur}） */
const cellVisual = {
  lastOwner: new Map(),
  trans: new Map()
};

/* 视觉特效队列（纯本地渲染，不进同步状态）：
 * rings = 占领扩散圈；bursts = 交付粒子；floats = 浮动 “+30” */
const fx = {
  rings: [],    // { x, y, col:[r,g,b], t0 }
  bursts: [],   // { x, y, col:[r,g,b], t0 }
  floats: []    // { x, y, text, col:[r,g,b], t0 }
};

function cellVisualColor(x, y, ownerId, target) {
  const key = x + ',' + y;
  const lastO = cellVisual.lastOwner.get(key);
  const now = millis();
  const t = cellVisual.trans.get(key);

  // 所有权变化 → 从当前显示色过渡到目标色（easeOutQuad，150ms）
  if (lastO !== ownerId) {
    const from = (t && t.to) ? t.to : target;
    cellVisual.trans.set(key, { from: from, to: target, t0: now, dur: CELL_TAKE_MS });
    cellVisual.lastOwner.set(key, ownerId);
    // 占领扩散特效：易主到新主人时播同色扩散圈。
    // lastO === undefined 表示首次观测（中途加入/重载）→ 不播，
    // 避免整张已有地图瞬间爆一圈特效。
    if (ownerId && lastO !== undefined) {
      const idx = colorIdxOfPlayer(ownerId);
      if (idx >= 0) {
        fx.rings.push({ x: x, y: y, col: PALETTE[((idx % PALETTE.length) + PALETTE.length) % PALETTE.length], t0: now });
        if (fx.rings.length > 64) fx.rings.shift();
      }
    }
    return from;
  }

  if (!t) return target;
  const k = constrain((now - t.t0) / t.dur, 0, 1);
  if (k >= 1) {
    cellVisual.trans.delete(key);
    return target;
  }
  const e = 1 - (1 - k) * (1 - k);
  return [
    t.from[0] + (t.to[0] - t.from[0]) * e,
    t.from[1] + (t.to[1] - t.from[1]) * e,
    t.from[2] + (t.to[2] - t.from[2]) * e
  ];
}

function drawTiles() {
  // 视口剔除：52×52 的大图只绘制可见范围（外扩 2 格防边缘闪动），
  // 帧率与 24×24 时保持一致；可见格的绘制逻辑/视觉完全不变，
  // 领地易主过渡（cellVisualColor）在格子重新可见时照常生效。
  // 可见世界范围先按地图边界夹紧，再换算成格子区间 ——
  // 地图比画布窄（整图可见）时覆盖全部格子，不丢边缘。
  const cam = gameState.camera;
  const vx0 = Math.max(0, cam.x), vx1 = Math.min(WORLD_W, cam.x + width);
  const vy0 = Math.max(0, cam.y), vy1 = Math.min(WORLD_H, cam.y + height);
  const x0 = Math.max(0, Math.floor(vx0 / CELL) - 2);
  const y0 = Math.max(0, Math.floor(vy0 / CELL) - 2);
  const x1 = Math.min(GRID - 1, Math.ceil(vx1 / CELL) + 2);
  const y1 = Math.min(GRID - 1, Math.ceil(vy1 / CELL) + 2);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const cell = cellOwner(x, y);
      // 被占领格使用“主人当前颜色”（而非 cell.c 快照），保证颜色重分配后
      // 地砖、角色、基地、结算全部一致
      const ownerColorIdx = cell ? colorIdxOfPlayer(cell.o) : -1;
      const target = (cell && ownerColorIdx >= 0)
        ? tileColorOfIdx(ownerColorIdx)
        : NEUTRAL_TILE;
      const col = cellVisualColor(x, y, cell ? cell.o : null, target);
      drawTileBevel(x * CELL + 1, y * CELL + 1, CELL - 2, CELL - 2, col, TILE_R);
    }
  }
}

/* 单块倒角地砖：底色 + 上/左高光 + 下/右阴影 + 细边框 + 圆角 */
function drawTileBevel(x, y, w, h, col, r) {
  noStroke();
  fill(col[0], col[1], col[2]);
  rect(x, y, w, h, r);

  // 顶部高光
  fill(255, 255, 255, 26);
  rect(x + 1, y + 1, w - 2, h * 0.18, r - 1, r - 1, 0, 0);
  // 左侧高光
  fill(255, 255, 255, 13);
  rect(x + 1, y + 1, w * 0.18, h - 2, r - 1, 0, 0, r - 1);
  // 底部阴影
  fill(0, 0, 0, 34);
  rect(x + 1, y + h - 1 - h * 0.18, w - 2, h * 0.18, 0, 0, r - 1, r - 1);
  // 右侧阴影
  fill(0, 0, 0, 20);
  rect(x + w - 1 - w * 0.18, y + 1, w * 0.18, h - 2, 0, r - 1, r - 1, 0);

  // 细边框
  noFill();
  stroke(TILE_BORDER[0], TILE_BORDER[1], TILE_BORDER[2], 120);
  strokeWeight(1);
  rect(x + 0.5, y + 0.5, w - 1, h - 1, r);
  noStroke();
}

function drawBorder() {
  noFill();
  stroke(255, 255, 255, 60);
  strokeWeight(2);
  rect(0.5, 0.5, WORLD_W - 1, WORLD_H - 1);
}

/* ============================================================
 * 视觉特效（纯本地渲染，不同步）
 * ============================================================ */

/* 占领扩散：格子上同色光晕 + 向外扩散的圆角描边（450ms 淡出） */
function drawCaptureRings() {
  const now = millis();
  for (let i = fx.rings.length - 1; i >= 0; i--) {
    const r = fx.rings[i];
    const age = now - r.t0;
    if (age > 450) { fx.rings.splice(i, 1); continue; }
    const k = age / 450;
    const cx = (r.x + 0.5) * CELL;
    const cy = (r.y + 0.5) * CELL;
    // 内层同色光晕
    noStroke();
    fill(r.col[0], r.col[1], r.col[2], 70 * (1 - k));
    rect(cx - CELL * 0.32, cy - CELL * 0.32, CELL * 0.64, CELL * 0.64, 8);
    // 向外扩散的描边
    noFill();
    stroke(r.col[0], r.col[1], r.col[2], 200 * (1 - k));
    strokeWeight(2.5 * (1 - k) + 0.5);
    const s = CELL * (0.45 + k * 1.0);
    rect(cx - s / 2, cy - s / 2, s, s, 10);
    noStroke();
  }
}

/* 每帧检测 Object 状态跃迁到 delivered → 在交付者的基地播放
 * 粒子爆发 + “+30” 浮动数字。所有设备按同一规则看到交付特效
 * （位置 = 交付者基地 6 格中心），无需额外同步。 */
let lastObjStates = null;
function watchDeliveries() {
  const objs = window.shared.objects || {};
  if (!lastObjStates) lastObjStates = {};
  for (const k in objs) {
    const o = objs[k];
    const cur = o ? o.state : null;
    const prev = lastObjStates[k];
    if (cur === 'delivered' && prev !== 'delivered') {
      spawnDeliverFx(o.by);
    }
    lastObjStates[k] = cur;
  }
  // 清理不在布局里的陈旧记录
  for (const k in lastObjStates) {
    if (!(k in objs)) delete lastObjStates[k];
  }
}

function spawnDeliverFx(byId) {
  if (!byId) return;
  const g = window.shared.game;
  const bases = (g && g.bases && typeof g.bases === 'object') ? g.bases : null;
  const b = bases ? bases[byId] : null;
  let bx, by;
  if (b && typeof b.x === 'number' && typeof b.y === 'number') {
    bx = b.x; by = b.y;
  } else if (String(byId) === myOwnerId() && me.baseX != null) {
    bx = me.baseX; by = me.baseY;
  } else {
    const gs = window.guests || [];
    const gt = gs.find((gg) => String(gg.id) === String(byId));
    if (!gt || gt.baseX == null || gt.baseY == null) return;
    bx = gt.baseX; by = gt.baseY;
  }
  const center = cellsCenterPx(baseCellsFor({ x: bx, y: by }))
    || { x: (bx + 0.5) * CELL, y: (by + 0.5) * CELL };
  const idx = colorIdxOfPlayer(byId);
  const col = idx >= 0
    ? PALETTE[((idx % PALETTE.length) + PALETTE.length) % PALETTE.length]
    : [255, 209, 102];
  fx.bursts.push({ x: center.x, y: center.y, col: col, t0: millis() });
  fx.floats.push({ x: center.x, y: center.y - CELL * 0.5, text: '+30', col: col, t0: millis() });
  if (fx.bursts.length > 16) fx.bursts.shift();
  if (fx.floats.length > 16) fx.floats.shift();
}

/* 交付特效：中心闪光 + 向四周飞散的同色粒子（900ms）+ 上浮 “+30”（1100ms） */
function drawDeliverFx() {
  const now = millis();
  for (let i = fx.bursts.length - 1; i >= 0; i--) {
    const b = fx.bursts[i];
    const age = now - b.t0;
    if (age > 900) { fx.bursts.splice(i, 1); continue; }
    const k = age / 900;
    // 中心闪光
    const flash = Math.sin(Math.min(k * 1.6, 1) * PI);
    noStroke();
    fill(255, 255, 210, 150 * flash);
    circle(b.x, b.y, CELL * 0.8 * (1 + k * 0.6));
    // 向四周飞散的同色粒子
    for (let p = 0; p < 12; p++) {
      const ang = (p / 12) * TWO_PI + i * 0.7;
      const dist = CELL * (0.25 + k * 1.15);
      const px = b.x + Math.cos(ang) * dist;
      const py = b.y + Math.sin(ang) * dist;
      fill(b.col[0], b.col[1], b.col[2], 230 * (1 - k));
      circle(px, py, Math.max(1.5, 5.5 * (1 - k)));
    }
  }
  for (let i = fx.floats.length - 1; i >= 0; i--) {
    const f = fx.floats[i];
    const age = now - f.t0;
    if (age > 1100) { fx.floats.splice(i, 1); continue; }
    const k = age / 1100;
    const y = f.y - k * CELL * 0.95;
    const a = k < 0.7 ? 1 : 1 - (k - 0.7) / 0.3;
    textAlign(CENTER, CENTER);
    textSize(24);
    noStroke();
    fill(0, 0, 0, 160 * a);
    text(f.text, f.x + 1.5, y + 1.5);
    fill(f.col[0], f.col[1], f.col[2], 255 * a);
    text(f.text, f.x, y);
  }
}

/* 地面上的 Object（state = ground 才画）：Emoji 泡泡
 * · 统一金色强调：半透明深色泡泡 + 亮色边框 + 缓慢呼吸光晕；
 * · 轻微上下浮动，一眼区别于普通灰色地砖；
 * · Emoji 兼容性：p5 的 text() 走 canvas fillText，iPhone Safari 与
 *   Android Chrome 均自带彩色 Emoji 字体，可正常渲染。兜底：泡泡本体
 *   仍清晰标记物品位置，反馈文案中也带 Object ID。 */
function drawObjects() {
  const objs = gameObjects();
  for (const o of objs) {
    const st = window.shared.objects && window.shared.objects[o.id];
    if (!st || st.state !== 'ground') continue;   // 被携带 / 已交付的不画在地上

    const cx = o.x * CELL + CELL / 2;
    const cy = o.y * CELL + CELL / 2;
    // 轻微上下浮动 + 呼吸（相位按 id 错开，精致克制）
    const phase = (parseInt(String(o.id).slice(1), 10) || 1) * 1.7;
    const floatY = Math.sin(millis() / 340 + phase) * CELL * 0.07;
    drawEmojiBubble(objectEmoji(o.id), cx, cy + floatY, CELL * 0.7, millis(), phase);
  }
}

/* Emoji 泡泡：半透明深色圆底 + 金色亮边 + 缓慢呼吸光晕。size 为泡泡直径。 */
function drawEmojiBubble(emoji, cx, cy, size, now, phase) {
  const breathe = 1 + 0.045 * Math.sin((now || millis()) / 900 + (phase || 0));
  const r = (size * breathe) / 2;

  // 外层光晕（呼吸）
  noStroke();
  fill(255, 209, 102, 34 * (0.6 + 0.4 * Math.sin((now || millis()) / 900 + (phase || 0))));
  circle(cx, cy, size * 1.22 * breathe);

  // 泡泡主体：半透明深色
  fill(24, 28, 36, 215);
  circle(cx, cy, size * breathe);

  // 金色亮边
  noFill();
  stroke(255, 209, 102, 200);
  strokeWeight(2);
  circle(cx, cy, size * breathe);
  noStroke();

  // 顶部高光（泡泡质感）
  fill(255, 255, 255, 26);
  circle(cx - r * 0.3, cy - r * 0.35, r * 0.55);

  // Emoji
  const ch = (typeof emoji === 'string' && emoji.length > 0) ? emoji : '?';
  textAlign(CENTER, CENTER);
  textSize(size * 0.58);
  fill(255);
  text(ch, cx, cy + size * 0.02);
}

/* 各玩家基地渲染：6 格着色 + 发光 + 呼吸动画。
 * · 平时：所有基地正常呼吸发光；
 * · 我携带 Object 时：自己的基地进一步高亮（更快呼吸 + 更亮光晕 +
 *   地砖提亮 + 白色描边），其他玩家基地压暗，避免画面杂乱；
 * · 基地位置来自共享状态 shared.game.bases（与颜色解耦），颜色取该
 *   玩家当前代表色；无 bases 时退回 me / guests 的 baseX/baseY 锚点。 */
function drawBases() {
  const g = window.shared.game;
  const bases = (g && g.bases && typeof g.bases === 'object' && Object.keys(g.bases).length > 0) ? g.bases : null;
  const mineCarrying = !!me.carryingObject;

  if (bases) {
    for (const id of Object.keys(bases)) {
      const b = bases[id];
      if (!b || typeof b.x !== 'number' || typeof b.y !== 'number') continue;
      const idx = colorIdxOfPlayer(id);
      if (idx < 0) continue;   // 颜色快照缺失（极早的连接瞬间）不画
      drawBaseBlock(baseCellsFor(b), idx, String(id) === myOwnerId(), mineCarrying);
    }
    return;
  }
  // 兜底（无共享基地的旧状态 / 单机 / 诊断）
  if (me.baseX != null && me.baseY != null && typeof me.color === 'number' && me.color >= 0) {
    drawBaseBlock(baseCellsFor({ x: me.baseX, y: me.baseY }), me.color, true, mineCarrying);
  }
  const gs = window.guests || [];
  for (const gt of gs) {
    if (typeof gt.color !== 'number' || gt.color < 0) continue;
    if (gt.baseX == null || gt.baseY == null) continue;
    drawBaseBlock(baseCellsFor({ x: gt.baseX, y: gt.baseY }), gt.color, false, mineCarrying);
  }
}

/* 单个基地块：光晕（两层、呼吸）+ 6 格倒角地砖 + 高亮描边 */
function drawBaseBlock(cells, colorIdx, isSelf, mineCarrying) {
  if (!cells || cells.length === 0) return;
  const baseCol = (typeof colorIdx === 'number' && colorIdx >= 0)
    ? tileColorOfIdx(colorIdx) : NEUTRAL_TILE;

  // 包围盒（世界像素）
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of cells) {
    if (c.x < x0) x0 = c.x;
    if (c.x > x1) x1 = c.x;
    if (c.y < y0) y0 = c.y;
    if (c.y > y1) y1 = c.y;
  }
  const bx = x0 * CELL, by = y0 * CELL;
  const bw = (x1 - x0 + 1) * CELL, bh = (y1 - y0 + 1) * CELL;

  // 呼吸相位按颜色错开，避免所有基地同步闪烁
  const idx = (typeof colorIdx === 'number' && colorIdx >= 0)
    ? ((colorIdx % PALETTE.length) + PALETTE.length) % PALETTE.length : 0;
  const now = millis();
  const pulse = 0.5 + 0.5 * Math.sin(now / 650 + (idx + 1) * 1.3);

  // 高亮 / 压暗参数
  let glowA, tileCol, edgeStroke = null;
  if (mineCarrying) {
    if (isSelf) {
      // 自己基地：进一步高亮 —— 更快呼吸 + 更亮光晕 + 地砖提亮
      const p2 = 0.5 + 0.5 * Math.sin(now / 320 + (idx + 1) * 1.3);
      glowA = 46 + 62 * p2;
      tileCol = brighten(baseCol, 0.28);
      edgeStroke = 110 + 100 * p2;
    } else {
      // 其他基地：压暗，保持较低亮度
      glowA = 6 + 6 * pulse;
      tileCol = darken(baseCol, 0.34);
    }
  } else {
    // 平时：所有基地正常呼吸发光
    glowA = 22 + 26 * pulse;
    tileCol = baseCol;
  }

  // 光晕：多层嵌套柔边（从外向内逐层加深，模拟高斯衰减）——
  // 避免单层硬边缘直接卡在相邻格子一半的位置
  noStroke();
  const glowLayers = [
    { pad: CELL * 1.25, r: 28, a: 0.10 },
    { pad: CELL * 1.00, r: 24, a: 0.16 },
    { pad: CELL * 0.72, r: 18, a: 0.26 },
    { pad: CELL * 0.44, r: 12, a: 0.42 },
    { pad: CELL * 0.22, r: 8,  a: 0.60 }
  ];
  for (const L of glowLayers) {
    fill(baseCol[0], baseCol[1], baseCol[2], glowA * L.a);
    rect(bx - L.pad, by - L.pad, bw + L.pad * 2, bh + L.pad * 2, L.r);
  }

  // 6 格地砖（与普通地砖一致的倒角风格）
  for (const c of cells) {
    drawTileBevel(c.x * CELL + 1, c.y * CELL + 1, CELL - 2, CELL - 2, tileCol, TILE_R);
  }

  // 自己基地携带时加白色描边（进一步高亮）
  if (edgeStroke != null) {
    noFill();
    stroke(255, 255, 255, edgeStroke);
    strokeWeight(2);
    rect(bx - 2, by - 2, bw + 3, bh + 3, 8);
    noStroke();
  }
}

/* 颜色提亮 / 压暗（0~1 强度），返回 [r,g,b] 数组 */
function brighten(col, amt) {
  return col.map((c) => Math.min(255, Math.round(c + (255 - c) * amt)));
}
function darken(col, amt) {
  return col.map((c) => Math.round(c * (1 - amt)));
}

function colorOf(i) {
  return PALETTE[typeof i === 'number' && i >= 0 && i < PALETTE.length ? i : 0];
}

/* ============================================================
 * 角色贴图渲染 —— 三张像素小人共用，身体染成各自的玩家色
 *   · loadCharacterImages()（setup 内异步加载，成功/失败回调，
 *     绝不阻塞启动；失败退回彩色圆形兜底）；
 *   · charImageFor() 按 (pose, 颜色) 缓存染好的副本：只替换身体标记色
 *     CHAR_BODY，黑描边 / 白脸 / 透明背景原样保留；染色失败返回 null
 *     （画布被污染等），同样退回圆形兜底；
 *   · 朝向（纯视觉，不动任何同步数据）：按视觉坐标横向位移判断——
 *     左移 walk_left、右移 walk_right、上下/静止 idle；
 *   · noSmooth()（setup 内）→ 最近邻采样，保持像素风锐利。
 * ============================================================ */

/* 指定朝向 + 玩家颜色下标的角色贴图（缓存；底图缺失/未加载完/染色失败 → null） */
function charImageFor(pose, colorIdx) {
  const base = pose === 'left' ? charImgLeft : (pose === 'right' ? charImgRight : charImgIdle);
  if (!base || !base.width) return null;
  const idx = ((colorIdx % PALETTE.length) + PALETTE.length) % PALETTE.length;
  const key = pose + ':' + idx;
  let img = charTintCache.get(key);
  if (img) return img;
  try {
    img = base.get();          // 复制副本染色，不改动加载的底图
    img.loadPixels();
    const p = img.pixels;
    const col = PALETTE[idx];
    for (let i = 0; i < p.length; i += 4) {
      if (p[i + 3] < 128) continue;   // 透明背景保持透明
      if (p[i] === CHAR_BODY[0] && p[i + 1] === CHAR_BODY[1] && p[i + 2] === CHAR_BODY[2]) {
        p[i] = col[0]; p[i + 1] = col[1]; p[i + 2] = col[2];   // 身体 → 玩家色
      }
    }
    img.updatePixels();
  } catch (e) {
    // 像素读取失败（如画布被污染）：返回 null → 退回圆形兜底，绝不让 draw() 崩溃
    if (typeof console !== 'undefined') console.warn('[characters] tint failed · circle fallback', e);
    return null;
  }
  charTintCache.set(key, img);
  return img;
}

/* 本机角色朝向：按视觉坐标横向位移判断（不动任何游戏逻辑） */
function selfPose() {
  const dx = gameState.render.x - lastSelfRender.x;
  lastSelfRender.x = gameState.render.x;
  lastSelfRender.y = gameState.render.y;
  if (dx < -CHAR_POSE_EPS) return 'left';
  if (dx > CHAR_POSE_EPS) return 'right';
  return 'idle';
}

// 渲染自己（me）+ 所有在线玩家（guests，由 net.js 自动维护）
// 全部使用视觉坐标（本机 gameState.render，guests 的 g.rx/g.ry）
function drawPlayers() {
  drawOnePlayer(
    gameState.render.x, gameState.render.y,
    colorOf(me.color), me.carryingObject, me.color, true, selfPose()
  );

  const gs = window.guests || [];
  for (const g of gs) {
    // 新玩家还没完成颜色分配（color 仍为 -1）时不画，避免灰圈闪烁
    if (typeof g.color !== 'number' || g.color < 0) continue;
    if (typeof g.rx !== 'number') { g.rx = (g.x + 0.5) * CELL; g.ry = (g.y + 0.5) * CELL; }
    // 朝向（纯视觉）：按该玩家视觉坐标横向位移判断（g.px 为本机字段，不进同步）
    const gdx = g.rx - (typeof g.px === 'number' ? g.px : g.rx);
    g.px = g.rx;
    const pose = gdx < -CHAR_POSE_EPS ? 'left' : (gdx > CHAR_POSE_EPS ? 'right' : 'idle');
    drawOnePlayer(g.rx, g.ry, colorOf(g.color), g.carryingObject, g.color, false, pose);
  }
}

function drawOnePlayer(cx, cy, col, objId, colorIdx, isSelf, pose) {
  // 影子
  noStroke();
  fill(0, 0, 0, 60);
  ellipse(cx, cy + CELL * 0.3, CELL * 0.72, CELL * 0.26);

  // 角色：像素小人贴图（身体染成玩家色；贴图缺失/未加载完时退回彩色圆形）
  const charImg = charImageFor(pose || 'idle', colorIdx);
  if (charImg) {
    imageMode(CENTER);
    image(charImg, cx, cy + CHAR_FEET_OFFSET, CHAR_SIZE, CHAR_SIZE);
  } else {
    fill(col);
    stroke(255, 255, 255, isSelf ? 255 : 180);
    strokeWeight(isSelf ? 3 : 2);
    circle(cx, cy, CELL * 0.66);
  }

  // 携带 Object 的高亮光环：金色脉冲圈 + 向外扩散的波纹（全体玩家可见，
  // 明确标示该玩家处于可以被 Steal 的状态）
  if (objId) {
    const t = millis() / 1000;
    const hp = 0.5 + 0.5 * Math.sin(t * 6);
    noFill();
    stroke(255, 209, 102, 90 + 110 * hp);
    strokeWeight(3);
    circle(cx, cy, CELL * (0.74 + 0.05 * hp));
    const rip = (t % 1.1) / 1.1;
    stroke(255, 209, 102, 150 * (1 - rip));
    strokeWeight(2);
    circle(cx, cy, CELL * (0.8 + rip * 0.75));
    noStroke();
  }

  // 编号徽章（30 人颜色相近时仍可区分，编号 = 颜色下标 + 1）
  const num = String(((colorIdx % PALETTE.length) + PALETTE.length) % PALETTE.length + 1);
  noStroke();
  fill(255);
  circle(cx + CELL * 0.22, cy - CELL * 0.22, 15);
  fill(30, 30, 42);
  textSize(9);
  textAlign(CENTER, CENTER);
  text(num, cx + CELL * 0.22, cy - CELL * 0.22 + 0.5);

  // 自己头顶的标记
  if (isSelf) {
    noStroke();
    fill(255);
    textSize(11);
    textAlign(CENTER, BOTTOM);
    text('YOU', cx, cy - CELL * 0.5);
  }

  // 携带 Object：头顶显示对应 Emoji 小泡泡（其他玩家同样可见，objId 来自共享状态）
  if (objId) {
    const y0 = cy - (isSelf ? CELL * 0.85 : CELL * 0.68);
    const s = isSelf ? CELL * 0.46 : CELL * 0.4;
    drawEmojiBubble(objectEmoji(objId), cx, y0, s, millis(), 2.2);

    // “CARRYING 📺” 小标签（Emoji 上方，全体玩家可见）
    const label = 'CARRYING ' + objectEmoji(objId);
    textSize(10);
    const lw = textWidth(label) + 12;
    const lh = 16;
    const ly = y0 - s * 0.75;
    noStroke();
    fill(0, 0, 0, 155);
    rect(cx - lw / 2, ly - lh / 2, lw, lh, 8);
    fill(255, 225, 140);
    textAlign(CENTER, CENTER);
    text(label, cx, ly + 0.5);
  }
}

/* 指向自己基地的箭头 + “YOUR BASE” 标签：
 * · 未携带 Object：基地在屏幕外时显示边缘箭头（附标签）；
 * · 携带 Object 时箭头始终显示——基地在屏幕外时指到屏幕边缘（更大更
 *   醒目 + 标签），基地在屏幕内时直接在基地上方标 “YOUR BASE”
 *   （配合基地高亮），确保玩家明确知道要把 Object 带往哪里；
 * · 颜色用玩家代表色 + 白色描边保证对比；边距避开顶部 HUD 与底部按钮区。 */
function drawBaseArrow() {
  if (me.baseX == null || me.baseY == null) return;
  const carrying = !!me.carryingObject;
  const center = myBaseCenterPx();

  // 基地的世界坐标 → 屏幕坐标
  const sx = center.x - gameState.camera.x;
  const sy = center.y - gameState.camera.y;
  const marginTop = 100;      // 避开 HUD 顶栏与信息行
  const marginBot = 130;      // 避开底部按钮区
  const marginSide = 26;
  const onScreen = sx > marginSide && sx < width - marginSide &&
                   sy > marginTop && sy < height - marginBot;

  if (carrying && onScreen) {
    // 基地在屏幕内：直接在基地上方标 “YOUR BASE”（三角指向基地）
    drawBaseLabel(sx, sy - CELL * 1.2, true, 0, 1);
    return;
  }
  if (!carrying && onScreen) return;   // 未携带且基地可见：不用箭头

  const ang = Math.atan2(sy - height / 2, sx - width / 2);
  const tx = Math.cos(ang), ty = Math.sin(ang);
  // 从屏幕中心沿方向与边缘矩形（含边距）求交点
  const kx = Math.abs(tx) < 1e-6 ? Infinity : ((tx > 0 ? width - marginSide : marginSide) - width / 2) / tx;
  const ky = Math.abs(ty) < 1e-6 ? Infinity : ((ty > 0 ? height - marginBot : marginTop) - height / 2) / ty;
  const k = Math.min(kx, ky);
  const ax = width / 2 + tx * k;
  const ay = height / 2 + ty * k;

  const pulse = carrying ? 1 + 0.12 * Math.sin(millis() / 160) : 1;
  const s = (carrying ? 18 : 13) * pulse;

  push();
  translate(ax, ay);
  rotate(ang);
  const col = colorOf(me.color);
  noStroke();
  fill(col[0], col[1], col[2], carrying ? 255 : 235);
  triangle(s, 0, -s * 0.6, -s * 0.6, -s * 0.6, s * 0.6);
  // 白色描边：与深灰背景保持足够对比
  noFill();
  stroke(255, 255, 255, 220);
  strokeWeight(2);
  triangle(s, 0, -s * 0.6, -s * 0.6, -s * 0.6, s * 0.6);
  pop();

  // “YOUR BASE” 标签：沿指向方向从箭头尖向屏幕中心退开，保持水平可读
  drawBaseLabel(ax - tx * 58, ay - ty * 58, carrying, tx, ty);
}

/* “YOUR BASE” 标签药丸 + 指向基地的小三角（屏幕坐标）。
 * tx/ty 为“标签 → 基地”的单位方向，用于决定三角朝向。 */
function drawBaseLabel(x, y, big, tx, ty) {
  const txt = 'YOUR BASE';
  textSize(big ? 13 : 11);
  const tw = textWidth(txt) + 16;
  const th = big ? 24 : 20;
  const lx = constrain(x - tw / 2, 8, width - tw - 8);
  const ly = constrain(y - th / 2, 52, height - th - 8);
  // 三角锚点跟随约束后的药丸位置（pill 被夹紧时三角仍贴在药丸上）
  const px = constrain(x, lx + 8, lx + tw - 8);
  const py = constrain(y, ly + 8, ly + th - 8);
  noStroke();
  fill(10, 16, 24, 205);
  rect(lx, ly, tw, th, 10);
  // 小三角：指向基地方向
  const adx = Math.abs(tx), ady = Math.abs(ty);
  if (ady >= adx) {
    if (ty < 0) triangle(px - 5, ly - 1, px + 5, ly - 1, px, ly - 7);
    else triangle(px - 5, ly + th, px + 5, ly + th, px, ly + th + 7);
  } else {
    if (tx < 0) triangle(lx - 1, py - 5, lx - 1, py + 5, lx - 7, py);
    else triangle(lx + tw, py - 5, lx + tw, py + 5, lx + tw + 7, py);
  }
  fill(255, 225, 140);
  textAlign(CENTER, CENTER);
  text(txt, lx + tw / 2, ly + th / 2 + 0.5);
}

// HUD：顶栏（游戏名 / 玩家人数 / 时间 + 网络状态点）+ 两行精简信息。
// 不显示 X/Y 等冗余文字，尽量少遮挡游戏画面。
function drawHUD() {
  const p = gamePhase();
  const online = onlineCount();
  // 倒计时/比赛中显示本局锁定参与者总数（ROBOT 补位后与真人合并计，
  // 与游戏内实际 9 名玩家一致；lobby 仍显示实时在线人数）
  const locked = gameParticipants().length;
  const shown = (locked > 0 && p !== 'lobby') ? locked : online;
  const playersText = shown === 1 ? '1 Player' : shown + ' Players';

  // 顶栏背景
  noStroke();
  fill(0, 0, 0, 0.45);
  rect(0, 0, width, 46, 0, 0, 10, 10);

  // 左：游戏名
  textAlign(LEFT, CENTER);
  textSize(14);
  fill(255);
  text('Territory Heist', 12, 14);

  // 中：在线人数；等待阶段附 Ready: n/m
  textAlign(CENTER, CENTER);
  fill(255, 225, 140);
  textSize(14);
  text(playersText, width / 2, 14);
  if (p === 'lobby') {
    textSize(11);
    fill(190, 225, 255);
    text('Ready: ' + readyCount() + '/' + online, width / 2, 32);
  } else if (isSpectator()) {
    textSize(11);
    fill(255, 190, 130);
    text('Spectator', width / 2, 32);
  }

  // 右：时间
  textAlign(RIGHT, CENTER);
  textSize(14);
  fill(255);
  text(timeText(), width - 42, 14);

  // 网络状态小圆点（绿=已连接 / 黄=连接中 / 红=失败 / 灰=未加入）
  const dot = netDotColor();
  noStroke();
  fill(dot[0], dot[1], dot[2]);
  circle(width - 16, 22, 10);

  // 第二行：玩家状态（领地 / 交付 / 携带）
  textAlign(LEFT, TOP);
  textSize(12);
  fill(230, 230, 240);
  let info = 'Territory ' + myCellCount() + ' · Delivered ' + (typeof me.delivered === 'number' ? me.delivered : 0);
  if (me.carryingObject) info += ' · Carrying ' + objectEmoji(me.carryingObject);
  if (isSpectator()) info = 'Spectator · watching this round';
  text(info, 12, 52);

  // 第三行：倾斜状态（诊断模式不显示）
  if (!debugState.mode) {
    textSize(11);
    fill(205, 205, 220);
    text(sensorStatusText(), 12, 68);
  }
}

function timeText() {
  const p = gamePhase();
  if (p === 'running') {
    const s = Math.max(0, Math.ceil(remainingMs() / 1000));
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return mm + ':' + ss;
  }
  if (p === 'countdown') return 'Starting…';
  if (p === 'ended') return "Time's Up";
  return 'Waiting';
}

function netDotColor() {
  if (debugState.mode) return [150, 155, 170];
  if (!isShareConfigured()) return [150, 155, 170];
  const st = window.shareStatus;
  if (st === 'connected') return [126, 231, 135];
  if (st === 'connecting') return [240, 198, 116];
  if (st === 'error' || st === 'unsupported') return [255, 123, 114];
  return [150, 155, 170];
}

/* 开赛倒计时：countdown 阶段显示 3 / 2 / 1，刚进入 running 显示 GO! */
function drawCountdown() {
  const p = gamePhase();
  if (p === 'countdown') {
    const g = window.shared.game;
    const readyAt = (typeof g.readyAt === 'number') ? g.readyAt : Date.now();
    const remain = READY_COUNTDOWN_MS - (Date.now() - readyAt);
    if (remain <= 0) return;
    const n = Math.min(3, Math.max(1, Math.ceil(remain / 1000)));
    bigCenterText(String(n));
  } else if (p === 'running' && Date.now() < game.goFlashUntil) {
    bigCenterText('GO!');
  }
}

function bigCenterText(str) {
  noStroke();
  fill(0, 0, 0, 150);
  rect(0, height * 0.28, width, height * 0.22);
  textAlign(CENTER, CENTER);
  textSize(100);
  fill(255, 225, 140);
  text(str, width / 2, height * 0.4);
}

function sensorStatusText() {
  if (sensors.denied) {
    return 'Motion Access Denied';
  }
  if (sensors.calibrated) {
    if (sensors.latest == null) return 'Tilt: Calibrated';
    const d = sensors.latest - sensors.neutral;
    const arrow = d > TILT_DEADZONE ? '→' : d < -TILT_DEADZONE ? '←' : '·';
    return 'Tilt: ' + arrow + ' ' + Math.round(d) + '°';
  }
  return 'Tilt: waiting for sensor…';
}

function connectionText() {
  if (debugState.mode) return 'Net: Diagnostic mode · offline';
  if (!isShareConfigured()) return 'Net: No room configured';
  if (typeof netConnect !== 'function') return 'Net: Multiplayer lib failed · single player · refresh to retry';
  const st = window.shareStatus;
  if (st === 'connected') return 'Net: Connected';
  if (st === 'connecting') return 'Net: Connecting…';
  if (st === 'error') return 'Net: Connection Failed · ' + (window.shareError || 'check network/server');
  if (st === 'unsupported') return 'Net: Connection Failed · WebSocket not supported';
  return 'Net: Tap JOIN to enter the room';
}

/* 页面底部状态行（DOM）：JOIN 反馈与失败提示不依赖画布渲染 */
function setNetStatus(text) {
  const el = document.getElementById('net-status');
  if (el) el.textContent = text;
}

function netStatusText() {
  if (fatalInitError) return 'Init failed: ' + fatalInitError;
  if (debugState.mode) {
    return 'Diagnostic · frame ' + frameCount + (debugState.message ? ' · ' + debugState.message : '');
  }
  if (statusFlash && Date.now() < statusFlash.until) return statusFlash.text;
  return connectionText();
}

// 诊断模式下按钮反馈要立即可见（updateNetStatus 按 30 帧节流，不适合即时反馈）
function setDebugMessage(text) {
  debugState.message = text;
  setNetStatus(netStatusText());
}

/* 瞬时状态提示（默认 2.5 秒后失效，回到常规状态文本）：
 * JOIN / CALIBRATE 等按钮点击的即时反馈，不依赖下一帧刷新 */
let statusFlash = null;   // { text, until }（until 为 Date.now() 毫秒时间戳）
function flashStatus(text, ms) {
  statusFlash = { text: text, until: Date.now() + (typeof ms === 'number' ? ms : 2500) };
  setNetStatus(text);
}

let lastNetText = null;
function updateNetStatus() {
  if (debugState.mode && frameCount % 30 !== 0 && lastNetText !== null) return;   // 诊断模式节流
  const t = netStatusText();
  if (t !== lastNetText) {
    lastNetText = t;
    setNetStatus(t);
  }
}

/* JOIN 按钮状态：跟随连接状态变化，点击后立即有反馈 */
let lastJoinBtnState = null;
function updateJoinButton() {
  const btn = document.getElementById('btn-join');
  if (!btn) return;
  let state;
  if (debugState.mode) state = 'debugjoin';
  else if (!isShareConfigured()) state = 'noconfig';
  else if (typeof netConnect !== 'function') state = 'nolib';
  else if (isConnected()) state = 'joined';
  else if (window.shareStatus === 'connecting') state = 'connecting';
  else if (window.shareStatus === 'error') state = 'error';
  else state = 'join';
  if (state === lastJoinBtnState) return;
  lastJoinBtnState = state;
  if (state === 'debugjoin') { btn.disabled = false; btn.textContent = 'JOIN'; }
  else if (state === 'noconfig') { btn.disabled = true; btn.textContent = 'No Room'; }
  else if (state === 'nolib') { btn.disabled = true; btn.textContent = 'No Net Lib'; }
  else if (state === 'joined') { btn.disabled = true; btn.textContent = 'Connected ✓'; }
  else if (state === 'connecting') { btn.disabled = true; btn.textContent = 'Connecting…'; }
  else if (state === 'error') { btn.disabled = false; btn.textContent = 'Retry JOIN'; }
  else { btn.disabled = false; btn.textContent = 'JOIN'; }
}

/* READY / PLAY AGAIN 按钮状态跟随连接与比赛阶段变化 */
let lastReadyBtnState = null;
function updateReadyButton() {
  const btn = document.getElementById('btn-ready');
  if (!btn) return;
  const online = !isShareConfigured() || isConnected();
  let state;
  if (!online) state = 'noconn';
  else if (gamePhase() === 'ended') state = 'ended';
  else if (gamePhase() === 'running') state = isSpectator() ? 'spectator' : 'running';
  else state = me.ready ? 'unready' : 'ready';
  if (state === lastReadyBtnState) return;
  lastReadyBtnState = state;
  if (state === 'noconn') { btn.disabled = true; btn.textContent = 'Not Connected'; }
  else if (state === 'running') { btn.disabled = true; btn.textContent = 'Running…'; }
  else if (state === 'spectator') { btn.disabled = true; btn.textContent = 'Spectator'; }
  else if (state === 'ended') { btn.disabled = false; btn.textContent = 'PLAY AGAIN'; }
  else if (state === 'unready') { btn.disabled = false; btn.textContent = 'READY ✓'; }
  else { btn.disabled = false; btn.textContent = 'READY'; }
}

/* READY：切换准备状态（me.ready 随 pstate 自动广播）；
 * countdown 期间取消准备会自动取消倒计时（updateReadyFlow 处理）；
 * PLAY AGAIN：写 lobby + 新局号并清空地图与物品（各设备自行重置 me）。 */
function bindReady() {
  const btn = document.getElementById('btn-ready');
  if (!btn) return;
  btn.addEventListener('click', () => {
    ensureMotionPermission();   // 用户手势内请求传感器授权（iOS）
    tryLockPortrait();

    const p = gamePhase();
    if (p === 'ended') {
      // PLAY AGAIN：新局号 + 清场（Object 布局与地图尺寸在开赛时按新人数生成）
      const round = gameRound();
      window.shared.game = { phase: 'lobby', round: round + 1, participants: [] };
      syncGridFromShared();   // 回到最小地图，等下一局按新人数重新选择
      window.shared.cells = {};
      window.shared.objects = {};
      flashStatus('New Round · Waiting for Players!');
      return;
    }
    if (p === 'running') return;
    if (isSpectator()) return;
    if (isShareConfigured() && !isConnected()) return;

    // lobby / countdown：切换准备状态
    me.ready = !me.ready;
    flashStatus(me.ready ? 'Ready!' : 'Not Ready', 1200);
  });
}

/* ============================================================
 * 输入
 * ============================================================ */

// Swipe & Hold：第一根手指按住后向上/向下滑动（超过 SWIPE_DIST 且纵向占优）
// → 锁定方向并持续纵向移动；手指退回 SWIPE_IN_DIST 内 → 暂停（不产生反向抖动）；
// 再越过另一侧阈值 → 反向继续。松开 → 立即停止，不产生多余移动。
// 横向占优的滑动不触发纵向移动（横向交给倾斜）。
// 第二根手指落下 → 整个手势作废（双指点击属于抢夺逻辑，不产生移动）。
const swipeHold = {
  active: false,      // 是否有一根手指正在驱动该手势
  id: null,           // 手势的 pointerId
  startX: 0,          // 起点（用于方向判定）
  startY: 0,
  dir: 0,             // 当前纵向方向：-1 上 / 0 暂停 / 1 下
  committed: false    // 是否已锁定为纵向手势
};

function bindSwipe(canvasEl) {
  canvasEl.addEventListener('pointerdown', (e) => {
    if (swipeHold.active) {
      // 第二根手指落下：滑动手势作废（交给双指点击抢夺逻辑）
      swipeHold.active = false;
      swipeHold.id = null;
      swipeHold.dir = 0;
      swipeHold.committed = false;
      return;
    }
    swipeHold.active = true;
    swipeHold.id = e.pointerId;
    swipeHold.startX = e.clientX;
    swipeHold.startY = e.clientY;
    swipeHold.dir = 0;
    swipeHold.committed = false;
  });

  canvasEl.addEventListener('pointermove', (e) => {
    if (!swipeHold.active || e.pointerId !== swipeHold.id) return;
    const dx = e.clientX - swipeHold.startX;
    const dy = e.clientY - swipeHold.startY;

    // 首次方向判定：纵向占优 → 锁定纵向手势；横向占优 → 手势作废
    if (!swipeHold.committed) {
      if (Math.abs(dy) >= SWIPE_DIST && Math.abs(dy) > Math.abs(dx)) {
        swipeHold.committed = true;
      } else if (Math.abs(dx) >= SWIPE_DIST && Math.abs(dx) > Math.abs(dy)) {
        swipeHold.active = false;
        swipeHold.id = null;
        swipeHold.dir = 0;
        return;
      } else {
        return;   // 尚未达到判定距离：继续等待
      }
    }

    // 已锁定纵向手势：按起点偏移持续给出方向（带迟滞，避免阈值附近抖动反复触发）
    const threshold = swipeHold.dir !== 0 ? SWIPE_IN_DIST : SWIPE_DIST;
    swipeHold.dir = Math.abs(dy) >= threshold ? (dy < 0 ? -1 : 1) : 0;
  });

  const release = (e) => {
    if (!swipeHold.active || e.pointerId !== swipeHold.id) return;
    swipeHold.active = false;
    swipeHold.id = null;
    swipeHold.dir = 0;         // 松开立即停止，不产生多余移动
    swipeHold.committed = false;
  };
  canvasEl.addEventListener('pointerup', release);
  canvasEl.addEventListener('pointercancel', release);
}

// 桌面调试：方向键 / WASD（手机端没有方向按钮，用滑动 / 倾斜）
function bindKeyboard() {
  window.addEventListener('keydown', (e) => {
    if (howtoOpen) return;   // 说明弹窗打开时不触发移动
    const keyMap = {
      'ArrowUp': { dx: 0, dy: -1 },  'w': { dx: 0, dy: -1 }, 'W': { dx: 0, dy: -1 },
      'ArrowDown': { dx: 0, dy: 1 }, 's': { dx: 0, dy: 1 },  'S': { dx: 0, dy: 1 },
      'ArrowLeft': { dx: -1, dy: 0 }, 'a': { dx: -1, dy: 0 }, 'A': { dx: -1, dy: 0 },
      'ArrowRight': { dx: 1, dy: 0 }, 'd': { dx: 1, dy: 0 },  'D': { dx: 1, dy: 0 }
    };
    const dir = keyMap[e.key];
    if (dir) {
      e.preventDefault();
      moveMe(dir.dx, dir.dy);
    }
  });
}

// JOIN：加入共享房间（点击即调用 netConnect，net.js 负责 MQTT 连接与状态）
function bindJoin() {
  const btn = document.getElementById('btn-join');
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (debugState.mode) {
      // 诊断模式：不调用 netConnect、不访问 broker，只验证按钮与事件
      setDebugMessage('JOIN button OK');
      return;
    }
    if (!isShareConfigured() || isConnected()) return;
    if (typeof netConnect !== 'function') {
      flashStatus('Net: Multiplayer lib missing · single player');
      return;
    }
    ensureMotionPermission();   // 用户手势内请求传感器授权（iOS）
    // 点击立即反馈：Connecting…（Connected / Connection Failed 由 net.js 状态驱动显示）
    btn.disabled = true;
    btn.textContent = 'Connecting…';
    lastJoinBtnState = 'connecting';
    flashStatus('Connecting…');
    netConnect()
      .then(() => {
        flashStatus('Connected ✓ · Room ' + (window.shareRoom || ''), 3000);
      })
      .catch((err) => {
        // 不吞错误：把具体原因显示在状态行
        const msg = err && err.message ? err.message : String(err);
        flashStatus('Connection Failed · ' + msg, 5000);
      });
  });
}

function bindInput() {
  const canvasEl = document.querySelector('#canvas-container canvas');
  bindSwipe(canvasEl);
  bindTwoFingerTap(canvasEl);   // 双指点击 = 抢夺（不触发 Swipe/缩放）
  bindKeyboard();
  bindJoin();
  bindReady();
  bindHowTo();
  bindPlayAgain();
  bindTraceResultsButton();     // Movement Traces：轨迹完成后打开排行榜
  bindResultsClose();           // 排行榜面板内关闭 → 回到轨迹画面

  window.addEventListener('deviceorientation', onDeviceOrientation);

  // 阻止 Swipe / 触摸导致页面滚动与浏览器缩放；
  // HOW TO PLAY 弹窗内容例外（允许纵向滚动）
  document.addEventListener('touchmove', (e) => {
    const ov = document.getElementById('howto-overlay');
    if (ov && !ov.hidden && ov.contains(e.target)) return;
    e.preventDefault();
  }, { passive: false });
  document.addEventListener('gesturestart', (e) => e.preventDefault());
}

/* ============================================================
 * HOW TO PLAY —— 简洁英文说明弹窗
 * · 首次进入自动显示一次（localStorage 记录，不重复强制弹出）；
 * · 随时点 ? 按钮查看；GOT IT 关闭；游戏进行中也能查看（不暂停比赛）；
 * · 弹窗打开时不触发移动/抢夺（覆盖层拦截触摸，键盘亦被屏蔽）。
 * ============================================================ */
let howtoOpen = false;
const HOWTO_KEY = 'decider-howto-seen';

function openHowTo() {
  const ov = document.getElementById('howto-overlay');
  if (!ov) return;
  ov.hidden = false;
  howtoOpen = true;
}

function closeHowTo() {
  const ov = document.getElementById('howto-overlay');
  if (!ov) return;
  ov.hidden = true;
  howtoOpen = false;
  try { localStorage.setItem(HOWTO_KEY, '1'); } catch (e) { /* 忽略 */ }
}

function bindHowTo() {
  const btn = document.getElementById('btn-howto');
  if (btn) btn.addEventListener('click', openHowTo);
  const close = document.getElementById('btn-howto-close');
  if (close) close.addEventListener('click', closeHowTo);
  const ov = document.getElementById('howto-overlay');
  if (ov) {
    ov.addEventListener('click', (e) => {
      if (e.target === ov) closeHowTo();   // 点背景也可关闭
    });
  }
  // 首次进入自动显示一次（localStorage 未记录时）
  let seen = false;
  try { seen = localStorage.getItem(HOWTO_KEY) === '1'; } catch (e) { /* 忽略 */ }
  if (!seen) {
    setTimeout(openHowTo, 900);   // 等游戏画面就绪后再弹出
  }
}

/* 结算面板内的 PLAY AGAIN：与底部 READY 按钮共用同一逻辑 */
function bindPlayAgain() {
  const btn = document.getElementById('btn-playagain');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const rb = document.getElementById('btn-ready');
    if (rb && !rb.disabled) rb.click();
  });
}

/* ============================================================
 * MOVEMENT TRACES —— 比赛结束视觉系统（Minimalist Generative Art）
 * · ended 后：隐藏全部游戏 UI 与游戏世界，画布切到纯色深色背景，
 *   当前地图（26×26 ~ 52×52）等比例完整映射到屏幕，只绘制所有参与者的真实移动轨迹
 *   （沿格子中心、仅水平/垂直线段、各玩家本色、轻微透明叠加）；
 * · 先做短暂同步等待（吸收在途的轨迹事件），再把整局约 120 秒的
 *   移动历史按统一时间轴压缩成约 8 秒的绘制动画；动画结束后保留
 *   静态轨迹画面，不自动返回游戏界面；
 * · 无有效轨迹数据时正常显示结束画面（跳过动画）；
 * · 排行榜保留在 RESULTS 按钮里（轨迹动画完成后出现），PLAY AGAIN 不变。
 * ============================================================ */
const TRACE_BG        = '#171B22';   // 轨迹画面纯色深色背景
const TRACE_GRACE_MS  = 2000;        // 结束后的轨迹同步等待（吸收在途消息）
const TRACE_ANIM_MS   = 8000;        // 轨迹绘制动画时长（120s 历史压缩到 8s）
const TRACE_ALPHA     = 165;         // 线条透明度（叠加层次感）
const TRACE_LINE_PX   = 3;           // 线条屏幕宽度（px）

const tracesView = {
  active: false,       // 轨迹模式是否激活
  round: -1,           // 对应的局号
  enteredAt: 0,        // 进入 ended 的本地时刻
  animStartAt: 0,      // 动画开始时刻（0 = 还在同步等待）
  done: false,         // 动画是否播完（静态画面）
  animBuffer: null,    // 动画复用离屏缓冲（p5.Graphics，每帧按 animT 重画）
  staticBuffer: null   // 动画结束后的静态轨迹缓存（p5.Graphics，只画一次）
};

function tracesModeActive() {
  return tracesView.active && gamePhase() === 'ended';
}

/* 隐藏 / 恢复游戏外围 UI（按钮、状态行、结算层）并立即适配画布尺寸 */
function setTraceChrome(hidden) {
  const controls = document.getElementById('controls');
  if (controls) controls.style.display = hidden ? 'none' : '';
  const status = document.getElementById('net-status');
  if (status) status.style.display = hidden ? 'none' : '';
  if (hidden) {
    const ov = document.getElementById('results-overlay');
    if (ov && !ov.hidden) { ov.hidden = true; resultsShown = false; }
  }
  // 轨迹入口按钮：进入/退出轨迹模式都先隐藏，仅由 updateTraceResultsButton
  // 在动画完成后按需显示（退出后不再进入该函数，必须在这里复位）
  const traceBtn = document.getElementById('btn-trace-results');
  if (traceBtn) traceBtn.hidden = true;
  // chrome 隐藏后画布区域变大：立即重设画布，轨迹画面不留旧尺寸
  const holder = document.getElementById('canvas-container');
  if (holder && typeof resizeCanvas === 'function') {
    try { resizeCanvas(holder.clientWidth, holder.clientHeight); } catch (e) { /* 忽略 */ }
  }
}

/* 每帧调用：轨迹模式生命周期（ended 进入 → 同步等待 → 动画 → 静态；
 * 新一局（PLAY AGAIN）→ 退出并恢复正常游戏画面） */
function updateTracesMode() {
  const p = gamePhase();
  if (p === 'ended') {
    if (!tracesView.active) {
      tracesView.active = true;
      tracesView.round = gameRound();
      tracesView.enteredAt = Date.now();
      tracesView.animStartAt = 0;
      tracesView.done = false;
      tracesView.animBuffer = null;
      tracesView.staticBuffer = null;
      setTraceChrome(true);
    } else if (!tracesView.animStartAt && Date.now() - tracesView.enteredAt >= TRACE_GRACE_MS) {
      // 同步等待结束：无有效轨迹 → 直接进入静态画面（不空播 8 秒）
      tracesView.animStartAt = Date.now();
      if (traceTimeline(tracePlayersForRound(tracesView.round)).segments === 0) {
        tracesView.done = true;
      }
    } else if (tracesView.animStartAt && !tracesView.done &&
               Date.now() - tracesView.animStartAt >= TRACE_ANIM_MS) {
      tracesView.done = true;
    }
  } else if (tracesView.active && gameRound() !== tracesView.round) {
    tracesView.active = false;      // PLAY AGAIN / 新局
    tracesView.done = false;
    tracesView.animStartAt = 0;
    tracesView.animBuffer = null;
    tracesView.staticBuffer = null;
    setTraceChrome(false);
  }
}

/* 本局各玩家轨迹（按 seq 排序；只取真实记录数据） */
function tracePlayersForRound(round) {
  const all = window.traceAll || {};
  const r = all[round];
  const list = [];
  if (r) {
    for (const id of Object.keys(r)) {
      const pts = (r[id] || []).slice().sort((a, b) => a.seq - b.seq);
      if (pts.length > 0) list.push({ id: id, pts: pts });
    }
  }
  // ROBOT 参与者：轨迹由确定性模拟生成（无需网络同步，各设备结果一致；
  // 时间轴与真人相同：ts = 步数 × 每步间隔，相对本局 startAt）
  if (round === gameRound()) {
    ensureRobotPlans();
    const g = window.shared.game;
    if (g && typeof g.startAt === 'number' && robotSim.plans && robotSim.plans.size > 0) {
      const maxStep = Math.ceil(GAME_DURATION / ROBOT_MOVE_MS) + 2;
      for (const id of gameParticipants()) {
        if (!isRobotId(id)) continue;
        const pts = robotTracePoints(id, maxStep);
        if (pts.length > 0) list.push({ id: id, pts: pts });
      }
    }
  }
  return list;
}

/* 统一时间轴：所有玩家轨迹点的最早/最晚时间 + 有效段数（只统计相邻格连线） */
function traceTimeline(players) {
  let t0 = Infinity, t1 = -Infinity, segments = 0;
  for (const p of players) {
    const pts = p.pts;
    for (let i = 0; i < pts.length; i++) {
      const t = pts[i].ts;
      if (t < t0) t0 = t;
      if (t > t1) t1 = t;
    }
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      if (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) === 1) segments++;
    }
  }
  return {
    t0: isFinite(t0) ? t0 : 0,
    t1: isFinite(t1) && t1 > 0 ? t1 : 0,
    segments: segments
  };
}

/* 玩家轨迹颜色：沿用该玩家原本分配的颜色；找不到时用中性灰 */
function traceColorOf(id) {
  const idx = colorIdxOfPlayer(id);
  return idx >= 0
    ? PALETTE[((idx % PALETTE.length) + PALETTE.length) % PALETTE.length]
    : [198, 204, 216];
}

/* 画一条轨迹（ctx 为 p5 实例或 p5.Graphics）：
 * · 只连接相邻格（曼哈顿距离 = 1）→ 纯水平/垂直线段；
 * · 非相邻（丢包/断线造成的缺口）断开，绝不画对角线；
 * · 只画到达时间 ≤ animT 的段（按时间顺序生长）；起点画一个小圆点。 */
function traceDrawOne(ctx, pts, col, animT, strokeW, drawHead) {
  ctx.stroke(col[0], col[1], col[2], TRACE_ALPHA);
  ctx.strokeWeight(strokeW);
  ctx.strokeCap(ROUND);
  ctx.strokeJoin(ROUND);
  ctx.noFill();
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) !== 1) continue;   // 只连相邻格
    if (b.ts > animT) continue;
    ctx.line((a.x + 0.5) * CELL, (a.y + 0.5) * CELL,
             (b.x + 0.5) * CELL, (b.y + 0.5) * CELL);
  }
  const p0 = pts[0];
  if (p0 && p0.ts <= animT) {
    ctx.noStroke();
    ctx.fill(col[0], col[1], col[2], 230);
    ctx.circle((p0.x + 0.5) * CELL, (p0.y + 0.5) * CELL, strokeW + 1.6);
  }
  if (drawHead) {
    // 绘制中的“笔尖”：当前已画到的末端小圆点
    let head = null;
    for (let i = pts.length - 1; i >= 0; i--) {
      if (pts[i].ts <= animT) { head = pts[i]; break; }
    }
    if (head) {
      ctx.noStroke();
      ctx.fill(col[0], col[1], col[2], 255);
      ctx.circle((head.x + 0.5) * CELL, (head.y + 0.5) * CELL, strokeW + 1.6);
    }
  }
}

/* 轨迹画面：深色背景 + 等比例完整地图 + 全部玩家轨迹（含重绘动画） */
function drawTracesScreen() {
  background(TRACE_BG);
  const round = tracesView.round;
  const players = tracePlayersForRound(round);
  const tl = traceTimeline(players);
  const hasSegments = tl.segments > 0;

  // 当前地图（GRID×GRID）等比例映射进画布（不裁切、不拉伸，留边居中）
  const s = Math.min(width / WORLD_W, height / WORLD_H);
  const ox = (width - WORLD_W * s) / 2;
  const oy = (height - WORLD_H * s) / 2;
  const strokeW = Math.max(0.6, TRACE_LINE_PX / s);   // 换算回世界坐标 ≈ 3px 屏幕线宽

  push();
  translate(ox, oy);
  scale(s);

  if (!tracesView.animStartAt) {
    // 同步等待：留白，只显示提示文字
  } else if (!tracesView.done) {
    // 绘制动画：统一时间轴，所有玩家同时生长（复用离屏缓冲，每帧重画到 animT）
    if (!tracesView.animBuffer) {
      tracesView.animBuffer = createGraphics(Math.ceil(WORLD_W), Math.ceil(WORLD_H));
    }
    const buf = tracesView.animBuffer;
    if (buf) {
      const span = Math.max(1, tl.t1 - tl.t0);
      const k = Math.min(1, (Date.now() - tracesView.animStartAt) / TRACE_ANIM_MS);
      const animT = tl.t0 + k * span;
      buf.clear();
      for (const p of players) {
        traceDrawOne(buf, p.pts, traceColorOf(p.id), animT, strokeW, true);
      }
      image(buf, 0, 0, WORLD_W, WORLD_H);
    }
  } else {
    // 静态画面：渲染一次到离屏缓存，之后每帧贴图（大量线段不重复计算）
    if (!tracesView.staticBuffer) {
      const buf = createGraphics(Math.ceil(WORLD_W), Math.ceil(WORLD_H));
      if (buf) {
        for (const p of players) {
          traceDrawOne(buf, p.pts, traceColorOf(p.id), Infinity, strokeW, false);
        }
        tracesView.staticBuffer = buf;
      }
    }
    if (tracesView.staticBuffer) {
      image(tracesView.staticBuffer, 0, 0, WORLD_W, WORLD_H);
    }
  }
  pop();

  // 极简低对比度提示文字（屏幕空间，不干扰画面主体）
  noStroke();
  textAlign(CENTER, CENTER);
  textSize(14);
  if (!tracesView.animStartAt) {
    fill(154, 162, 178, 170);
    text('SYNCING TRACES…', width / 2, height * 0.5);
  } else if (tracesView.done && !hasSegments) {
    fill(154, 162, 178, 150);
    text('NO MOVEMENT DATA', width / 2, height * 0.5);
  }
  textAlign(LEFT, TOP);
  textSize(12);
  fill(154, 163, 178, 120);
  text('MOVEMENT TRACES · ROUND ' + round, 14, 12);
}

/* 轨迹动画完成后的排行榜入口（低调小按钮） */
function updateTraceResultsButton() {
  const btn = document.getElementById('btn-trace-results');
  if (!btn) return;
  btn.hidden = !(tracesView.active && tracesView.done);
}

function bindTraceResultsButton() {
  const btn = document.getElementById('btn-trace-results');
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (gamePhase() !== 'ended' || !tracesView.active) return;
    resultsShown = true;
    const ov = document.getElementById('results-overlay');
    if (ov) ov.hidden = false;      // 先显示再构建：布局尺寸此时才可测量
    buildResultsOverlay();
  });
}

/* 排行榜面板内的关闭按钮：回到轨迹画面 */
function bindResultsClose() {
  const btn = document.getElementById('btn-results-close');
  if (!btn) return;
  btn.addEventListener('click', () => {
    resultsShown = false;
    const ov = document.getElementById('results-overlay');
    if (ov) ov.hidden = true;
  });
}

/* ============================================================
 * p5 生命周期
 * 说明：setup() 分 5 段，每段独立 try/catch——
 *   1) 状态初始化：me / shared / guests 最先就绪（debug=local 用本地对象，
 *      联机模式调 netInit 建立 SharedRoom 状态，失败自动降级为单机，
 *      绝不带着未初始化的状态跑游戏）；
 *   2) 画布（失败 = 致命错误，状态行持续显示具体原因）；
 *   3) 输入绑定（此后 JOIN/READY/方向键始终有效；倾斜授权在 JOIN/READY
 *      的用户手势内自动完成）；
 *   4) 摄像机（以视觉坐标落位）；
 *   5) 初始化成功提示。任何一段出错都会把具体原因显示在底部状态行。
 * 另：setup() 首行设置 window.__gameStarted，供 index.html 加载器
 * 判断“游戏已启动”，防止重复创建 p5 实例。
 * ============================================================ */
function reportInitError(stage, err) {
  const msg = err && err.message ? err.message : String(err);
  if (typeof console !== 'undefined') console.error('[init error]', stage, err);
  setNetStatus('Init error (' + stage + '): ' + msg);
}

/* 致命初始化错误（如画布创建失败）：状态行优先显示，不被常规连接状态覆盖 */
let fatalInitError = null;

/* 本地单机状态：debug=local / 联机库缺失 / netInit 失败时使用。
 * 必须在任何 draw() / 按钮回调访问 me / shared / guests 之前完成，
 * 保证不联机也能正常显示单机游戏画面。 */
function initLocalState() {
  window.me = {
    x: gridCenter(), y: gridCenter(), color: 0,   // 单机直接分配颜色 0（珊瑚红）与出生点（地图中心）
    baseX: gridCenter(), baseY: gridCenter(),
    carryingObject: null,
    delivered: 0,
    ready: false
  };
  if (!Array.isArray(window.guests)) window.guests = [];
  window.shared = {
    cells: {},                          // 占地地图
    objects: {},                        // Object 条目由 draw() 的 healObjects() 补齐
    game: { phase: 'lobby', round: 0 }  // 赛制：lobby / countdown / running / ended
  };
}

/* ============================================================
 * 角色贴图加载 —— 故意不用 preload()（本次白屏事故的修复）：
 *   p5 1.9.4 的 loadImage() 用 fetch 加载图片；在 preload() 里若加载
 *   失败且未提供 failureCallback，p5 的预加载计数不会递减 → setup()/
 *   draw() 永远不执行 → 整个游戏白屏（fetch 在 file:// 下必然失败、
 *   或服务器上路径大小写不匹配 404 时都会触发）。
 *   因此改为在 setup() 里异步加载，并显式提供成功/失败回调：
 *   · 成功回调：贴图就绪，下一帧起自动切换为像素小人；
 *   · 失败回调：仅 console 告警，保持彩色圆形兜底，游戏照常运行；
 *   · 无论成败都不会阻塞 setup()/draw()。
 * ============================================================ */
function loadCharacterImages() {
  const warn = (name, err) => {
    if (typeof console !== 'undefined') {
      console.warn('[characters] failed to load ' + name + ' · using circle fallback', err || '');
    }
  };
  try {
    loadImage('assets/characters/idle.png?v=1',
      (img) => { charImgIdle = img; },
      (err) => warn('idle.png', err));
    loadImage('assets/characters/walk_left.png?v=1',
      (img) => { charImgLeft = img; },
      (err) => warn('walk_left.png', err));
    loadImage('assets/characters/walk_right.png?v=1',
      (img) => { charImgRight = img; },
      (err) => warn('walk_right.png', err));
  } catch (err) {
    // loadImage 的同步异常（非法路径等）同样不影响游戏启动
    warn('all images', err);
  }
}

function setup() {
  // 启动标记：index.html 的加载器据此判断 setup() 已执行，避免重复创建 p5 实例
  window.__gameStarted = true;

  // ── 1) 游戏状态初始化：必须最先完成，任何按钮回调 / 首帧 draw() 之前
  //      me / shared / guests 都已就绪（debug=local 同样先建好再运行游戏） ──
  if (debugState.mode) {
    // 诊断模式：不调用 netInit()、不访问 broker，直接使用本地单机状态
    try {
      initLocalState();
      setNetStatus('Diagnostic mode · local state ready · offline');
    } catch (err) {
      reportInitError('state', err);
      initLocalState();   // 兜底：确保 me / shared / guests 存在
    }
  } else {
    try {
      const netLibReady = typeof netInit === 'function';
      if (netLibReady && isShareConfigured()) {
        netInit({
          room: SHARE_CONFIG.room,      // ?room= URL 参数优先于这里（见 net.js）
          shared: {
            cells: {},                  // 占地地图：cells["x,y"] = { o: 玩家ID, c: 颜色下标 }
            objects: {},                // Object 条目按本局布局自愈（见 healObjects）
            game: { phase: 'lobby', round: 0 }   // 赛制：lobby / countdown / running / ended
          },
          me: {
            x: gridCenter(), y: gridCenter(), color: -1,   // color -1 = 未分配，连接后自动分配；默认站在地图中心
            carryingObject: null,       // 携带的 Object ID（null = 空手）
            delivered: 0,               // 已交付数量（自己）
            ready: false                // 加入房间默认 Not Ready
          }
        });
        // 防御：联机层已加载但未按预期创建全局状态 → 降级为单机，保证画面正常显示
        if (!window.me || !window.shared) {
          throw new Error('Net layer did not create me/shared');
        }
        if (!Array.isArray(window.guests)) window.guests = [];
      } else {
        // 未配置房间或联机库缺失：单机模式（me / shared / guests 为普通对象）
        initLocalState();
        if (!netLibReady) {
          setNetStatus('Net: Multiplayer lib failed · single player available · refresh for online');
        }
      }
    } catch (err) {
      reportInitError('network', err);
      initLocalState();   // 降级：本地单机状态，保证游戏能继续运行
    }
  }

  // ── 2) 画布 ──
  try {
    const holder = document.getElementById('canvas-container');
    const canvas = createCanvas(holder.clientWidth, holder.clientHeight);
    canvas.parent(holder);
    textFont('monospace');
    noSmooth();   // 像素小人用最近邻采样，保持像素风锐利（矢量图形/文字不受影响）
    window.__gameCanvas = canvas.elt;
  } catch (err) {
    fatalInitError = 'Canvas creation failed · ' + (err && err.message ? err.message : err);
    setNetStatus('Init failed: ' + fatalInitError);
    if (typeof console !== 'undefined') console.error('[init error] canvas', err);
    return;
  }

  // ── 3) 输入绑定：状态与画布就绪后绑定，JOIN / CALIBRATE / START / 方向键始终有效 ──
  try {
    bindInput();
  } catch (err) {
    reportInitError('input', err);
  }

  sensors.needPermission = needsSensorPermission();

  // ── 4) 摄像机（以视觉坐标落位，立即到位、避免开局跨图滑行） ──
  try {
    gameState.render.x = (me.x + 0.5) * CELL;
    gameState.render.y = (me.y + 0.5) * CELL;
    lastSelfRender.x = gameState.render.x;   // 朝向判定基准（避免首帧误判）
    lastSelfRender.y = gameState.render.y;
    snapCameraToPlayer();
  } catch (err) {
    reportInitError('camera', err);
  }

  // ── 5) 角色贴图：setup 内异步加载（绝不阻塞启动；失败保持圆形兜底） ──
  try {
    loadCharacterImages();
  } catch (err) {
    reportInitError('characters', err);
  }

  // ── 6) 初始化完成：显示明确的成功信息（瞬时提示后回到常规状态文本） ──
  if (debugState.mode) {
    debugState.message = 'Init complete · offline';
  } else {
    flashStatus('Init complete ✓', 2500);
  }
  setNetStatus(netStatusText());
}

function draw() {
  background(MAP_BG);       // 地图外区域与地砖间隙的颜色（中性商务灰）

  const dt = frameDelta(); // 帧间隔（秒），平滑动画基于 deltaTime
  updateRender(dt);        // 本机角色 + guests 的视觉坐标平滑追赶
  updateMovement();        // 倾斜（横）+ 按住滑动（纵）双轴协调移动
  healObjects();            // 按本局布局补齐/清理 Object 条目
  updateGameFlow();         // 局号推进 / 倒计时锁定 / 结束 / 计分
  updateReadyFlow();        // READY 仲裁：全员就绪 → countdown → running
  applyMyBase();            // 应用共享基地分配（开赛前统一落位）
  ensureMyColor();          // 连接后：分配颜色、解决颜色冲突
  updateRobots();           // ROBOT 补位玩家：确定性 AI 推进（占地/拾取/交付）
  resolveObjectConflicts(); // 裁决回滚：抢拾/被抢的输家自动放下
  assertDelivered();        // 守护已交付的 Object 不被迟到宣告复活
  watchDeliveries();        // 检测交付跃迁 → 粒子 + “+30”（纯本地视觉）
  updateJoinButton();
  updateReadyButton();
  updateNetStatus();        // 底部状态行：连接状态/失败提示
  updateTracesMode();       // 轨迹模式生命周期：ended → 同步等待 → 动画 → 静态
  if (tracesModeActive()) {
    // Movement Traces 结束画面：不画游戏世界、不跟随摄像机、不画任何游戏 UI
    drawTracesScreen();
    updateTraceResultsButton();
    return;
  }
  updateCamera(dt);
  updateResultsOverlay();   // ended → 显示 HTML 结算覆盖层（轨迹模式外兜底）

  push();
  translate(-gameState.camera.x, -gameState.camera.y); // 摄像机跟随
  drawTiles();
  drawCaptureRings();       // 占领扩散圈（世界坐标，跟随摄像机）
  drawBorder();
  drawBases();
  drawObjects();
  drawPlayers();
  drawRobots();             // ROBOT 补位玩家（与真人相同的角色渲染，无任何标识）
  drawDeliverFx();          // 交付粒子 + 浮动 “+30”（世界坐标）
  pop();

  drawBaseArrow();          // 指向自己基地的箭头 + YOUR BASE 标签
  drawCountdown();          // 3 / 2 / 1 / GO!
  drawHUD();
  drawCarryBanner();        // 携带 Object 时的持续底部提示（带回自己的基地）
  drawStealHint();          // 空手靠近携带者时的双指抢夺提示
  drawStealFeedback();      // 抢夺成功/失败/冷却/距离提示
}

// 手机旋转 / 窗口尺寸变化时重新适配画布与结算地图
function windowResized() {
  const holder = document.getElementById('canvas-container');
  resizeCanvas(holder.clientWidth, holder.clientHeight);
  if (resultsShown) renderResultsMap();
}
