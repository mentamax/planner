// 締め切りからの逆算（計画）。画面にも保存にも触れない、計算だけの部品。
//
// 計画 = 締め切りのあるタスクを、所要時間つきのステップに分けたもの。
//   { id, title, deadline: 'YYYY-MM-DD', buffer: 余裕の日数, pace: 'even'（均等に）| 'early'（できるだけ早く）,
//     period: { from, until } | null（取り組む期間。null なら今日〜締め切り − 余裕）, days: [曜日 0〜6] | null（作業する曜日）,
//     asHoliday: 期間中は平日も土日の時間帯で数えるか, maxPerDay: この計画の 1 日の上限（分）| null, color: 色番号,
//     steps: [{ id, title, minutes, done }], u: 更新時刻, deleted? }
// 作業できる時間（prefs）と、Google カレンダーの予定で埋まっている時間から、各日の空き時間を求め、
// 締め切りの早い計画から順に、ステップを前から空き時間へ詰めていく。
import { addDays, diffDays, dow } from './dates.js';
import { daySegments } from './model.js';

export const DEFAULT_PREFS = {
  weekday: ['18:00', '23:00'], // 平日に作業できる時間帯
  holiday: ['10:00', '22:00'], // 土日
  maxPerDay: 180, // 1 日に割り当てる上限（分）。詰め込みすぎないように
  allDayBlocks: true, // 終日の予定（旅行・合宿など）がある日は作業を入れない
  u: 0,
};

const SLOT = 15; // 割り当ては 15 分単位

