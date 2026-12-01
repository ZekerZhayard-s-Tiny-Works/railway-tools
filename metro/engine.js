// 苏州地铁路由引擎（Network.java / Router.java 的 JS 移植，浏览器与 Node 通用）。
// 数据由 tools/build-metro-data.mjs 从 timetable 项目的抓取缓存生成：
//   network.json = { corridors, stations, labels, officialLines, officialPairs }
//   tt_w{N}.json = { "走廊|站序": [方向0发车秒[], 方向1发车秒[]] }
// 载入时由逐站时刻表重建列车运行图（Network.buildRuns）：只有官网相邻站对时间可用
// （远距离站对是全网最短时间，含换乘），终点站与小交路终到站的到达时刻需推算。

export class Network {
  constructor() {
    this.corridors = new Map();          // cid -> {id, menuLineIds, stopGids, stopNames, d0Label, d1Label}
    this.gidOfName = new Map();
    this.nameOfGid = [];
    this.corridorsAtStation = new Map(); // gid -> [cid]（升序）
    this.pairMatrix = new Map();         // cid -> [i][j] = 官网站对秒数，-1 无数据（仅取相邻项）
    this.runs = new Map();               // "cid|dir" -> 列车运行图 [run]
    this.boardAt = new Map();            // "cid|dir|idx" -> [{dep, run, pos}]（升序）
    this.reachAt = new Map();            // "cid|dir|idx" -> 该方向上可达下游站数
    this.tables = new Map();             // "cid|idx" -> [方向0秒[], 方向1秒[]]
    this.ops = {};                       // 运营配置（折返站/段终点/贯通关系）
  }

