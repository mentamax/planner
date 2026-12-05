// 締め切りからの逆算（計画）の画面。計画を作るダイアログ、今日のページに出す「今日やる分」と計画の一覧。
// 計算は plan.js。ここでは、ステップを Google ToDo のタスク（期限 = そのステップを終える目安の日）として作り、
// 他の画面（月・週・タスク）やカレンダーにもそのまま出るようにする。
import { h } from '../dom.js';
import { state, stateVersion, itemsOn, createItem, updateItem, deleteItem, restoreItem, activePlans, savePlan, removePlan, savePlanPrefs, findPlanTask } from '../store.js';
import { today, addDays, fmtDay, fmtMD, minToTime, WD, dow } from '../dates.js';
import { schedulePlans, freeMinutes, planWindow, workDay, planColor, PLAN_COLORS, planStatus, fmtMinutes, daysLeft, STATUS_TEXT, DEFAULT_PREFS, busyFromItems, offDayFromItems } from '../plan.js';
import { openModal, Field } from '../dialogs.js';
import { Check, icon, toast } from '../ui.js';
import { ProgressBar } from './board.js';

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

/** ステップが終わっているか。タスクがあればその完了状態、なければ保存してある状態 */
function isStepDone(plan, step) {
  const item = findPlanTask(step.task);
  return item ? !!item.done : !!step.done;
}

/** 予定で埋まっている時間（終日の予定がある日は 1 日まるごと。設定で、時刻のある予定だけにもできる） */
const busyOn = (date, prefs = state.planPrefs) => busyFromItems(itemsOn(date), date, { allDayBlocks: prefs.allDayBlocks !== false });
/** 祝日（祝日カレンダーを表示しているとき）。土日と同じ時間帯で数える */
const offDay = date => offDayFromItems(itemsOn(date));

/** すべての計画を割り当てる。draft を渡すと、同じIDの計画をそれに置き換えて計算する（作成中のプレビュー用） */
let cached = { key: '', result: null };
export function computeSchedule(draft = null, prefs = state.planPrefs) {
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  // 画面のあちこち（今日・週・計画の一覧）から呼ばれるので、状態と時刻（分）が同じあいだは結果を使い回す
  const key = `${stateVersion()}|${today()}|${nowMin}`;
  if (!draft && cached.key === key) return cached.result;
  const plans = activePlans().filter(p => !draft || p.id !== draft.id);
  if (draft) plans.push(draft);
  const result = schedulePlans(plans, { today: today(), nowMin, prefs, busyOn: d => busyOn(d, prefs), offDay, isDone: isStepDone });
  if (!draft) cached = { key, result };
  return result;
}

