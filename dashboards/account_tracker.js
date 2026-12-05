/* Account Tracker — 화면·저장 (dashboards/account_tracker.html)
 *
 * 개인 자금 기록이라 공개 저장소(for_dashboard)에는 이 화면 코드만 있다. 데이터는
 *   1) 이 브라우저 localStorage(acct.doc.v1) — 항상 (오프라인·연결 전에도 입력이 남도록)
 *   2) 연결했다면 사용자의 **비공개** GitHub 저장소 파일 하나(기본 account_tracker/data.json) — Contents API로 직접 읽고 쓴다.
 *      저장할 때마다 그 저장소에 커밋이 하나 생기므로 이력이 곧 백업이다. 공개 저장소에는 쓰지 않는다(연결 시 확인).
 * 여러 기기: 저장은 파일 sha를 조건으로 한다. 다른 기기가 먼저 저장했으면(409/422) 저장소 문서를 받아
 *   마지막으로 맞춘 문서(base)와 3-way merge 한 뒤 다시 저장한다 — 서로 다른 칸을 고쳤다면 둘 다 남는다.
 * 토큰: fine-grained PAT(이 저장소 하나, Contents 읽기·쓰기). 기본은 이 탭(sessionStorage), [이 기기에 기억]이면 localStorage(acct.token).
 *   같은 출처의 다른 페이지도 저장소를 읽을 수 있으므로 다른 앱의 키(kg.* 등)는 읽지 않고, 이 앱도 acct.* 만 쓴다.
 * 계산은 account_tracker_core.js(ATCore, DOM 없음).
 */