  static load(raw, weekTables) {
    const n = new Network();
    const corridors = [...raw.corridors].sort((a, b) => a[0] - b[0]);
    const corMenuLines = new Map(corridors);

    const ordered = new Map();
    for (const [cid, idx, name] of raw.stations) {
      let sts = ordered.get(cid);
      if (!sts) ordered.set(cid, (sts = []));
      if (idx !== sts.length) throw new Error(`走廊 ${cid} 站点序号不连续: ${name}`);
      sts.push(name);
    }

    for (const [cid] of [...ordered.entries()].sort((a, b) => a[0] - b[0])) {
      const names = ordered.get(cid);
      const gids = names.map((name) => {
        let gid = n.gidOfName.get(name);
        if (gid === undefined) {
          gid = n.nameOfGid.length;
          n.gidOfName.set(name, gid);
          n.nameOfGid.push(name);
        }
        let at = n.corridorsAtStation.get(gid);
        if (!at) n.corridorsAtStation.set(gid, (at = []));
        if (!at.includes(cid)) at.push(cid);
        return gid;
      });
      n.corridors.set(cid, {
        id: cid, menuLineIds: corMenuLines.get(cid) ?? [],
        stopGids: gids, stopNames: names, d0Label: null, d1Label: null,
      });
    }
    for (const at of n.corridorsAtStation.values()) at.sort((a, b) => a - b);

    // 站点页把跨零点的末班车放在「0 时」块（排在 23 时之后）；解析后按 0:xx 记录，
    // 载入时统一归入次日（4:00 前不可能是正常首班车），避免与清晨时刻混淆
    for (const dirs of Object.values(weekTables)) {
      for (let d = 0; d < 2; d++) {
        const arr = dirs[d];
        if (!arr) continue;
        let changed = false;
        for (let i = 0; i < arr.length; i++) if (arr[i] < 4 * 3600) { arr[i] += 86400; changed = true; }
        if (changed) arr.sort((a, b) => a - b);
      }
    }
    n.tables = new Map(Object.entries(weekTables));

    // 方向标签（往某站）取自时刻表；校验其必须是走廊端点，防止站序或标签错乱
    for (const [cid, c] of n.corridors) {
      const lab = (raw.labels ?? {})[cid];
      const l0 = lab ? lab.split('|').find((s) => s.startsWith('0:'))?.slice(2).trim() ?? null : null;
      const l1 = lab ? lab.split('|').find((s) => s.startsWith('1:'))?.slice(2).trim() ?? null : null;
      if (l0 != null && l0 !== c.stopNames[0] && l0 !== c.stopNames[c.stopNames.length - 1])
        throw new Error(`走廊 ${cid} 方向标签(${l0}/${l1})与车站端点(${c.stopNames[0]}/${c.stopNames[c.stopNames.length - 1]})不匹配`);
      c.d0Label = l0;
      c.d1Label = l1;
    }

    // 官网同线站对时间。官网站名用「/」分隔（如 苏州园区/火车站、陆慕/古巷），
    // 时刻表来源是连写，故统一去掉「/」再匹配
    const normName = (s) => s.replace(/\//g, '');
    const offPos = new Map(), offPair = new Map();
    for (const [lineName, idx, name] of raw.officialLines) {
      let pos = offPos.get(lineName);
      if (!pos) { offPos.set(lineName, (pos = new Map())); offPair.set(lineName, []); }
      pos.set(normName(name), idx);
      offPair.get(lineName)[idx] = normName(name);
    }
    for (const [lineName, names] of offPair) {
      const sz = names.length;
      const tri = [];
      for (let i = 0; i < sz; i++) {
        tri.push([]);
        for (let j = 0; j < sz; j++) tri[i].push([0, 0]);
      }
      offPair.set(lineName, tri);
    }
    for (const [lineName, a, b, fwd, bwd] of raw.officialPairs) {
      const pos = offPos.get(lineName), tri = offPair.get(lineName);
      if (!pos || !tri) continue;
      const pi = pos.get(normName(a)), pj = pos.get(normName(b));
      if (pi === undefined || pj === undefined || pi >= pj) continue;
      if (fwd) tri[pi][pj][0] = fwd * 60;
      if (bwd) tri[pi][pj][1] = bwd * 60;
    }

    // 每走廊构建站对时间矩阵
    for (const [cid, c] of n.corridors) {
      const names = c.stopNames;
      const sz = names.length;
      const mat = [];
      for (let i = 0; i < sz; i++) mat.push(new Array(sz).fill(-1));
      const corrLines = new Map(); // 官网线路名 -> {offIdx, sameDir}
      for (const menuLine of c.menuLineIds) {
        const lname = `${menuLine}号线`;
        const pos = offPos.get(lname);
        if (!pos) continue;
        const offIdx = new Map();
        let minCorr = Infinity, maxCorr = -1, firstOffIdx = -1, lastOffIdx = -1;
        const nOff = pos.size;
        for (const [name, offI] of pos) {
          const cIdx = names.indexOf(name);
          if (cIdx < 0) continue;
          offIdx.set(name, offI);
          if (offI === 0) firstOffIdx = cIdx;
          if (offI === nOff - 1) lastOffIdx = cIdx;
          if (cIdx < minCorr) minCorr = cIdx;
          if (cIdx > maxCorr) maxCorr = cIdx;
        }
        const sameDir = firstOffIdx < 0 || lastOffIdx < 0 ? minCorr <= maxCorr : firstOffIdx <= lastOffIdx;
        if (offIdx.size > 0) corrLines.set(lname, { offIdx, sameDir });
      }
      for (let i = 0; i < sz; i++) {
        for (let j = i + 1; j < sz; j++) {
          for (const [lname, cl] of corrLines) {
            const pi = cl.offIdx.get(normName(names[i])), pj = cl.offIdx.get(normName(names[j]));
            if (pi === undefined || pj === undefined || pi === pj) continue;
            const tri = offPair.get(lname);
            const hi = Math.min(pi, pj), lo = Math.max(pi, pj);
            const fwd = tri[hi][lo][0], bwd = tri[hi][lo][1];
            if (fwd <= 0 && bwd <= 0) continue;
            const ij = (pi < pj) === cl.sameDir ? fwd : bwd;
            const ji = (pi < pj) === cl.sameDir ? bwd : fwd;
            if (ij > 0) mat[i][j] = ij;
            if (ji > 0) mat[j][i] = ji;
            break;
          }
        }
      }
      n.pairMatrix.set(cid, mat);
    }
    n.ops = raw.operations ?? {};
    n.buildRuns();
    return n;
  }

  /**
   * 由逐站时刻表重建列车运行图。
   * 站点页只列停靠时刻（大站快车跳过的站没有），终点站（含小交路终到站）不记到达时刻，
   * 因此：
   *   - 相邻站按「无越行」顺序配对：到达不得早于本站发车 + 站间运行时间（hop 取官网站对，
   *     不准时用时刻表相互关推算）；大站快车跳过的站按多站补链（最远 MAX_SKIP 站）；
   *   - 配对率过低（<80%）视为运营分界（如 6 号线南斜步：两段小交路不贯通），不跨段串联；
   *   - 终到：折返站（运营配置）直接终到；段终点（运营配置）前因站点页数据缺失断链的，
   *     按 hop 链延伸到段终点（快车只记终点、普通车逐站推算）；其余推算到下一站；
   *   - 跨走廊贯通（运营配置）：A 线到贯通站终到的列车，若 B 线同方向下一站有发车时刻吻合
   *     的列车，为该车补上贯通站停靠（如 7 号线支线车在红庄续行 4 号线）。
   */
  buildRuns() {
    const TOL = 60;        // 时刻配对容差（秒）：到达最多晚 1 分钟，不允许早于运行时间到达
    const MIN_RATE = 0.8;  // 配对率下限，低于此判为运营分界
    const MAX_SKIP = 6;    // 大站快车补链最大跨站数
    const DWELL = 60;      // 被跳过站的停站时间估计（秒）
    const SKIP_TOL = 120;  // 跨站补链容差（秒）：快车运行时刻数据噪声较大
    const match = (a, b, hop, tol = TOL) => {
      const pairs = [];
      let i = 0, j = 0;
      while (i < a.length && j < b.length) {
        const d = b[j] - a[i] - hop;
        if (Math.abs(d) <= tol) { pairs.push([i, j]); i++; j++; }
        else if (d < 0) j++;
        else i++;
      }
      return pairs;
    };
    const pickHop = (a, b, off) => {
      if (!a.length || !b.length) return off > 0 ? off : 120;
      let best = off > 0 ? off : 0, bestN = off > 0 ? match(a, b, off).length : -1;
      if (bestN >= a.length) return best;  // 已全配对上，无需再试
      for (let h = 60; h <= 600; h += 60) {
        const n = match(a, b, h).length;
        if (n > bestN) { bestN = n; best = h; if (n >= a.length) break; }
      }
      return best > 0 ? best : 120;
    };
    const ops = this.ops ?? {};
    const hopOf = new Map();

    for (const [cid, c] of this.corridors) {
      const N = c.stopGids.length, mat = this.pairMatrix.get(cid);
      const coff = ops.corridors?.[cid] ?? {};

      for (let dir = 0; dir <= 1; dir++) {
        const order = [];
        for (let p = 0; p < N; p++) order.push(dir === 0 ? p : N - 1 - p);
        const deps = order.map((i) => this.table(cid, i, dir));
        const hop = [];
        for (let p = 0; p < N - 1; p++) hop.push(pickHop(deps[p], deps[p + 1], mat[order[p]][order[p + 1]]));
        // 运营配置可显式指定相邻站运行时间（官网站对相邻值有 ±1 分钟噪声，可用长站对校准）
        const hopFix = coff.hops?.[dir] ?? {};
        for (const [edge, min] of Object.entries(hopFix)) {
          const [a, b] = edge.split('→');
          const pa = order.indexOf(c.stopNames.indexOf(a)), pb = order.indexOf(c.stopNames.indexOf(b));
          if (pa >= 0 && pb === pa + 1) hop[pa] = min * 60;
        }
        hopOf.set(`${cid}|${dir}`, hop);

        const next = new Map(), prev = new Map();
        const boundary = [];
        for (let p = 0; p < N - 1; p++) {
          const A = deps[p], B = deps[p + 1];
          if (!A.length || !B.length) { boundary.push(true); continue; }
          const pairs = match(A, B, hop[p]);
          const rate = Math.min(pairs.length / A.length, pairs.length / B.length);
          boundary.push(rate < MIN_RATE);
          if (rate < MIN_RATE) continue;
          for (const [i, j] of pairs) {
            next.set(`${p}|${i}`, `${p + 1}|${j}`);
            prev.set(`${p + 1}|${j}`, `${p}|${i}`);
          }
        }
        // 大站快车多站补链：本站有车、下游 k 站时刻吻合，k 优先取小
        for (let p = 0; p < N; p++) {
          for (let k = 2; k <= MAX_SKIP && p + k < N; k++) {
            if (boundary[p + k - 1]) break;
            for (let i = 0; i < deps[p].length; i++) {
              if (next.has(`${p}|${i}`)) continue;
              // 跨站时刻 = 沿途 hop 之和 − 被跳过站的停站时间（约 1 分/站）
              let expect = deps[p][i] - (k - 1) * DWELL;
              for (let d = 0; d < k; d++) expect += hop[p + d];
              for (let j = 0; j < deps[p + k].length; j++) {
                if (prev.has(`${p + k}|${j}`)) continue;
                if (Math.abs(deps[p + k][j] - expect) <= SKIP_TOL) {
                  next.set(`${p}|${i}`, `${p + k}|${j}`);
                  prev.set(`${p + k}|${j}`, `${p}|${i}`);
                  break;
                }
              }
            }
          }
        }

        const runs = [], seen = new Set();
        for (let p = 0; p < N; p++) {
          for (let i = 0; i < deps[p].length; i++) {
            const key = `${p}|${i}`;
            if (seen.has(key) || prev.has(key)) continue;
            const stops = [];
            let cur = key;
            while (cur) {
              seen.add(cur);
              const [pp, ii] = cur.split('|').map(Number);
              stops.push([order[pp], deps[pp][ii]]);
              cur = next.get(cur);
            }
            runs.push({ stops });
          }
        }
        // 终到处理
        const posOf = (idx) => (dir === 0 ? idx : N - 1 - idx);
        const idxOf = new Map(c.stopNames.map((n, i) => [n, i]));
        // 尾段合并（先于终到判定）：推算的下一站到达与自成一列的短链首值接近时并入本列
        for (const run of runs) {
          if (run.merged) continue;
          while (true) {
            const last = run.stops[run.stops.length - 1];
            const p = posOf(last[0]);
            if (p >= N - 1) break;
            const expect = last[1] + hop[p];
            const nextIdx = order[p + 1];
            const frag = runs.find((f) => f !== run && !f.merged && f.stops.length === 1
              && f.stops[0][0] === nextIdx && Math.abs(f.stops[0][1] - expect) <= SKIP_TOL);
            if (!frag) break;
            run.stops.push(...frag.stops);
            frag.merged = true;
          }
        }
        const turnbacks = (coff.turnbacks?.[dir] ?? [])
          .map((t) => (typeof t === 'string' ? { at: t } : t))
          .map((t) => ({ idx: idxOf.get(t.at), fast: !!t.fast }))
          .filter((t) => t.idx !== undefined);
        const termini = (coff.termini?.[dir] ?? [])
          .map((t) => [idxOf.get(t.from), idxOf.get(t.at)])
          .filter(([a, b]) => a !== undefined && b !== undefined);
        for (const run of runs) {
          const last = run.stops[run.stops.length - 1];
          const fast = run.stops.some((s, i) => i > 0 && s[0] - run.stops[i - 1][0] !== (dir === 0 ? 1 : -1));
          // 折返站：列车终到于此（带 fast 限定的只对越站快车生效）
          if (turnbacks.some((t) => t.idx === last[0] && (!t.fast || fast))) continue;
          let term = -1;
          for (const [from, at] of termini) {
            const ps = posOf(run.stops[0][0]), pl = posOf(last[0]);
            if (ps >= posOf(from) && ps < posOf(at) && pl < posOf(at)) { term = at; break; }
          }
          if (term >= 0) {
            // 段终点前数据缺失（站点页截断）：按 hop 链延伸到段终点；快车中间越站不记
            let cur = last[0], time = last[1];
            while (cur !== term) {
              const p = posOf(cur);
              time += hop[p];
              cur = order[p + 1];
              if (!fast || cur === term) run.stops.push([cur, time]);
            }
            continue;
          }
          const p = posOf(last[0]);
          if (p < N - 1) run.stops.push([order[p + 1], last[1] + hop[p]]);
        }

        this.runs.set(`${cid}|${dir}`, runs.filter((r) => !r.merged));
      }
    }

    // 跨走廊贯通接续
    for (const rel of ops.through ?? []) {
      const cidA = Number(rel.from.corridor), cidB = Number(rel.to.corridor);
      const cA = this.corridors.get(cidA), cB = this.corridors.get(cidB);
      if (!cA || !cB) continue;
      const atA = cA.stopNames.indexOf(rel.at), atB = cB.stopNames.indexOf(rel.at);
      if (atA < 0 || atB < 0) continue;
      const NB = cB.stopGids.length, dirB = rel.to.dir;
      const orderB = [];
      for (let p = 0; p < NB; p++) orderB.push(dirB === 0 ? p : NB - 1 - p);
      const posB = orderB.indexOf(atB);
      if (posB < 0 || posB >= NB - 1) continue;
      const nextB = orderB[posB + 1];
      const hopB = hopOf.get(`${cidB}|${dirB}`)[posB];
      const runsB = this.runs.get(`${cidB}|${dirB}`) ?? [];
      for (const run of this.runs.get(`${cidA}|${rel.from.dir}`) ?? []) {
        const last = run.stops[run.stops.length - 1];
        if (last[0] !== atA) continue;
        const want = last[1] + hopB;
        const cand = runsB.find((r) => r.stops[0][0] === nextB
          && r.stops[0][1] >= want && r.stops[0][1] <= want + TOL);
        if (cand) {
          cand.stops.unshift([atB, last[1]]);
          run.cont = { corridor: cidB };  // 同车续行：到贯通站后直接进入对接走廊
        } else {
          // B 侧列车本身就从贯通站始发（同一物理列车，时刻相同）：只建立续行标记
          const cand2 = runsB.find((r) => r.stops[0][0] === atB && Math.abs(r.stops[0][1] - last[1]) <= TOL);
          if (cand2) run.cont = { corridor: cidB };
        }
      }
    }

    // 登记可上车次与可达站数
    for (const [key, runs] of this.runs) {
      const [cid, dir] = key.split('|').map(Number);
      for (const run of runs) {
        for (let k = 0; k < run.stops.length - 1; k++) {  // 末站是到达，不能上车
          const bkey = `${cid}|${dir}|${run.stops[k][0]}`;
          let list = this.boardAt.get(bkey);
          if (!list) this.boardAt.set(bkey, (list = []));
          list.push({ dep: run.stops[k][1], run, pos: k });
        }
      }
    }
    for (const [key, list] of this.boardAt) {
      list.sort((a, b) => a.dep - b.dep);
      const seen = new Set();
      for (const { run, pos } of list) {
        for (let s = pos + 1; s < run.stops.length; s++) seen.add(run.stops[s][0]);
      }
      this.reachAt.set(key, seen.size);
    }
  }

  /** 某走廊某方向某站可上的列车（按发车时刻升序） */
  boardings(cid, dir, idx) {
    return this.boardAt.get(`${cid}|${dir}|${idx}`) ?? [];
  }

  /** 某站起该方向可达的下游站数（用于提前结束逐班展开） */
  reachCount(cid, dir, idx) {
    return this.reachAt.get(`${cid}|${dir}|${idx}`) ?? 0;
  }

  table(cid, idx, dir) {
    const t = this.tables.get(`${cid}|${idx}`);
    return t ? t[dir] : [];
  }

  stopIndex(cid, gid) {
    return this.corridors.get(cid).stopGids.indexOf(gid);
  }

  gid(name) {
    const g = this.gidOfName.get(String(name).trim());
    return g === undefined ? null : g;
  }

  suggest(input) {
    const q = String(input).trim();
    const out = [];
    if (!q) return out;
    for (const name of this.gidOfName.keys()) {
      if (name.includes(q) || q.includes(name) || commonPrefix(name, q) >= 2) out.push(name);
    }
    return out;
  }
}

function commonPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return n;
}

