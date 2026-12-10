// 엑셀(자동연동 파일) ↔ 관리자 페이지 "경영팀 확인" 양방향 연동용 API
//   GET  /api/mgmt?key=<키>                → 경영팀 확인 행 전체를 TSV로 내려줌 (미수금 현황용)
//   POST /api/mgmt?key=<키>                → 엑셀에서 고친 칸을 서버(경영확인 시트)에 반영
//        body(JSON): { allowOld: bool, changes: [{ id, set:{필드:값}, base:{필드:엑셀이 불러올 때의 값} }] }
//
// 안전장치
//  - 키가 없거나 틀리면 403
//  - 고칠 수 있는 필드는 paid/paidDate/paidAmt/invoice/invoiceDate/note/discount 뿐 (매출 데이터·수수료 계산은 건드리지 않음)
//  - base(엑셀이 불러온 값)와 서버의 현재 값이 다르면 충돌로 보고 반영하지 않음 (다른 사람이 그 사이에 고친 경우)
//  - 2026-06 이전 월은 allowOld=true 일 때만 반영
//  - 분할입금(extra)은 서버 값을 그대로 보존
// admin.html 의 함수들(getData, getFixedFeeMgmtRows 등)을 이름으로 추출해 같은 계산을 쓰므로,
// 해당 함수 이름을 바꾸면 이 API가 오류를 내니 같이 고쳐야 한다.
import vm from 'node:vm';

export const config = { api: { bodyParser: false }, maxDuration: 60 };

const SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbwOhb36HetbIyVegBr-urlnHqcDqJuUWMNlE9hOU0ArhU2qm0fazoHu3Q2Tv1XkTtBb/exec';
const MGMT_KEY = process.env.MGMT_KEY || 'tdl-mg-4c8e1d7a95b3f260e7a1';
const OLD_BEFORE = '2026-06';       // 이 월보다 이전 데이터는 allowOld 없이는 수정 불가
const MAX_CHANGES = 40;             // 한 번 요청에 반영할 최대 행 수 (Apps Script 쓰기가 느려서)

const FN_NAMES = ['getData', 'getMgmtData', 'dedupLatestByBranchMonth', 'isBranchClosed', 'getClosedOnlyBranches',
  'getInvoiceBranches', 'wasUnderContract', 'isMgmtFeeFixed', 'isContractActiveInMonth', 'getFixedFeeMgmtRows',
  'mgmtPaidTotal', 'mergeCustomBranches'];

function between(src, a, b) {
  const i = src.indexOf(a), j = src.indexOf(b, i);
  if (i < 0 || j < 0) throw new Error('admin.html 수수료 계산 구간(FEE-CALC 표시)을 찾지 못했습니다');
  return src.slice(i, j);
}
function extractFn(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('admin.html 에서 함수 ' + name + ' 를 찾지 못했습니다');
  let depth = 0;
  for (let p = src.indexOf('{', i); p < src.length; p++) {
    if (src[p] === '{') depth++;
    else if (src[p] === '}') { depth--; if (depth === 0) return src.slice(i, p + 1); }
  }
  throw new Error('함수 ' + name + ' 의 끝을 찾지 못했습니다');
}