"use strict";
(() => {
  const AT = window.ATCore;
  const $ = (id) => document.getElementById(id);
  const API = "https://api.github.com";
  const KEY = { token: "acct.token", conn: "acct.conn", doc: "acct.doc.v1", sync: "acct.sync.v1", base: "acct.base.v1", ui: "acct.ui", device: "acct.device", theme: "theme" };
  const TOKEN_RE = /^github_pat_[A-Za-z0-9_]{20,}$/;
  const PATH_RE = /^(?!.*\.\.)(?!\/)[A-Za-z0-9._\-\/]{1,200}\.json$/;
  const DEFAULT_CONN = { owner: "hahajongha", repo: "for_account", path: "account_tracker/data.json", branch: "" };

  const storage = (kind) => ({
    get(k) { try { return window[kind].getItem(k); } catch (e) { return null; } },
    set(k, v) { try { window[kind].setItem(k, v); return true; } catch (e) { return false; } },
    del(k) { try { window[kind].removeItem(k); return true; } catch (e) { return false; } },
  });
  const ss = storage("sessionStorage"), ls = storage("localStorage");
  const jget = (k) => { try { return JSON.parse(ls.get(k) || "null"); } catch (e) { return null; } };

  const now = new Date();
  const S = {
    doc: null, token: null, conn: { ...DEFAULT_CONN },
    sync: { sha: null, dirty: false, lastSync: "", connKey: "", known: [] }, base: null,
    ui: { year: now.getFullYear(), tab: "salary", month: now.getMonth() + 1, sub: "accounts", acc: "", asOf: 0, plan: "all" },
    openPlan: new Set(), mut: 0, pushing: false, again: false, err: "", offline: false, blocked: "", pushTimer: 0, lastPutAt: 0, dirtySince: 0, localOk: true,
    charts: [], lastLocalWrite: "",
  };

  /* ---------- 표시 형식 ---------- */
  const nf = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 0 });
  const fin = (n) => n !== null && n !== undefined && Number.isFinite(n);
  const won = (n) => (fin(n) ? (n < 0 ? "−" : "") + nf.format(Math.abs(Math.round(n))) : "–");
  const sw = (n) => (fin(n) ? (n > 0 ? "+" : n < 0 ? "−" : "") + nf.format(Math.abs(Math.round(n))) : "–");
  const pct = (x, d = 2) => (fin(x) ? (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x * 100).toFixed(d) + "%" : "–");
  const cls = (n) => (fin(n) && n > 0 ? "pos" : fin(n) && n < 0 ? "neg" : "");
  const fmtIn = (n) => (fin(n) ? nf.format(n) : "");
  const esc = (s) => String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const timeText = (iso) => { const d = new Date(iso); if (isNaN(d)) return ""; const p = (x) => String(x).padStart(2, "0"); const today = new Date().toDateString() === d.toDateString(); return (today ? "" : `${d.getMonth() + 1}/${d.getDate()} `) + `${p(d.getHours())}:${p(d.getMinutes())}`; };
  /* 축 눈금: 한 축은 한 단위(억/만/원)로 */
  function niceStep(range, n) { const raw = range / n, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; }
  function ticksFor(lo, hi, n) {
    if (!(hi > lo)) { const d = Math.abs(hi) * 0.1 || 1; lo -= d; hi += d; }
    const step = niceStep(hi - lo, n || 4), a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step, ticks = [];
    for (let v = a; v <= b + step / 2; v += step) ticks.push(Math.abs(v) < step / 1e6 ? 0 : v);
    const mx = Math.max(...ticks.map(Math.abs)), U = mx >= 1e8 && step >= 1e7 ? 1e8 : mx >= 1e4 && step >= 1e3 ? 1e4 : 1;
    let d = 0; while (d < 3 && Math.abs(Math.round((step / U) * Math.pow(10, d)) - (step / U) * Math.pow(10, d)) > 1e-6) d++;
    const fmt = (v) => (v === 0 ? "0" : (v < 0 ? "−" : "") + (U === 1 ? nf.format(Math.abs(v)) : (Math.abs(v) / U).toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d }) + (U === 1e8 ? "억" : "만")));
    return { a, b, step, ticks, fmt };
  }

  /* ---------- 문서 도우미 ---------- */
  const yKey = () => String(S.ui.year);
  const yearObj = (y) => S.doc.years[String(y)] || null;
  function ensureYear(y) {
    y = String(y);
    if (!S.doc.years[y]) {
      const prev = Object.keys(S.doc.years).filter((k) => +k < +y).sort().pop();
      S.doc.years[y] = AT.emptyYear();
      if (prev) S.doc.years[y].template = AT.carryItems(S.doc.years[prev].template);
    }
    return S.doc.years[y];
  }
  function ensureMonth(y, m) { const Y = ensureYear(y); if (!Y.months[m]) Y.months[m] = AT.emptyMonth(); return Y.months[m]; }
  const monthObj = (y, m) => { const Y = yearObj(y); return (Y && Y.months[m]) || null; };
  const bankById = (id) => S.doc.banks.find((b) => b.id === id);
  const accById = (id) => S.doc.accounts.find((a) => a.id === id);
  const person = (k) => S.doc.people[k] || k;
  function hasData(d) {
    if (!d) return false;
    if (d.accounts && d.accounts.length) return true;
    return Object.values(d.years || {}).some((Y) => (Y.plan && Y.plan.items.length) || Y.template.length || Object.values(Y.months).some((M) => M.items.length || M.DA || M.HA || M.extra));
  }
  /* 통장 색: 통장 목록 순서대로 범주색 1~7, 투자 계좌는 8, 그 밖(8번째 통장부터·삭제된 통장)은 회색 */
  function targetColor(id) {
    const i = S.doc.banks.findIndex((b) => b.id === id);
    if (i >= 0 && i < 7) return `var(--c${i + 1})`;
    if (accById(id)) return "var(--c8)";
    return "var(--c-other)";
  }
  const darkText = (color) => color === "var(--c4)"; // 노랑 위 글자는 검정

  /* ---------- 저장(이 기기) ---------- */
  function saveLocal() {
    const text = JSON.stringify(S.doc);
    S.lastLocalWrite = text;
    S.localOk = ls.set(KEY.doc, text) && ls.set(KEY.sync, JSON.stringify(S.sync)) && (S.base === null ? ls.del(KEY.base) : ls.set(KEY.base, S.base));
  }
  function saveUi() { ls.set(KEY.ui, JSON.stringify({ year: S.ui.year, tab: S.ui.tab, month: S.ui.month, sub: S.ui.sub, acc: S.ui.acc, asOf: S.ui.asOf, plan: S.ui.plan })); }
  function loadLocal() {
    let doc = null;
    try { const raw = jget(KEY.doc); if (raw) doc = AT.normalizeDoc(raw); } catch (e) { doc = null; }
    S.doc = doc || AT.emptyDoc(now.getFullYear());
    const sy = jget(KEY.sync);
    if (sy && typeof sy === "object") S.sync = { sha: typeof sy.sha === "string" ? sy.sha : null, dirty: !!sy.dirty, lastSync: String(sy.lastSync || ""), connKey: String(sy.connKey || ""), known: Array.isArray(sy.known) ? sy.known.filter((x) => typeof x === "string").slice(-30) : [] };
    S.base = ls.get(KEY.base);
    if (!doc && hasData(S.doc) === false) S.sync.dirty = false;
    const u = jget(KEY.ui);
    if (u && typeof u === "object") {
      if (Number.isInteger(u.year) && u.year > 1990 && u.year < 2101) S.ui.year = u.year;
      if (u.tab === "salary" || u.tab === "asset") S.ui.tab = u.tab;
      if (Number.isInteger(u.month) && u.month >= 0 && u.month <= 12) S.ui.month = u.month;
      if (u.sub === "accounts" || u.sub === "plan") S.ui.sub = u.sub;
      if (typeof u.acc === "string") S.ui.acc = u.acc;
      if (Number.isInteger(u.asOf) && u.asOf >= 0 && u.asOf <= 12) S.ui.asOf = u.asOf;
      if (typeof u.plan === "string") S.ui.plan = u.plan;
    }
    const c = jget(KEY.conn);
    if (c && parseRepo(`${c.owner}/${c.repo}`) && PATH_RE.test(c.path || "")) S.conn = { owner: c.owner, repo: c.repo, path: c.path, branch: typeof c.branch === "string" ? c.branch : "" };
  }

  /* ---------- 변경 → 저장 → 다시 그리기 ---------- */
  function commit(msg) {
    S.mut++; S.sync.dirty = true;
    saveLocal(); updateSync(); schedulePush(); scheduleRender();
    if (msg) toast(msg);
  }
  let renderQueued = false;
  function scheduleRender() { if (renderQueued) return; renderQueued = true; setTimeout(() => { renderQueued = false; render(); }, 0); }
  function render() {
    const a = document.activeElement;
    const key = a && a.dataset ? a.dataset.bind || a.dataset.fk || "" : "";
    const typed = key && a.tagName === "INPUT" && a.type !== "checkbox" && a.value !== a.defaultValue ? a.value : null;
    const main = $("main"), top = main.scrollTop;
    renderTop(); renderBanner();
    $("p-salary").hidden = S.ui.tab !== "salary"; $("p-asset").hidden = S.ui.tab !== "asset";
    S.charts = [];
    if (S.ui.tab === "salary") { $("p-asset").replaceChildren(); renderSalary($("p-salary")); }
    else { $("p-salary").replaceChildren(); renderAsset($("p-asset")); }
    drawCharts();
    main.scrollTop = top;
    if (key) {
      const sel = `[data-bind="${CSS.escape(key)}"],[data-fk="${CSS.escape(key)}"]`, el = document.querySelector(sel);
      if (el && el !== a && !el.disabled) { el.focus({ preventScroll: true }); if (typed !== null) el.value = typed; }
    }
    saveUi();
  }
  function drawCharts() { for (const f of S.charts) f(); requestAnimationFrame(fitSegLabels); }

  /* ---------- 머리글 ---------- */
  function renderTop() {
    const ys = new Set(Object.keys(S.doc.years).map(Number)); ys.add(now.getFullYear()); ys.add(+S.ui.year);
    const list = [...ys].sort((a, b) => a - b), lo = list[0], hi = list[list.length - 1];
    $("yearSel").innerHTML = list.map((y) => `<option value="${y}"${y === +S.ui.year ? " selected" : ""}>${y}년</option>`).join("") +
      `<option value="add:${hi + 1}">+ ${hi + 1}년 추가</option><option value="add:${lo - 1}">+ ${lo - 1}년 추가</option>`;
    for (const b of document.querySelectorAll(".tab")) b.setAttribute("aria-selected", String(b.dataset.tab === S.ui.tab));
    $("expYearNote").textContent = `${S.ui.year}년 — 월급 요약·항목, 계좌, 투자 계획`;
    updateSync();
  }
  function renderBanner() {
    const host = $("banner"); let h = "";
    if (!S.localOk) h += `<div class="banner err" role="alert">이 브라우저에 저장하지 못했습니다(저장 공간 부족·차단). 창을 닫기 전에 [내보내기 → 전체 백업]으로 저장하세요.</div>`;
    if (S.blocked) h += `<div class="banner err" role="alert">${esc(S.blocked)}</div>`;
    else if (!connected() && hasData(S.doc) && !ls.get("acct.hideLocalBanner")) h += `<div class="banner">지금은 <b>이 브라우저에만</b> 저장됩니다. 다른 기기에서도 같은 값을 보려면 비공개 저장소를 연결하세요. <button type="button" class="btn small" data-act="open-settings">저장소 연결</button> <button type="button" class="btn small ghost" data-act="hide-banner">닫기</button></div>`;
    host.innerHTML = h;
  }

  /* ---------- 월급 관리 ---------- */
  function renderSalary(host) {
    const y = +S.ui.year, sy = AT.salaryYear(S.doc, y);
    const chips = sy.months.map((s) => {
      const st = s.status === "done" ? `<span class="st done" aria-hidden="true">✓</span>` : s.status === "open" ? `<span class="st open" aria-hidden="true"></span>` : "";
      const lab = s.status === "done" ? "완료" : s.status === "open" ? "진행 중" : "비어 있음";
      return `<button type="button" class="mchip" data-act="month" data-m="${s.m}" aria-pressed="${S.ui.month === s.m}" aria-label="${s.m}월 (${lab})" title="${lab}">${st}${s.m}월</button>`;
    }).join("");
    host.innerHTML = `<div class="grid2"><div class="mstrip" role="group" aria-label="월 선택">${chips}<button type="button" class="mchip year" data-act="month" data-m="0" aria-pressed="${S.ui.month === 0}">연간 요약</button></div><div id="salBody" class="grid2"></div></div>`;
    if (S.ui.month === 0) salaryYearView($("salBody"), y, sy); else salaryMonthView($("salBody"), y, S.ui.month);
  }

  function bankOptions(sel) {
    const opt = (id, name) => `<option value="${esc(id)}"${id === sel ? " selected" : ""}>${esc(name)}</option>`;
    const known = bankById(sel) || accById(sel);
    let h = !sel ? `<option value="" selected>선택…</option>` : !known ? `<option value="${esc(sel)}" selected>(삭제된 통장)</option>` : "";
    h += `<optgroup label="통장">${S.doc.banks.map((b) => opt(b.id, b.name)).join("")}</optgroup>`;
    const accs = S.doc.accounts.filter((a) => !a.endYm || a.id === sel);
    if (accs.length) h += `<optgroup label="투자 계좌">${accs.map((a) => opt(a.id, a.name)).join("")}</optgroup>`;
    return h;
  }
  const srcOptions = (sel) => AT.SOURCES.map((s) => `<option value="${s}"${s === sel ? " selected" : ""}>${esc(AT.srcLabel(S.doc, s))}</option>`).join("");

  function salaryMonthView(host, y, m) {
    const M = monthObj(y, m), sm = AT.salaryMonth(S.doc, y, m), prev = m === 1 ? monthObj(y - 1, 12) : monthObj(y, m - 1);
    const Y = yearObj(y), tpl = Y ? Y.template : [];
    const prevLabel = m === 1 ? `${y - 1}년 12월` : `${m - 1}월`;
    const amtF = (key, label, val, hint) => `<label class="fld">${esc(label)}<input class="amt" data-bind="${key}" data-type="amtn" inputmode="decimal" autocomplete="off" value="${fmtIn(val)}" placeholder="0">${hint ? `<span class="hint">${esc(hint)}</span>` : ""}</label>`;
    let h = `<section class="card" aria-label="${m}월 실수령액">
      <div class="card-head"><h3>${y}년 ${m}월 실수령액</h3><span class="pill ${sm.status}">${sm.status === "done" ? "✓ 완료" : sm.status === "open" ? "진행 중" : "비어 있음"}</span></div>
      <div class="inc-grid">
        ${amtF(`inc:${m}:DA`, `${person("DA")} 실수령`, M ? M.DA : null)}
        ${amtF(`inc:${m}:HA`, `${person("HA")} 실수령`, M ? M.HA : null)}
        ${amtF(`inc:${m}:extra`, "기타 수입 (상여·환급 등)", M ? M.extra : null)}
        <label class="fld">기타 수입 메모<input data-bind="inc:${m}:extraMemo" maxlength="60" autocomplete="off" value="${esc(M ? M.extraMemo : "")}" placeholder="예: 성과급"></label>
      </div>
      <div class="kpis"><span>총수입 <b>${won(sm.income)}</b></span><span>배분 합계 <b>${won(sm.allocated)}</b></span>
        <span>미배분 <b class="${sm.unallocated < 0 ? "neg" : ""}">${won(sm.unallocated)}</b> <span class="small">(${esc(AT.targetName(S.doc, S.doc.salaryBank))}에 남음)</span></span>
        ${sm.bySrc.DA || sm.bySrc.HA ? `<span>재원별: 공동 <b>${won(sm.bySrc.common)}</b> · ${esc(person("DA"))} <b>${won(sm.bySrc.DA)}</b> · ${esc(person("HA"))} <b>${won(sm.bySrc.HA)}</b></span>` : ""}
      </div>
      ${sm.unallocated < 0 ? `<p class="warnline">배분 합계가 총수입보다 ${won(-sm.unallocated)} 많습니다.</p>` : ""}
    </section>`;

    // 통장별 한눈에
    const base = Math.max(sm.income, sm.allocated);
    const segs = sm.banks.filter((b) => b.planned > 0).map((b) => ({ name: b.name, v: b.planned, color: targetColor(b.id) }));
    if (sm.unallocated > 0) segs.push({ name: "미배분", v: sm.unallocated, rest: true });
    const segbar = base > 0 && segs.length ? `<div class="segbar" role="img" aria-label="${esc(`총수입 ${won(sm.income)}원 배분: ` + segs.map((s) => `${s.name} ${won(s.v)}원`).join(", "))}">` +
      segs.map((s) => `<div class="sg${s.rest ? " rest" : ""}${darkText(s.color) ? " dark" : ""}" style="flex:${s.v} 1 0;${s.rest ? "" : `background:${s.color}`}" title="${esc(`${s.name} ${won(s.v)} (${(s.v / base * 100).toFixed(1)}%)`)}"><span>${won(s.v)}</span></div>`).join("") + `</div>
      <div class="legend">${segs.map((s) => `<span class="li"><span class="sw" style="background:${s.rest ? "var(--surface-3)" : s.color}"></span>${esc(s.name)}</span>`).join("")}</div>` : "";
    const cards = sm.banks.map((b) => {
      const isSal = b.id === S.doc.salaryBank, isSur = b.id === S.doc.surplusBank;
      const tag = isSal ? `<span class="tag">급여 입금</span>` : isSur ? `<span class="tag">차액 적립</span>` : b.isAccount ? `<span class="tag">투자 계좌</span>` : "";
      let l1 = "";
      if (isSal) l1 = `이체 없이 남김 · 미배분 ${won(sm.unallocated)}`;
      else if (!b.n) l1 = "이 달 항목 없음";
      else l1 = b.pending ? `<span class="todo">남은 이체 ${won(b.pending)}</span> (${b.n - b.nDone}/${b.n}건)` : `<span class="ok">✓ 이체 완료</span> (${b.n}건)`;
      const l2 = b.n ? `출금 확인 ${won(b.withdrawn)}` : "";
      const l3 = isSur && (sm.surplus || sm.shortfall) ? `차액 적립 <b class="pos">${sw(sm.surplus)}</b>${sm.shortfall ? ` · 보전 <b class="neg">${sw(-sm.shortfall)}</b>` : ""} · 정리됨 ${sw(sm.sweptNet)}` : b.diff ? `차액 ${sw(b.diff)} → ${esc(AT.targetName(S.doc, S.doc.surplusBank))}${b.swept === b.diff ? " ✓" : ""}` : "";
      return `<div class="bank${b.planned || isSal || isSur ? "" : " zero"}"><div class="bn"><span class="sw" style="background:${targetColor(b.id)}"></span>${esc(b.name)} ${tag}</div>
        <div class="bv">${won(b.planned)}</div><div class="bs">${l1}</div>${l2 ? `<div class="bs">${l2}</div>` : ""}${l3 ? `<div class="bs">${l3}</div>` : ""}</div>`;
    }).join("");
    const c = sm.counts;
    h += `<section class="card"><div class="card-head"><h3>통장별 이체 한눈에</h3><span class="small dim">급여 → 각 통장으로 보낼 금액</span></div>
      ${segbar || `<p class="empty">항목을 넣으면 통장별 이체 금액이 여기에 모입니다.</p>`}
      <div class="bank-grid">${cards}</div>
      <div class="prog"><span>이체 완료 <b>${c.transferDone}/${c.transfer}</b></span><span>출금 확인 <b>${c.paidDone}/${c.paid}</b></span>
        <span>변동 항목 실제 출금 입력 <b>${c.actualIn}/${c.variable}</b></span><span>차액 정리 <b>${c.sweepDone}/${c.sweep}</b>${sm.diffNet ? ` (순 ${sw(sm.diffNet)} → ${esc(AT.targetName(S.doc, S.doc.surplusBank))})` : ""}</span></div>
    </section>`;

    // 항목 표
    const items = M ? M.items : [];
    let body = "";
    if (!items.length) {
      const anyData = hasData(S.doc);
      body = `<div class="grid2"><p class="empty">이 달 항목이 없습니다. 지난달 항목을 복사하거나 기본 항목으로 시작하세요.</p><div class="acts" style="display:flex;flex-wrap:wrap;gap:6px">
        ${prev && prev.items.length ? `<button type="button" class="btn primary small" data-act="copy-prev">${prevLabel} 항목 복사 (${prev.items.length}개)</button>` : ""}
        ${tpl.length ? `<button type="button" class="btn small" data-act="load-tpl">기본 항목 불러오기 (${tpl.length}개)</button>` : ""}
        <button type="button" class="btn small" data-act="add-item">+ 항목 추가</button>
        ${!anyData ? `<button type="button" class="btn small" data-act="sample">예시 항목으로 시작</button>` : ""}</div></div>`;
    } else {
      const rows = sm.rows.map((r, i) => {
        const it = r.it, id = it.id, k = `it:${m}:${id}`, nm = esc(it.name || `항목 ${i + 1}`);
        const diffCell = it.variable && r.actual !== null ? `<span class="${cls(r.diff)}">${sw(r.diff)}</span>` : `<span class="na">–</span>`;
        const sweepTitle = r.diff > 0 ? `차액 ${won(r.diff)}을 ${AT.targetName(S.doc, S.doc.surplusBank)}으로 옮김` : r.diff < 0 ? `부족분 ${won(-r.diff)}을 ${AT.targetName(S.doc, S.doc.surplusBank)}에서 보전` : "차액 없음";
        return `<tr data-id="${esc(id)}">
          <td class="mv"><button type="button" class="iconbtn" data-act="up" data-id="${esc(id)}" aria-label="${nm} 위로" ${i === 0 ? "disabled" : ""}>▲</button><button type="button" class="iconbtn" data-act="down" data-id="${esc(id)}" aria-label="${nm} 아래로" ${i === items.length - 1 ? "disabled" : ""}>▼</button></td>
          <td class="l w-name"><input class="cell" data-bind="${k}:name" data-col="name" maxlength="60" autocomplete="off" value="${esc(it.name)}" placeholder="항목 이름" aria-label="항목 이름"></td>
          <td class="l w-src"><select class="cell" data-bind="${k}:src" aria-label="${nm} 재원">${srcOptions(it.src)}</select></td>
          <td class="l w-sel"><select class="cell" data-bind="${k}:bank" aria-label="${nm} 이체 통장">${bankOptions(it.bank)}</select></td>
          <td class="w-amt"><input class="cell amt" data-bind="${k}:amt" data-type="amt" data-col="amt" inputmode="decimal" autocomplete="off" value="${fmtIn(it.amt)}" aria-label="${nm} 금액"></td>
          <td class="c">${r.stay ? `<span class="na" title="급여통장에 남는 항목 — 이체 없음">—</span>` : `<input type="checkbox" data-bind="${k}:done" ${it.done ? "checked" : ""} aria-label="${nm} 이체 완료">`}</td>
          <td class="c"><input type="checkbox" data-bind="${k}:paid" ${it.paid ? "checked" : ""} aria-label="${nm} 출금 확인"></td>
          <td class="c"><input type="checkbox" data-bind="${k}:variable" ${it.variable ? "checked" : ""} aria-label="${nm} 변동 금액(실제 출금이 달라짐)"></td>
          <td class="w-amt"><input class="cell amt" data-bind="${k}:actual" data-type="amtn" data-col="actual" inputmode="decimal" autocomplete="off" value="${it.variable ? fmtIn(it.actual) : ""}" ${it.variable ? "" : "disabled"} placeholder="${it.variable ? "실제 출금" : ""}" aria-label="${nm} 실제 출금액"></td>
          <td>${diffCell}</td>
          <td class="c"><input type="checkbox" data-bind="${k}:swept" ${it.swept ? "checked" : ""} ${r.diff ? "" : "disabled"} title="${esc(sweepTitle)}" aria-label="${nm} 차액 정리 (${esc(sweepTitle)})"></td>
          <td class="l w-memo"><input class="cell" data-bind="${k}:memo" data-col="memo" maxlength="120" autocomplete="off" value="${esc(it.memo)}" aria-label="${nm} 메모"></td>
          <td><button type="button" class="iconbtn" data-act="del-item" data-id="${esc(id)}" aria-label="${nm} 삭제" title="삭제">✕</button></td></tr>`;
      }).join("");
      const actualSum = sm.rows.reduce((t, r) => t + (r.actual === null ? r.amt : r.actual), 0);
      body = `<div class="tbl-wrap"><table class="t"><thead><tr><th></th><th class="l">항목</th><th class="l">재원</th><th class="l">이체 통장</th><th>금액</th><th class="c">이체</th><th class="c">출금</th><th class="c" title="실제 출금액이 달라지는 항목(공과금 등)">변동</th><th>실제 출금</th><th>차액</th><th class="c" title="차액을 공용통장으로 옮겼거나(+) 부족분을 보전했는지(−)">차액 정리</th><th class="l">메모</th><th></th></tr></thead>
        <tbody>${rows}</tbody><tfoot><tr><td></td><td class="l">합계 ${items.length}건</td><td></td><td></td><td>${won(sm.allocated)}</td><td class="c">${c.transferDone}/${c.transfer}</td><td class="c">${c.paidDone}/${c.paid}</td><td></td><td title="변동 항목은 실제 출금(미입력이면 금액), 나머지는 금액">${won(actualSum)}</td><td class="${cls(sm.diffNet)}">${sw(sm.diffNet)}</td><td class="c">${c.sweepDone}/${c.sweep}</td><td></td><td></td></tr></tfoot></table></div>`;
    }
    h += `<section class="card"><div class="card-head"><h3>항목</h3><div class="acts">
        ${items.length ? `<button type="button" class="btn small" data-act="add-item">+ 항목 추가</button>` : ""}
        ${items.length && prev && prev.items.length ? `<button type="button" class="btn small" data-act="copy-prev" title="${prevLabel} 항목을 이 달 끝에 덧붙입니다">${prevLabel} 항목 덧붙이기</button>` : ""}
        ${items.length && tpl.length ? `<button type="button" class="btn small" data-act="load-tpl">기본 항목 덧붙이기</button>` : ""}
        ${items.length ? `<button type="button" class="btn small" data-act="save-tpl" title="이 달 항목(이름·재원·통장·금액·변동)을 ${y}년 기본 항목으로 저장합니다">이 달 항목을 기본 항목으로</button>` : ""}
      </div></div>${body}
      <p class="note">체크: <b>이체</b> = 급여통장에서 그 통장으로 보냄 · <b>출금</b> = 그 통장에서 실제로 빠져나감 · <b>변동</b> = 실제 출금액이 달라지는 항목(관리비·공과금 등) — 실제 출금을 적으면 차액(금액 − 실제)이 계산되고, 남은 돈은 ${esc(AT.targetName(S.doc, S.doc.surplusBank))}으로 옮긴 뒤 <b>차액 정리</b>를 체크합니다(모자라면 보전 후 체크).</p>
    </section>
    <section class="card"><label class="fld">${m}월 메모<textarea data-bind="inc:${m}:memo" maxlength="300">${esc(M ? M.memo : "")}</textarea></label></section>`;
    host.innerHTML = h;
  }

  function salaryYearView(host, y, sy) {
    const T = sy.tot, banks = sy.banks.filter((b) => b.planned);
    const done = sy.months.filter((s) => s.status === "done").length, open = sy.months.filter((s) => s.status === "open").length;
    let h = `<div class="tiles">
      <div class="tile"><div class="k">${y}년 총수입</div><div class="v">${won(T.income)}</div><div class="s">${esc(person("DA"))} ${won(T.DA)} · ${esc(person("HA"))} ${won(T.HA)}${T.extra ? ` · 기타 ${won(T.extra)}` : ""}</div></div>
      <div class="tile"><div class="k">배분 합계</div><div class="v">${won(T.allocated)}</div><div class="s">미배분 ${won(T.unallocated)}</div></div>
      <div class="tile"><div class="k">변동 항목 차액 (순)</div><div class="v ${cls(T.diffNet)}">${sw(T.diffNet)}</div><div class="s">+ 적립 / − 보전 → ${esc(AT.targetName(S.doc, S.doc.surplusBank))}</div></div>
      <div class="tile"><div class="k">월 마감</div><div class="v">${done}/12</div><div class="s">진행 중 ${open}개월</div></div></div>`;
    h += `<section class="card"><div class="chart-head"><h3>월별 통장 배분</h3><div class="legend" id="stackLegend"></div></div><div id="stackChart" class="chart"></div>
      <p class="note">막대 = 통장별 이체 금액(쌓기), 가로선 = 그달 총수입. 막대를 누르면 그 달로 이동합니다.</p></section>`;
    const head = `<tr><th class="l">월</th><th>${esc(person("DA"))}</th><th>${esc(person("HA"))}</th><th>기타</th><th>총수입</th><th>배분</th><th>미배분</th>${banks.map((b) => `<th>${esc(b.name)}</th>`).join("")}<th>차액(순)</th><th class="c">이체</th><th class="c">상태</th></tr>`;
    const rows = sy.months.map((s) => `<tr class="click" data-act="month" data-m="${s.m}" tabindex="0" data-fk="ym:${s.m}"><td class="l">${s.m}월</td><td>${won(s.inc.DA)}</td><td>${won(s.inc.HA)}</td><td>${won(s.inc.extra)}</td><td><b>${won(s.income)}</b></td><td>${won(s.allocated)}</td><td class="${s.unallocated < 0 ? "neg" : ""}">${won(s.unallocated)}</td>` +
      banks.map((b) => { const x = s.banks.find((k) => k.id === b.id); return `<td>${x && x.planned ? won(x.planned) : `<span class="na">–</span>`}</td>`; }).join("") +
      `<td class="${cls(s.diffNet)}">${s.diffNet ? sw(s.diffNet) : "–"}</td><td class="c">${s.counts.transfer ? `${s.counts.transferDone}/${s.counts.transfer}` : "–"}</td><td class="c">${s.status === "done" ? `<span class="pill done">✓ 완료</span>` : s.status === "open" ? `<span class="pill open">진행 중</span>` : `<span class="na">–</span>`}</td></tr>`).join("");
    const foot = `<tr><td class="l">합계</td><td>${won(T.DA)}</td><td>${won(T.HA)}</td><td>${won(T.extra)}</td><td>${won(T.income)}</td><td>${won(T.allocated)}</td><td>${won(T.unallocated)}</td>${banks.map((b) => `<td>${won(b.planned)}</td>`).join("")}<td class="${cls(T.diffNet)}">${sw(T.diffNet)}</td><td></td><td></td></tr>`;
    h += `<section class="card"><div class="card-head"><h3>월별 표</h3><span class="small dim">행을 누르면 그 달로 이동</span></div><div class="tbl-wrap"><table class="t"><thead>${head}</thead><tbody>${rows}</tbody><tfoot>${foot}</tfoot></table></div></section>`;
    host.innerHTML = h;
    // 쌓기 막대: 통장 1~7 + 투자 계좌 묶음 + 기타
    const groups = [];
    const gOf = (id) => {
      const i = S.doc.banks.findIndex((b) => b.id === id);
      const key = i >= 0 && i < 7 ? id : accById(id) ? "__acc" : "__other";
      let g = groups.find((x) => x.key === key);
      if (!g) { g = { key, name: key === "__acc" ? "투자 계좌" : key === "__other" ? "기타 통장" : bankById(id).name, color: key === "__acc" ? "var(--c8)" : key === "__other" ? "var(--c-other)" : targetColor(id), order: key === "__acc" ? 100 : key === "__other" ? 101 : i, values: new Array(12).fill(0) }; groups.push(g); }
      return g;
    };
    sy.months.forEach((s, mi) => { for (const b of s.banks) if (b.planned > 0) gOf(b.id).values[mi] += b.planned; });
    groups.sort((a, b) => a.order - b.order);
    const leg = $("stackLegend");
    if (leg) leg.innerHTML = groups.map((g) => `<span class="li"><span class="sw" style="background:${g.color}"></span>${esc(g.name)}</span>`).join("") + `<span class="li"><span class="lk" style="border-color:var(--ink)"></span>총수입</span>`;
    const incomes = sy.months.map((s) => s.income);
    S.charts.push(() => stackChart($("stackChart"), {
      labels: sy.months.map((s) => `${s.m}월`), stacks: groups, marks: { name: "총수입", values: incomes },
      extra: (i) => [["미배분", won(sy.months[i].unallocated)]],
      onPick: (i) => { S.ui.month = i + 1; render(); },
      aria: `${y}년 월별 통장 배분 쌓기 막대와 총수입`,
    }));
  }

  /* ---------- 자산 관리 ---------- */
  function renderAsset(host) {
    host.innerHTML = `<div class="grid2"><div class="subtabs"><div class="seg" role="group" aria-label="자산 관리 보기">
      <button type="button" data-act="sub" data-sub="accounts" aria-pressed="${S.ui.sub === "accounts"}">운용 계좌</button>
      <button type="button" data-act="sub" data-sub="plan" aria-pressed="${S.ui.sub === "plan"}">투자 계획 · 트랙</button></div></div><div id="assetBody" class="grid2"></div></div>`;
    if (S.ui.sub === "plan") renderPlan($("assetBody")); else renderAccounts($("assetBody"));
  }
  /* 기준 월: 직접 고른 달, 아니면 그해 평가금액이 입력된 마지막 달(없으면 올해는 이번 달, 지난해는 12월, 앞으로 올 해는 1월) */
  function asOfMonth(y) { return S.ui.asOf >= 1 && S.ui.asOf <= 12 ? S.ui.asOf : autoAsOf(y); }
  function autoAsOf(y) {
    let last = 0;
    for (const a of S.doc.accounts) for (const [ym, r] of Object.entries(a.records)) { const i = AT.ymIndex(ym); if (Math.floor(i / 12) === y && r.v !== null) last = Math.max(last, (i % 12) + 1); }
    if (last) return last;
    return y === now.getFullYear() ? now.getMonth() + 1 : y < now.getFullYear() ? 12 : 1;
  }
  function accountInYear(a, y) { const { s, e } = AT.accountRange(a); return Number.isFinite(s) && s <= y * 12 + 11 && e >= y * 12; }

  function renderAccounts(host) {
    const y = +S.ui.year, asM = asOfMonth(y), asIdx = y * 12 + asM - 1, asYm = AT.ymOf(y, asM);
    const accs = S.doc.accounts;
    const monthOpts = `<option value="0"${S.ui.asOf ? "" : " selected"}>자동 (${autoAsOf(y)}월)</option>` + Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}"${S.ui.asOf === i + 1 ? " selected" : ""}>${i + 1}월</option>`).join("");
    let h = `<section class="card"><div class="card-head"><h3>${y}년 운용 계좌</h3><div class="acts">
      <label class="yearsel">기준 월 <select class="sel" data-bind="ui:asof" aria-label="기준 월">${monthOpts}</select></label>
      <button type="button" class="btn small primary" data-act="acc-add">+ 계좌 추가</button></div></div>`;
    if (!accs.length) {
      host.innerHTML = h + `<p class="empty">아직 계좌가 없습니다. [+ 계좌 추가]로 지금 운용 중인 계좌(증권·ISA·연금저축·IRP·예적금 등)를 만들고, 달마다 <b>입금·출금</b>과 <b>월말 평가금액</b>을 적으세요.</p>
        <ul class="note"><li><b>투자원금</b> = 추적 시작 전 원금 + 누적 순입금(입금 − 출금)</li><li><b>시간가중 수익률(TWR)</b> = 달마다 Modified Dietz 수익률 (평가금액 변화 − 순입금) ÷ (월초 평가금액 + 순입금 × 그달 남은 기간 비율)을 이어 붙인 값 — 입출금 시점·금액의 영향을 빼므로 계좌끼리, 계획과 비교할 때 씁니다.</li><li><b>IRR(금액가중)</b>은 입출금 시점까지 반영한 내 실제 수익률로 참고용으로 함께 보여 줍니다.</li></ul></section>`;
      return;
    }
    if (!accById(S.ui.acc)) S.ui.acc = accs[0].id;
    const pf = AT.portfolioSeries(accs, asYm);
    const pRows = pf.rows.filter((r) => r.idx <= asIdx);
    const pLast = [...pRows].reverse().find((r) => r.v !== null && r.active);
    const pAt = pRows.find((r) => r.idx === asIdx);
    const pYtd = AT.yearTwr(pRows, y), pIrr = AT.portfolioIrr(pf, asIdx);
    const irrText = (irr) => (irr ? (irr.months >= 12 ? `${pct(irr.annual)} /년` : `${pct(irr.period)} (${irr.months % 1 ? irr.months.toFixed(1) : irr.months}개월)`) : "–");
    const missing = pAt && pAt.v === null ? accs.filter((a) => { const sr = AT.accountSeries(a, asYm); const r = sr.rows.find((x) => x.idx === asIdx); return r && r.v === null; }).map((a) => a.name) : [];
    h += `<div class="tiles">
      <div class="tile"><div class="k">총 평가금액</div><div class="v">${won(pLast ? pLast.v : null)}</div><div class="s">${pLast ? `${AT.ymLabel(pLast.ym)} 말 · 계좌 ${pLast.active}개` : "평가금액을 입력하세요"}</div></div>
      <div class="tile"><div class="k">투자원금</div><div class="v">${won(pLast ? pLast.principal : null)}</div><div class="s">추적 시작 전 원금 + 누적 순입금</div></div>
      <div class="tile"><div class="k">평가손익</div><div class="v ${cls(pLast && pLast.gain)}">${sw(pLast ? pLast.gain : null)}</div><div class="s">원금 대비 ${pct(pLast ? pLast.simple : null)}</div></div>
      <div class="tile"><div class="k">${y}년 연초 이후 수익률 (TWR)</div><div class="v ${cls(pYtd && pYtd.ret)}">${pct(pYtd ? pYtd.ret : null)}</div><div class="s">전체 계좌 · 시작 이후 ${pct(pLast ? pLast.cum : null)} · IRR ${irrText(pIrr)}</div></div></div>`;
    if (missing.length) h += `<p class="warnline">${asM}월 평가금액이 비어 있는 계좌: ${missing.map(esc).join(", ")} — 합계는 모든 계좌가 입력된 마지막 달(${pLast ? AT.ymLabel(pLast.ym) : "없음"}) 기준입니다.</p>`;
    // 계좌 표
    const rows = accs.map((a) => {
      const ser = AT.accountSeries(a, asYm), rs = ser.rows.filter((r) => r.idx <= asIdx);
      const at = rs.find((r) => r.idx === asIdx), last = [...rs].reverse().find((r) => r.v !== null);
      const ytd = AT.yearTwr(rs, y), irr = AT.seriesIrr(ser, asIdx);
      const inYear = rs.filter((r) => Math.floor(r.idx / 12) === y), filled = inYear.filter((r) => r.v !== null).length;
      const off = !accountInYear(a, y) || (Number.isFinite(ser.s) && ser.s > asIdx);
      const valCell = at && at.v !== null ? won(at.v) : last ? `<span class="na" title="${asM}월 미입력 — 마지막 입력 ${AT.ymLabel(last.ym)}">${won(last.v)}*</span>` : `<span class="na">–</span>`;
      const ref = at && at.v !== null ? at : last;
      return `<tr class="click${a.id === S.ui.acc ? " sel" : ""}${off ? " off" : ""}" data-act="acc-open" data-id="${esc(a.id)}" tabindex="0" data-fk="acc:${esc(a.id)}">
        <td class="l"><b>${esc(a.name)}</b><div class="small dim">${esc([a.org, a.type, AT.srcLabel(S.doc, a.owner)].filter(Boolean).join(" · "))}${a.endYm ? ` · 해지 ${AT.ymLabel(a.endYm)}` : ""}</div></td>
        <td>${won(ref ? ref.principal : null)}</td><td>${valCell}</td><td class="${cls(ref && ref.gain)}">${sw(ref ? ref.gain : null)}</td><td class="${cls(ref && ref.simple)}">${pct(ref ? ref.simple : null)}</td>
        <td class="${cls(at && at.ret)}">${at && typeof at.ret === "number" ? pct(at.ret) + (at.span > 1 ? ` <span class="small dim">(${at.span}개월)</span>` : "") : "–"}</td>
        <td class="${cls(ytd && ytd.ret)}">${pct(ytd ? ytd.ret : null)}</td><td class="${cls(last && last.cum)}">${pct(last ? last.cum : null)}</td><td>${irrText(irr)}</td>
        <td class="c">${filled}/${inYear.length || 0}</td></tr>`;
    }).join("");
    h += `<div class="tbl-wrap"><table class="t"><thead><tr><th class="l">계좌</th><th>투자원금</th><th>평가금액</th><th>평가손익</th><th>단순 수익률</th><th title="기준 월 한 달(빈 달이 있으면 합친 구간)의 시간가중 수익률">${asM}월 수익률</th><th>연초 이후 TWR</th><th>시작 이후 TWR</th><th title="금액가중 수익률 — 1년 이상이면 연환산, 미만이면 기간 수익률">IRR (참고)</th><th class="c">평가 입력</th></tr></thead>
      <tbody>${rows}</tbody><tfoot><tr><td class="l">전체</td><td>${won(pLast ? pLast.principal : null)}</td><td>${won(pLast ? pLast.v : null)}</td><td class="${cls(pLast && pLast.gain)}">${sw(pLast ? pLast.gain : null)}</td><td>${pct(pLast ? pLast.simple : null)}</td><td>${pAt && typeof pAt.ret === "number" ? pct(pAt.ret) : "–"}</td><td>${pct(pYtd ? pYtd.ret : null)}</td><td>${pct(pLast ? pLast.cum : null)}</td><td>${irrText(pIrr)}</td><td></td></tr></tfoot></table></div>
      <p class="note">* 기준 월 평가금액이 비어 있으면 마지막으로 입력한 달의 값입니다. 계좌를 누르면 아래에서 월별 기록을 입력합니다.</p></section>`;
    host.innerHTML = h + `<div id="accDetail"></div>`;
    renderAccountDetail($("accDetail"), accById(S.ui.acc), y);
  }

  function renderAccountDetail(host, a, y) {
    const ser = AT.accountSeries(a, AT.ymOf(y, 12)), dec = y * 12 - 1;
    const sal = AT.salaryYear(S.doc, y);
    let ytdF = 1, ytdAny = false;
    const rows = [];
    for (let m = 1; m <= 12; m++) {
      const idx = dec + m, ym = AT.ymOf(y, m), r = ser.rows[idx - ser.s];
      const inRange = Number.isFinite(ser.s) && idx >= ser.s && r;
      const salAmt = sal.months[m - 1].banks.find((b) => b.id === a.id);
      const salCell = salAmt && salAmt.planned ? `${won(salAmt.planned)}${salAmt.pending ? "" : " ✓"}` : `<span class="na">–</span>`;
      if (!inRange) { rows.push(`<tr class="off"><td class="l">${m}월</td><td colspan="11" class="l small">${idx < ser.s ? `추적 시작 전 (시작 ${AT.ymLabel(a.startYm)})` : `해지 (${AT.ymLabel(a.endYm)})`}</td><td>${salCell}</td></tr>`); continue; }
      if (typeof r.ret === "number") { ytdF *= 1 + r.ret; ytdAny = true; }
      const rec = a.records[ym] || {}, k = `rec:${a.id}:${ym}`;
      const tOpts = `<option value=""${rec.t ? "" : " selected"}>기본 (${AT.TIMING_LABEL[a.timing] || "월중"})</option>` + Object.keys(AT.TIMING).map((t) => `<option value="${t}"${rec.t === t ? " selected" : ""}>${AT.TIMING_LABEL[t]}</option>`).join("");
      const retCell = typeof r.ret === "number" ? `<span class="${cls(r.ret)}">${pct(r.ret)}</span>${r.span > 1 ? ` <span class="small dim" title="평가금액이 빈 달을 합친 ${r.span}개월 구간">(${r.span}개월)</span>` : ""}` : r.ret === null ? `<span class="na" title="운용 자본이 없어 계산하지 않음">–</span>` : `<span class="na" title="평가금액을 입력하면 계산">대기</span>`;
      rows.push(`<tr><td class="l">${m}월</td>
        <td class="w-amt"><input class="cell amt" data-bind="${k}:in" data-type="amt" data-col="in" inputmode="decimal" autocomplete="off" value="${rec.in ? fmtIn(rec.in) : ""}" placeholder="0" aria-label="${m}월 입금"></td>
        <td class="w-amt"><input class="cell amt" data-bind="${k}:out" data-type="amt" data-col="out" inputmode="decimal" autocomplete="off" value="${rec.out ? fmtIn(rec.out) : ""}" placeholder="0" aria-label="${m}월 출금"></td>
        <td class="l"><select class="cell" data-bind="${k}:t" aria-label="${m}월 입출금 시점" style="min-width:96px">${tOpts}</select></td>
        <td class="${cls(r.net)}">${r.net ? sw(r.net) : "–"}</td><td${idx > ser.lastData ? ' class="dim" title="이 달까지 입출금·평가를 적으면 표시"' : ""}>${idx > ser.lastData ? "–" : won(r.principal)}</td>
        <td class="w-amt"><input class="cell amt" data-bind="${k}:v" data-type="amtn" data-col="v" inputmode="decimal" autocomplete="off" value="${fmtIn(rec.v)}" placeholder="월말 평가" aria-label="${m}월 말 평가금액"></td>
        <td class="${cls(r.gain)}">${sw(r.gain)}</td><td class="${cls(r.simple)}">${pct(r.simple)}</td><td>${retCell}</td>
        <td class="${cls(ytdAny ? ytdF - 1 : null)}">${typeof r.ret === "number" ? pct(ytdF - 1) : "–"}</td>
        <td class="l w-memo"><input class="cell" data-bind="${k}:memo" data-col="memo" maxlength="120" autocomplete="off" value="${esc(rec.memo || "")}" aria-label="${m}월 메모"></td>
        <td>${salCell}</td></tr>`);
    }
    const salTotal = sal.months.reduce((t, s) => { const b = s.banks.find((x) => x.id === a.id); return t + (b ? b.planned : 0); }, 0);
    host.innerHTML = `<section class="card"><div class="card-head"><h3>${esc(a.name)} <span class="small dim">${esc([a.org, a.type, AT.srcLabel(S.doc, a.owner)].filter(Boolean).join(" · "))} · 추적 시작 ${AT.ymLabel(a.startYm)} (직전 달 원금 ${won(a.startPrincipal)} · 평가 ${won(a.startValue)})</span></h3>
      <div class="acts">${salTotal ? `<button type="button" class="btn small" data-act="acc-fill-salary" data-id="${esc(a.id)}" title="월급 관리에서 이 계좌로 배분한 금액을 입금 칸이 빈 달에 채웁니다">월급 배분액을 입금으로 채우기</button>` : ""}
      <button type="button" class="btn small" data-act="acc-edit" data-id="${esc(a.id)}">계좌 설정</button></div></div>
      <div class="chart-head"><div class="legend"><span class="li"><span class="lk" style="border-color:var(--c1)"></span>평가금액</span><span class="li"><span class="lk" style="border-color:var(--c3)"></span>투자원금</span></div><span class="small dim">${y}년 · 전년 말 → 12월</span></div>
      <div id="accChart" class="chart"></div>
      <div class="tbl-wrap" style="margin-top:10px"><table class="t"><thead><tr><th class="l">월</th><th>입금</th><th>출금</th><th class="l">시점</th><th>순입금</th><th>투자원금</th><th>월말 평가금액</th><th>평가손익</th><th>단순 수익률</th><th title="Modified Dietz — 평가금액이 빈 달은 다음 입력 달에 합쳐 계산">월 수익률 (TWR)</th><th>연초 이후 TWR</th><th class="l">메모</th><th title="월급 관리에서 이 계좌로 배분한 금액 (✓ = 이체 완료)">월급에서</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>
      <p class="note">시점: 입출금이 그달 언제였는지(월초·월중·월말) — 수익률 계산에서 그 돈이 운용된 기간 비율로 씁니다. 평가금액은 그달 말 계좌 평가액(현금 포함)입니다.</p></section>`;
    const lab = ["전년 말", ...Array.from({ length: 12 }, (_, i) => `${i + 1}월`)];
    const vals = (key) => lab.map((_, m) => (key === "principal" ? AT.principalAt(ser, dec + m) : AT.seriesAt(ser, dec + m, key)));
    S.charts.push(() => lineChart($("accChart"), {
      labels: lab, aria: `${a.name} ${y}년 평가금액과 투자원금`, height: 220,
      series: [{ name: "평가금액", color: "var(--c1)", values: vals("v"), marker: true }, { name: "투자원금", color: "var(--c3)", values: vals("principal") }],
    }));
  }

  function renderPlan(host) {
    const y = +S.ui.year, pc = AT.planCalc(S.doc, y), Y = yearObj(y), items = Y ? Y.plan.items : [];
    const linked = new Set(items.map((i) => i.acc).filter(Boolean));
    const freeAccs = S.doc.accounts.filter((a) => accountInYear(a, y) && !linked.has(a.id));
    const prevY = yearObj(y - 1), canCopy = prevY && prevY.plan.items.length && !items.length;
    let h = `<section class="card"><div class="card-head"><h3>${y}년 투자 계획</h3><div class="acts">
      <label class="yearsel">납입 시점 <select class="sel" data-bind="plan:timing" aria-label="계획 납입 시점">${Object.keys(AT.TIMING).map((t) => `<option value="${t}"${pc.timing === t ? " selected" : ""}>${AT.TIMING_LABEL[t]}</option>`).join("")}</select></label>
      <button type="button" class="btn small primary" data-act="plan-add">+ 계획 항목</button>
      ${freeAccs.length ? `<button type="button" class="btn small" data-act="plan-fill" title="${esc(freeAccs.map((a) => a.name).join(", "))}">계획에 없는 계좌 ${freeAccs.length}개 추가</button>` : ""}
      ${canCopy ? `<button type="button" class="btn small" data-act="plan-copy">${y - 1}년 계획 복사</button>` : ""}</div></div>`;
    if (!items.length) {
      host.innerHTML = h + `<p class="empty">투자 항목마다 <b>연결 계좌</b>, <b>시작 금액</b>(비우면 연결 계좌의 ${y - 1}년 말 평가금액), <b>월 납입</b>, <b>기대수익률</b>을 넣으면 12개월 예상 경로가 만들어지고, 연결 계좌의 실제 월말 평가금액과 비교합니다.</p></section>`;
      return;
    }
    const T = pc.T, L = pc.lastM;
    const gap = L ? T.actV[L] - T.planV[L] : null;
    const cumPlanC = L ? T.planC.slice(1, L + 1).reduce((t, x) => t + x, 0) : 0, cumActC = L ? T.actC.slice(1, L + 1).reduce((t, x) => t + x, 0) : 0;
    h += `<div class="tiles">
      <div class="tile"><div class="k">${L ? `${L}월 말 실제 vs 계획` : "실제 vs 계획"}</div><div class="v ${cls(gap)}">${L ? sw(gap) : "–"}</div><div class="s">${L ? `실제 ${won(T.actV[L])} · 계획 ${won(T.planV[L])} (${pct(T.actV[L] / T.planV[L] - 1)})` : "연결 계좌의 월말 평가금액을 입력하면 비교합니다"}</div></div>
      <div class="tile"><div class="k">연말 계획 평가금액</div><div class="v">${won(T.planV[12])}</div><div class="s">추적 항목 ${T.n}개 · 시작 ${won(T.planV[0])}</div></div>
      <div class="tile"><div class="k">지금 추세의 연말 예상</div><div class="v">${won(pc.forecast)}</div><div class="s">${pc.forecast !== null ? `계획 대비 ${sw(pc.forecast - T.planV[12])} — ${L}월 실제에서 남은 달은 계획 납입·기대수익률` : "–"}</div></div>
      <div class="tile"><div class="k">누적 납입 ${L ? `(1~${L}월)` : ""}</div><div class="v">${L ? won(cumActC) : "–"}</div><div class="s">${L ? `계획 ${won(cumPlanC)} · 차이 ${sw(cumActC - cumPlanC)}` : `연간 계획 납입 ${won(T.planC.slice(1).reduce((t, x) => t + x, 0))}`}</div></div></div>`;
    if (pc.untracked) h += `<p class="warnline">연결 계좌가 없는 항목 ${pc.untracked}개는 실제와 비교할 수 없어 합계·그래프에서 뺐습니다.</p>`;
    // 그래프 대상 칩
    const tracked = pc.items.filter((x) => x.tracked);
    if (S.ui.plan !== "all" && !tracked.some((x) => x.it.id === S.ui.plan)) S.ui.plan = "all";
    const chips = `<div class="seg" role="group" aria-label="그래프 대상"><button type="button" data-act="plan-sel" data-id="all" aria-pressed="${S.ui.plan === "all"}">전체</button>${tracked.map((x) => `<button type="button" data-act="plan-sel" data-id="${esc(x.it.id)}" aria-pressed="${S.ui.plan === x.it.id}">${esc(x.it.name || x.acc.name)}</button>`).join("")}</div>`;
    h += `<div class="chart-head" style="margin-top:12px"><div class="legend"><span class="li"><span class="lk dash" style="border-color:var(--c2)"></span>계획 평가금액</span><span class="li"><span class="lk" style="border-color:var(--c1)"></span>실제 평가금액</span><span class="li"><span class="lk" style="border-color:var(--c3)"></span>실제 투자원금</span></div>${tracked.length > 1 ? chips : ""}</div><div id="planChart" class="chart"></div>`;
    // 계획 항목 표
    const accOpts = (sel, selfId) => `<option value=""${sel ? "" : " selected"}>(연결 안 함)</option>` + S.doc.accounts.filter((a) => a.id === sel || (accountInYear(a, y) && !items.some((i) => i.acc === a.id && i.id !== selfId))).map((a) => `<option value="${esc(a.id)}"${a.id === sel ? " selected" : ""}>${esc(a.name)}</option>`).join("");
    const rows = pc.items.map((x) => {
      const it = x.it, k = `pl:${it.id}`, nm = esc(it.name || "계획 항목"), same = it.monthly.every((v) => v === it.monthly[0]);
      const open = S.openPlan.has(it.id);
      const autoTxt = x.tracked ? (x.autoV === null ? "자동: 값 없음" : `자동 ${won(x.autoV)}`) : "0";
      const lastAct = L && x.tracked ? x.actV[L] : null;
      let r = `<tr><td class="l w-name"><input class="cell" data-bind="${k}:name" data-col="pname" maxlength="60" autocomplete="off" value="${esc(it.name)}" placeholder="예: ISA 적립" aria-label="계획 항목 이름"></td>
        <td class="l w-sel"><select class="cell" data-bind="${k}:acc" aria-label="${nm} 연결 계좌">${accOpts(it.acc, it.id)}</select></td>
        <td style="min-width:84px"><input class="cell amt" data-bind="${k}:rate" data-type="pct" data-col="rate" inputmode="decimal" autocomplete="off" value="${it.rate}" aria-label="${nm} 기대수익률 연 %"></td>
        <td class="w-amt"><input class="cell amt" data-bind="${k}:start" data-type="amtn" data-col="start" inputmode="decimal" autocomplete="off" value="${fmtIn(it.start)}" placeholder="${esc(autoTxt)}" title="비우면 연결 계좌의 ${y - 1}년 말 평가금액" aria-label="${nm} 시작 금액"></td>
        <td class="w-amt"><input class="cell amt" data-bind="${k}:all" data-type="amt" data-col="all" inputmode="decimal" autocomplete="off" value="${same ? fmtIn(it.monthly[0]) : ""}" placeholder="${same ? "0" : "월별 다름"}" aria-label="${nm} 월 납입 (12개월 일괄)"></td>
        <td><button type="button" class="btn small ghost" data-act="plan-toggle" data-id="${esc(it.id)}" aria-expanded="${open}">${open ? "월별 ▴" : "월별 ▾"}</button></td>
        <td>${won(x.contribTotal)}</td><td><b>${won(x.planV[12])}</b></td>
        <td>${x.tracked ? (lastAct !== null ? `${won(lastAct)} <span class="small ${cls(lastAct - x.planV[L])}">(${sw(lastAct - x.planV[L])})</span>` : "–") : `<span class="na">추적 제외</span>`}</td>
        <td><button type="button" class="iconbtn" data-act="plan-del" data-id="${esc(it.id)}" aria-label="${nm} 삭제" title="삭제">✕</button></td></tr>`;
      if (open) r += `<tr class="subrow"><td colspan="10"><div class="mgrid">${it.monthly.map((v, i) => `<label>${i + 1}월<input class="cell amt" data-bind="${k}:m${i + 1}" data-type="amt" inputmode="decimal" autocomplete="off" value="${fmtIn(v)}" aria-label="${nm} ${i + 1}월 납입"></label>`).join("")}</div></td></tr>`;
      return r;
    }).join("");
    h += `<div class="tbl-wrap" style="margin-top:12px"><table class="t"><thead><tr><th class="l">항목</th><th class="l">연결 계좌</th><th>기대수익률 (연 %)</th><th>시작 금액</th><th>월 납입 (일괄)</th><th></th><th>연간 납입</th><th>연말 계획</th><th>${L ? `${L}월 실제 (계획 대비)` : "실제"}</th><th></th></tr></thead><tbody>${rows}</tbody>
      <tfoot><tr><td class="l">합계 ${items.length}개</td><td></td><td></td><td>${won(pc.items.reduce((t, x) => t + x.v0, 0))}</td><td></td><td></td><td>${won(pc.all.contrib)}</td><td>${won(pc.all.planV12)}</td><td>${L ? won(T.actV[L]) : ""}</td><td></td></tr></tfoot></table></div>
      <p class="note">계획 경로: 월 수익률 r = (1 + 기대수익률)<sup>1/12</sup> − 1, 매달 평가금액 = 전월 × (1 + r) + 납입 × (1 + r)<sup>w</sup> (w: 납입 시점 월초 1 · 월중 0.5 · 월말 0). 실제는 연결 계좌의 월말 평가금액·투자원금입니다.</p></section>`;
    // 추적 표
    const tr = Array.from({ length: 13 }, (_, m) => {
      const d = T.actV[m] === null ? null : T.actV[m] - T.planV[m];
      return `<tr${m === L && L ? ' class="sel"' : ""}><td class="l">${m === 0 ? `${y - 1}년 말` : `${m}월`}</td><td>${m ? won(T.planC[m]) : "–"}</td><td>${m ? won(T.actC[m]) : "–"}</td><td>${won(T.planP[m])}</td><td>${won(T.actP[m])}</td><td>${won(T.planV[m])}</td><td><b>${won(T.actV[m])}</b></td><td class="${cls(d)}">${sw(d)}</td><td class="${cls(d)}">${T.actV[m] !== null && T.planV[m] ? pct(T.actV[m] / T.planV[m] - 1) : "–"}</td><td class="c">${T.n ? `${T.filled[m]}/${T.n}` : "–"}</td></tr>`;
    }).join("");
    h += `<section class="card"><div class="card-head"><h3>월별 계획 대비 실적</h3><span class="small dim">연결 계좌 합계 · 모든 계좌의 평가금액이 입력된 달만 비교</span></div>
      <div class="tbl-wrap"><table class="t"><thead><tr><th class="l">월</th><th>계획 납입</th><th>실제 순입금</th><th>계획 원금</th><th>실제 원금</th><th>계획 평가금액</th><th>실제 평가금액</th><th>차이</th><th>계획 대비</th><th class="c">평가 입력</th></tr></thead><tbody>${tr}</tbody></table></div></section>`;
    host.innerHTML = h;
    const sel = S.ui.plan === "all" ? null : tracked.find((x) => x.it.id === S.ui.plan);
    const src = sel ? { planV: sel.planV, actV: sel.actV, actP: sel.actP } : { planV: T.n ? T.planV : [], actV: T.actV, actP: T.actP };
    S.charts.push(() => lineChart($("planChart"), {
      labels: ["전년 말", ...Array.from({ length: 12 }, (_, i) => `${i + 1}월`)], height: 260, aria: `${y}년 투자 계획 대비 실제 평가금액`,
      emptyText: "연결 계좌가 있는 계획 항목을 넣으면 그래프가 그려집니다.",
      series: [
        { name: "계획 평가금액", color: "var(--c2)", dash: "6 4", values: src.planV },
        { name: "실제 평가금액", color: "var(--c1)", values: src.actV, marker: true },
        { name: "실제 투자원금", color: "var(--c3)", values: src.actP },
      ],
    }));
  }

  /* ---------- 차트 (SVG, 손으로 그림) ---------- */
  function tipShow(host, tip, x, y) {
    tip.hidden = false;
    const hw = host.clientWidth, tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = x + 14; if (left + tw > hw) left = Math.max(0, x - tw - 14);
    tip.style.left = left + "px"; tip.style.top = Math.max(0, y - th / 2) + "px";
  }
  function tipFill(tip, title, rows) {
    tip.replaceChildren();
    const h = document.createElement("div"); h.className = "th"; h.textContent = title; tip.appendChild(h);
    for (const r of rows) {
      const d = document.createElement("div"); d.className = "tr";
      const nm = document.createElement("span"); nm.className = "nm";
      if (r.color) { const k = document.createElement("span"); k.className = r.box ? "sw" : "lk" + (r.dash ? " dash" : ""); if (r.box) k.style.background = r.color; else k.style.borderColor = r.color; nm.appendChild(k); }
      nm.appendChild(document.createTextNode(r.name));
      const b = document.createElement("b"); b.textContent = r.value;
      d.append(nm, b); tip.appendChild(d);
    }
  }
  function lineChart(host, cfg) {
    if (!host) return;
    host.replaceChildren();
    const series = cfg.series.filter((s) => s.values && s.values.length);
    const all = series.flatMap((s) => s.values).filter(fin);
    if (!all.length) { host.innerHTML = `<p class="empty">${esc(cfg.emptyText || "아직 표시할 값이 없습니다.")}</p>`; host.removeAttribute("tabindex"); return; }
    host.tabIndex = 0; host.setAttribute("role", "img"); host.setAttribute("aria-label", cfg.aria || "");
    const W = Math.max(300, Math.round(host.getBoundingClientRect().width || 600)), H = cfg.height || 240, M = { l: 62, r: 16, t: 10, b: 26 };
    let lo = Math.min(...all), hi = Math.max(...all);
    const padv = (hi - lo) * 0.08 || Math.abs(hi) * 0.1 || 1;
    const T = ticksFor(lo - padv, hi + padv, 4);
    const n = cfg.labels.length, pw = W - M.l - M.r, ph = H - M.t - M.b;
    const x = (i) => M.l + (n === 1 ? pw / 2 : (i * pw) / (n - 1)), yy = (v) => M.t + ph - ((v - T.a) / (T.b - T.a)) * ph;
    let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">`;
    for (const t of T.ticks) s += `<line x1="${M.l}" x2="${W - M.r}" y1="${yy(t).toFixed(1)}" y2="${yy(t).toFixed(1)}" style="stroke:var(--grid)" stroke-width="1"/><text x="${M.l - 8}" y="${(yy(t) + 4).toFixed(1)}" text-anchor="end">${esc(T.fmt(t))}</text>`;
    const every = W / n < 42 ? 2 : 1;
    cfg.labels.forEach((lb, i) => { if (i % every === 0 || i === n - 1) s += `<text x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(lb)}</text>`; });
    for (const se of series) {
      let d = "", pen = false;
      se.values.forEach((v, i) => { if (fin(v)) { d += `${pen ? "L" : "M"}${x(i).toFixed(1)} ${yy(v).toFixed(1)} `; pen = true; } else pen = false; });
      s += `<path d="${d}" fill="none" style="stroke:${se.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"${se.dash ? ` stroke-dasharray="${se.dash}"` : ""}/>`;
      se.values.forEach((v, i) => {
        const isolated = fin(v) && !fin(se.values[i - 1]) && !fin(se.values[i + 1]);
        if (fin(v) && (se.marker || isolated)) s += `<circle cx="${x(i).toFixed(1)}" cy="${yy(v).toFixed(1)}" r="4" style="fill:${se.color};stroke:var(--surface)" stroke-width="2"/>`;
      });
    }
    s += `<line class="xh" x1="0" x2="0" y1="${M.t}" y2="${M.t + ph}" style="stroke:var(--axis)" stroke-width="1" visibility="hidden"/><rect class="hit" x="${M.l - 10}" y="${M.t}" width="${pw + 20}" height="${ph}"/></svg>`;
    host.insertAdjacentHTML("beforeend", s);
    const tip = document.createElement("div"); tip.className = "tip"; tip.hidden = true; host.appendChild(tip);
    const svg = host.querySelector("svg"), xh = svg.querySelector(".xh");
    let cur = -1;
    const show = (i) => {
      i = Math.max(0, Math.min(n - 1, i)); cur = i;
      xh.setAttribute("x1", x(i)); xh.setAttribute("x2", x(i)); xh.setAttribute("visibility", "visible");
      tipFill(tip, cfg.labels[i], series.map((se) => ({ name: se.name, color: se.color, dash: !!se.dash, value: fin(se.values[i]) ? won(se.values[i]) : "–" })));
      const ys = series.map((se) => se.values[i]).filter(fin);
      tipShow(host, tip, x(i) * (svg.clientWidth / W), (ys.length ? yy(Math.max(...ys)) : M.t + ph / 2) * (svg.clientHeight / H));
    };
    const hide = () => { tip.hidden = true; xh.setAttribute("visibility", "hidden"); };
    svg.addEventListener("pointermove", (e) => { const r = svg.getBoundingClientRect(), px = ((e.clientX - r.left) * W) / r.width; show(Math.round(((px - M.l) / pw) * (n - 1))); });
    svg.addEventListener("pointerleave", hide);
    host.addEventListener("focus", () => show(cur < 0 ? n - 1 : cur));
    host.addEventListener("blur", hide);
    host.addEventListener("keydown", (e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); show(cur + (e.key === "ArrowLeft" ? -1 : 1)); } else if (e.key === "Escape") hide(); });
  }
  const roundTop = (x, y, w, h, r) => { r = Math.min(r, w / 2, h); return `M${x} ${y + h}L${x} ${y + r}Q${x} ${y} ${x + r} ${y}L${x + w - r} ${y}Q${x + w} ${y} ${x + w} ${y + r}L${x + w} ${y + h}Z`; };
  function stackChart(host, cfg) {
    if (!host) return;
    host.replaceChildren();
    const n = cfg.labels.length, totals = Array.from({ length: n }, (_, i) => cfg.stacks.reduce((t, s) => t + Math.max(0, s.values[i]), 0));
    const hi = Math.max(...totals, ...cfg.marks.values.filter(fin), 0);
    if (!(hi > 0)) { host.innerHTML = `<p class="empty">아직 입력한 달이 없습니다.</p>`; return; }
    host.tabIndex = 0; host.setAttribute("role", "img"); host.setAttribute("aria-label", cfg.aria || "");
    const W = Math.max(300, Math.round(host.getBoundingClientRect().width || 600)), H = 240, M = { l: 62, r: 10, t: 10, b: 26 };
    const T = ticksFor(0, hi * 1.04, 4), pw = W - M.l - M.r, ph = H - M.t - M.b, band = pw / n, bw = Math.min(24, band * 0.56);
    const yy = (v) => M.t + ph - (v / T.b) * ph, cx = (i) => M.l + band * i + band / 2;
    let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">`;
    for (const t of T.ticks) s += `<line x1="${M.l}" x2="${W - M.r}" y1="${yy(t).toFixed(1)}" y2="${yy(t).toFixed(1)}" style="stroke:${t === 0 ? "var(--axis)" : "var(--grid)"}" stroke-width="1"/><text x="${M.l - 8}" y="${(yy(t) + 4).toFixed(1)}" text-anchor="end">${esc(T.fmt(t))}</text>`;
    for (let i = 0; i < n; i++) {
      let acc = 0;
      const segs = cfg.stacks.map((st) => ({ st, v: Math.max(0, st.values[i]) })).filter((g) => g.v > 0);
      segs.forEach((g, k) => {
        const y0 = yy(acc), y1 = yy(acc + g.v), gapB = k > 0 ? 2 : 0, top = k === segs.length - 1;
        const hgt = Math.max(0, y0 - y1 - gapB), x0 = cx(i) - bw / 2;
        if (hgt > 0) s += top ? `<path d="${roundTop(x0, y1, bw, hgt, 4)}" style="fill:${g.st.color}"/>` : `<rect x="${x0.toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${hgt.toFixed(1)}" style="fill:${g.st.color}"/>`;
        acc += g.v;
      });
      const mv = cfg.marks.values[i];
      if (fin(mv) && mv > 0) s += `<line x1="${(cx(i) - bw / 2 - 6).toFixed(1)}" x2="${(cx(i) + bw / 2 + 6).toFixed(1)}" y1="${yy(mv).toFixed(1)}" y2="${yy(mv).toFixed(1)}" style="stroke:var(--ink)" stroke-width="2" stroke-linecap="round"/>`;
      s += `<text x="${cx(i).toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(cfg.labels[i])}</text>`;
    }
    for (let i = 0; i < n; i++) s += `<rect class="hit" data-i="${i}" x="${(M.l + band * i).toFixed(1)}" y="${M.t}" width="${band.toFixed(1)}" height="${ph}" style="cursor:pointer"/>`;
    host.insertAdjacentHTML("beforeend", s + "</svg>");
    const tip = document.createElement("div"); tip.className = "tip"; tip.hidden = true; host.appendChild(tip);
    const svg = host.querySelector("svg");
    let cur = -1;
    const show = (i) => {
      i = Math.max(0, Math.min(n - 1, i)); cur = i;
      const rows = [{ name: cfg.marks.name, value: won(cfg.marks.values[i]), color: "var(--ink)" }]
        .concat(cfg.stacks.filter((st) => st.values[i] > 0).slice().reverse().map((st) => ({ name: st.name, value: won(st.values[i]), color: st.color, box: true })))
        .concat([{ name: "배분 합계", value: won(totals[i]) }], (cfg.extra ? cfg.extra(i) : []).map(([a, b]) => ({ name: a, value: b })));
      tipFill(tip, cfg.labels[i], rows);
      for (const r of svg.querySelectorAll("rect.hit")) r.style.fill = +r.dataset.i === i ? "color-mix(in srgb, var(--ink) 5%, transparent)" : "";
      tipShow(host, tip, cx(i) * (svg.clientWidth / W), yy(Math.max(totals[i], cfg.marks.values[i] || 0)) * (svg.clientHeight / H) + 30);
    };
    const hide = () => { tip.hidden = true; for (const r of svg.querySelectorAll("rect.hit")) r.style.fill = ""; };
    svg.addEventListener("pointermove", (e) => { const t = e.target.closest("rect.hit"); if (t) show(+t.dataset.i); });
    svg.addEventListener("pointerleave", hide);
    svg.addEventListener("click", (e) => { const t = e.target.closest("rect.hit"); if (t && cfg.onPick) cfg.onPick(+t.dataset.i); });
    host.addEventListener("focus", () => show(cur < 0 ? 0 : cur));
    host.addEventListener("blur", hide);
    host.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); show(cur + (e.key === "ArrowLeft" ? -1 : 1)); }
      else if (e.key === "Enter" && cur >= 0 && cfg.onPick) cfg.onPick(cur);
      else if (e.key === "Escape") hide();
    });
  }
  /* 분할 막대: 금액이 칸에 들어가지 않으면 글자를 숨긴다(값은 제목·범례·카드에 있음) */
  function fitSegLabels() { for (const sg of document.querySelectorAll(".segbar .sg")) { const sp = sg.firstElementChild; if (sp) sp.style.visibility = sp.offsetWidth + 14 > sg.clientWidth ? "hidden" : ""; } }

  /* ---------- 입력 반영 ---------- */
  function readVal(el) {
    const t = el.dataset.type || (el.type === "checkbox" ? "bool" : "text");
    if (t === "bool") return { ok: true, v: el.checked };
    if (t === "amt" || t === "amtn") {
      const v = AT.parseAmount(el.value);
      if (Number.isNaN(v)) return { ok: false, msg: `금액을 읽지 못했습니다: "${el.value}" — 3,500,000 · 350만 · 1.2억처럼 입력하세요` };
      return { ok: true, v: v === null ? (t === "amtn" ? null : 0) : v };
    }
    if (t === "pct") { const v = AT.parsePct(el.value); if (v === null || Number.isNaN(v) || v <= -100 || v > 1000) return { ok: false, msg: "기대수익률은 −99 ~ 1000 사이 숫자(%)로 입력하세요" }; return { ok: true, v }; }
    return { ok: true, v: el.value };
  }
  function applyBind(el) {
    const parts = el.dataset.bind.split(":"), kind = parts[0];
    if (kind === "ui") { if (parts[1] === "asof") S.ui.asOf = +el.value || 0; render(); return; }
    const r = readVal(el);
    if (!r.ok) { el.setAttribute("aria-invalid", "true"); toast(r.msg); return; }
    el.removeAttribute("aria-invalid");
    const v = r.v, y = yKey();
    if (kind === "inc") {
      const M = ensureMonth(y, parts[1]), f = parts[2];
      if (["DA", "HA", "extra"].includes(f)) M[f] = v; else if (f === "extraMemo" || f === "memo") M[f] = String(v).slice(0, f === "memo" ? 300 : 60); else return;
    } else if (kind === "it") {
      const M = ensureMonth(y, parts[1]), it = M.items.find((x) => x.id === parts[2]), f = parts[3];
      if (!it) return;
      if (f === "name" || f === "memo") it[f] = String(v).slice(0, f === "name" ? 60 : 120);
      else if (f === "src") it.src = AT.SOURCES.includes(v) ? v : "common";
      else if (f === "bank") it.bank = v;
      else if (f === "amt") it.amt = v;
      else if (f === "actual") { it.actual = v; if (v === null) it.swept = false; }
      else if (f === "done" || f === "paid" || f === "swept") it[f] = v;
      else if (f === "variable") { it.variable = v; if (!v) { it.actual = null; it.swept = false; } }
      else return;
    } else if (kind === "rec") {
      const a = accById(parts[1]), ym = parts[2], f = parts[3];
      if (!a || !Number.isFinite(AT.ymIndex(ym))) return;
      const rec = a.records[ym] || (a.records[ym] = { in: 0, out: 0, v: null, t: "", memo: "" });
      if (f === "in" || f === "out") rec[f] = Math.max(0, v === null ? 0 : v) * 1;
      else if (f === "v") rec.v = v;
      else if (f === "t") rec.t = Object.prototype.hasOwnProperty.call(AT.TIMING, v) ? v : "";
      else if (f === "memo") rec.memo = String(v).slice(0, 120);
      else return;
      if ((f === "in" || f === "out") && v < 0) toast("입금·출금은 0 이상으로 적습니다 — 돈을 뺀 달은 출금 칸에 적으세요");
      if (!rec.in && !rec.out && rec.v === null && !rec.t && !rec.memo) delete a.records[ym];
    } else if (kind === "pl") {
      const P = ensureYear(y).plan, it = P.items.find((x) => x.id === parts[1]), f = parts[2];
      if (!it) return;
      if (f === "name") it.name = String(v).slice(0, 60);
      else if (f === "acc") it.acc = v;
      else if (f === "rate") it.rate = v;
      else if (f === "start") it.start = v;
      else if (f === "all") it.monthly = new Array(12).fill(v);
      else if (/^m([1-9]|1[0-2])$/.test(f)) it.monthly[+f.slice(1) - 1] = v;
      else return;
    } else if (kind === "plan") {
      if (parts[1] === "timing" && Object.prototype.hasOwnProperty.call(AT.TIMING, v)) ensureYear(y).plan.timing = v; else return;
    } else return;
    commit();
  }

  const SAMPLE = [
    ["관리비", "출금통장", 300000, true], ["전기·가스 요금", "출금통장", 150000, true], ["통신비", "출금통장", 120000, false], ["보험료", "출금통장", 250000, false],
    ["DA 용돈", "DA통장", 500000, false, "DA"], ["HA 용돈", "HA통장", 500000, false, "HA"], ["생활비", "공용통장", 1000000, false],
  ];
  async function act(el) {
    const a = el.dataset.act, y = yKey(), m = S.ui.month, id = el.dataset.id;
    switch (a) {
      case "month": S.ui.month = +el.dataset.m; render(); $("main").scrollTop = 0; return;
      case "sub": S.ui.sub = el.dataset.sub; render(); return;
      case "open-settings": openSettings(); return;
      case "hide-banner": ls.set("acct.hideLocalBanner", "1"); render(); return;
      case "add-item": {
        const M = ensureMonth(y, m), last = M.items[M.items.length - 1];
        const it = AT.newItem({ bank: last ? last.bank : S.doc.banks[Math.min(1, S.doc.banks.length - 1)].id });
        M.items.push(it); commit();
        setTimeout(() => { const e = document.querySelector(`[data-bind="it:${m}:${it.id}:name"]`); if (e) e.focus(); }, 10);
        return;
      }
      case "del-item": {
        const M = ensureMonth(y, m), i = M.items.findIndex((x) => x.id === id);
        if (i < 0) return;
        const it = M.items[i];
        if ((it.name || it.amt) && !confirm(`'${it.name || "이름 없는 항목"}' 항목을 지울까요?`)) return;
        M.items.splice(i, 1); commit(); return;
      }
      case "up": case "down": {
        const M = ensureMonth(y, m), i = M.items.findIndex((x) => x.id === id), j = a === "up" ? i - 1 : i + 1;
        if (i < 0 || j < 0 || j >= M.items.length) return;
        [M.items[i], M.items[j]] = [M.items[j], M.items[i]]; commit(); return;
      }
      case "copy-prev": {
        const prev = m === 1 ? monthObj(+y - 1, 12) : monthObj(y, m - 1);
        if (!prev || !prev.items.length) return;
        const M = ensureMonth(y, m); M.items.push(...AT.carryItems(prev.items));
        if (M.DA === null && M.HA === null && M.extra === null) { M.DA = prev.DA; M.HA = prev.HA; }
        commit(`${prev.items.length}개 항목을 복사했습니다 (체크·실제 출금은 비움)`); return;
      }
      case "load-tpl": { const Y = ensureYear(y), M = ensureMonth(y, m); M.items.push(...AT.carryItems(Y.template)); commit(`기본 항목 ${Y.template.length}개를 넣었습니다`); return; }
      case "save-tpl": {
        const Y = ensureYear(y), M = ensureMonth(y, m);
        if (Y.template.length && !confirm(`${y}년 기본 항목 ${Y.template.length}개를 이 달 항목 ${M.items.length}개로 바꿀까요?`)) return;
        Y.template = AT.carryItems(M.items); commit(`기본 항목으로 저장했습니다 (${M.items.length}개)`); return;
      }
      case "sample": {
        const M = ensureMonth(y, m), find = (n) => (S.doc.banks.find((b) => b.name === n) || S.doc.banks[0]).id;
        M.items.push(...SAMPLE.map(([name, bank, amt, variable, src]) => AT.newItem({ name, bank: find(bank), amt, variable, src: src || "common" })));
        commit("예시 항목을 넣었습니다 — 이름·금액·통장을 바꿔 쓰세요"); return;
      }
      case "acc-add": openAccount(null); return;
      case "acc-edit": openAccount(accById(id)); return;
      case "acc-open": S.ui.acc = id; render(); setTimeout(() => { const d = $("accDetail"); if (d) d.scrollIntoView({ block: "start", behavior: "smooth" }); }, 30); return;
      case "acc-fill-salary": {
        const acc = accById(id); if (!acc) return;
        const sal = AT.salaryYear(S.doc, +y); let n = 0;
        sal.months.forEach((s, i) => {
          const b = s.banks.find((x) => x.id === id), ym = AT.ymOf(+y, i + 1), idx = AT.ymIndex(ym), rg = AT.accountRange(acc);
          if (!b || !b.planned || idx < rg.s || idx > rg.e) return;
          const rec = acc.records[ym] || (acc.records[ym] = { in: 0, out: 0, v: null, t: "", memo: "" });
          if (!rec.in) { rec.in = b.planned; n++; }
        });
        if (n) commit(`${n}개월 입금 칸을 월급 배분액으로 채웠습니다`); else toast("채울 빈 입금 칸이 없습니다");
        return;
      }
      case "plan-add": { const P = ensureYear(y).plan; const it = AT.newPlanItem(); P.items.push(it); commit(); setTimeout(() => { const e = document.querySelector(`[data-bind="pl:${it.id}:name"]`); if (e) e.focus(); }, 10); return; }
      case "plan-del": {
        const P = ensureYear(y).plan, i = P.items.findIndex((x) => x.id === id);
        if (i < 0 || !confirm(`계획 항목 '${P.items[i].name || "이름 없음"}'을 지울까요?`)) return;
        P.items.splice(i, 1); commit(); return;
      }
      case "plan-toggle": if (S.openPlan.has(id)) S.openPlan.delete(id); else S.openPlan.add(id); render(); return;
      case "plan-sel": S.ui.plan = id; render(); return;
      case "plan-fill": {
        const P = ensureYear(y).plan, linked = new Set(P.items.map((i) => i.acc));
        const add = S.doc.accounts.filter((x) => accountInYear(x, +y) && !linked.has(x.id));
        P.items.push(...add.map((x) => AT.newPlanItem({ name: x.name, acc: x.id })));
        commit(`${add.length}개 계좌로 계획 항목을 만들었습니다 — 월 납입·기대수익률을 넣으세요`); return;
      }
      case "plan-copy": {
        const prevP = yearObj(+y - 1).plan, P = ensureYear(y).plan;
        P.timing = prevP.timing;
        P.items = prevP.items.map((x) => AT.newPlanItem({ name: x.name, acc: x.acc && accById(x.acc) && accountInYear(accById(x.acc), +y) ? x.acc : "", rate: x.rate, monthly: x.monthly.slice() }));
        commit(`${+y - 1}년 계획 ${P.items.length}개를 복사했습니다 (시작 금액은 계좌의 ${+y - 1}년 말 값)`); return;
      }
      default:
    }
  }

  /* ---------- 대화상자 ---------- */
  const dlg = () => $("dlg");
  function openDialog(title, bodyHtml, footHtml) {
    $("dlgIn").innerHTML = `<div class="dlg-head"><h2 id="dlgTitle">${esc(title)}</h2><button type="button" class="iconbtn" data-close aria-label="닫기">✕</button></div><div class="dlg-body">${bodyHtml}</div><div class="dlg-foot">${footHtml || `<button type="button" class="btn" data-close>닫기</button>`}</div>`;
    for (const b of $("dlgIn").querySelectorAll("[data-close]")) b.addEventListener("click", () => dlg().close());
    if (!dlg().open) dlg().showModal();
  }
  /* 선택지 대화상자 → 고른 값(닫으면 null) */
  function choose(title, html, options) {
    return new Promise((resolve) => {
      openDialog(title, html, options.map((o) => `<button type="button" class="btn${o.primary ? " primary" : ""}${o.danger ? " danger" : ""}" data-choice="${esc(o.value)}">${esc(o.label)}</button>`).join(""));
      let done = false;
      const fin2 = (v) => { if (done) return; done = true; resolve(v); };
      for (const b of $("dlgIn").querySelectorAll("[data-choice]")) b.addEventListener("click", () => { fin2(b.dataset.choice); dlg().close(); });
      dlg().addEventListener("close", () => fin2(null), { once: true });
    });
  }

  function openAccount(a) {
    const isNew = !a;
    const d = a ? AT.clone(a) : AT.newAccount({ startYm: AT.ymOf(+S.ui.year, 1) });
    const ymParts = (ym) => { const i = AT.ymIndex(ym); return Number.isFinite(i) ? [Math.floor(i / 12), (i % 12) + 1] : ["", ""]; };
    const [sy, sm] = ymParts(d.startYm), [ey, em] = ymParts(d.endYm);
    const ySel = (id, val, blank) => `<select id="${id}">${blank ? `<option value="">—</option>` : ""}${Array.from({ length: 31 }, (_, i) => now.getFullYear() - 20 + i).map((v) => `<option value="${v}"${+val === v ? " selected" : ""}>${v}년</option>`).join("")}</select>`;
    const mSel = (id, val, blank) => `<select id="${id}">${blank ? `<option value="">—</option>` : ""}${Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}"${+val === i + 1 ? " selected" : ""}>${i + 1}월</option>`).join("")}</select>`;
    const body = `<div class="row2">
        <label class="fld">계좌 이름<input id="aName" maxlength="60" value="${esc(d.name)}" placeholder="예: ISA, 연금저축"></label>
        <label class="fld">기관<input id="aOrg" maxlength="40" value="${esc(d.org)}" placeholder="증권사·은행"></label>
        <label class="fld">유형<select id="aType">${AT.ACC_TYPES.map((t) => `<option${t === d.type ? " selected" : ""}>${esc(t)}</option>`).join("")}${AT.ACC_TYPES.includes(d.type) ? "" : `<option selected>${esc(d.type)}</option>`}</select></label>
        <label class="fld">소유<select id="aOwner">${AT.OWNERS.map((o) => `<option value="${o}"${o === d.owner ? " selected" : ""}>${esc(AT.srcLabel(S.doc, o))}</option>`).join("")}</select></label></div>
      <div class="sect"><h3>추적 시작</h3><p>기록을 시작하는 달과, 그 <b>직전 달 말</b>의 투자원금·평가금액입니다. 새로 만든 계좌면 0으로 두고 첫 달 입금에 적으세요.</p>
        <div class="row2"><div class="fld">시작 월<div style="display:flex;gap:6px">${ySel("aSY", sy)}${mSel("aSM", sm)}</div></div>
        <label class="fld">직전 달 말 투자원금<input id="aSP" class="amt" inputmode="decimal" value="${fmtIn(d.startPrincipal)}" placeholder="0"></label>
        <label class="fld">직전 달 말 평가금액<input id="aSV" class="amt" inputmode="decimal" value="${fmtIn(d.startValue)}" placeholder="0"></label></div></div>
      <div class="row2"><label class="fld">기본 입출금 시점<select id="aTiming">${Object.keys(AT.TIMING).map((t) => `<option value="${t}"${d.timing === t ? " selected" : ""}>${AT.TIMING_LABEL[t]}</option>`).join("")}</select><span class="hint">월급날 이체라면 월중이 무난합니다</span></label>
        <div class="fld">해지 월 (선택)<div style="display:flex;gap:6px">${ySel("aEY", ey, true)}${mSel("aEM", em, true)}</div><span class="hint">해지 뒤에는 합계에서 빠집니다</span></div></div>
      <label class="fld">메모<input id="aMemo" maxlength="200" value="${esc(d.memo)}"></label>
      <p class="msg" id="aMsg" role="alert"></p>`;
    openDialog(isNew ? "계좌 추가" : "계좌 설정", body, `${isNew ? "" : `<button type="button" class="btn danger left" id="aDel">계좌 삭제</button>`}<button type="button" class="btn" data-close>취소</button><button type="button" class="btn primary" id="aSave">${isNew ? "추가" : "저장"}</button>`);
    for (const s of $("dlgIn").querySelectorAll("select")) s.classList.add("sel");
    $("aSave").addEventListener("click", () => {
      const name = $("aName").value.trim();
      if (!name) { $("aMsg").textContent = "계좌 이름을 적어 주세요."; return; }
      const sp = AT.parseAmount($("aSP").value), sv = AT.parseAmount($("aSV").value);
      if (Number.isNaN(sp) || Number.isNaN(sv)) { $("aMsg").textContent = "금액을 읽지 못했습니다 (예: 12,000,000 · 1200만)."; return; }
      const startYm = AT.ymOf($("aSY").value, $("aSM").value);
      const endYm = $("aEY").value && $("aEM").value ? AT.ymOf($("aEY").value, $("aEM").value) : "";
      if (endYm && AT.ymIndex(endYm) < AT.ymIndex(startYm)) { $("aMsg").textContent = "해지 월이 시작 월보다 빠릅니다."; return; }
      const outside = Object.keys(d.records).filter((ym) => AT.ymIndex(ym) < AT.ymIndex(startYm) || (endYm && AT.ymIndex(ym) > AT.ymIndex(endYm)));
      if (outside.length && !confirm(`시작~해지 범위 밖의 기록 ${outside.length}개월(${outside.slice(0, 4).map(AT.ymLabel).join(", ")}${outside.length > 4 ? " …" : ""})은 계산에서 빠집니다(기록은 남김). 계속할까요?`)) return;
      Object.assign(d, { name: name.slice(0, 60), org: $("aOrg").value.trim().slice(0, 40), type: $("aType").value, owner: $("aOwner").value, startYm, endYm, startPrincipal: sp || 0, startValue: sv || 0, timing: $("aTiming").value, memo: $("aMemo").value.slice(0, 200) });
      if (isNew) { S.doc.accounts.push(d); S.ui.acc = d.id; }
      else { const i = S.doc.accounts.findIndex((x) => x.id === d.id); if (i >= 0) S.doc.accounts[i] = d; }
      dlg().close(); commit(isNew ? `'${d.name}' 계좌를 추가했습니다` : "계좌 설정을 저장했습니다");
    });
    if (!isNew) $("aDel").addEventListener("click", () => {
      const used = Object.values(S.doc.years).some((Y) => Y.plan.items.some((i) => i.acc === d.id) || Object.values(Y.months).some((M) => M.items.some((i) => i.bank === d.id)));
      if (!confirm(`'${d.name}' 계좌와 월별 기록 ${Object.keys(d.records).length}개월을 지울까요?${used ? "\n이 계좌를 쓰는 월급 항목·투자 계획은 연결이 끊어집니다." : ""}`)) return;
      S.doc.accounts = S.doc.accounts.filter((x) => x.id !== d.id);
      for (const Y of Object.values(S.doc.years)) for (const i of Y.plan.items) if (i.acc === d.id) i.acc = "";
      dlg().close(); commit("계좌를 지웠습니다");
    });
    setTimeout(() => $("aName").focus(), 0);
  }

  function tokenLink() {
    const q = new URLSearchParams({ name: "account-tracker", description: "Account Tracker (private data repo, contents read/write)", target_name: S.conn.owner, expires_in: "366", contents: "write" });
    return `https://github.com/settings/personal-access-tokens/new?${q}`;
  }
  function openSettings() {
    const c = S.conn, isConn = connected();
    const st = isConn ? `<div class="connbox"><div><b>연결됨</b> — <code>${esc(c.owner)}/${esc(c.repo)}</code> · <code>${esc(c.path)}</code>${c.branch ? ` · 브랜치 <code>${esc(c.branch)}</code>` : ""}</div>
        <div class="small dim">${S.sync.lastSync ? `마지막 동기화 ${esc(timeText(S.sync.lastSync))}` : "아직 동기화 전"}${S.doc.savedBy ? ` · 마지막 저장 기기 ${esc(S.doc.savedBy)}` : ""} · 토큰 보관: ${ls.get(KEY.token) ? "이 기기" : "이 탭"}</div></div>` :
      `<div class="connbox"><div><b>연결 안 됨</b> — 이 브라우저에만 저장 중</div></div>`;
    const banks = S.doc.banks.map((b, i) => `<div class="bk"><input data-bank="${esc(b.id)}" maxlength="40" value="${esc(b.name)}" aria-label="통장 이름"><button type="button" class="iconbtn" data-bmove="-1" data-id="${esc(b.id)}" ${i ? "" : "disabled"} aria-label="${esc(b.name)} 위로">▲</button><button type="button" class="iconbtn" data-bmove="1" data-id="${esc(b.id)}" ${i < S.doc.banks.length - 1 ? "" : "disabled"} aria-label="${esc(b.name)} 아래로">▼</button><button type="button" class="iconbtn" data-bdel="${esc(b.id)}" aria-label="${esc(b.name)} 삭제" ${S.doc.banks.length > 1 ? "" : "disabled"}>✕</button></div>`).join("");
    const bankSel = (id, val) => `<select id="${id}" class="sel">${S.doc.banks.map((b) => `<option value="${esc(b.id)}"${b.id === val ? " selected" : ""}>${esc(b.name)}</option>`).join("")}</select>`;
    const body = `
      <div class="sect"><h3>저장 위치 — 비공개 GitHub 저장소</h3>${st}
        <p>입력한 값은 이 공개 사이트에 올라가지 않습니다. 다른 기기에서 같은 값을 보려면 <b>비공개</b> 저장소 하나를 연결하세요. 저장할 때마다 그 저장소에 커밋이 쌓여 이력이 곧 백업이 됩니다.</p>
        <div class="row2"><label class="fld">저장소 (소유자/이름)<input id="cRepo" value="${esc(c.owner)}/${esc(c.repo)}" autocomplete="off" spellcheck="false"></label>
          <label class="fld">파일 경로<input id="cPath" value="${esc(c.path)}" autocomplete="off" spellcheck="false"></label>
          <label class="fld">브랜치 (비우면 기본)<input id="cBranch" value="${esc(c.branch)}" autocomplete="off" spellcheck="false"></label></div>
        <label class="fld">GitHub fine-grained 토큰 ${isConn ? "(바꿀 때만 입력)" : ""}<input id="cToken" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="github_pat_…"></label>
        <label class="check"><input type="checkbox" id="cRemember" ${ls.get(KEY.token) ? "checked" : ""}> 이 기기에 기억 (끄면 이 탭을 닫을 때 지워집니다 — 개인 기기에서만 켜세요)</label>
        <div style="display:flex;flex-wrap:wrap;gap:8px"><button type="button" class="btn primary" id="cConnect">${isConn ? "다시 연결" : "연결"}</button>${isConn ? `<button type="button" class="btn" id="cSync">지금 동기화</button><button type="button" class="btn danger" id="cDisconnect">연결 해제 (이 기기에서 토큰 삭제)</button>` : ""}</div>
        <p class="msg" id="cMsg" role="alert"></p>
        <ul><li>처음 한 번: GitHub에서 <b>Private</b> 저장소를 만듭니다 (예: <code>${esc(c.repo)}</code>, “Add a README file” 체크).</li>
          <li><a href="${esc(tokenLink())}" target="_blank" rel="noopener noreferrer">토큰 만들기 ↗</a> — Repository access에서 <b>그 저장소 하나만</b> 고르고, Permissions → Contents를 <b>Read and write</b>로 둡니다. 다른 권한은 주지 마세요.</li>
          <li>토큰은 이 기기 브라우저에만 보관되고 GitHub(api.github.com) 말고는 어디에도 보내지 않습니다. 공개 저장소에는 저장하지 않습니다(연결할 때 확인).</li>
          <li>다른 기기에서도 같은 저장소·경로와 토큰으로 연결하면 같은 데이터를 봅니다. 두 기기에서 동시에 고쳐도 서로 다른 칸이면 합쳐집니다.</li></ul></div>
      <div class="sect"><h3>통장</h3><p>월급 항목의 이체 통장 목록입니다. 이름을 바꾸면 모든 달에 반영됩니다.</p>
        <div class="banklist">${banks}</div><div><button type="button" class="btn small" id="bAdd">+ 통장 추가</button></div>
        <div class="row2"><label class="fld">급여가 들어오는 통장${bankSel("bSalary", S.doc.salaryBank)}<span class="hint">이 통장으로 정한 항목은 이체 없이 남는 돈</span></label>
          <label class="fld">차액을 모으는 통장 (공용통장)${bankSel("bSurplus", S.doc.surplusBank)}<span class="hint">변동 항목의 남은 돈을 옮기는 곳</span></label></div></div>
      <div class="sect"><h3>이름</h3><div class="row2"><label class="fld">첫 번째 사람<input id="pDA" maxlength="20" value="${esc(S.doc.people.DA)}"></label><label class="fld">두 번째 사람<input id="pHA" maxlength="20" value="${esc(S.doc.people.HA)}"></label>
        <label class="fld">이 기기 이름 (저장 기록용)<input id="pDev" maxlength="30" value="${esc(deviceName())}"></label></div></div>
      <div class="sect"><h3>이 기기 데이터</h3><p>입력값은 연결 여부와 상관없이 이 브라우저에도 사본이 남습니다(localStorage). 공용 PC라면 다 쓴 뒤 지우세요.</p>
        <div><button type="button" class="btn danger small" id="wipe">이 기기에서 데이터·토큰 지우기</button></div></div>`;
    openDialog("설정", body);
    const msg = (t, ok) => { $("cMsg").textContent = t; $("cMsg").className = "msg" + (ok ? " ok" : ""); };
    $("cConnect").addEventListener("click", async () => {
      const r = parseRepo($("cRepo").value), path = $("cPath").value.trim().replace(/^\/+/, ""), branch = $("cBranch").value.trim();
      const tok = $("cToken").value.trim() || (isConn ? S.token : "");
      if (!r) return msg("저장소는 소유자/이름 형식으로 적어 주세요 (예: hahajongha/for_account).");
      if (!PATH_RE.test(path)) return msg("파일 경로는 .json으로 끝나는 저장소 안의 경로로 적어 주세요 (예: account_tracker/data.json).");
      if (branch && !/^[A-Za-z0-9._\-\/]{1,100}$/.test(branch)) return msg("브랜치 이름을 확인해 주세요.");
      if (!TOKEN_RE.test(tok)) return msg("github_pat_로 시작하는 fine-grained 토큰을 붙여넣으세요.");
      msg("연결 확인 중…", true); $("cConnect").disabled = true;
      try {
        const res = await connect({ owner: r.owner, repo: r.repo, path, branch }, tok, $("cRemember").checked);
        $("cToken").value = "";
        if (res === "cancel") msg("연결을 취소했습니다. 이 기기 데이터는 그대로입니다.");
        else { if (dlg().open) dlg().close(); toast(res || "연결했습니다"); }
      } catch (e) { msg(errorText(e)); }
      finally { const b = $("cConnect"); if (b) b.disabled = false; }
    });
    if (isConn) {
      $("cSync").addEventListener("click", async () => { msg("동기화 중…", true); await syncNow(); msg(S.err || "동기화했습니다", !S.err); });
      $("cDisconnect").addEventListener("click", () => { disconnect(); dlg().close(); toast("연결을 해제했습니다 — 이 기기 데이터는 남아 있습니다"); });
    }
    $("cRemember").addEventListener("change", (e) => { if (S.token) keepToken(S.token, e.currentTarget.checked); });
    // 통장
    $("dlgIn").querySelector(".banklist").addEventListener("change", (e) => {
      const inp = e.target.closest("input[data-bank]"); if (!inp) return;
      const b = bankById(inp.dataset.bank), v = inp.value.trim().slice(0, 40);
      if (b && v && v !== b.name) { b.name = v; commit(); }
    });
    $("dlgIn").querySelector(".banklist").addEventListener("click", (e) => {
      const mv = e.target.closest("[data-bmove]"), del = e.target.closest("[data-bdel]");
      if (mv) { const i = S.doc.banks.findIndex((b) => b.id === mv.dataset.id), j = i + +mv.dataset.bmove; if (j < 0 || j >= S.doc.banks.length) return; [S.doc.banks[i], S.doc.banks[j]] = [S.doc.banks[j], S.doc.banks[i]]; commit(); openSettings(); }
      if (del) {
        const id = del.dataset.bdel, b = bankById(id); if (!b || S.doc.banks.length < 2) return;
        let n = 0; for (const Y of Object.values(S.doc.years)) { n += Y.template.filter((i) => i.bank === id).length; for (const M of Object.values(Y.months)) n += M.items.filter((i) => i.bank === id).length; }
        if (!confirm(`'${b.name}' 통장을 지울까요?${n ? `\n이 통장을 쓰는 항목 ${n}개는 '(삭제된 통장)'으로 표시됩니다.` : ""}`)) return;
        S.doc.banks = S.doc.banks.filter((x) => x.id !== id);
        if (S.doc.salaryBank === id) S.doc.salaryBank = S.doc.banks[0].id;
        if (S.doc.surplusBank === id) S.doc.surplusBank = S.doc.banks[S.doc.banks.length - 1].id;
        commit(); openSettings();
      }
    });
    $("bAdd").addEventListener("click", () => { S.doc.banks.push({ id: AT.uid(), name: `통장 ${S.doc.banks.length + 1}` }); commit(); openSettings(); setTimeout(() => { const l = $("dlgIn").querySelectorAll("input[data-bank]"); if (l.length) { l[l.length - 1].focus(); l[l.length - 1].select(); } }, 0); });
    $("bSalary").addEventListener("change", (e) => { S.doc.salaryBank = e.target.value; commit(); });
    $("bSurplus").addEventListener("change", (e) => { S.doc.surplusBank = e.target.value; commit(); });
    $("pDA").addEventListener("change", (e) => { S.doc.people.DA = e.target.value.trim().slice(0, 20) || "DA"; commit(); });
    $("pHA").addEventListener("change", (e) => { S.doc.people.HA = e.target.value.trim().slice(0, 20) || "HA"; commit(); });
    $("pDev").addEventListener("change", (e) => { ls.set(KEY.device, e.target.value.trim().slice(0, 30) || deviceName()); });
    $("wipe").addEventListener("click", () => {
      if (!confirm(`이 브라우저에 있는 Account Tracker 데이터와 토큰을 지울까요?${connected() && !S.sync.dirty ? "\n저장소에 저장된 데이터는 남습니다." : S.sync.dirty ? "\n⚠ 아직 저장소에 올리지 못한 변경이 있습니다. 먼저 [내보내기 → 전체 백업]을 권합니다." : "\n⚠ 저장소에 연결하지 않았다면 이 데이터는 사라집니다. 먼저 [내보내기 → 전체 백업]을 권합니다."}`)) return;
      clearTimeout(S.pushTimer); forgetToken();
      for (const k of [KEY.doc, KEY.sync, KEY.base, KEY.ui, KEY.conn, KEY.device, "acct.hideLocalBanner"]) ls.del(k);
      S.doc = AT.emptyDoc(now.getFullYear()); S.sync = { sha: null, dirty: false, lastSync: "", connKey: "", known: [] }; S.base = null; S.err = ""; S.blocked = "";
      S.conn = { ...DEFAULT_CONN }; dlg().close(); render(); toast("이 기기 데이터를 지웠습니다");
    });
  }

  /* ---------- 내보내기·불러오기 ---------- */
  function download(name, blob) {
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  const stamp = () => { const d = new Date(), p = (x) => String(x).padStart(2, "0"); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; };
  function exportXlsx() {
    const y = +S.ui.year, bytes = AT.buildXlsx(AT.exportSheets(S.doc, y, AT.ymOf(y, asOfMonth(y))));
    download(`account_tracker_${y}_${stamp()}.xlsx`, new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    toast(`${y}년 엑셀 파일을 내려받았습니다`);
  }
  function exportJson() {
    download(`account_tracker_backup_${stamp()}.json`, new Blob([JSON.stringify(S.doc, null, 1)], { type: "application/json" }));
    toast("전체 백업(JSON)을 내려받았습니다");
  }
  async function importJson(file) {
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error("파일이 너무 큽니다 (5MB 초과)");
      const doc = AT.normalizeDoc(JSON.parse(await file.text()));
      const yrs = Object.keys(doc.years).sort();
      const ok = await choose("백업 불러오기", `<p>${esc(file.name)} — 연도 ${esc(yrs.join(", "))} · 계좌 ${doc.accounts.length}개${doc.savedAt ? ` · 저장 ${esc(timeText(doc.savedAt))}` : ""}</p><p>지금 화면의 데이터를 이 백업으로 <b>바꿉니다</b>.${connected() ? " 연결된 저장소에도 저장되며, 이전 상태는 저장소 커밋 이력에 남습니다." : ""}</p>`,
        [{ label: "취소", value: "no" }, { label: "백업으로 바꾸기", value: "yes", primary: true }]);
      if (ok !== "yes") return;
      doc.rev = Math.max(S.doc.rev || 0, doc.rev || 0);
      S.doc = doc; commit("백업을 불러왔습니다");
    } catch (e) { toast(`불러오지 못했습니다: ${e.message || e}`); }
  }

  /* ---------- GitHub 저장소 동기화 ---------- */
  class HttpError extends Error { constructor(status, detail) { super(`HTTP ${status}`); this.status = status; this.detail = detail || ""; } }
  const connected = () => !!(S.token && S.conn && S.conn.repo);
  const connKeyOf = (c) => `${c.owner}/${c.repo}/${c.branch || ""}/${c.path}`.toLowerCase();
  function parseRepo(text) { const m = String(text || "").trim().match(/^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/); return m ? { owner: m[1], repo: m[2] } : null; }
  function deviceName() {
    let d = ls.get(KEY.device);
    if (!d) { const ua = navigator.userAgent || ""; const kind = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "기기"; d = `${kind}-${AT.uid().slice(0, 4)}`; ls.set(KEY.device, d); }
    return d;
  }
  const b64enc = (str) => { const bytes = new TextEncoder().encode(str); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(bin); };
  const b64dec = (b64) => { const bin = atob(String(b64).replace(/\s/g, "")); return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))); };
  async function gh(method, url, body) {
    let res;
    try {
      res = await fetch(url, {
        method, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
        headers: Object.assign({ Authorization: `Bearer ${S.token}`, Accept: "application/vnd.github+json" }, body ? { "Content-Type": "application/json" } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) { throw new HttpError(0, "network"); }
    if (!res.ok) {
      let m = ""; try { m = (await res.json()).message || ""; } catch (e) { /* 본문 없음 */ }
      const limited = res.status === 429 || (res.status === 403 && (res.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(m)));
      const err = new HttpError(res.status, limited ? "ratelimit" : m);
      if (limited) { // GitHub 안내: retry-after(초) → x-ratelimit-reset(epoch 초) → 없으면 1분 이상 기다림
        const ra = +res.headers.get("retry-after"), reset = +res.headers.get("x-ratelimit-reset");
        err.waitMs = ra > 0 ? ra * 1000 : reset > 0 ? reset * 1000 - Date.now() : 60000;
      }
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }
  const repoUrl = () => `${API}/repos/${encodeURIComponent(S.conn.owner)}/${encodeURIComponent(S.conn.repo)}`;
  const fileUrl = () => `${repoUrl()}/contents/${S.conn.path.split("/").map(encodeURIComponent).join("/")}`;
  async function ghGet() {
    try {
      const j = await gh("GET", fileUrl() + (S.conn.branch ? `?ref=${encodeURIComponent(S.conn.branch)}` : ""));
      if (!j || j.type !== "file" || typeof j.sha !== "string") throw new Error("저장소의 경로가 파일이 아닙니다");
      if (j.encoding !== "base64" || !j.content) throw new Error("저장소 파일을 읽지 못했습니다 (1MB를 넘거나 비어 있음)");
      let doc;
      try { doc = AT.normalizeDoc(JSON.parse(b64dec(j.content))); }
      catch (e) { throw new Error(`저장소 파일(${S.conn.path})이 Account Tracker 형식이 아닙니다 — ${e.message}. 덮어쓰지 않도록 저장을 멈췄습니다`); }
      return { doc, sha: j.sha };
    } catch (e) {
      // 404: 파일 없음("Not Found") 또는 빈 저장소("This repository is empty") → 새로 만든다. 브랜치 없음 등 다른 404는 오류
      if (e instanceof HttpError && e.status === 404 && (!e.detail || /^not found$/i.test(e.detail) || /empty/i.test(e.detail))) return null;
      throw e;
    }
  }
  async function ghPut(text, sha, rev) {
    const body = { message: `account-tracker: 저장 rev ${rev} (${deviceName()})`, content: b64enc(text) };
    if (sha) body.sha = sha;
    if (S.conn.branch) body.branch = S.conn.branch;
    const j = await gh("PUT", fileUrl(), body);
    return j && j.content && j.content.sha;
  }
  function errorText(e) {
    if (!(e instanceof HttpError)) return String((e && e.message) || e);
    const repo = `${S.conn.owner}/${S.conn.repo}`;
    switch (e.status) {
      case 0: return "GitHub에 연결하지 못했습니다(오프라인?). 이 기기에 저장해 두고 연결되면 다시 저장합니다.";
      case 401: return "토큰이 올바르지 않거나 만료되었습니다. 설정에서 새 토큰을 넣어 주세요.";
      case 403: case 429: if (e.detail === "ratelimit") return `GitHub 요청 한도에 걸렸습니다. 이 기기에 저장해 두고 약 ${Math.max(1, Math.round(rateWait(e) / 60000))}분 뒤 다시 저장합니다.`;
        return `토큰에 ${repo}의 Contents 쓰기 권한이 없습니다 (Read and write 필요).`;
      case 404: return `${repo}를 찾지 못했습니다. 저장소 이름과, 토큰의 Repository access에 이 저장소가 들어 있는지 확인하세요.`;
      case 409: case 422: return "다른 기기의 저장과 겹쳤습니다. 다시 맞춥니다.";
      default: return `GitHub 오류 (HTTP ${e.status}${e.detail ? `: ${e.detail}` : ""})`;
    }
  }
  function keepToken(tok, remember) {
    if (remember && ls.set(KEY.token, tok)) { ss.del(KEY.token); return; }
    ss.set(KEY.token, tok); ls.del(KEY.token);
  }
  function forgetToken() { S.token = null; ss.del(KEY.token); ls.del(KEY.token); }
  function disconnect() { clearTimeout(S.pushTimer); forgetToken(); S.err = ""; S.blocked = ""; S.offline = false; render(); }

  async function connect(conn, tok, remember) {
    const prevConn = S.conn, prevTok = S.token;
    S.conn = conn; S.token = tok;
    try {
      const info = await gh("GET", repoUrl());
      if (!info || info.private !== true) throw new Error(`${conn.owner}/${conn.repo}는 공개 저장소입니다. 개인 자금 기록은 비공개(Private) 저장소에만 저장합니다.`);
    } catch (e) { S.conn = prevConn; S.token = prevTok; throw e; }
    keepToken(tok, remember); ls.set(KEY.conn, JSON.stringify(conn));
    S.err = ""; S.blocked = "";
    const r = await syncNow({ interactive: true });
    render();
    if (S.err) throw new Error(S.err);
    return r;
  }

  /* 자동 저장 간격: 고친 뒤 1.5초 조용하면 저장하되, 저장끼리는 15초 이상 띄우고, 고친 지 30초 안에는 저장한다.
     저장 1번 = 커밋 1개. GitHub의 쓰기 한도(시간당 500회)를 기기 하나가 넘지 않도록(최대 시간당 240회) */
  const PUSH_QUIET = 1500, PUSH_GAP = 15000, PUSH_MAXWAIT = 30000;
  const rateWait = (e) => Math.min(15 * 60000, Math.max(60000, (e && e.waitMs) || 0));
  function schedulePush() {
    if (!connected() || S.blocked) return;
    const now = Date.now();
    if (!S.dirtySince) S.dirtySince = now;
    const due = Math.max(Math.min(now + PUSH_QUIET, S.dirtySince + PUSH_MAXWAIT), S.lastPutAt + PUSH_GAP);
    clearTimeout(S.pushTimer);
    S.pushTimer = setTimeout(() => { pushNow(); }, Math.max(0, due - now));
  }
  async function pushDoc(sha) {
    const mutAt = S.mut;
    const out = AT.clone(S.doc);
    out.rev = (out.rev || 0) + 1; out.savedAt = new Date().toISOString(); out.savedBy = deviceName();
    S.dirtySince = 0; S.lastPutAt = Date.now(); // 실패한 시도도 간격에 넣는다
    const newSha = await ghPut(JSON.stringify(out, null, 1), sha, out.rev);
    S.doc.rev = out.rev; S.doc.savedAt = out.savedAt; S.doc.savedBy = out.savedBy;
    S.base = JSON.stringify(out);
    S.sync.sha = newSha || null; S.sync.connKey = connKeyOf(S.conn); S.sync.lastSync = out.savedAt;
    if (newSha) S.sync.known = [...S.sync.known.filter((x) => x !== newSha), newSha].slice(-30);
    if (S.mut === mutAt) S.sync.dirty = false;
    S.err = ""; S.offline = false; saveLocal();
    if (S.sync.dirty) schedulePush();
  }
  async function pushNow(tries) {
    if (!connected() || S.blocked) return;
    if (S.pushing) { S.again = true; return; }
    if (!S.sync.dirty) return;
    if (S.sync.connKey !== connKeyOf(S.conn) || !S.sync.sha) return syncNow(); // 처음 저장·다른 저장소: 먼저 맞춘다
    S.pushing = true; updateSync();
    let retry = false;
    try { await pushDoc(S.sync.sha); }
    catch (e) {
      if (e instanceof HttpError && (e.status === 409 || e.status === 422) && (tries || 0) < 3) retry = true; // 다른 기기가 먼저 저장 → 받아서 합친다
      else failed(e);
    }
    S.pushing = false; updateSync();
    if (retry) return syncNow({ tries: (tries || 0) + 1 });
    if (S.again) { S.again = false; schedulePush(); }
  }
  function failed(e) {
    S.offline = e instanceof HttpError && e.status === 0;
    S.err = S.offline ? "" : errorText(e);
    if (!(e instanceof HttpError)) S.blocked = S.err;
    if (S.offline || (e instanceof HttpError && (e.status >= 500 || e.detail === "ratelimit"))) {
      clearTimeout(S.pushTimer);
      S.pushTimer = setTimeout(() => pushNow(), e.detail === "ratelimit" ? rateWait(e) : 30000);
      if (e.detail === "ratelimit") S.lastPutAt = Date.now() + rateWait(e) - PUSH_GAP; // 기다리는 동안 자동 저장도 멈춤
    }
    updateSync(); renderBanner();
  }
  function adopt(remote, msg) {
    S.doc = remote.doc; S.base = JSON.stringify(remote.doc);
    S.sync.sha = remote.sha; S.sync.connKey = connKeyOf(S.conn); S.sync.dirty = false; S.sync.lastSync = new Date().toISOString();
    S.sync.known = [...S.sync.known.filter((x) => x !== remote.sha), remote.sha].slice(-30);
    saveLocal(); scheduleRender();
    if (msg) toast(msg);
  }
  /* 저장소와 맞추기: 받아 보고 → (그대로 / 받기 / 합쳐서 저장 / 처음이면 묻기) */
  async function syncNow(opts) {
    opts = opts || {};
    if (!connected()) return;
    if (S.pushing) { S.again = true; return; }
    S.pushing = true; updateSync();
    let result = "", retry = false;
    try {
      const remote = await ghGet();
      const same = S.sync.connKey === connKeyOf(S.conn);
      if (!remote) {
        await pushDoc(null);
        result = "저장소에 새 파일을 만들고 이 기기 데이터를 저장했습니다";
      } else if (same && remote.sha === S.sync.sha) {
        if (S.sync.dirty) await pushDoc(remote.sha);
      } else if (same && S.sync.known.includes(remote.sha)) {
        if (S.sync.dirty) await pushDoc(S.sync.sha); // 방금 저장한 것보다 늦게 도착한 옛 응답 — 무시
      } else if (!S.sync.dirty && (same || !hasData(S.doc))) {
        adopt(remote, same ? `다른 기기(${remote.doc.savedBy || "?"})에서 저장한 내용을 불러왔습니다` : "");
        result = "저장소 데이터를 불러왔습니다";
      } else if (same && S.base) {
        let base = null; try { base = JSON.parse(S.base); } catch (e) { base = null; }
        const m = AT.mergeDocs(base, S.doc, remote.doc);
        S.doc = AT.normalizeDoc(m.doc); S.mut++; S.sync.dirty = true;
        await pushDoc(remote.sha);
        toast(`다른 기기의 변경과 합쳐 저장했습니다${m.conflicts ? ` — 같은 칸을 둘 다 고친 ${m.conflicts}곳은 이 기기 값을 썼습니다` : ""}`);
        scheduleRender();
      } else {
        // 처음 연결: 저장소에도, 이 기기에도 데이터가 있다
        S.pushing = false; updateSync();
        const rd = remote.doc, rYears = Object.keys(rd.years).sort().join(", ");
        const pick = opts.interactive ? await choose("저장소에 이미 데이터가 있습니다", `<p>저장소: 연도 ${esc(rYears)} · 계좌 ${rd.accounts.length}개${rd.savedAt ? ` · 마지막 저장 ${esc(timeText(rd.savedAt))} (${esc(rd.savedBy || "?")})` : ""}</p><p>이 기기에도 입력한 데이터가 있습니다. 어떻게 할까요? 바꾸기 전 상태가 걱정되면 먼저 [내보내기 → 전체 백업]을 받아 두세요.</p>`,
          [{ label: "취소", value: "cancel" }, { label: "이 기기 데이터로 덮어쓰기", value: "local", danger: true }, { label: "합치기", value: "merge" }, { label: "저장소 데이터 쓰기", value: "remote", primary: true }]) : "cancel";
        S.pushing = true; updateSync();
        if (pick === "remote") { adopt(remote); result = "저장소 데이터를 불러왔습니다"; }
        else if (pick === "merge") { const m = AT.mergeDocs(null, S.doc, rd); S.doc = AT.normalizeDoc(m.doc); S.mut++; S.sync.dirty = true; await pushDoc(remote.sha); scheduleRender(); result = "두 데이터를 합쳐 저장했습니다"; }
        else if (pick === "local") { S.mut++; S.sync.dirty = true; await pushDoc(remote.sha); result = "이 기기 데이터로 저장소를 덮어썼습니다 (이전 내용은 커밋 이력에 남음)"; }
        else { forgetToken(); result = "cancel"; }
      }
      S.err = ""; S.offline = false;
      if (S.sync.lastSync === "" || !S.sync.dirty) S.sync.lastSync = new Date().toISOString();
      saveLocal();
    } catch (e) {
      if (e instanceof HttpError && (e.status === 409 || e.status === 422) && (opts.tries || 0) < 3) retry = true;
      else failed(e);
    }
    S.pushing = false; updateSync();
    if (retry) return syncNow({ tries: (opts.tries || 0) + 1, interactive: opts.interactive });
    if (S.again) { S.again = false; schedulePush(); }
    return result;
  }
  function updateSync() {
    const el = $("sync"); if (!el) return;
    let s, t, ic;
    if (S.blocked) { s = "error"; t = "저장 멈춤 — 눌러서 확인"; ic = "!"; }
    else if (!connected()) { s = "local"; t = "이 기기에만 저장 · 연결하기"; ic = "!"; }
    else if (S.err) { s = "error"; t = S.err; ic = "!"; }
    else if (S.offline) { s = "offline"; t = "오프라인 — 연결되면 저장"; ic = "…"; }
    else if (S.pushing) { s = "saving"; t = "저장소와 맞추는 중…"; ic = "↻"; }
    else if (S.sync.dirty) { s = "pending"; t = "저장 대기"; ic = "…"; }
    else { s = "synced"; t = `저장됨 · ${timeText(S.sync.lastSync) || "-"}`; ic = "✓"; }
    el.dataset.s = s; el.querySelector(".ic").textContent = ic; $("syncText").textContent = t;
    el.title = connected() ? `${S.conn.owner}/${S.conn.repo} · ${S.conn.path}${S.doc.savedBy ? ` · 마지막 저장 기기 ${S.doc.savedBy}` : ""}` : "이 브라우저에만 저장 중 — 눌러서 비공개 저장소 연결";
    $("saveBtn").hidden = !(connected() && (S.sync.dirty || S.err || S.offline));
  }

  /* ---------- 알림 ---------- */
  let toastTimer = 0;
  function toast(msg) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4200); }

  /* ---------- 시작 ---------- */
  function init() {
    if (!AT) { document.body.textContent = "계산 엔진(account_tracker_core.js)을 불러오지 못했습니다."; return; }
    const saved = ls.get(KEY.theme);
    if (saved === "dark" || saved === "light") document.documentElement.dataset.theme = saved;
    $("themeBtn").addEventListener("click", () => {
      const cur = document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
      const next = cur === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next; ls.set(KEY.theme, next); drawCharts();
    });
    loadLocal();
    S.token = ss.get(KEY.token) || ls.get(KEY.token);
    if (S.token && !TOKEN_RE.test(S.token)) forgetToken();

    $("yearSel").addEventListener("change", (e) => {
      const v = e.target.value;
      if (v.startsWith("add:")) { const y = +v.slice(4); ensureYear(y); S.ui.year = y; commit(`${y}년을 추가했습니다${S.doc.years[y].template.length ? " (기본 항목은 이전 연도에서 가져옴)" : ""}`); }
      else { S.ui.year = +v; render(); }
    });
    for (const b of document.querySelectorAll(".tab")) b.addEventListener("click", () => { S.ui.tab = b.dataset.tab; render(); });
    $("tab-salary").parentElement.addEventListener("keydown", (e) => { if (e.key === "ArrowRight" || e.key === "ArrowLeft") { S.ui.tab = S.ui.tab === "salary" ? "asset" : "salary"; render(); $(`tab-${S.ui.tab}`).focus(); } });
    $("sync").addEventListener("click", () => { if (S.blocked) { toast(S.blocked); return; } openSettings(); });
    $("settingsBtn").addEventListener("click", openSettings);
    $("saveBtn").addEventListener("click", () => { if (S.sync.dirty) pushNow(); else syncNow(); });
    const menu = $("exportMenu"), mb = $("exportBtn");
    const closeMenu = () => { menu.hidden = true; mb.setAttribute("aria-expanded", "false"); };
    mb.addEventListener("click", () => { const open = menu.hidden; menu.hidden = !open; mb.setAttribute("aria-expanded", String(open)); if (open) menu.querySelector("button").focus(); });
    document.addEventListener("click", (e) => { if (!e.target.closest(".menu")) closeMenu(); });
    menu.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeMenu(); mb.focus(); } });
    menu.addEventListener("click", (e) => {
      const b = e.target.closest("[data-exp]"); if (!b) return; closeMenu();
      if (b.dataset.exp === "xlsx") exportXlsx(); else if (b.dataset.exp === "json") exportJson(); else $("importIn").click();
    });
    $("importIn").addEventListener("change", (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ""; if (f) importJson(f); });

    const main = $("main");
    main.addEventListener("change", (e) => { const el = e.target.closest("[data-bind]"); if (el) applyBind(el); });
    main.addEventListener("click", (e) => {
      const el = e.target.closest("[data-act]");
      if (!el || (el.tagName === "TR" && e.target.closest("input,select,button,a"))) return;
      act(el);
    });
    main.addEventListener("keydown", (e) => {
      const el = e.target;
      if ((e.key === "Enter" || e.key === " ") && el.tagName === "TR" && el.dataset.act) { e.preventDefault(); act(el); return; }
      if (e.key !== "Enter" || !el.matches || !el.matches("input[data-bind]:not([type=checkbox])")) return;
      e.preventDefault();
      const col = el.dataset.col, table = el.closest("table");
      let next = null;
      if (col && table) { const list = [...table.querySelectorAll(`input[data-col="${col}"]:not(:disabled)`)]; next = list[list.indexOf(el) + (e.shiftKey ? -1 : 1)]; }
      if (next) { next.focus(); next.select(); } else el.blur();
    });
    main.addEventListener("focusin", (e) => { const el = e.target; if (el.matches && el.matches("input.amt") && el.value) setTimeout(() => { try { if (document.activeElement === el) el.select(); } catch (x) { /* 무시 */ } }, 0); });

    // 다른 탭에서 바꾼 경우
    window.addEventListener("storage", (e) => {
      if (e.key !== KEY.doc || !e.newValue || e.newValue === S.lastLocalWrite) return;
      try { S.doc = AT.normalizeDoc(JSON.parse(e.newValue)); const sy = jget(KEY.sync); if (sy) S.sync = Object.assign(S.sync, sy); S.base = ls.get(KEY.base); scheduleRender(); } catch (x) { /* 무시 */ }
    });
    // 저장소 확인: 화면이 보일 때·주기적으로(변경이 없을 때만 받기)
    const poll = () => { if (connected() && !S.pushing && !S.blocked && document.visibilityState === "visible") { if (S.sync.dirty) schedulePush(); else syncNow(); } };
    // 다른 앱·탭으로 넘어가면(모바일은 곧 멈춤) 기다리지 않고 바로 저장. 요청 한도로 기다리는 중이면 그대로 둔다
    const flush = () => { if (connected() && S.sync.dirty && !S.pushing && !S.blocked && Date.now() >= S.lastPutAt) { clearTimeout(S.pushTimer); pushNow(); } };
    document.addEventListener("visibilitychange", () => (document.visibilityState === "hidden" ? flush() : poll()));
    window.addEventListener("online", poll);
    setInterval(poll, 60000);
    window.addEventListener("beforeunload", (e) => { if (connected() && S.sync.dirty) { e.preventDefault(); e.returnValue = ""; } });
    let rt = 0;
    new ResizeObserver(() => { clearTimeout(rt); rt = setTimeout(drawCharts, 120); }).observe(main);
    try { matchMedia("(prefers-color-scheme: dark)").addEventListener("change", drawCharts); } catch (e) { /* 구형 브라우저 */ }

    render();
    if (connected()) syncNow();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