const START = -1;
const TYPE_START = 0, TYPE_RIDE = 1, TYPE_TRANSFER = 2;

/** 方案比较键：时间小者优 → 换乘候车余量合计大者优 → 换乘次数小者优 */
function cmpCost(a, b) {
  if (a.time !== b.time) return a.time - b.time;
  if (a.gap !== b.gap) return b.gap - a.gap;
  return a.count - b.count;
}

/** 状态键：车站 << 7 | (走廊+2) | 是否刚换乘到站台（与 Java 版 Router.key 一致） */
const key = (gid, corridor, afterTransfer) => gid * 128 + (corridor + 2) + (afterTransfer ? 64 : 0);
const decodeKey = (k) => {
  const low = k & 127;
  return { gid: Math.floor(k / 128), corridor: (low & 63) - 2, afterTransfer: (low & 64) !== 0 };
};

/** 最小堆（同 Java PriorityQueue + Cost 比较器） */
class Heap {
  constructor(cmp) { this.a = []; this.cmp = cmp; }
  get size() { return this.a.length; }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.cmp(a[i], a[p]) >= 0) break;
      [a[i], a[p]] = [a[p], a[i]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0], last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && this.cmp(a[l], a[m]) < 0) m = l;
        if (r < a.length && this.cmp(a[r], a[m]) < 0) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
}