/** その日に割り当てた作業の時間枠（週表示の時間軸に出す）。[{ plan, step, start, end, minutes }] */
export function planWorkOn(date) {
  if (!activePlans().length || date < today()) return [];
  return (computeSchedule().byDate[date] || [])
    .map(w => {
      const plan = state.plans[w.planId];
      const step = plan?.steps.find(s => s.id === w.stepId);
      return step ? { ...w, plan, step } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start);
}

const range = w => `${minToTime(w.start)}–${minToTime(w.end)}`;
/** 続いている時間枠（ステップの切り替わりで分かれたもの）を 1 つにまとめる */
const joinRanges = list =>
  [...list]
    .sort((a, b) => a.start - b.start)
    .reduce((out, w) => {
      const last = out[out.length - 1];
      if (last && last.end === w.start) last.end = w.end;
      else out.push({ start: w.start, end: w.end });
      return out;
    }, []);
/** 曜日の並び（月曜始まり） */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const daysLabel = days => (!days?.length || days.length === 7 ? '毎日' : WEEK_ORDER.filter(d => days.includes(d)).map(d => WD[d]).join('・'));

/** まだ使っていない色を選ぶ（同時に進む計画どうしが同じ色にならないように） */
function nextColor() {
  const used = new Set(activePlans().map(p => p.color));
  for (let i = 0; i < PLAN_COLORS.length; i++) if (!used.has(i)) return i;
  return activePlans().length % PLAN_COLORS.length;
}

const savedDue = plan => Object.fromEntries(plan.steps.filter(s => s.due).map(s => [s.id, s.due]));
const stepTitle = (plan, step) => `${plan.title}：${step.title}`;

// ---- 計画を反映する（ステップのタスクを作る・日付を合わせる） ----

/**
 * 計画を保存し、ステップごとのタスク（期限 = 終える目安の日）を作る・直す。
 * 終わったステップのタスクには触れない。外したステップのタスクは、終わっていなければ消す。
 */
export function applyPlan(draft, { before = null } = {}) {
  const plan = structuredClone(draft);
  // 締め切りのタスク（計画の元になったタスク）
  let main = findPlanTask(plan.task);
  if (!main) {
    main = createItem({ kind: 'task', title: plan.title, date: plan.deadline, description: '締め切り（Planner で逆算した計画があります）' });
    plan.task = { id: main.id, g: null };
  } else if (!main.done && (main.title !== plan.title || main.date !== plan.deadline)) {
    updateItem(main.id, { title: plan.title, date: plan.deadline });
  }

  const result = computeSchedule(plan).byPlan[plan.id];
  plan.steps.forEach((step, i) => {
    const r = result.steps[i];
    const due = r.finish || plan.deadline;
    const item = findPlanTask(step.task);
    step.done = isStepDone(plan, step);
    if (step.done) return;
    step.due = due;
    const fields = { title: stepTitle(plan, step), date: due };
    if (!item) {
      const created = createItem({ kind: 'task', ...fields, description: `計画「${plan.title}」のステップ（目安 ${fmtMinutes(step.minutes)}）` });
      step.task = { id: created.id, g: null };
    } else if (item.title !== fields.title || item.date !== fields.date) {
      updateItem(item.id, fields);
    }
  });

  // 外したステップのタスクを片付ける
  const keep = new Set(plan.steps.map(s => s.id));
  for (const old of before?.steps || []) {
    if (keep.has(old.id)) continue;
    const item = findPlanTask(old.task);
    if (item && !item.done) deleteItem(item.id);
  }
  return savePlan(plan);
}

/** 計画を消す。終わっていないステップのタスクも消す（元に戻せる） */
function deletePlan(plan) {
  const snapshots = plan.steps
    .map(s => findPlanTask(s.task))
    .filter(item => item && !item.done)
    .map(item => deleteItem(item.id))
    .filter(Boolean);
  removePlan(plan.id);
  toast(`計画「${plan.title}」を削除しました`, {
    action: '元に戻す',
    onAction: () => {
      snapshots.forEach(restoreItem);
      savePlan({ ...plan, deleted: false });
    },
  });
}

// ---- 計画を作る・直すダイアログ ----

/** 指定したタスクを締め切りにしている計画 */
export const planForTask = item => activePlans().find(p => findPlanTask(p.task) === item) || null;

export function openPlanDialog({ plan = null, fromTask = null } = {}) {
  const isNew = !plan;
  const draft = plan
    ? structuredClone(plan)
    : {
        id: uid(),
        title: fromTask?.title || '',
        deadline: fromTask?.date || addDays(today(), 14),
        buffer: 1,
        pace: 'even',
        period: null,
        days: null,
        asHoliday: false,
        maxPerDay: null,
        color: nextColor(),
        steps: [],
        task: fromTask ? { id: fromTask.id, g: fromTask.google?.id || null } : null,
        createdAt: Date.now(),
      };
  if (!draft.steps.length) draft.steps.push({ id: uid(), title: '', minutes: 60 });
  const prefs = { ...DEFAULT_PREFS, ...state.planPrefs };

  openModal(
    (dialog, close) => {
      const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
      const preview = h('div', { class: 'plan-preview', 'aria-live': 'polite' });
      const stepList = h('div', { class: 'plan-steps' });

      const fTitle = h('input', {
        type: 'text',
        class: 'f-title',
        placeholder: '目標（例: 中間発表のスライド）',
        'aria-label': '目標',
        value: draft.title,
        oninput: e => ((draft.title = e.target.value), update()),
      });
      const fDeadline = h('input', { type: 'date', 'aria-label': '締め切り', value: draft.deadline, oninput: e => e.target.value && ((draft.deadline = e.target.value), update()) });
      const fPace = h(
        'select',
        { 'aria-label': '進め方', value: draft.pace || 'even', onchange: e => ((draft.pace = e.target.value), update()) },
        h('option', { value: 'even' }, '締め切りまで均等に進める'),
        h('option', { value: 'early' }, 'できるだけ早く終える'),
      );
      const fBuffer = h(
        'select',
        { 'aria-label': '余裕', value: String(draft.buffer ?? 1), onchange: e => ((draft.buffer = Number(e.target.value)), update()) },
        [0, 1, 2, 3, 5, 7].map(n => h('option', { value: String(n) }, n ? `締め切りの${n}日前に終える` : '締め切り当日まで使う')),
      );

      // 取り組む期間: おまかせ（今日〜締め切り − 余裕）か、期間を指定するか
      const t0 = today();
      const fMode = h(
        'select',
        {
          'aria-label': '取り組む期間',
          value: draft.period ? 'period' : 'auto',
          onchange: e => {
            draft.period = e.target.value === 'period' ? { from: t0 < draft.deadline ? t0 : draft.deadline, until: addDays(draft.deadline, -1) < t0 ? draft.deadline : addDays(draft.deadline, -1) } : null;
            if (!draft.period) draft.asHoliday = false;
            fFrom.value = draft.period?.from || '';
            fUntil.value = draft.period?.until || '';
            fHoliday.checked = !!draft.asHoliday;
            update();
          },
        },
        h('option', { value: 'auto' }, 'おまかせ（今日から締め切りまで）'),
        h('option', { value: 'period' }, '期間を指定する'),
      );
      const fFrom = h('input', { type: 'date', 'aria-label': '期間の開始日', value: draft.period?.from || '', oninput: e => e.target.value && draft.period && ((draft.period.from = e.target.value), update()) });
      const fUntil = h('input', { type: 'date', 'aria-label': '期間の終了日', value: draft.period?.until || '', oninput: e => e.target.value && draft.period && ((draft.period.until = e.target.value), update()) });
      const fHoliday = h('input', { type: 'checkbox', checked: !!draft.asHoliday, onchange: e => ((draft.asHoliday = e.target.checked), update()) });
      const fLimit = h(
        'select',
        { 'aria-label': 'この計画の 1 日の上限', value: String(draft.maxPerDay || ''), onchange: e => ((draft.maxPerDay = Number(e.target.value) || null), update()) },
        h('option', { value: '' }, `共通の設定（${fmtMinutes(prefs.maxPerDay)}）`),
        [60, 120, 180, 240, 300, 360, 480, 600].map(m => h('option', { value: String(m) }, fmtMinutes(m))),
      );
      // 作業する曜日（押して切り替え。全部オン = 毎日）
      const dayButtons = WEEK_ORDER.map(d =>
        h(
          'button',
          {
            type: 'button',
            class: 'plan-day',
            dataset: { day: String(d) },
            'aria-pressed': 'true',
            onclick: () => {
              const on = new Set(draft.days?.length ? draft.days : WEEK_ORDER);
              if (on.has(d)) on.delete(d);
              else on.add(d);
              if (!on.size) return; // 1 つは残す
              draft.days = on.size === 7 ? null : WEEK_ORDER.filter(x => on.has(x));
              update();
            },
          },
          WD[d],
        ),
      );
      const rowBuffer = Field('余裕', fBuffer);
      const rowPeriod = Field('期間', fFrom, h('span', { class: 'dash' }, '〜'), fUntil);
      const rowHoliday = h('label', { class: 'inline plan-holiday' }, fHoliday, 'この期間は平日も土日と同じ時間帯で作業する（休みの期間向け）');
      const rowLimit = Field('1日の上限', fLimit);

      // 作業できる時間（すべての計画で共通）
      const timeInput = (value, set) => h('input', { type: 'time', step: 900, value, oninput: e => e.target.value && (set(e.target.value), update()) });
      const prefsBox = h(
        'details',
        { class: 'plan-prefs' },
        h('summary', null, `作業できる時間（平日 ${prefs.weekday.join('〜')}・土日 ${prefs.holiday.join('〜')}・1日 ${fmtMinutes(prefs.maxPerDay)}まで${prefs.allDayBlocks !== false ? '・終日の予定がある日は休み' : ''}）`),
        Field('平日', timeInput(prefs.weekday[0], v => (prefs.weekday = [v, prefs.weekday[1]])), h('span', { class: 'dash' }, '〜'), timeInput(prefs.weekday[1], v => (prefs.weekday = [prefs.weekday[0], v]))),
        Field('土日', timeInput(prefs.holiday[0], v => (prefs.holiday = [v, prefs.holiday[1]])), h('span', { class: 'dash' }, '〜'), timeInput(prefs.holiday[1], v => (prefs.holiday = [prefs.holiday[0], v]))),
        Field(
          '1日の上限',
          h(
            'select',
            { value: String(prefs.maxPerDay), onchange: e => ((prefs.maxPerDay = Number(e.target.value)), update()) },
            [60, 90, 120, 180, 240, 300, 360, 480].map(m => h('option', { value: String(m) }, fmtMinutes(m))),
          ),
        ),
        h(
          'label',
          { class: 'inline plan-holiday' },
          h('input', { type: 'checkbox', checked: prefs.allDayBlocks !== false, onchange: e => ((prefs.allDayBlocks = e.target.checked), update()) }),
          '終日の予定（旅行・合宿など）がある日は作業を入れない',
        ),
        h('p', { class: 'form-hint' }, '時刻のある予定の時間も避けて割り当てます。祝日カレンダーを表示していれば、祝日は土日と同じ時間帯で数えます。この設定はすべての計画で共通です。'),
      );

      function StepRow(step, index) {
        const done = isStepDone(draft, step);
        return h(
          'div',
          { class: `plan-step${done ? ' done' : ''}` },
          h('span', { class: 'plan-step-no' }, done ? '✓' : String(index + 1)),
          h('input', {
            type: 'text',
            class: 'grow',
            placeholder: 'ステップ（例: 構成を考える）',
            'aria-label': `ステップ ${index + 1}`,
            value: step.title,
            oninput: e => ((step.title = e.target.value), update(false)),
          }),
          h(
            'label',
            { class: 'plan-hours' },
            h('input', {
              type: 'number',
              min: '0.25',
              max: '100',
              step: '0.25',
              inputmode: 'decimal',
              'aria-label': `ステップ ${index + 1} の時間`,
              value: String(Math.round((step.minutes / 60) * 100) / 100),
              oninput: e => {
                const v = Number(e.target.value);
                if (v > 0) {
                  step.minutes = Math.round(v * 60);
                  update(false);
                }
              },
            }),
            '時間',
          ),
          h('button', { type: 'button', class: 'btn icon-btn ghost', 'aria-label': `ステップ ${index + 1} を上へ`, disabled: index === 0, onclick: () => move(index, -1) }, icon('up', 16)),
          h('button', { type: 'button', class: 'btn icon-btn ghost', 'aria-label': `ステップ ${index + 1} を削除`, onclick: () => removeStep(index) }, icon('close', 16)),
        );
      }
      const move = (i, d) => {
        const [s] = draft.steps.splice(i, 1);
        draft.steps.splice(i + d, 0, s);
        renderSteps();
        update();
      };
      const removeStep = i => {
        draft.steps.splice(i, 1);
        if (!draft.steps.length) draft.steps.push({ id: uid(), title: '', minutes: 60 });
        renderSteps();
        update();
      };
      function renderSteps() {
        stepList.replaceChildren(...draft.steps.map(StepRow));
      }

      /** プレビュー（各ステップを終える目安の日と、全体の何 % か） */
      function update(rerenderSteps = false) {
        if (rerenderSteps) renderSteps();
        error.hidden = true;
        const fixed = !!draft.period;
        rowBuffer.hidden = fixed;
        rowPeriod.hidden = !fixed;
        rowHoliday.hidden = !fixed;
        rowLimit.hidden = !fixed;
        dayButtons.forEach(b => {
          const on = !draft.days?.length || draft.days.includes(Number(b.dataset.day));
          b.classList.toggle('on', on);
          b.setAttribute('aria-pressed', String(on));
        });
        const steps = draft.steps.filter(s => s.title.trim() || s.minutes);
        const sched = computeSchedule({ ...draft, steps }, prefs);
        const res = sched.byPlan[draft.id];
        const t = today();
        const status = planStatus(res, { today: t });
        const win = res.window;
        // 期間中に使える時間（ほかの計画の分は引かない、おおよその量）
        const now = new Date();
        let free = 0;
        for (let d = win.from; d <= win.hardEnd; d = addDays(d, 1)) {
          if (!workDay(draft, d)) continue;
          const opts = { today: t, nowMin: now.getHours() * 60 + now.getMinutes(), asHoliday: !!draft.asHoliday || offDay(d) };
          free += Math.min(draft.maxPerDay || prefs.maxPerDay, freeMinutes(d, prefs, busyOn(d, prefs), opts));
        }
        // 日ごとの作業（いつ・何時から・どのステップ）
        const byDay = Object.entries(sched.byDate)
          .map(([d, list]) => [d, list.filter(w => w.planId === draft.id)])
          .filter(([, list]) => list.length)
          .sort(([a], [b]) => (a < b ? -1 : 1));
        const stepName = id => steps.find(s => s.id === id)?.title || 'ステップ';
        const SHOW = 8;
        const periodText = `${fmtDay(win.from)}〜${fmtDay(win.until)}・${daysLabel(draft.days)}${draft.asHoliday ? '・休みの時間帯' : ''}`;
        preview.replaceChildren(
          ...[
          h('p', { class: 'plan-period' }, `取り組む期間: ${periodText}`),
          h(
            'p',
            { class: `plan-summary status-${status}` },
            `合計 ${fmtMinutes(res.total)}・${daysLeft(draft.deadline, t)}・期間中に使える時間 約${fmtMinutes(free)}`,
            h('strong', null, `　${STATUS_TEXT[status]}`),
          ),
          res.shortage
            ? h(
                'p',
                { class: 'form-error' },
                fixed
                  ? `指定した期間では ${fmtMinutes(res.shortage)} 足りません。期間を広げる、曜日を増やす、1日の上限を上げる、のどれかが必要です。`
                  : `締め切りまでに ${fmtMinutes(res.shortage)} 足りません。ステップを減らす、時間を見直す、作業できる時間を増やす、のどれかが必要です。`,
              )
            : res.usesBuffer
              ? h('p', { class: 'form-hint' }, '余裕として空けておいた日まで使う計画です。')
              : null,
          fixed && draft.period.until > draft.deadline ? h('p', { class: 'form-hint' }, '期間の終わりが締め切りより後なので、締め切りまでで計算しています。') : null,
          h(
            'ol',
            { class: 'plan-milestones' },
            steps.map((s, i) => {
              const r = res.steps[i];
              const done = r.done;
              return h(
                'li',
                { class: done ? 'done' : '' },
                h('span', { class: 'plan-when' }, done ? '完了' : r.finish ? `${fmtDay(r.finish)}まで` : '—'),
                h('span', { class: 'plan-what' }, s.title || `ステップ ${i + 1}`),
                h('span', { class: 'plan-pct' }, `${r.percent}%`),
              );
            }),
          ),
          byDay.length
            ? h(
                'details',
                { class: 'plan-days', open: byDay.length <= 4 },
                h('summary', null, `日ごとの作業（${byDay.length}日）`),
                h(
                  'ul',
                  null,
                  byDay.slice(0, SHOW).map(([d, list]) =>
                    h(
                      'li',
                      null,
                      h('span', { class: 'plan-when' }, fmtDay(d)),
                      h('span', { class: 'plan-times' }, joinRanges(list).map(range).join('、')),
                      h('span', { class: 'plan-what' }, [...new Set(list.map(w => stepName(w.stepId)))].join('・')),
                    ),
                  ),
                  byDay.length > SHOW ? h('li', { class: 'empty' }, `ほか ${byDay.length - SHOW} 日`) : null,
                ),
              )
            : null,
          ].filter(Boolean),
        );
      }

      function save() {
        draft.title = draft.title.trim();
        draft.steps = draft.steps.filter(s => s.title.trim()).map(s => ({ ...s, title: s.title.trim(), minutes: Math.max(15, s.minutes || 60) }));
        const fail = msg => {
          error.textContent = msg;
          error.hidden = false;
          if (!draft.steps.length) draft.steps.push({ id: uid(), title: '', minutes: 60 });
        };
        if (!draft.title) return fail('目標を入力してください。');
        if (!draft.steps.length) return fail('ステップを 1 つ以上入力してください。');
        if (draft.period && (!draft.period.from || !draft.period.until || draft.period.from > draft.period.until)) return fail('期間の開始日と終了日を確認してください。');
        const pick = x => [x.weekday, x.holiday, x.maxPerDay, x.allDayBlocks !== false];
        const prefsChanged = JSON.stringify(pick(prefs)) !== JSON.stringify(pick(state.planPrefs));
        if (prefsChanged) savePlanPrefs({ weekday: prefs.weekday, holiday: prefs.holiday, maxPerDay: prefs.maxPerDay, allDayBlocks: prefs.allDayBlocks !== false });
        applyPlan(draft, { before: plan });
        close();
        toast(isNew ? `計画「${draft.title}」を作りました。各ステップをタスクとして追加しました` : `計画「${draft.title}」を更新しました`);
      }

      dialog.append(
        h(
          'form',
          {
            class: 'item-form plan-form',
            onsubmit: e => {
              e.preventDefault();
              save();
            },
          },
          h('div', { class: 'dialog-head' }, h('h2', null, isNew ? '締め切りから逆算する' : '計画'), h('button', { type: 'button', class: 'btn icon-btn ghost', 'aria-label': '閉じる', onclick: close }, icon('close'))),
          fTitle,
          Field('締め切り', fDeadline),
          Field('取り組む期間', fMode),
          rowBuffer,
          rowPeriod,
          rowHoliday,
          Field('曜日', h('div', { class: 'plan-days-pick', role: 'group', 'aria-label': '作業する曜日' }, dayButtons)),
          rowLimit,
          Field('進め方', fPace),
          h('h3', { class: 'plan-sub' }, 'やること（上から順に進めます）'),
          stepList,
          h(
            'button',
            {
              type: 'button',
              class: 'btn small',
              onclick: () => {
                draft.steps.push({ id: uid(), title: '', minutes: 60 });
                renderSteps();
                stepList.lastElementChild?.querySelector('input')?.focus();
                update();
              },
            },
            icon('plus', 14),
            'ステップを追加',
          ),
          prefsBox,
          h('h3', { class: 'plan-sub' }, 'いつまでにどこまで'),
          preview,
          error,
          h(
            'div',
            { class: 'dialog-foot' },
            isNew ? null : h('button', { type: 'button', class: 'btn danger', onclick: () => (close(), deletePlan(plan)) }, icon('trash', 16), '削除'),
            h('span', { class: 'spacer' }),
            h('button', { type: 'button', class: 'btn', onclick: close }, 'キャンセル'),
            h('button', { type: 'submit', class: 'btn primary' }, isNew ? '計画を作る' : '保存して組み直す'),
          ),
        ),
      );
      renderSteps();
      update();
      (draft.title ? stepList.querySelector('input') : fTitle).focus();
    },
    { wide: true },
  );
}

// ---- 今日のページに出す部分 ----

const Section = (title, meta, ...content) => h('section', { class: 'today-sec' }, h('header', { class: 'today-head' }, h('h2', null, title), meta), content);

/** 今日やる分（計画から、今日に割り当てた作業） */
export function TodayWork(date) {
  const plans = activePlans();
  if (!plans.length || date !== today()) return null;
  const work = [...(computeSchedule().byDate[date] || [])].sort((a, b) => a.start - b.start);
  const total = work.reduce((a, w) => a + w.minutes, 0);
  return Section(
    '今日やる分（計画から）',
    total ? h('span', { class: 'today-meta' }, `合計 ${fmtMinutes(total)}`) : null,
    work.length
      ? work.map(w => {
          const plan = state.plans[w.planId];
          const step = plan?.steps.find(s => s.id === w.stepId);
          if (!step) return null;
          const item = findPlanTask(step.task);
          return h(
            'div',
            { class: 'row plan-work', style: { '--pc': planColor(plan) }, onclick: () => openPlanDialog({ plan }) },
            item ? Check(item) : h('span', { class: 'check' }),
            h('span', { class: 'plan-tag' }, '作業'),
            h('span', { class: 'row-time' }, range(w)),
            h('span', { class: 'row-title' }, stepTitle(plan, step)),
          );
        })
      : h('p', { class: 'empty' }, '今日の作業はありません（予定が詰まっている日や、作業時間外は割り当てません）'),
  );
}

/** 計画の一覧（進み具合・状態・次の区切り） */
export function PlanList() {
  const plans = activePlans().sort((a, b) => (a.deadline < b.deadline ? -1 : 1));
  const t = today();
  const sched = plans.length ? computeSchedule() : { byPlan: {} };
  return Section(
    '計画',
    h('button', { class: 'btn small', onclick: () => openPlanDialog() }, icon('plus', 14), '新しい計画'),
    plans.length
      ? plans.map(plan => {
          const res = sched.byPlan[plan.id];
          const status = planStatus(res, { today: t, savedFinish: savedDue(plan) });
          const nextIndex = res.steps.findIndex(s => !s.done);
          const next = nextIndex >= 0 ? plan.steps[nextIndex] : null;
          const nextDue = next ? next.due || res.steps[nextIndex].finish : null;
          const replan = status === 'late' || status === 'short';
          // 予定が増えた・設定を変えたなどで、ステップを終える目安の日がタスクの期限とずれた
          const moved = plan.steps.some((s, i) => !res.steps[i]?.done && s.due && res.steps[i]?.finish && s.due !== res.steps[i].finish);
          return h(
            'div',
            { class: 'plan-card', style: { '--pc': planColor(plan) }, role: 'button', tabIndex: 0, onclick: () => openPlanDialog({ plan }), onkeydown: e => e.key === 'Enter' && openPlanDialog({ plan }) },
            h(
              'div',
              { class: 'plan-card-head' },
              h('strong', null, plan.title),
              h('span', { class: 'today-meta' }, `${fmtMD(plan.deadline)}締め切り・${daysLeft(plan.deadline, t)}`),
            ),
            plan.period || plan.days?.length
              ? h('span', { class: 'plan-period' }, `取り組む期間: ${plan.period ? `${fmtMD(plan.period.from)}〜${fmtMD(plan.period.until)}` : '今日から'}・${daysLabel(plan.days)}`)
              : null,
            ProgressBar({ done: res.done, total: res.total || 1 }),
            h(
              'div',
              { class: 'plan-card-foot' },
              h('span', { class: `plan-status status-${status}` }, STATUS_TEXT[status]),
              next ? h('span', { class: 'plan-next' }, `次: ${next.title}${nextDue ? `（${fmtDay(nextDue)}まで）` : ''}`) : null,
              replan || moved
                ? h(
                    'button',
                    {
                      class: 'btn small',
                      title: replan ? 'いまの進み具合と予定から、残りを割り当て直します' : '予定の変更に合わせて、ステップのタスクの期限を直します',
                      onclick: e => {
                        e.stopPropagation();
                        applyPlan(plan, { before: plan });
                        toast(replan ? `「${plan.title}」の残りを組み直しました` : `「${plan.title}」のタスクの期限を更新しました`);
                      },
                    },
                    replan ? '組み直す' : '期限を更新',
                  )
                : null,
            ),
          );
        })
      : h('p', { class: 'empty' }, '締め切りのあるタスクを、ステップに分けて逆算できます。タスクを開いて「逆算して計画する」からも作れます。'),
  );
}