// 서버 데이터 + admin.html 계산식으로 경영팀 확인 행 목록을 만든다 (admin.html 의 renderMgmtCheck 와 동일한 행 구성)
async function loadModel(host) {
  const [htmlRes, dataRes] = await Promise.all([
    fetch(`https://${host}/admin.html`),
    fetch(SCRIPT_URL + '?action=all'),
  ]);
  const html = await htmlRes.text();
  const data = await dataRes.json();
  if (!Array.isArray(data.sales_data)) throw new Error('서버 데이터를 불러오지 못했습니다');

  const deleted = new Set(data.deleted_ids || []);
  const sales = data.sales_data.filter(r => !deleted.has(r.id));
  const mgmt = data.mgmt_check || {};
  const ctx = {
    RATE_HISTORY: data.rate_history || [], BRANCH_CONFIG: data.branch_config || {},
    numFmt: n => String(n), console,
    BRANCHES_DAYB: ['강서발산점', '건대입구점', '광주상무점', '강남점', '안양범계점', '여의도점', '영등포점', '대전둔산점', '명동점', '분당점', '인천구월점', '전주점', '부산서면점', '명동시그니처데이뷰의원', '수원점'],
    BRANCHES_CERA: ['세라미크 강남점', '세라미크글로벌의원 명동점'],
    CUSTOM_BRAND_MAP: {}, BRANCH_CEO: {},
    localStorage: { getItem: k => k === 'sales_data' ? JSON.stringify(sales) : (k === 'mgmt_check' ? JSON.stringify(mgmt) : null) },
  };
  ctx.ALL_BRANCHES = [...ctx.BRANCHES_DAYB, ...ctx.BRANCHES_CERA];
  vm.createContext(ctx);
  vm.runInContext(
    between(html, '// [FEE-CALC-A-START]', '// [FEE-CALC-A-END]') + '\n' +
    between(html, '// [FEE-CALC-B-START]', '// [FEE-CALC-B-END]') + '\n' +
    FN_NAMES.map(n => extractFn(html, n)).join('\n'),
    ctx
  );
  vm.runInContext('mergeCustomBranches()', ctx);

  const built = vm.runInContext(`(() => {
    const mg = getMgmtData();
    let rows = dedupLatestByBranchMonth(getData()).kept.filter(r => r.branch && r.month);
    rows = rows.concat(getFixedFeeMgmtRows('', ''));
    const order = ALL_BRANCHES.concat(getClosedOnlyBranches('데이뷰', BRANCHES_DAYB), getClosedOnlyBranches('세라미크', BRANCHES_CERA)).filter(b => !b.includes('/'));
    const out = rows.map(r => {
      const id = r.id || (r.branch + '_' + r.submittedAt);
      const mc = mg[id] || {};
      return { id, branch: r.branch, month: r.month, fee: Math.round(calcFees(r).mgmt || 0), mc };
    });
    return { out, order };
  })()`, ctx);
  return { rows: built.out, order: [...new Set(built.order)], mgmt };
}

const normDate = v => {
  if (!v) return '';
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
};
// 서버 값 → 비교/표시용 정규형
function normalize(mc) {
  mc = mc || {};
  let extraSum = 0;
  (Array.isArray(mc.extra) ? mc.extra : []).forEach(p => { extraSum += Number(p && p.amt) || 0; });
  return {
    paid: mc.paid === true || mc.paid === 'TRUE',
    paidDate: normDate(mc.paidDate),
    paidAmt: Math.round(Number(mc.paidAmt) || 0),
    invoice: mc.invoice === true || mc.invoice === 'TRUE',
    invoiceDate: normDate(mc.invoiceDate),
    note: String(mc.note || ''),
    discount: Math.round(Number(mc.discount) || 0),
    extraSum: Math.round(extraSum),
  };
}
const clean = s => String(s == null ? '' : s).replace(/[\t\r\n]+/g, ' ').trim();

const FIELD_CHECK = {
  paid: v => typeof v === 'boolean',
  invoice: v => typeof v === 'boolean',
  paidDate: v => v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v),
  invoiceDate: v => v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v),
  paidAmt: v => Number.isFinite(v) && v >= 0 && v < 1e12,
  discount: v => Number.isFinite(v) && v >= 0 && v < 1e12,
  note: v => typeof v === 'string' && v.length <= 500,
};

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