/** 可上列车列表（按发车升序）中第一个 dep >= t 的下标；无则 -1 */
function firstAtOrAfter(list, t) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].dep < t) lo = mid + 1; else hi = mid;
  }
  return lo < list.length ? lo : -1;
}

export class Router {
  constructor(net, transferSec) {
    this.net = net;
    this.transferSec = transferSec;
  }

  /** 给定最早出发时刻，返回最早到达的方案（内部实现；对外见 routeDepart） */
  fastestFrom(fromGid, toGid, startSec) {
    const net = this.net;
    if (fromGid === toGid) return { startSec, boardSec: startSec, arriveSec: startSec, rows: [] };

    const bestCost = new Map(), parent = new Map();
    const pq = new Heap((a, b) => cmpCost(a.cost, b.cost));
    const startKey = key(fromGid, START, false);
    const startCost = { time: startSec, gap: 0, count: 0 };
    bestCost.set(startKey, startCost);
    pq.push({ cost: startCost, key: startKey });

    while (pq.size > 0) {
      const cur = pq.pop();
      if (bestCost.get(cur.key) !== cur.cost) continue;
      const c = cur.cost, k = cur.key;
      const { gid, corridor, afterTransfer } = decodeKey(k);

      if (corridor === START) {
        for (const l of net.corridorsAtStation.get(gid) ?? []) {
          this.relaxEdge(bestCost, parent, pq, key(gid, l, false), { time: c.time, gap: c.gap, count: c.count },
            { type: TYPE_START, fromGid: gid, fromCorridor: START, corridorId: l, dir: -1, toGid: gid, departSec: c.time, arriveSec: c.time }, k);
        }
        continue;
      }
      const idx = net.stopIndex(corridor, gid);
      const stops = net.corridors.get(corridor).stopGids;
      for (let dir = 0; dir <= 1; dir++) {
        const list = net.boardings(corridor, dir, idx);
        const b = firstAtOrAfter(list, c.time);
        if (b < 0) continue;
        const reachable = net.reachCount(corridor, dir, idx);
        const covered = new Set();
        const hasCont = list.some((x) => x.run.cont);  // 有同车续行班次时不能提前结束扫描
        // 按发车顺序逐班展开；某站首次出现即为最早到达（无越行），此后各班的同一站不再松弛
        for (let bi = b; bi < list.length && (hasCont || covered.size < reachable); bi++) {
          const { run, pos, dep } = list[bi];
          const gapAdd = afterTransfer ? dep - c.time : 0;
          for (let s = pos + 1; s < run.stops.length; s++) {
            const nidx = run.stops[s][0];
            const arrive = run.stops[s][1];
            if (!covered.has(nidx)) {
              covered.add(nidx);
              const edge = { type: TYPE_RIDE, fromGid: gid, fromCorridor: corridor, corridorId: corridor, dir, toGid: stops[nidx], run, fromPos: pos, toPos: s, departSec: dep, arriveSec: arrive };
              this.relaxEdge(bestCost, parent, pq, key(stops[nidx], corridor, false), { time: arrive, gap: c.gap + gapAdd, count: c.count }, edge, k);
            }
            // 同车续行（跨走廊贯通）：本车终点站即对接走廊起点，不受同站最早到达支配，不算换乘
            if (run.cont && s === run.stops.length - 1) {
              const edge = { type: TYPE_RIDE, fromGid: gid, fromCorridor: corridor, corridorId: corridor, dir, toGid: stops[nidx], run, fromPos: pos, toPos: s, departSec: dep, arriveSec: arrive };
              this.relaxEdge(bestCost, parent, pq, key(stops[nidx], run.cont.corridor, false), { time: arrive, gap: c.gap + gapAdd, count: c.count }, edge, k);
            }
          }
        }
      }
      for (const m of net.corridorsAtStation.get(gid) ?? []) {
        if (m === corridor) continue;
        this.relaxEdge(bestCost, parent, pq, key(gid, m, true), { time: c.time + this.transferSec, gap: c.gap, count: c.count + 1 },
          { type: TYPE_TRANSFER, fromGid: gid, fromCorridor: corridor, corridorId: m, dir: -1, toGid: gid, departSec: c.time, arriveSec: c.time + this.transferSec }, k);
      }
    }

    // 代价完全并列时取状态键较小者，保证 JS/Java 遍历顺序不同也能选出同一条
    let bestKey = -1, bestC = null;
    for (const [kk, cc] of bestCost) {
      if (decodeKey(kk).gid !== toGid) continue;
      if (bestC === null || cmpCost(cc, bestC) < 0 || (cmpCost(cc, bestC) === 0 && kk < bestKey)) { bestC = cc; bestKey = kk; }
    }
    if (bestKey < 0) return null;

    const chain = [];
    for (let k = bestKey; ;) {
      const e = parent.get(k);
      if (e === undefined) break;
      chain.push(e);
      if (e.type === TYPE_START) break;
      k = e.from;
    }
    chain.reverse();
    return this.buildPlan(chain, startSec, bestC.time);
  }