const toMin = t => {
  const [h, m] = String(t).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

/** 分 → 「1時間30分」 */
export function fmtMinutes(m) {
  const h = Math.floor(m / 60);
  const r = Math.round(m % 60);
  if (!h) return `${r}分`;
  return r ? `${h}時間${r}分` : `${h}時間`;
}

export const isHoliday = date => [0, 6].includes(dow(date));

/** Google の祝日カレンダーの予定か（例: ja.japanese#holiday@group.v.calendar.google.com） */
export const isHolidayEvent = item => /#holiday@/.test(item?.google?.containerId || '');

/**
 * その日の予定から、作業に使えない時間帯を求める。
 * 終日の予定がある日は、1 日まるごと使えないものとする（allDayBlocks: false で、時刻のある予定だけを避ける）。
 * 祝日カレンダーの「祝日」は休みの日なので、作業を止めない（土日と同じ時間帯で数える。offDay を参照）。
 */
export function busyFromItems(items, date, { allDayBlocks = true } = {}) {
  const events = items.filter(i => i.kind === 'event' && !isHolidayEvent(i));
  if (allDayBlocks && events.some(i => !i.startTime)) return [[0, 1440]];
  return daySegments(events, date).map(seg => [seg.s, seg.e]);
}

/** 祝日か（その日の予定に祝日カレンダーのものがあるか） */
export const offDayFromItems = items => items.some(i => i.kind === 'event' && isHolidayEvent(i));

/** 計画ごとの色（ステップのタスクや作業の時間枠を、他の予定と見分けるため）。カレンダーの色と紛れにくい色を選んである */
export const PLAN_COLORS = ['#7b4fd6', '#0f8b8d', '#d9731a', '#c2417a', '#3f5bd0', '#4f8a2b'];
export function planColor(plan) {
  if (Number.isInteger(plan?.color)) return PLAN_COLORS[plan.color % PLAN_COLORS.length];
  let h = 0;
  for (const ch of String(plan?.id || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PLAN_COLORS[h % PLAN_COLORS.length];
}

/** 時間帯の集まり [[開始分, 終了分], …] を、重なりをまとめて並べ直す */
function union(list) {
  const out = [];
  for (const [s, e] of [...list].filter(([s, e]) => e > s).sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/**
 * その日に作業できる時間帯。作業時間帯から、予定で埋まっている時間（busy）と、ほかの計画にもう割り当てた時間（taken）を除く。
 * 今日の分は、いまの時刻より後だけ。15 分単位にそろえ、15 分に満たない隙間は使わない。
 *   asHoliday: 平日でも土日の時間帯で数える（年末年始などの休みの期間向け）
 */
export function freeSlots(date, prefs, busy, { today, nowMin, asHoliday = false, taken = [] } = {}) {
  if (busy.some(([s, e]) => s <= 0 && e >= 1440)) return []; // 1 日まるごと使えない日
  const [from, to] = (asHoliday || isHoliday(date) ? prefs.holiday : prefs.weekday).map(toMin);
  let start = from;
  if (date === today && nowMin != null) start = Math.max(start, Math.ceil(nowMin / SLOT) * SLOT);
  const blocked = union([...busy, ...taken]);
  const slots = [];
  let cur = start;
  for (const [s, e] of [...blocked, [to, to]]) {
    const a = Math.ceil(Math.max(cur, start) / SLOT) * SLOT;
    const z = Math.floor(Math.min(s, to) / SLOT) * SLOT;
    if (z - a >= SLOT) slots.push([a, z]);
    cur = Math.max(cur, e);
    if (cur >= to) break;
  }
  return slots;
}

/** その日に作業できる分数（freeSlots の合計） */
export function freeMinutes(date, prefs, busy, opts = {}) {
  return freeSlots(date, prefs, busy, opts).reduce((a, [s, e]) => a + e - s, 0);
}

/**
 * 計画が作業する期間。
 *   期間を指定した計画（period）: 指定した開始日〜終了日（締め切りより後にはしない）。足りなくても期間の外には出さない
 *   おまかせ: 今日〜「締め切り − 余裕」。足りなければ締め切りまで使う
 * 戻り値: { from, until: 目標の最終日, hardEnd: どうしても足りないときに使ってよい最終日, fixed: 期間を指定したか }
 */
export function planWindow(plan, today) {
  if (plan.period?.from && plan.period?.until) {
    const until = plan.period.until < plan.deadline ? plan.period.until : plan.deadline;
    return { from: plan.period.from > today ? plan.period.from : today, until, hardEnd: until, fixed: true };
  }
  return { from: today, until: addDays(plan.deadline, -Math.max(0, plan.buffer || 0)), hardEnd: plan.deadline, fixed: false };
}

/** その日に作業してよいか（曜日の指定） */
export const workDay = (plan, date) => !Array.isArray(plan.days) || !plan.days.length || plan.days.includes(dow(date));

/**
 * すべての計画をまとめて割り当てる（同じ日の空き時間を、複数の計画で取り合わないように）。
 *   plans:  有効な計画の一覧
 *   busyOn: date => その日の予定の時間帯 [[開始分, 終了分], …]（[[0, 1440]] なら 1 日まるごと使えない）
 *   offDay: date => 祝日か（土日と同じ時間帯で数える）
 *   isDone: (plan, step) => そのステップが終わっているか（タスクの完了状態を見る）
 * 戻り値: { byPlan: { 計画ID: 結果 }, byDate: { 日付: [{ planId, stepId, minutes, start, end }] } }
 *   start / end は作業する時間帯（分）。ひと続きの空き時間ごとに 1 件
 *   結果 = { steps: [{ id, finish: 完了予定日 | null, minutes, done, percent: そこまでで全体の何 % か }],
 *            remaining: 残りの分, total, done: 終わった分, shortage: 間に合わない分, usesBuffer: 余裕の日まで使うか,
 *            overdue: 締め切りを過ぎているか, window: planWindow の結果 }
 */
export function schedulePlans(plans, { today, nowMin = null, prefs = DEFAULT_PREFS, busyOn = () => [], offDay = () => false, isDone = (p, s) => !!s.done }) {
  const busyCache = new Map();
  const takenOn = new Map(); // 日付 → すでに割り当てた時間帯
  const usedOn = new Map(); // 日付 → すでに割り当てた分数
  const busyOf = date => {
    if (!busyCache.has(date)) busyCache.set(date, busyOn(date));
    return busyCache.get(date);
  };
  /** その計画から見た、その日の空き時間帯と、割り当ててよい分数 */
  const availOf = (plan, date) => {
    const slots = freeSlots(date, prefs, busyOf(date), { today, nowMin, asHoliday: !!plan.asHoliday || offDay(date), taken: takenOn.get(date) || [] });
    const limit = (plan.maxPerDay || prefs.maxPerDay) - (usedOn.get(date) || 0);
    const free = slots.reduce((a, [s, e]) => a + e - s, 0);
    return { slots, cap: Math.max(0, Math.min(free, limit)) };
  };
  const byPlan = {};
  const byDate = {};

  const ordered = [...plans].filter(p => !p.deleted).sort((a, b) => (a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : (a.createdAt || 0) - (b.createdAt || 0)));
  for (const plan of ordered) {
    const steps = plan.steps.map(s => ({ id: s.id, minutes: Math.max(0, Math.round(s.minutes || 0)), done: isDone(plan, s), finish: null }));
    const total = steps.reduce((a, s) => a + s.minutes, 0);
    const doneMin = steps.filter(s => s.done).reduce((a, s) => a + s.minutes, 0);
    const overdue = plan.deadline < today;
    const win = planWindow(plan, today);
    let usesBuffer = false;
    let shortage = 0;

    const pending = steps.filter(s => !s.done && s.minutes > 0);
    const need = pending.reduce((a, s) => a + s.minutes, 0);

    // 進め方が「均等」なら、期間内の作業する日に、空き時間に比例して作業を配る（1 日あたりの目安 = quota）。
    // 空き時間より作業が多いときや「できるだけ早く」のときは、目安を決めずに空き時間いっぱいまで詰める
    const quota = new Map();
    if (plan.pace !== 'early' && !overdue) {
      const days = [];
      for (let d = win.from; d <= win.until; d = addDays(d, 1)) if (workDay(plan, d)) days.push(d);
      const caps = days.map(d => availOf(plan, d).cap);
      const sum = caps.reduce((a, c) => a + c, 0);
      if (need > 0 && need < sum) {
        let cum = 0;
        let given = 0;
        days.forEach((d, i) => {
          cum += caps[i];
          const target = i === days.length - 1 ? need : Math.min(need, Math.ceil((need * cum) / sum / SLOT) * SLOT);
          const q = Math.min(caps[i], Math.max(0, target - given));
          quota.set(d, q);
          given += q;
        });
      }
    }
    const mine = new Map(); // この計画がその日にもう使った分

    /** その日の空き時間帯の早いほうから、minutes 分を割り当てる */
    const take = (date, step, minutes) => {
      const { slots } = availOf(plan, date);
      let left = minutes;
      for (const [s, e] of slots) {
        if (left <= 0) break;
        const len = Math.min(e - s, left);
        (byDate[date] ||= []).push({ planId: plan.id, stepId: step.id, minutes: len, start: s, end: s + len });
        takenOn.set(date, [...(takenOn.get(date) || []), [s, s + len]]);
        usedOn.set(date, (usedOn.get(date) || 0) + len);
        mine.set(date, (mine.get(date) || 0) + len);
        left -= len;
      }
      return minutes - left;
    };

    // 前のステップから順に、期間の初日から空いている日へ詰める。
    // おまかせのときは、まず「締め切り − 余裕」まで、足りなければ締め切りまで使う
    let date = win.from;
    for (const step of pending) {
      let left = step.minutes;
      while (left > 0 && date <= win.hardEnd && !overdue) {
        if (workDay(plan, date)) {
          let avail = availOf(plan, date).cap;
          if (quota.size) avail = Math.min(avail, (quota.get(date) || 0) - (mine.get(date) || 0));
          if (avail > 0) {
            left -= take(date, step, Math.min(avail, left));
            if (date > win.until) usesBuffer = true;
            if (left === 0) {
              step.finish = date;
              break;
            }
          }
        }
        date = addDays(date, 1);
      }
      if (left > 0) {
        shortage += left;
        step.finish = overdue ? today : win.hardEnd; // 間に合わない分は、期間の最終日（締め切りを過ぎていれば今日）までに
      }
    }

    // 「この日までに全体の何 %」の目安
    let sum = 0;
    for (const step of steps) {
      sum += step.minutes;
      step.percent = total ? Math.round((sum / total) * 100) : 100;
    }
    byPlan[plan.id] = { steps, total, done: doneMin, remaining: total - doneMin, shortage, usesBuffer, overdue, window: win };
  }
  return { byPlan, byDate };
}

/** 計画の状態: done（全部終わった）/ late（予定日を過ぎた未完了のステップがある）/ short（間に合わない）/ tight（余裕の日まで使う）/ ok */
export function planStatus(result, { today, savedFinish = {} } = {}) {
  if (!result) return 'ok';
  if (result.total > 0 && result.remaining === 0) return 'done';
  if (result.steps.some(s => !s.done && savedFinish[s.id] && savedFinish[s.id] < today)) return 'late';
  if (result.shortage > 0 || result.overdue) return 'short';
  if (result.usesBuffer) return 'tight';
  return 'ok';
}

export const STATUS_TEXT = {
  done: '完了',
  late: '遅れあり',
  short: '時間が足りません',
  tight: '余裕の日まで使います',
  ok: '順調',
};

/** 締め切りまでの残り日数の表示 */
export function daysLeft(deadline, today) {
  const n = diffDays(today, deadline);
  if (n < 0) return `${-n}日超過`;
  if (n === 0) return '今日が締め切り';
  return `あと${n}日`;
}

// ---- 端末間の同期（Google ドライブのアプリ専用領域に置く計画のファイル） ----

/**
 * 手元の計画と、ドライブ上の計画（他の端末が書いたもの）を、計画ごとに新しいほうへそろえる。
 * 消した計画は deleted: true の記録として残し、他の端末にも消えたことを伝える。
 *   local / remote: { plans: { ID: 計画 }, prefs }
 * 戻り値: { incoming: 手元に取り込むもの { plans: [...], prefs | null }, doc: 突き合わせ後の全体, upload: ドライブを書き換えるか }
 */
export function mergePlans(local, remote, now = Date.now()) {
  const rPlans = remote?.plans && typeof remote.plans === 'object' ? remote.plans : {};
  const lPlans = local?.plans || {};
  const merged = {};
  const incoming = { plans: [], prefs: null };
  let upload = !remote;
  for (const id of new Set([...Object.keys(lPlans), ...Object.keys(rPlans)])) {
    const l = lPlans[id];
    const r = valid(rPlans[id]) ? rPlans[id] : null;
    const lu = l?.u || 0;
    const ru = r?.u || 0;
    const winner = ru > lu ? r : l;
    if (!winner) continue;
    if (winner === r && ru > lu) incoming.plans.push(r);
    else if (lu > ru) upload = true;
    // 消してから半年たった記録は片付ける
    if (winner.deleted && now - winner.u > 180 * 86400_000) {
      if (r) upload = true;
      continue;
    }
    merged[id] = winner;
  }
  const lp = local?.prefs || DEFAULT_PREFS;
  const rp = remote?.prefs && typeof remote.prefs === 'object' ? remote.prefs : null;
  let prefs = lp;
  if (rp && (rp.u || 0) > (lp.u || 0)) {
    prefs = { ...DEFAULT_PREFS, ...rp };
    incoming.prefs = prefs;
  } else if ((lp.u || 0) > (rp?.u || 0)) upload = true;
  return { incoming, doc: { version: 1, plans: merged, prefs }, upload };
}

function valid(p) {
  return !!p && typeof p.id === 'string' && typeof p.u === 'number' && (p.deleted || (typeof p.deadline === 'string' && Array.isArray(p.steps)));
}
