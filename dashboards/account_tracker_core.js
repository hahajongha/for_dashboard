/* Account Tracker — 계산 엔진 (순수 함수 · DOM 없음)
   - 월급 배분 요약: 통장별 이체 예정·완료, 변동 항목의 실제 출금과 차액(→ 공용통장 적립 / 보전)
   - 계좌 수익률: 시간가중(TWR) = 월별 Modified Dietz 수익률을 이어 붙인 값 — 입출금 시점·금액의 영향을 뺀 운용 수익률.
                  금액가중(IRR) = 입출금 시점까지 반영한 내 실제 수익률(참고).
   - 투자 계획: 항목별 시작 금액·월 납입·기대수익률로 12개월 예상 경로를 만들고 연결 계좌의 실제 값과 비교
   - 여러 기기 저장 충돌을 합치는 3-way merge, 엑셀(.xlsx) 내보내기
   브라우저: window.ATCore / Node: module.exports.
   금액 단위는 원(정수). 월 키: 연도 안에서는 "1"~"12", 계좌 기록은 "YYYY-MM". */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  else root.ATCore = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const VERSION = "1.0.0";
  const APP_ID = "account-tracker";
  const SCHEMA = 1;
  /* 입출금 시점 → 그달에서 남은 기간 비율 w (Modified Dietz 가중치) */
  const TIMING = { start: 1, mid: 0.5, end: 0 };
  const TIMING_LABEL = { start: "월초", mid: "월중", end: "월말" };
  const SOURCES = ["common", "DA", "HA"]; // 항목 재원: 공동(두 사람 급여 합) · DA 급여 · HA 급여
  const OWNERS = ["common", "DA", "HA"];
  const ACC_TYPES = ["증권(일반)", "ISA", "연금저축", "IRP", "해외주식", "예·적금", "코인", "기타"];
  const META_KEYS = ["rev", "savedAt", "savedBy"];

  /* ---------- 기본 도구 ---------- */
  const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
  const own = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
  const num = (v) => { const n = typeof v === "number" ? v : Number(v); return Number.isFinite(n) ? n : 0; };
  const numOrNull = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const str = (v, max) => String(v === null || v === undefined ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").slice(0, max || 200);
  const ID_RE = /^[a-z0-9]{4,24}$/;
  function uid() {
    const a = new Uint8Array(10);
    const c = typeof globalThis !== "undefined" && globalThis.crypto;
    if (c && c.getRandomValues) c.getRandomValues(a); else for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    return Array.from(a, (b) => (b % 36).toString(36)).join("");
  }
  const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

  /* 금액 입력 해석: "3,500,000" · "350만" · "1.2억" · "1억 2,500만" · "2천만" · "-5만" → 원(정수). 빈 값은 null, 해석 불가는 NaN */
  function parseAmount(text) {
    if (typeof text === "number") return Number.isFinite(text) ? Math.round(text) : NaN;
    let s = String(text === null || text === undefined ? "" : text).trim();
    if (!s) return null;
    s = s.replace(/[,\s₩원]/g, "");
    let sign = 1;
    if (/^[-−]/.test(s)) { sign = -1; s = s.slice(1); } else if (s[0] === "+") s = s.slice(1);
    if (!s || !/^(?:\d+(?:\.\d+)?|억|만|천)+$/.test(s)) return NaN;
    let total = 0, group = 0, cur = null;
    for (const t of s.match(/\d+(?:\.\d+)?|억|만|천/g)) {
      if (t === "천") { group += (cur === null ? 1 : cur) * 1000; cur = null; }
      else if (t === "만") { group += cur === null ? 0 : cur; total += (group || 1) * 1e4; group = 0; cur = null; }
      else if (t === "억") { group += cur === null ? 0 : cur; total += (group || 1) * 1e8; group = 0; cur = null; }
      else { if (cur !== null) return NaN; cur = Number(t); }
    }
    total += group + (cur === null ? 0 : cur);
    return sign * Math.round(total);
  }
  /* 퍼센트 입력: "5" · "5.5%" · "-2" → 숫자(%) */
  function parsePct(text) {
    const s = String(text === null || text === undefined ? "" : text).replace(/[%\s]/g, "").replace("−", "-");
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : NaN;
  }

  /* ---------- 연월 ---------- */
  const ymOf = (y, m) => `${y}-${String(m).padStart(2, "0")}`;
  const ymIndex = (s) => { const r = /^(\d{4})-(\d{2})$/.exec(s || ""); return r && +r[2] >= 1 && +r[2] <= 12 ? +r[1] * 12 + (+r[2] - 1) : NaN; };
  const ymFromIndex = (i) => ymOf(Math.floor(i / 12), (i % 12) + 1);
  const ymLabel = (s) => { const i = ymIndex(s); return Number.isFinite(i) ? `${Math.floor(i / 12)}.${String((i % 12) + 1).padStart(2, "0")}` : ""; };

  /* ---------- 문서 ---------- */
  function emptyYear() { return { template: [], months: {}, plan: { timing: "mid", items: [] } }; }
  function emptyMonth() { return { DA: null, HA: null, extra: null, extraMemo: "", memo: "", items: [] }; }
  function emptyDoc(year) {
    const banks = ["급여통장", "출금통장", "DA통장", "HA통장", "공용통장"].map((name) => ({ id: uid(), name }));
    const y = String(year || new Date().getFullYear());
    return {
      app: APP_ID, schema: SCHEMA, rev: 0, savedAt: "", savedBy: "",
      people: { DA: "DA", HA: "HA" },
      banks, salaryBank: banks[0].id, surplusBank: banks[4].id,
      years: { [y]: emptyYear() },
      accounts: [],
    };
  }
  function newItem(over) {
    return Object.assign({ id: uid(), name: "", src: "common", bank: "", amt: 0, variable: false, actual: null, done: false, paid: false, swept: false, memo: "" }, over || {});
  }
  function newPlanItem(over) {
    return Object.assign({ id: uid(), name: "", acc: "", start: null, startP: null, rate: 5, monthly: new Array(12).fill(0) }, over || {});
  }
  function newAccount(over) {
    return Object.assign({ id: uid(), name: "", org: "", type: ACC_TYPES[0], owner: "common", startYm: "", startPrincipal: 0, startValue: 0, endYm: "", timing: "mid", memo: "", records: {} }, over || {});
  }

  /* 불러온 문서(저장소·백업)를 검사해 알려진 필드만 남긴다. 형식이 아니면 예외 */
  function normalizeDoc(raw) {
    if (!isObj(raw) || raw.app !== APP_ID) throw new Error("Account Tracker 데이터 파일이 아닙니다");
    if (num(raw.schema) > SCHEMA) throw new Error("이 화면보다 새 버전에서 저장한 데이터입니다. 페이지를 새로 고친 뒤 다시 여세요");
    const seen = new Set();
    const okId = (v) => { let id = typeof v === "string" && ID_RE.test(v) && !seen.has(v) ? v : uid(); seen.add(id); return id; };
    const refId = (v) => (typeof v === "string" && ID_RE.test(v) ? v : "");
    const d = {
      app: APP_ID, schema: SCHEMA, rev: Math.max(0, Math.floor(num(raw.rev))), savedAt: str(raw.savedAt, 40), savedBy: str(raw.savedBy, 60),
      people: { DA: str(own(raw.people, "DA") ? raw.people.DA : "DA", 20) || "DA", HA: str(own(raw.people, "HA") ? raw.people.HA : "HA", 20) || "HA" },
      banks: [], salaryBank: "", surplusBank: "", years: {}, accounts: [],
    };
    for (const b of Array.isArray(raw.banks) ? raw.banks.slice(0, 60) : []) if (isObj(b)) d.banks.push({ id: okId(b.id), name: str(b.name, 40) || "통장" });
    d.salaryBank = refId(raw.salaryBank); d.surplusBank = refId(raw.surplusBank);
    const cleanItem = (it) => ({
      id: okId(it.id), name: str(it.name, 60), src: SOURCES.includes(it.src) ? it.src : "common", bank: refId(it.bank),
      amt: Math.round(num(it.amt)), variable: !!it.variable, actual: numOrNull(it.actual) === null ? null : Math.round(num(it.actual)),
      done: !!it.done, paid: !!it.paid, swept: !!it.swept, memo: str(it.memo, 120),
    });
    const items = (arr) => (Array.isArray(arr) ? arr.slice(0, 300).filter(isObj).map(cleanItem) : []);
    for (const [y, Y] of Object.entries(isObj(raw.years) ? raw.years : {})) {
      if (!/^\d{4}$/.test(y) || +y < 1990 || +y > 2100 || !isObj(Y)) continue;
      const out = emptyYear();
      out.template = items(Y.template);
      for (const [m, M] of Object.entries(isObj(Y.months) ? Y.months : {})) {
        if (!/^(?:[1-9]|1[0-2])$/.test(m) || !isObj(M)) continue;
        out.months[m] = {
          DA: numOrNull(M.DA) === null ? null : Math.round(num(M.DA)), HA: numOrNull(M.HA) === null ? null : Math.round(num(M.HA)),
          extra: numOrNull(M.extra) === null ? null : Math.round(num(M.extra)), extraMemo: str(M.extraMemo, 60), memo: str(M.memo, 300), items: items(M.items),
        };
      }
      const P = isObj(Y.plan) ? Y.plan : {};
      out.plan = {
        timing: own(TIMING, P.timing) ? P.timing : "mid",
        items: (Array.isArray(P.items) ? P.items.slice(0, 100) : []).filter(isObj).map((it) => ({
          id: okId(it.id), name: str(it.name, 60), acc: refId(it.acc),
          start: numOrNull(it.start) === null ? null : Math.round(num(it.start)), startP: numOrNull(it.startP) === null ? null : Math.round(num(it.startP)),
          rate: Math.max(-99, Math.min(1000, num(it.rate))),
          monthly: Array.from({ length: 12 }, (_, i) => Math.round(num(Array.isArray(it.monthly) ? it.monthly[i] : 0))),
        })),
      };
      d.years[y] = out;
    }
    for (const a of Array.isArray(raw.accounts) ? raw.accounts.slice(0, 200) : []) {
      if (!isObj(a)) continue;
      const acc = newAccount({
        id: okId(a.id), name: str(a.name, 60) || "계좌", org: str(a.org, 40), type: str(a.type, 20) || ACC_TYPES[0],
        owner: OWNERS.includes(a.owner) ? a.owner : "common",
        startYm: Number.isFinite(ymIndex(a.startYm)) ? a.startYm : "", endYm: Number.isFinite(ymIndex(a.endYm)) ? a.endYm : "",
        startPrincipal: Math.round(num(a.startPrincipal)), startValue: Math.round(num(a.startValue)),
        timing: own(TIMING, a.timing) ? a.timing : "mid", memo: str(a.memo, 200), records: {},
      });
      for (const [ym, r] of Object.entries(isObj(a.records) ? a.records : {})) {
        if (!Number.isFinite(ymIndex(ym)) || !isObj(r)) continue;
        acc.records[ym] = {
          in: Math.round(num(r.in)), out: Math.round(num(r.out)), v: numOrNull(r.v) === null ? null : Math.round(num(r.v)),
          t: own(TIMING, r.t) ? r.t : "", memo: str(r.memo, 120),
        };
      }
      if (!acc.startYm) { const ks = Object.keys(acc.records).sort(); acc.startYm = ks[0] || ymOf(new Date().getFullYear(), 1); }
      d.accounts.push(acc);
    }
    if (!d.banks.length) d.banks = emptyDoc().banks;
    const has = (id) => d.banks.some((b) => b.id === id);
    if (!has(d.salaryBank)) d.salaryBank = d.banks[0].id;
    if (!has(d.surplusBank)) d.surplusBank = (d.banks.find((b) => /공용/.test(b.name)) || d.banks[d.banks.length - 1]).id;
    if (!Object.keys(d.years).length) d.years[String(new Date().getFullYear())] = emptyYear();
    return d;
  }

  /* 이름 찾기: 통장 → 투자 계좌 */
  function targetName(doc, id) {
    const b = doc.banks.find((x) => x.id === id); if (b) return b.name;
    const a = doc.accounts.find((x) => x.id === id); if (a) return a.name;
    return id ? "(삭제된 통장)" : "(통장 미지정)";
  }
  const srcLabel = (doc, s) => (s === "DA" ? doc.people.DA : s === "HA" ? doc.people.HA : "공동");

  /* ---------- 월급 ---------- */
  function monthOf(doc, year, m) { const Y = doc.years[String(year)]; return (Y && Y.months[String(m)]) || null; }
  function salaryMonth(doc, year, m) {
    const M = monthOf(doc, year, m);
    const items = M ? M.items : [];
    const inc = { DA: M ? num(M.DA) : 0, HA: M ? num(M.HA) : 0, extra: M ? num(M.extra) : 0 };
    const income = inc.DA + inc.HA + inc.extra;
    const banks = new Map();
    const agg = (id) => {
      if (!banks.has(id)) banks.set(id, { id, name: targetName(doc, id), isAccount: doc.accounts.some((a) => a.id === id), planned: 0, transferred: 0, pending: 0, withdrawn: 0, diff: 0, swept: 0, n: 0, nDone: 0, items: [] });
      return banks.get(id);
    };
    for (const b of doc.banks) agg(b.id);
    const bySrc = { common: 0, DA: 0, HA: 0 };
    const c = { transfer: 0, transferDone: 0, paid: 0, paidDone: 0, variable: 0, actualIn: 0, sweep: 0, sweepDone: 0 };
    let allocated = 0, surplus = 0, shortfall = 0, sweptNet = 0;
    const rows = items.map((it) => {
      const amt = num(it.amt); allocated += amt;
      bySrc[SOURCES.includes(it.src) ? it.src : "common"] += amt;
      const b = agg(it.bank); b.planned += amt; b.n++; b.items.push(it.id);
      const stay = it.bank === doc.salaryBank; // 급여통장에 남기는 항목은 이체할 필요가 없다
      if (stay) { b.transferred += amt; b.nDone++; }
      else { c.transfer++; if (it.done) { c.transferDone++; b.transferred += amt; b.nDone++; } else b.pending += amt; }
      const actual = it.variable ? (it.actual === null || it.actual === undefined ? null : num(it.actual)) : amt;
      c.paid++; if (it.paid) { c.paidDone++; b.withdrawn += actual === null ? amt : actual; }
      let diff = 0;
      if (it.variable) {
        c.variable++;
        if (actual !== null) {
          c.actualIn++; diff = amt - actual;
          if (diff !== 0) {
            c.sweep++; b.diff += diff;
            if (diff > 0) surplus += diff; else shortfall -= diff;
            if (it.swept) { c.sweepDone++; b.swept += diff; sweptNet += diff; }
          }
        }
      }
      return { it, amt, actual, diff, stay };
    });
    const list = [...banks.values()].filter((b) => b.n > 0 || doc.banks.some((x) => x.id === b.id));
    const empty = !items.length && !income;
    const done = !empty && items.length > 0 && c.transferDone === c.transfer && c.actualIn === c.variable && c.sweepDone === c.sweep;
    return {
      year: +year, m: +m, exists: !!M, inc, income, allocated, unallocated: income - allocated, bySrc,
      banks: list, rows, surplus, shortfall, diffNet: surplus - shortfall, sweptNet, counts: c,
      status: empty ? "empty" : done ? "done" : "open",
    };
  }
  function salaryYear(doc, year) {
    const months = Array.from({ length: 12 }, (_, i) => salaryMonth(doc, year, i + 1));
    const tot = { income: 0, allocated: 0, unallocated: 0, diffNet: 0, DA: 0, HA: 0, extra: 0 };
    const byBank = new Map();
    for (const s of months) {
      tot.income += s.income; tot.allocated += s.allocated; tot.unallocated += s.unallocated; tot.diffNet += s.diffNet;
      tot.DA += s.inc.DA; tot.HA += s.inc.HA; tot.extra += s.inc.extra;
      for (const b of s.banks) { if (!byBank.has(b.id)) byBank.set(b.id, { id: b.id, name: b.name, planned: 0 }); byBank.get(b.id).planned += b.planned; }
    }
    // 열 순서: 통장 목록 순서 → 투자 계좌 → 그 밖(삭제된 통장)
    const order = (id) => { const i = doc.banks.findIndex((b) => b.id === id); if (i >= 0) return i; const j = doc.accounts.findIndex((a) => a.id === id); return j >= 0 ? 1000 + j : 9999; };
    const banks = [...byBank.values()].sort((a, b) => order(a.id) - order(b.id));
    return { months, tot, banks };
  }
  /* 전월(1월이면 전년 12월) 항목을 새 달 항목으로 복사: 금액·통장은 그대로, 체크와 실제 출금은 비운다 */
  function carryItems(items) {
    return (items || []).map((it) => newItem({ name: it.name, src: it.src, bank: it.bank, amt: num(it.amt), variable: !!it.variable, memo: it.memo || "" }));
  }

  /* ---------- 수익률 ---------- */
  /* 구간 수익률 (Modified Dietz)
     months[i] = { flows: [{a: 순입금(+입금/−출금), w: 그달 남은 비율}], v: 월말 평가금액 | null }
     평가금액이 있는 달마다 직전 평가 시점부터의 구간 수익률 R = (V_end − V_start − ΣF) / (V_start + Σ F·남은 기간 비율).
     평가금액이 빠진 달은 다음 평가 달 구간에 합쳐 계산한다(span = 구간 개월 수). R은 분모 ≤ 0(운용 자본 없음)이면 null. */
  function periodReturns(startValue, months) {
    let lastIdx = -1, lastV = num(startValue), pend = [], cum = 1;
    return months.map((mo, i) => {
      for (const f of mo.flows || []) if (f.a) pend.push({ k: i, a: f.a, w: f.w });
      if (mo.v === null || mo.v === undefined) return { ret: undefined, span: 0, cum: null };
      const L = i - lastIdx;
      let F = 0, W = 0;
      for (const f of pend) { F += f.a; W += (f.a * ((i - f.k) + f.w)) / L; }
      const den = lastV + W;
      const ret = den > 0 ? (mo.v - lastV - F) / den : null;
      if (ret !== null) cum *= 1 + ret;
      lastIdx = i; lastV = mo.v; pend = [];
      return { ret, span: L, cum: cum - 1 };
    });
  }
  /* 금액가중 수익률(IRR): cfs = [{t: 개월, a: 금액(투입 −, 회수·평가 +)}] → 월 수익률 r (이분법). 해가 없으면 null */
  function irrMonthly(cfs) {
    const cs = cfs.filter((c) => c.a !== 0);
    if (cs.length < 2 || !cs.some((c) => c.a < 0) || !cs.some((c) => c.a > 0)) return null;
    const t0 = Math.min(...cs.map((c) => c.t));
    const f = (r) => cs.reduce((s, c) => s + c.a / Math.pow(1 + r, c.t - t0), 0);
    let lo = -0.95, hi = 1, flo = f(lo), fhi = f(hi);
    for (let k = 0; k < 20 && flo * fhi > 0; k++) { hi *= 2; fhi = f(hi); }
    if (!(flo * fhi <= 0)) return null;
    for (let k = 0; k < 200; k++) {
      const mid = (lo + hi) / 2, fm = f(mid);
      if (flo * fm <= 0) hi = mid; else { lo = mid; flo = fm; }
      if (hi - lo < 1e-12) break;
    }
    return (lo + hi) / 2;
  }

  function accountRange(acc) {
    const s = ymIndex(acc.startYm), e = ymIndex(acc.endYm);
    return { s: Number.isFinite(s) ? s : NaN, e: Number.isFinite(e) && e >= s ? e : Infinity };
  }
  /* 계좌 월별 표: startYm ~ toYm (해지 월까지) */
  function accountSeries(acc, toYm) {
    const { s, e } = accountRange(acc);
    const last = Math.min(ymIndex(toYm), e);
    const rows = [];
    let principal = num(acc.startPrincipal);
    for (let i = s; Number.isFinite(i) && i <= last; i++) {
      const ym = ymFromIndex(i), r = (acc.records && acc.records[ym]) || {};
      const inflow = num(r.in), outflow = num(r.out), net = inflow - outflow;
      const t = own(TIMING, r.t) && r.t ? r.t : own(TIMING, acc.timing) ? acc.timing : "mid";
      principal += net;
      const v = r.v === null || r.v === undefined || r.v === "" ? null : num(r.v);
      rows.push({ ym, idx: i, inflow, outflow, net, t, w: TIMING[t], flows: net ? [{ a: net, w: TIMING[t] }] : [], principal, v, memo: r.memo || "", hasRec: !!(acc.records && acc.records[ym]) });
    }
    const pr = periodReturns(acc.startValue, rows);
    rows.forEach((row, k) => {
      row.ret = pr[k].ret; row.span = pr[k].span; row.cum = pr[k].cum;
      row.gain = row.v === null ? null : row.v - row.principal;
      row.simple = row.v === null || !(row.principal > 0) ? null : row.gain / row.principal;
    });
    const lastData = rows.reduce((t, r) => (r.inflow || r.outflow || r.v !== null ? r.idx : t), s - 1);
    return { acc, s, rows, lastData, startValue: num(acc.startValue), startPrincipal: num(acc.startPrincipal) };
  }
  /* idx 달 말의 값: 시작 전 달 = 시작 값, 그 이전 = 0(시작 값이 있으면 null), 해지 뒤 = 0, 기록 없음 = null */
  function seriesAt(ser, idx, key) {
    const { s, e } = accountRange(ser.acc);
    if (!Number.isFinite(s)) return null;
    if (idx === s - 1) return key === "v" ? ser.startValue : ser.startPrincipal;
    if (idx < s - 1) return ser.startValue || ser.startPrincipal ? null : 0; // 시작 값이 있으면 그 전은 모름, 없으면 아직 없던 계좌
    if (idx > e) return 0;
    const row = ser.rows[idx - s];
    return row ? row[key] : null;
  }
  /* 그래프·계획 비교용 투자원금: 마지막으로 입출금·평가를 적은 달 뒤(해지 전)는 아직 모르는 값으로 둔다 */
  function principalAt(ser, idx) {
    const { e } = accountRange(ser.acc);
    if (idx > ser.lastData && idx <= e) return null;
    return seriesAt(ser, idx, "principal");
  }
  /* 연초 이후(TWR): 그해에 끝나는 구간 수익률을 잇는다. 12월 평가가 빠져 전년에서 이어진 구간이 있으면 crossed=true */
  function yearTwr(rows, year) {
    let f = 1, any = false, crossed = false;
    for (const r of rows) {
      if (Math.floor(r.idx / 12) !== +year || typeof r.ret !== "number") continue;
      f *= 1 + r.ret; any = true;
      if (r.idx % 12 + 1 - r.span < 0) crossed = true;
    }
    return any ? { ret: f - 1, crossed } : null;
  }
  /* 시작부터 asOf까지의 금액가중(IRR): 시작 값 −, 월별 순입금 −(그달 시점), 마지막 평가 달의 평가금액 + */
  function seriesIrr(ser, asOfIdx) {
    const rows = ser.rows.filter((r) => r.idx <= asOfIdx);
    let lastK = -1;
    rows.forEach((r, k) => { if (r.v !== null) lastK = k; });
    if (lastK < 0) return null;
    const cfs = [{ t: 0, a: -ser.startValue }];
    for (let k = 0; k <= lastK; k++) if (rows[k].net) cfs.push({ t: k + (1 - rows[k].w), a: -rows[k].net });
    cfs.push({ t: lastK + 1, a: rows[lastK].v });
    const r = irrMonthly(cfs);
    if (r === null) return null;
    const t0 = Math.min(...cfs.filter((c) => c.a !== 0).map((c) => c.t)), span = lastK + 1 - t0;
    return { monthly: r, months: span, period: Math.pow(1 + r, span) - 1, annual: Math.pow(1 + r, 12) - 1, ym: rows[lastK].ym };
  }
  /* 여러 계좌를 한 포트폴리오로: 나중에 시작한 계좌의 시작 값은 그달 초 이전 입금, 해지 계좌의 마지막 값은 다음 달 초 출금으로 본다 */
  function portfolioSeries(accounts, toYm) {
    const sers = accounts.map((a) => accountSeries(a, toYm)).filter((x) => Number.isFinite(x.s));
    const to = ymIndex(toYm);
    if (!sers.length || !Number.isFinite(to)) return { rows: [], s: NaN, startValue: 0, startPrincipal: 0, n: 0 };
    const s0 = Math.min(...sers.map((x) => x.s));
    const rows = [];
    for (let i = s0; i <= to; i++) {
      const flows = []; let v = 0, vKnown = true, principal = 0, net = 0, inflow = 0, outflow = 0, active = 0, filled = 0;
      for (const x of sers) {
        const { s, e } = accountRange(x.acc);
        if (i === s && s > s0 && x.startValue) flows.push({ a: x.startValue, w: 1 });
        if (i === e + 1) { const ve = seriesAt(x, e, "v"); if (ve) flows.push({ a: -ve, w: 1 }); }
        if (i < s || i > e) continue;
        const r = x.rows[i - s]; active++;
        for (const f of r.flows) flows.push(f);
        net += r.net; inflow += r.inflow; outflow += r.outflow; principal += r.principal;
        if (r.v === null) vKnown = false; else { v += r.v; filled++; }
      }
      rows.push({ ym: ymFromIndex(i), idx: i, flows, net, inflow, outflow, principal, v: vKnown && active ? v : active ? null : 0, active, filled, w: 0.5 });
    }
    const startValue = sers.filter((x) => x.s === s0).reduce((t, x) => t + x.startValue, 0);
    const startPrincipal = sers.filter((x) => x.s === s0).reduce((t, x) => t + x.startPrincipal, 0);
    const pr = periodReturns(startValue, rows);
    rows.forEach((row, k) => {
      row.ret = pr[k].ret; row.span = pr[k].span; row.cum = pr[k].cum;
      row.gain = row.v === null ? null : row.v - row.principal;
      row.simple = row.v === null || !(row.principal > 0) ? null : row.gain / row.principal;
    });
    return { rows, s: s0, startValue, startPrincipal, n: sers.length };
  }
  /* 포트폴리오 IRR: 월별 흐름(시점 포함)을 그대로 쓴다 */
  function portfolioIrr(pf, asOfIdx) {
    const rows = pf.rows.filter((r) => r.idx <= asOfIdx);
    let lastK = -1;
    rows.forEach((r, k) => { if (r.v !== null && r.active) lastK = k; });
    if (lastK < 0) return null;
    const cfs = [{ t: 0, a: -pf.startValue }];
    for (let k = 0; k <= lastK; k++) for (const f of rows[k].flows) cfs.push({ t: k + (1 - f.w), a: -f.a });
    cfs.push({ t: lastK + 1, a: rows[lastK].v });
    const r = irrMonthly(cfs);
    if (r === null) return null;
    const t0 = Math.min(...cfs.filter((c) => c.a !== 0).map((c) => c.t)), span = lastK + 1 - t0;
    return { monthly: r, months: span, period: Math.pow(1 + r, span) - 1, annual: Math.pow(1 + r, 12) - 1, ym: rows[lastK].ym };
  }

  /* ---------- 투자 계획 ---------- */
  /* 계획 경로: 월 수익률 r = (1 + 연 기대수익률)^(1/12) − 1, V_m = V_(m−1)·(1+r) + C_m·(1+r)^w (w: 납입 시점 월초 1 · 월중 0.5 · 월말 0) */
  function projectPath(v0, ratePct, contribs, w, fromM) {
    const r = Math.pow(1 + num(ratePct) / 100, 1 / 12) - 1;
    const out = new Array(13).fill(null);
    out[fromM || 0] = v0;
    for (let m = (fromM || 0) + 1; m <= 12; m++) out[m] = out[m - 1] * (1 + r) + num(contribs[m - 1]) * Math.pow(1 + r, w);
    return out;
  }
  function planCalc(doc, year) {
    const Y = doc.years[String(year)];
    const P = (Y && Y.plan) || { timing: "mid", items: [] };
    const w = own(TIMING, P.timing) ? TIMING[P.timing] : 0.5;
    const dec = +year * 12 - 1; // 전년 12월
    const items = P.items.map((it) => {
      const acc = it.acc ? doc.accounts.find((a) => a.id === it.acc) : null;
      const ser = acc ? accountSeries(acc, ymOf(year, 12)) : null;
      const autoV = ser ? seriesAt(ser, dec, "v") : null, autoP = ser ? seriesAt(ser, dec, "principal") : null;
      const v0 = it.start !== null && it.start !== undefined ? num(it.start) : num(autoV);
      const p0 = it.startP !== null && it.startP !== undefined ? num(it.startP) : it.start !== null && it.start !== undefined ? num(it.start) : num(autoP);
      const planV = projectPath(v0, it.rate, it.monthly, w, 0);
      const planP = [p0]; for (let m = 1; m <= 12; m++) planP[m] = planP[m - 1] + num(it.monthly[m - 1]);
      const actV = [], actP = [], actC = [];
      for (let m = 0; m <= 12; m++) {
        actV[m] = ser ? seriesAt(ser, dec + m, "v") : null;
        actP[m] = ser ? principalAt(ser, dec + m) : null;
        const row = ser && m > 0 ? ser.rows[dec + m - ser.s] : null;
        actC[m] = m === 0 ? null : ser ? (row ? row.net : 0) : null;
      }
      return { it, acc, tracked: !!acc, autoV, autoP, v0, p0, planV, planP, actV, actP, actC, contribTotal: it.monthly.reduce((t, x) => t + num(x), 0) };
    });
    const tr = items.filter((x) => x.tracked);
    const sum = (arr, k, m) => arr.reduce((t, x) => t + num(x[k][m]), 0);
    const T = { planV: [], planP: [], planC: [], actV: [], actP: [], actC: [], filled: [], n: tr.length };
    for (let m = 0; m <= 12; m++) {
      T.planV[m] = sum(tr, "planV", m); T.planP[m] = sum(tr, "planP", m);
      T.planC[m] = m === 0 ? null : tr.reduce((t, x) => t + num(x.it.monthly[m - 1]), 0);
      const filled = tr.filter((x) => x.actV[m] !== null).length;
      T.filled[m] = filled;
      T.actV[m] = tr.length && filled === tr.length ? sum(tr, "actV", m) : null;
      T.actP[m] = tr.length && tr.every((x) => x.actP[m] !== null) ? sum(tr, "actP", m) : null;
      T.actC[m] = m === 0 || !tr.length ? null : sum(tr, "actC", m);
    }
    let lastM = 0;
    for (let m = 1; m <= 12; m++) if (T.actV[m] !== null) lastM = m;
    // 지금 실적에서 남은 달을 계획대로 납입·기대수익률로 굴린 연말 예상
    let forecast = null;
    if (lastM > 0) forecast = tr.reduce((t, x) => t + projectPath(x.actV[lastM], x.it.rate, x.it.monthly, w, lastM)[12], 0);
    const all = { planV12: items.reduce((t, x) => t + x.planV[12], 0), contrib: items.reduce((t, x) => t + x.contribTotal, 0) };
    return { timing: P.timing, w, items, T, lastM, forecast, all, untracked: items.length - tr.length };
  }

  /* ---------- 3-way merge (여러 기기 저장 충돌) ----------
     base = 마지막으로 맞춘 저장소 문서, local = 이 기기, remote = 지금 저장소.
     한쪽만 바뀐 곳은 바뀐 쪽, 둘 다 바뀐 곳은 객체면 필드별로, id가 있는 목록은 id별로 다시 합친다.
     같은 값을 양쪽에서 다르게 고친 경우만 충돌 — 이 기기 값을 쓰고(지운 쪽과 고친 쪽이 부딪히면 고친 쪽) 개수를 센다. */
  function deepEqual(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false; return true; }
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) if (!own(b, k) || !deepEqual(a[k], b[k])) return false;
    return true;
  }
  const isIdArray = (x) => Array.isArray(x) && x.every((e) => isObj(e) && typeof e.id === "string");
  function merge3(base, local, remote, stat) {
    stat = stat || { conflicts: 0 };
    if (deepEqual(local, remote)) return local;
    if (deepEqual(base, local)) return remote;
    if (deepEqual(base, remote)) return local;
    if (isObj(local) && isObj(remote)) {
      const b = isObj(base) ? base : {}, out = {};
      for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
        const v = merge3(b[k], local[k], remote[k], stat);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
    if (isIdArray(local) && isIdArray(remote) && (base === undefined || isIdArray(base))) return mergeIdArray(base || [], local, remote, stat);
    if (Array.isArray(local) && Array.isArray(remote) && Array.isArray(base) && local.length === remote.length && base.length === local.length)
      return local.map((x, i) => merge3(base[i], x, remote[i], stat));
    stat.conflicts++;
    return local === undefined ? remote : local;
  }
  function mergeIdArray(base, local, remote, stat) {
    const B = new Map(base.map((e) => [e.id, e])), L = new Map(local.map((e) => [e.id, e])), R = new Map(remote.map((e) => [e.id, e]));
    const order = local.map((e) => e.id);
    remote.forEach((e, i) => {
      if (L.has(e.id)) return;
      if (B.has(e.id) && deepEqual(B.get(e.id), e)) return; // 이 기기에서 지웠고 저장소는 그대로 → 지움 유지
      let at = -1; // 저장소 순서에서 바로 앞 항목 뒤에 넣는다
      for (let j = i - 1; j >= 0 && at < 0; j--) at = order.indexOf(remote[j].id);
      order.splice(at + 1, 0, e.id);
    });
    const out = [];
    for (const id of order) {
      const l = L.get(id), r = R.get(id), b = B.get(id);
      if (l && r) out.push(merge3(b, l, r, stat));
      else if (l) { if (!b || !deepEqual(b, l)) out.push(l); } // 저장소에서 지웠는데 이 기기가 고쳤으면 남긴다
      else if (r) out.push(r);
    }
    return out;
  }
  function stripMeta(d) { const c = clone(d) || {}; for (const k of META_KEYS) delete c[k]; return c; }
  function mergeDocs(base, local, remote) {
    const stat = { conflicts: 0 };
    const merged = merge3(base ? stripMeta(base) : undefined, stripMeta(local), stripMeta(remote), stat);
    return { doc: Object.assign({}, merged, { rev: Math.max(num(local.rev), num(remote.rev)) }), conflicts: stat.conflicts };
  }

  /* ---------- 엑셀(.xlsx) 쓰기: 압축 없는 zip + 최소 OOXML ---------- */
  const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(bytes) { let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  function zipStore(files, date) {
    const enc = new TextEncoder(), d = date || new Date();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dosDate = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const parts = [], central = []; let offset = 0;
    const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff], u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
    for (const f of files) {
      const name = enc.encode(f.name), data = typeof f.data === "string" ? enc.encode(f.data) : f.data, crc = crc32(data);
      const head = [...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(dosTime), ...u16(dosDate), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0)];
      parts.push(Uint8Array.from(head), name, data);
      central.push(Uint8Array.from([...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(dosTime), ...u16(dosDate), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset)]), name);
      offset += head.length + name.length + data.length;
    }
    const cdSize = central.reduce((t, p) => t + p.length, 0);
    const end = Uint8Array.from([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(cdSize), ...u32(offset), ...u16(0)]);
    const all = [...parts, ...central, end], out = new Uint8Array(all.reduce((t, p) => t + p.length, 0));
    let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
    return out;
  }
  const xmlEsc = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const colName = (i) => { let s = ""; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
  /* sheets: [{name, rows: [[cell]], widths?: [n]}], cell = 문자열 | 숫자 | null | {v, s: "won"|"pct"|"bold"} — 첫 행은 머리글(굵게, 고정) */
  function buildXlsx(sheets) {
    const STY = { bold: 1, won: 2, pct: 3 };
    const sheetXml = (sh) => {
      const cols = (sh.widths || []).map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
      const rows = sh.rows.map((row, r) => `<row r="${r + 1}">` + row.map((cell, c) => {
        if (cell === null || cell === undefined || cell === "") return "";
        const ref = colName(c) + (r + 1);
        const o = isObj(cell) ? cell : { v: cell };
        const s = r === 0 ? STY.bold : STY[o.s] || 0, sa = s ? ` s="${s}"` : "";
        if (typeof o.v === "number" && Number.isFinite(o.v)) return `<c r="${ref}"${sa}><v>${o.v}</v></c>`;
        if (o.v === null || o.v === undefined || o.v === "") return "";
        return `<c r="${ref}" t="inlineStr"${sa}><is><t xml:space="preserve">${xmlEsc(o.v)}</t></is></c>`;
      }).join("") + `</row>`).join("");
      return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
        (cols ? `<cols>${cols}</cols>` : "") + `<sheetData>${rows}</sheetData></worksheet>`;
    };
    const names = [];
    for (const sh of sheets) { let n = String(sh.name).replace(/[\[\]:*?/\\]/g, " ").slice(0, 31) || "Sheet"; while (names.includes(n)) n = n.slice(0, 28) + "_" + names.length; names.push(n); }
    const files = [
      { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") + `</Types>` },
      { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
      { name: "xl/workbook.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
        names.map((n, i) => `<sheet name="${xmlEsc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") + `</sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
        `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
      { name: "xl/styles.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>` },
    ];
    sheets.forEach((sh, i) => files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(sh) }));
    return zipStore(files);
  }

  /* 선택 연도 내보내기 시트 */
  function exportSheets(doc, year, asOfYm) {
    const W = (v) => (v === null || v === undefined ? null : { v, s: "won" }), P = (v) => (v === null || v === undefined ? null : { v, s: "pct" });
    const yr = salaryYear(doc, year), statusLabel = { empty: "비어 있음", open: "진행 중", done: "완료" };
    const sheets = [];
    sheets.push({
      name: `${year} 월급 요약`, widths: [6, 12, 12, 12, 13, 13, 12, ...yr.banks.map(() => 12), 12, 12, 10, 9],
      rows: [["월", `${doc.people.DA} 실수령`, `${doc.people.HA} 실수령`, "기타 수입", "총수입", "배분 합계", "미배분", ...yr.banks.map((b) => b.name), "차액(+적립/−보전)", "차액 정리 완료", "이체 완료", "상태"]]
        .concat(yr.months.map((s) => [`${s.m}월`, W(s.inc.DA), W(s.inc.HA), W(s.inc.extra), W(s.income), W(s.allocated), W(s.unallocated),
          ...yr.banks.map((b) => { const x = s.banks.find((k) => k.id === b.id); return W(x ? x.planned : 0); }),
          W(s.diffNet), W(s.sweptNet), `${s.counts.transferDone}/${s.counts.transfer}`, statusLabel[s.status]]))
        .concat([["합계", W(yr.tot.DA), W(yr.tot.HA), W(yr.tot.extra), W(yr.tot.income), W(yr.tot.allocated), W(yr.tot.unallocated), ...yr.banks.map((b) => W(b.planned)), W(yr.tot.diffNet), null, null, null]]),
    });
    const itemRows = [["월", "항목", "재원", "이체 통장", "금액", "변동", "실제 출금", "차액", "이체 완료", "출금 확인", "차액 정리", "메모"]];
    for (const s of yr.months) for (const r of s.rows) itemRows.push([`${s.m}월`, r.it.name, srcLabel(doc, r.it.src), targetName(doc, r.it.bank), W(r.amt), r.it.variable ? "변동" : "",
      r.it.variable ? W(r.actual) : null, r.it.variable && r.actual !== null ? W(r.diff) : null, r.stay ? "(급여통장)" : r.it.done ? "Y" : "", r.it.paid ? "Y" : "", r.diff ? (r.it.swept ? "Y" : "") : "", r.it.memo]);
    sheets.push({ name: `${year} 월급 항목`, widths: [6, 18, 8, 14, 13, 6, 13, 12, 9, 9, 9, 24], rows: itemRows });

    const to = asOfYm || ymOf(year, 12);
    const accRows = [["계좌", "월", "입금", "출금", "순입금", "투자원금(누적)", "평가금액", "평가손익", "단순수익률", "구간 수익률(TWR)", "구간 개월", "누적 TWR(시작 이후)", "메모"]];
    const sumRows = [["계좌", "기관", "유형", "소유", "기준월", "투자원금", "평가금액", "평가손익", "단순수익률", `${year} 연초 이후 TWR`, "시작 이후 TWR", "IRR(금액가중)", "IRR 기간(개월)"]];
    for (const acc of doc.accounts) {
      const ser = accountSeries(acc, ymOf(year, 12));
      const lastRec = ser.rows.reduce((t, r) => (r.hasRec ? r.idx : t), -1);
      for (const r of ser.rows) if (Math.floor(r.idx / 12) === +year && r.idx <= lastRec)
        accRows.push([acc.name, r.ym, W(r.inflow), W(r.outflow), W(r.net), W(r.principal), W(r.v), W(r.gain), P(r.simple), P(typeof r.ret === "number" ? r.ret : null), typeof r.ret === "number" ? r.span : null, P(r.cum), r.memo]);
      const asIdx = Math.min(ymIndex(to), accountRange(acc).e);
      const rowsTo = ser.rows.filter((r) => r.idx <= asIdx && r.v !== null), last = rowsTo[rowsTo.length - 1];
      const ytd = yearTwr(ser.rows.filter((r) => r.idx <= asIdx), year), irr = seriesIrr(ser, asIdx);
      sumRows.push([acc.name, acc.org, acc.type, srcLabel(doc, acc.owner), last ? last.ym : "", W(last ? last.principal : null), W(last ? last.v : null), W(last ? last.gain : null), P(last ? last.simple : null),
        P(ytd ? ytd.ret : null), P(last ? last.cum : null), P(irr ? (irr.months >= 12 ? irr.annual : irr.period) : null), irr ? +irr.months.toFixed(1) : null]);
    }
    sheets.push({ name: "계좌 요약", widths: [18, 12, 10, 6, 9, 14, 14, 13, 10, 12, 12, 12, 10], rows: sumRows });
    sheets.push({ name: `${year} 계좌 월별`, widths: [18, 9, 12, 12, 12, 14, 14, 13, 10, 12, 8, 12, 24], rows: accRows });

    const pc = planCalc(doc, year), mh = Array.from({ length: 12 }, (_, i) => `${i + 1}월 납입`);
    sheets.push({
      name: `${year} 투자 계획`, widths: [18, 16, 10, 14, ...mh.map(() => 11), 13, 14],
      rows: [["항목", "연결 계좌", "기대수익률(연)", "시작 금액", ...mh, "연간 납입", "연말 계획"]].concat(pc.items.map((x) => [x.it.name, x.acc ? x.acc.name : "(연결 안 함 — 추적 제외)", P(num(x.it.rate) / 100), W(x.v0), ...x.it.monthly.map((v) => W(num(v))), W(x.contribTotal), W(x.planV[12])])),
    });
    const T = pc.T;
    sheets.push({
      name: `${year} 계획 대비`, widths: [8, 13, 13, 14, 14, 14, 14, 13, 10],
      rows: [["월", "계획 납입", "실제 순입금", "계획 원금", "실제 원금", "계획 평가금액", "실제 평가금액", "차이", "계획 대비"]].concat(Array.from({ length: 13 }, (_, m) => [m === 0 ? `${year - 1}년 말` : `${m}월`,
        W(T.planC[m]), W(T.actC[m]), W(T.planP[m]), W(T.actP[m]), W(T.planV[m]), W(T.actV[m]), W(T.actV[m] === null ? null : T.actV[m] - T.planV[m]), P(T.actV[m] === null || !T.planV[m] ? null : T.actV[m] / T.planV[m] - 1)])),
    });
    return sheets;
  }

  return {
    VERSION, APP_ID, SCHEMA, TIMING, TIMING_LABEL, SOURCES, OWNERS, ACC_TYPES,
    uid, clone, num, parseAmount, parsePct, ymOf, ymIndex, ymFromIndex, ymLabel,
    emptyDoc, emptyYear, emptyMonth, newItem, newPlanItem, newAccount, normalizeDoc, targetName, srcLabel,
    salaryMonth, salaryYear, carryItems, periodReturns, irrMonthly, accountRange, accountSeries, seriesAt, principalAt, yearTwr, seriesIrr,
    portfolioSeries, portfolioIrr, projectPath, planCalc, deepEqual, merge3, mergeDocs, crc32, zipStore, buildXlsx, exportSheets,
  };
});