  relaxEdge(best, parent, pq, k, cost, edge, fromKey) {
    const old = best.get(k);
    if (old !== undefined && cmpCost(old, cost) <= 0) return;
    best.set(k, cost);
    parent.set(k, { ...edge, from: fromKey });
    pq.push({ cost, key: k });
  }

  /**
   * 给定最早出发时刻，返回全部并列最快（到达时刻同为最早）的方案。
   * 并列最早到达时取最晚出发的方案（同样最早到达就不必更早到站台，尽量少等车）。
   */
  routeDepartAll(fromGid, toGid, startSec) {
    if (fromGid === toGid) return [{ startSec, boardSec: startSec, arriveSec: startSec, rows: [] }];
    const first = this.collectAll(fromGid, toGid, startSec);
    if (first.plans.length === 0) return [];
    // 以 A* 为期限二分出最晚出发时刻（与单选 routeDepart 同一逻辑），再从该时刻重新枚举并列方案：
    // 「多等一班车也能同一时刻到达」的方案不在「各站最早到达」子图上，必须换出发点重算
    const probe = this.routeArrive(fromGid, toGid, first.minArrive);
    const maxBoard = Math.max(...first.plans.map((p) => p.boardSec));
    if (probe && probe.boardSec > maxBoard) {
      const later = this.collectAll(fromGid, toGid, probe.boardSec);
      // 展示用的出发时刻仍取用户查询的时刻
      return later.plans.map((p) => ({ ...p, startSec }));
    }
    return first.plans;
  }