export default async function handler(req, res) {
  try {
    const q = req.query || {};
    if (q.key !== MGMT_KEY) return res.status(403).send('forbidden');
    res.setHeader('Cache-Control', 'no-store');
    const host = req.headers['x-forwarded-host'] || req.headers.host;

    if (req.method === 'GET') {
      const { rows, order } = await loadModel(host);
      const ord = b => { const i = order.indexOf(b); return i < 0 ? 999 : i; };
      rows.sort((a, b) => a.month.localeCompare(b.month) || ord(a.branch) - ord(b.branch) || a.branch.localeCompare(b.branch));
      const head = ['id', '월', '지점', '순서', '경영수수료', '입금확인', '입금일', '입금액', '분할입금합계', '협의차감', '세금계산서', '계산서일자', '비고'];
      const lines = [head.join('\t')].concat(rows.map(r => {
        const n = normalize(r.mc);
        return [clean(r.id), r.month, clean(r.branch), ord(r.branch), r.fee, n.paid ? 'Y' : '', n.paidDate, n.paidAmt, n.extraSum, n.discount, n.invoice ? 'Y' : '', n.invoiceDate, clean(n.note)].join('\t');
      }));
      res.setHeader('Content-Type', 'text/tab-separated-values; charset=utf-8');
      return res.status(200).send(lines.join('\n'));
    }

    if (req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return res.status(400).send('ERROR\nJSON 형식 오류'); }
      const changes = Array.isArray(body.changes) ? body.changes : [];
      if (!changes.length) return res.status(200).send('OK\napplied=0\nconflict=0\nskipped=0');
      if (changes.length > MAX_CHANGES) return res.status(400).send('ERROR\n한 번에 ' + MAX_CHANGES + '행까지만 반영할 수 있습니다');

      const { rows, mgmt } = await loadModel(host);
      const byId = new Map(rows.map(r => [r.id, r]));
      const out = []; let applied = 0, conflict = 0, skipped = 0;

      for (const ch of changes) {
        const row = byId.get(ch && ch.id);
        const tag = row ? (row.branch + ' ' + row.month) : String(ch && ch.id);
        if (!row) { skipped++; out.push(['SKIPPED', tag, '알 수 없는 행', ch && ch.id]); continue; }
        if (row.month < OLD_BEFORE && body.allowOld !== true) { skipped++; out.push(['SKIPPED', tag, '2026-06 이전 월은 수정 허용이 필요합니다', row.id]); continue; }
        const set = ch.set && typeof ch.set === 'object' ? ch.set : {};
        const base = ch.base && typeof ch.base === 'object' ? ch.base : {};
        const fields = Object.keys(set);
        const bad = fields.find(f => !FIELD_CHECK[f] || !FIELD_CHECK[f](set[f]));
        if (!fields.length || bad) { skipped++; out.push(['SKIPPED', tag, bad ? ('허용되지 않는 값: ' + bad) : '변경 없음', row.id]); continue; }

        const cur = normalize(mgmt[row.id]);
        const same = f => f in base && (f === 'note' ? clean(cur[f]) === clean(base[f]) : String(cur[f]) === String(base[f]));
        const diff = fields.find(f => !same(f));
        if (diff) { conflict++; out.push(['CONFLICT', tag, diff + ' 가 그 사이 서버에서 바뀌었습니다 (서버 값: ' + cur[diff] + ')', row.id]); continue; }

        const old = mgmt[row.id] || {};
        const rec = {
          paid: cur.paid, paidDate: cur.paidDate, paidAmt: cur.paidAmt,
          invoice: cur.invoice, invoiceDate: cur.invoiceDate, note: cur.note, discount: cur.discount,
          extra: Array.isArray(old.extra) ? old.extra : [],
        };
        fields.forEach(f => { rec[f] = set[f]; });
        const r = await fetch(SCRIPT_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ action: 'update_mgmt', id: row.id, data: rec }) });
        const j = await r.json().catch(() => null);
        if (j && j.result && j.result !== 'ok') { skipped++; out.push(['SKIPPED', tag, '서버 저장 실패: ' + (j.message || j.result), row.id]); continue; }
        applied++; out.push(['APPLIED', tag, fields.join(','), row.id]);
      }
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send(['OK', 'applied=' + applied, 'conflict=' + conflict, 'skipped=' + skipped].concat(out.map(o => o.map(clean).join('\t'))).join('\n'));
    }
    return res.status(405).send('method not allowed');
  } catch (e) {
    return res.status(500).send('ERROR\n' + e.message);
  }
}