  /**
   * routeDepartAll 的内部实现：给定查询出发时刻，
   * 阶段一按 (时间, 换乘候车余量, 换乘次数) 字典序求各状态最优代价；
   * 阶段二只在「沿紧边前进不推迟到达」的子图上枚举全部最短路径，
   * 因此换乘点不同、或换乘次数不同但到达时刻相同的方案都会列出。
   */
  collectAll(fromGid, toGid, startSec) {
    const net = this.net;
    const startKey = key(fromGid, START, false);
    const bestCost = new Map([[startKey, { time: startSec, gap: 0, count: 0 }]]);
    const pq = new Heap((a, b) => cmpCost(a.cost, b.cost));
    pq.push({ cost: bestCost.get(startKey), key: startKey });

    while (pq.size > 0) {
      const cur = pq.pop();
      if (bestCost.get(cur.key) !== cur.cost) continue;
      const { gid, corridor, afterTransfer } = decodeKey(cur.key);
      const c = cur.cost;
      const idx = corridor === START ? -1 : net.stopIndex(corridor, gid);

      if (corridor === START) {
        for (const l of net.corridorsAtStation.get(gid) ?? []) {
          this.relaxCost(bestCost, pq, key(gid, l, false), { time: c.time, gap: c.gap, count: c.count });
        }
        continue;
      }
      const stops = net.corridors.get(corridor).stopGids;
      for (let dir = 0; dir <= 1; dir++) {
        const list = net.boardings(corridor, dir, idx);
        const b = firstAtOrAfter(list, c.time);
        if (b < 0) continue;
        const reachable = net.reachCount(corridor, dir, idx);
        const covered = new Set();
        const hasCont = list.some((x) => x.run.cont);
        for (let bi = b; bi < list.length && (hasCont || covered.size < reachable); bi++) {
          const { run, pos, dep } = list[bi];
          const gapAdd = afterTransfer ? dep - c.time : 0;
          for (let s = pos + 1; s < run.stops.length; s++) {
            const nidx = run.stops[s][0];
            const arrive = run.stops[s][1];
            const nc = { time: arrive, gap: c.gap + gapAdd, count: c.count };
            if (!covered.has(nidx)) {
              covered.add(nidx);
              this.relaxCost(bestCost, pq, key(stops[nidx], corridor, false), nc);
            }
            // 同车续行（跨走廊贯通）
            if (run.cont && s === run.stops.length - 1)
              this.relaxCost(bestCost, pq, key(stops[nidx], run.cont.corridor, false), { ...nc });
          }
        }
      }
      for (const m of net.corridorsAtStation.get(gid) ?? []) {
        if (m === corridor) continue;
        this.relaxCost(bestCost, pq, key(gid, m, true), { time: c.time + this.transferSec, gap: c.gap, count: c.count + 1 });
      }
    }

    let minArrive = Infinity;
    for (const [k, c] of bestCost) if (decodeKey(k).gid === toGid && c.time < minArrive) minArrive = c.time;
    if (minArrive === Infinity) return { minArrive, plans: [] };

    // 先按无约束枚举（快），再滤掉重复经过车站的方案；
    // 只有「全部最快方案都要重复经过车站」时才带约束重新枚举（少见，代价可接受）
    const collect = (enforceVisited) => {
      const out = [];
      this.enumerate(fromGid, toGid, startSec, minArrive, bestCost, out, enforceVisited);
      out.sort((a, b) => cmpCost(a.cost, b.cost));
      return dedupePlans(out.map((x) => this.buildPlan(x.path, startSec, minArrive, true)));
    };
    let plans = collect(false).filter((p) => !hasRepeatStation(p));
    if (plans.length === 0) plans = collect(true);
    // 并列最早到达时只保留最晚出发的方案（同一时刻到达，不必更早到站台）
    let latestBoard = -1;
    for (const p of plans) if (p.boardSec > latestBoard) latestBoard = p.boardSec;
    return { minArrive, plans: plans.filter((p) => p.boardSec === latestBoard) };
  }

  relaxCost(best, pq, k, cost) {
    const old = best.get(k);
    if (old !== undefined && cmpCost(old, cost) <= 0) return;
    best.set(k, cost);
    pq.push({ cost, key: k });
  }

  /**
   * DFS 枚举：只在「沿紧边走到下一状态仍等于其最优代价」时前进。
   * 同一线路同一方向上「下车后立刻又上同一班车」与「一次坐到底」等价，
   * 这类拆分会让枚举量爆炸并产生重复方案，因此在续乘时不重复上同一班车。
   */
  enumerate(fromGid, toGid, startSec, minArrive, bestCost, out, enforceVisited = false) {
    const net = this.net;
    const seen = new Set();
    // 紧边只看到达时刻：等时但换乘点/换乘次数不同的经由也要列出（重复经由由 dedupePlans 去重）
    const eq = (k, cost) => bestCost.get(k)?.time === cost.time;

    // ridden：是否已乘过车。起点站可直选任一走廊，未乘车时再"换乘"只会产生伪方案
    // visited：已经过的车站集合（仅 enforceVisited 时维护），保证不重复经过同一车站
    const walk = (gid, corridor, afterTransfer, cost, path, ridden, visited) => {
      if (gid === toGid && cost.time === minArrive) {
        out.push({ path: [...path], cost: { ...cost } });
        return;
      }
      if (cost.time > minArrive) return;
      // 同一 (状态, 代价, 步数) 只展开一次：折返列车会形成零耗时环
      // （visited 已保证不会重复经过车站，签名里不必再带它，否则状态数会爆炸）
      const sig = `${gid}/${corridor}/${afterTransfer}/${cost.time}/${cost.gap}/${cost.count}/${path.length}`;
      if (seen.has(sig)) return;
      seen.add(sig);

      if (corridor === START) {
        for (const l of net.corridorsAtStation.get(gid) ?? []) {
          const nc = { time: cost.time, gap: cost.gap, count: cost.count };
          if (!eq(key(gid, l, false), nc)) continue;
          path.push({ type: TYPE_START, fromGid: gid, corridorId: l, dir: -1, toGid: gid, departSec: cost.time, arriveSec: cost.time });
          walk(gid, l, false, nc, path, false, visited);
          path.pop();
        }
        return;
      }

      const idx = net.stopIndex(corridor, gid);
      const stops = net.corridors.get(corridor).stopGids;
      for (let dir = 0; dir <= 1; dir++) {
        const list = net.boardings(corridor, dir, idx);
        const b = firstAtOrAfter(list, cost.time);
        if (b < 0) continue;
        const reachable = net.reachCount(corridor, dir, idx);
        const covered = new Set();
        const hasCont = list.some((x) => x.run.cont);
        for (let bi = b; bi < list.length && (hasCont || covered.size < reachable); bi++) {
          const { run, pos, dep } = list[bi];
          const gapAdd = afterTransfer ? dep - cost.time : 0;
          const nv = visited === null ? null : new Set(visited);
          for (let s = pos + 1; s < run.stops.length; s++) {
            const nidx = run.stops[s][0];
            const stopGid = stops[nidx];
            if (visited !== null && visited.has(stopGid)) break;   // 再次经过已访问车站：本班车更远的站也不可达
            if (nv !== null) nv.add(stopGid);
            const arrive = run.stops[s][1];
            const nc = { time: arrive, gap: cost.gap + gapAdd, count: cost.count };
            const isLast = s === run.stops.length - 1;
            const targets = [];
            if (!covered.has(nidx)) { covered.add(nidx); targets.push(corridor); }
            if (run.cont && isLast) targets.push(run.cont.corridor);  // 同车续行
            for (const tcorr of targets) {
              if (!eq(key(stops[nidx], tcorr, false), nc)) continue;
              path.push({ type: TYPE_RIDE, fromGid: gid, corridorId: corridor, dir, toGid: stops[nidx], run, fromPos: pos, toPos: s, departSec: dep, arriveSec: arrive });
              walk(stops[nidx], tcorr, false, nc, path, true, nv);
              path.pop();
            }
          }
        }
      }
      if (!ridden) return;   // 起点未乘车即可选任一走廊，此时"换乘"只会生成伪方案
      for (const m of net.corridorsAtStation.get(gid) ?? []) {
        if (m === corridor) continue;
        const nc = { time: cost.time + this.transferSec, gap: cost.gap, count: cost.count + 1 };
        if (!eq(key(gid, m, true), nc)) continue;
        path.push({ type: TYPE_TRANSFER, fromGid: gid, corridorId: m, dir: -1, toGid: gid, departSec: cost.time, arriveSec: nc.time });
        walk(gid, m, true, nc, path, true, visited);
        path.pop();
      }
    };

    walk(fromGid, START, false, { time: startSec, gap: 0, count: 0 }, [], false,
      enforceVisited ? new Set([fromGid]) : null);
  }

  /**
   * 给定最早出发时刻，返回最早到达的方案；并列最早到达时取最晚出发的方案
   * （同样能最早到达就不必更早到站台，尽量少等车）。
   */
  routeDepart(fromGid, toGid, startSec) {
    const plan = this.fastestFrom(fromGid, toGid, startSec);
    if (!plan || fromGid === toGid) return plan;
    // 在保证同一到达时刻 A* 的前提下求最晚出发：等价于「以 A* 为期限求最晚出发」
    const best = this.routeArrive(fromGid, toGid, plan.arriveSec) ?? plan;
    // 单方案若重复经过车站，改用带约束的枚举结果（少见，兜底）
    return hasRepeatStation(best) ? (this.routeDepartAll(fromGid, toGid, startSec)[0] ?? best) : best;
  }

  /** 给定到达时限，返回"最晚出发仍不迟到"的方案；无法按时到达返回 null（与 Java 版一致） */
  routeArrive(fromGid, toGid, deadlineSec) {
    const net = this.net;
    const cands = new Set();
    for (const c of net.corridorsAtStation.get(fromGid) ?? []) {
      const idx = net.stopIndex(c, fromGid);
      for (let dir = 0; dir <= 1; dir++) for (const sec of net.table(c, idx, dir)) cands.add(sec);
    }
    if (cands.size === 0) return null;
    const cs = [...cands].sort((a, b) => a - b);

    const first = this.fastestFrom(fromGid, toGid, cs[0]);
    if (first === null || first.arriveSec > deadlineSec) return null;

    let bestPlan = first;
    let lo = 0, hi = cs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const p = this.fastestFrom(fromGid, toGid, cs[mid]);
      if (p !== null && p.arriveSec <= deadlineSec) { bestPlan = p; lo = mid + 1; } else { hi = mid - 1; }
    }
    return bestPlan;
  }

  /** 给定到达时限，返回最晚出发仍不迟到的全部并列方案（并列 = 出发时刻相同） */
  routeArriveAll(fromGid, toGid, deadlineSec) {
    const net = this.net;
    const cands = new Set();
    for (const c of net.corridorsAtStation.get(fromGid) ?? []) {
      const idx = net.stopIndex(c, fromGid);
      for (let dir = 0; dir <= 1; dir++) for (const sec of net.table(c, idx, dir)) cands.add(sec);
    }
    if (cands.size === 0) return [];
    const cs = [...cands].sort((a, b) => a - b);

    // 二分出仍能按时到达的最晚出发时刻（到达时刻随出发时刻单调不减）
    let lo = 0, hi = cs.length - 1, latest = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const plan = this.fastestFrom(fromGid, toGid, cs[mid]);
      if (plan !== null && plan.arriveSec <= deadlineSec) { latest = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    if (latest < 0) return [];

    // 取该出发时刻下全部并列最快方案，再去重与筛选
    const plans = dedupePlans(this.routeDepartAll(fromGid, toGid, cs[latest]).filter((p) => p.arriveSec <= deadlineSec));
    let latestBoard = -1;
    for (const p of plans) if (p.boardSec > latestBoard) latestBoard = p.boardSec;
    return plans.filter((p) => p.boardSec === latestBoard);
  }

  /**
   * 把路径还原成方案。
   * mergeSameLine 为真时把同一列车的连续乘车并成一段（仅多方案枚举用；
   * 单方案路径保持与 Java 版一致，以便逐字对拍）。
   */
  buildPlan(chain, startSec, arriveSec, mergeSameLine = false) {
    const plan = { startSec, boardSec: -1, arriveSec, rows: [] };
    for (const e of chain) {
      if (e.type === TYPE_TRANSFER) {
        plan.rows.push({ transfer: true, gid: e.fromGid, platformSec: e.arriveSec });
      } else if (e.type === TYPE_RIDE) {
        const last = plan.rows[plan.rows.length - 1];
        // 同一列车继续乘坐（枚举会把一段车拆成多步）
        if (last && last.run === e.run && last.toPos === e.fromPos && (mergeSameLine || last.boardSec === e.run.stops[e.fromPos][1])) {
          this.extendLeg(last, e);
        } else {
          const leg = this.newLeg(e);
          // 同车续行（跨走廊贯通）：上一段列车在终点站对接本段走廊，乘客不下车
          if (last && last.run?.cont && last.run.cont.corridor === e.corridorId
            && e.departSec === last.stopArriveSec[last.stopArriveSec.length - 1]) {
            leg.through = true;
          }
          plan.rows.push(leg);
          if (plan.boardSec < 0) plan.boardSec = e.departSec;
        }
      }
    }
    return plan;
  }

  /** 新建一段行程：取该班车实际停靠的站序与时刻 */
  newLeg(e) {
    const net = this.net;
    const stopGids = [], stopArriveSec = [];
    for (let s = e.fromPos; s <= e.toPos; s++) stopGids.push(net.corridors.get(e.corridorId).stopGids[e.run.stops[s][0]]);
    for (let s = e.fromPos + 1; s <= e.toPos; s++) stopArriveSec.push(e.run.stops[s][1]);
    return { transfer: false, through: false, corridorId: e.corridorId, dir: e.dir, run: e.run, toPos: e.toPos, boardSec: e.departSec, stopGids, stopArriveSec };
  }

  /** 延长一段行程至 e.toPos */
  extendLeg(leg, e) {
    const c = this.net.corridors.get(e.corridorId);
    for (let s = e.fromPos + 1; s <= e.toPos; s++) {
      leg.stopGids.push(c.stopGids[e.run.stops[s][0]]);
      leg.stopArriveSec.push(e.run.stops[s][1]);
    }
    leg.toPos = e.toPos;
  }
}

/** 方案是否重复经过同一车站（折返/绕环）。换乘站作为相邻两段的分界重复出现属正常 */
function hasRepeatStation(plan) {
  const seen = new Set();
  for (const row of plan.rows) {
    if (row.transfer) continue;
    for (let i = 0; i < row.stopGids.length; i++) {
      const gid = row.stopGids[i];
      if (i > 0 && seen.has(gid)) return true;
      seen.add(gid);
    }
  }
  return false;
}

/** 方案签名：按「换乘点 + 各乘车段的线路/方向/上下车站」判定，乘车中途换车不构成不同方案 */
function planSignature(plan) {
  return plan.rows.map((r) => (r.transfer
    ? `T${r.gid}`
    : `R${r.corridorId}/${r.dir}/${r.stopGids[0]}/${r.stopGids[r.stopGids.length - 1]}`)).join('|');
}

/** 按换乘次数与候车余量以外的顺序去重，保留先出现的（调用方已按字典序排好） */
function dedupePlans(plans) {
  const seen = new Set(), out = [];
  for (const p of plans) {
    const sig = planSignature(p);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(p);
  }
  return out;
}

/** 方案统计：换乘次数、换乘候车余量合计、经由站数 */
export function planStats(plan, transferSec) {
  let transfers = 0, gap = 0, stops = 0, prevArrive = -1, justTransferred = false;
  for (const row of plan.rows) {
    if (row.transfer) { transfers++; justTransferred = true; continue; }
    stops += row.stopGids.length - 1;
    // 只有真正换乘（有换乘行）才扣走行时间；同走廊续乘与跨走廊同车续行都不扣
    if (prevArrive >= 0) gap += (row.boardSec - prevArrive) - (justTransferred ? transferSec : 0);
    prevArrive = row.stopArriveSec[row.stopArriveSec.length - 1];
    justTransferred = false;
  }
  return { transfers, gap, stops };
}

export function corridorName(c) {
  return c.menuLineIds.map((i) => `${i}号线`).join('/');
}

/** 秒 -> HH:MM[:SS]，跨日显示"次日+N" */
export function formatTime(sec) {
  const day = Math.floor(sec / 86400);
  const rem = ((sec % 86400) + 86400) % 86400;
  const hh = String(Math.floor(rem / 3600)).padStart(2, '0');
  const mm = String(Math.floor((rem % 3600) / 60)).padStart(2, '0');
  const t = `${hh}:${mm}` + (rem % 60 !== 0 ? `:${String(rem % 60).padStart(2, '0')}` : '');
  return day > 0 ? `次日+${day} ${t}` : t;
}
