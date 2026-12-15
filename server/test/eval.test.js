'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../index');
require('../../js/date-utils');
const EvalCore = require('../../js/eval-core');
const Importer = require('../../js/importer');
const EvalXlsx = require('../../js/eval-xlsx');

function createClient(baseUrl) {
  let cookie = '';

  async function req(method, urlPath, body, opts = {}) {
    const headers = {
      Accept: 'application/json',
      ...(opts.omitCsrf ? {} : { 'X-Requested-With': 'WorkCal' }),
      ...(opts.headers || {})
    };
    if (cookie) headers.Cookie = cookie;
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const resp = await fetch(baseUrl + urlPath, {
      method,
      headers,
      body: payload,
      redirect: 'manual'
    });

    const setCookie = resp.headers.get('set-cookie');
    if (setCookie) {
      const m = setCookie.match(/workcal_sid=([^;]*)/);
      if (m) {
        cookie = m[1] ? `workcal_sid=${m[1]}` : '';
      }
    }

    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: resp.status, headers: resp.headers, text, json };
  }

  return { req };
}

test('EvalCore rules: days, auto end date, fee calculation, manual override, overlap, and group status', () => {
  const settings = EvalCore.createDefaultSettings();

  // AC-01: 三级 / 组长 / 正式评估 / 开始 2026-12-13 -> 结束 2026-12-15, 天数 3, 费用 9000
  const autoEnd = EvalCore.calcAutoEndDate('2026-12-13', '三级', '正式评估', settings);
  assert.equal(autoEnd, '2026-12-15');
  assert.equal(EvalCore.calcDays('2026-12-13', '2026-12-15'), 3);
  const eff1 = EvalCore.calcEffectiveFee(
    { start: '2026-12-13', end: '2026-12-15', level: '三级', role: '组长', feeManual: null },
    settings
  );
  assert.equal(eff1.fee, 9000);
  assert.equal(eff1.isManual, false);

  // AC-02: 手改结束时间为 2026-12-16 -> 天数 4, 费用 12000, 标记手动结束
  const p2 = {
    start: '2026-12-13',
    end: '2026-12-16',
    level: '三级',
    role: '组长',
    stage: '正式评估',
    feeManual: null
  };
  assert.equal(EvalCore.isEndDateManual(p2, settings), true);
  const eff2 = EvalCore.calcEffectiveFee(p2, settings);
  assert.equal(eff2.days, 4);
  assert.equal(eff2.fee, 12000);

  // AC-03: 手改费用为 8000 -> 显示 8000 并带改；手改费用等于规则值 9000 -> 不记手动
  assert.equal(EvalCore.normalizeFeeManual(8000, 3, '三级', '组长', settings), 8000);
  assert.equal(EvalCore.normalizeFeeManual(9000, 3, '三级', '组长', settings), null);

  // AC-04: 一级/组员（费率留空）-> 待设置 (fee = null, pendingRate = true)
  const eff4 = EvalCore.calcEffectiveFee(
    { start: '2026-12-01', end: '2026-12-02', level: '一级', role: '组员', feeManual: null },
    settings
  );
  assert.equal(eff4.fee, null);
  assert.equal(eff4.pendingRate, true);

  // AC-22: 跨月项目按实际重叠拆分天数
  assert.equal(EvalCore.calcOverlapDays('2026-11-30', '2026-12-02', '2026-11-01', '2026-11-30'), 1);
  assert.equal(EvalCore.calcOverlapDays('2026-11-30', '2026-12-02', '2026-12-01', '2026-12-31'), 2);

  // AC-05: 合并态项目整体状态取正式评估
  assert.equal(
    EvalCore.getMergedGroupStatus([
      { stage: '预评估', status: '已完成' },
      { stage: '正式评估', status: '进行中' }
    ]),
    '进行中'
  );
});

test('EvalXlsx roundtrip: export projects & travels with merged cells and re-import with dedup and validation', async () => {
  const settings = EvalCore.createDefaultSettings();
  const sampleProjects = [
    {
      id: 'p1',
      name: '示例制造厂',
      level: '三级',
      role: '组长',
      stage: '预评估',
      start: '2026-12-01',
      end: '2026-12-02',
      status: '已完成',
      settle: '已结',
      note: '预审',
      feeManual: null
    },
    {
      id: 'p2',
      name: '示例制造厂',
      level: '三级',
      role: '组长',
      stage: '正式评估',
      start: '2026-12-13',
      end: '2026-12-15',
      status: '待开始',
      settle: '未结',
      note: '协议价',
      feeManual: 8000
    }
  ];

  // Export projects -> parse back with Importer.parseXlsxAsync -> verify merged cell carry-over & keepManualFee (AC-13, AC-14, AC-24)
  const projBytes = EvalXlsx.buildProjectsXlsxBytes(sampleProjects, settings);
  const parsedXlsx = await Importer.parseXlsxAsync(projBytes.buffer);
  const resWithManual = EvalXlsx.parseEvalProjectsGrid(parsedXlsx.rows, [], settings, {
    date1904: parsedXlsx.date1904,
    keepManualFee: true
  });
  assert.equal(resWithManual.summary.recognizedCount, 2);
  assert.equal(resWithManual.summary.projectCount, 1);
  assert.equal(resWithManual.toImport[0].name, '示例制造厂');
  assert.equal(resWithManual.toImport[1].name, '示例制造厂');
  assert.equal(resWithManual.toImport[0].feeManual, null); // 与规则一致不标改
  assert.equal(resWithManual.toImport[1].feeManual, 8000); // 不同于规则 9000 -> 记手动

  // AC-15: 重复导入同一文件全部跳过
  const resDup = EvalXlsx.parseEvalProjectsGrid(parsedXlsx.rows, sampleProjects, settings, {
    date1904: parsedXlsx.date1904
  });
  assert.equal(resDup.summary.importCount, 0);
  assert.equal(resDup.summary.dupCount, 2);

  // Travels export & re-import (AC-34, AC-35, AC-36)
  const sampleTravels = [
    {
      id: 't1',
      date: '2026-12-13',
      name: '示例制造厂',
      stage: '正式评估',
      level: '三级',
      planStart: '2026-12-13',
      planEnd: '2026-12-15',
      planText: '2026/12/13 ~ 2026/12/15',
      cat: '自定义',
      catCustom: '机场停车费',
      amount: 326.5,
      detail: 'T2停车场三天',
      reimb: '未报'
    }
  ];
  const trvBytes = EvalXlsx.buildTravelsXlsxBytes(sampleTravels, sampleProjects);
  const parsedTrvXlsx = await Importer.parseXlsxAsync(trvBytes.buffer);
  const trvRes = EvalXlsx.parseEvalTravelsGrid(parsedTrvXlsx.rows, [], sampleProjects, {
    date1904: parsedTrvXlsx.date1904
  });
  assert.equal(trvRes.summary.importCount, 1);
  assert.equal(trvRes.toImport[0].cat, '自定义');
  assert.equal(trvRes.toImport[0].catCustom, '机场停车费');
  assert.equal(trvRes.toImport[0].amount, 326.5);

  // Verify travel Excel merged cells for stage, level, and assessment plan across single-stage, dual-stage, and single-row projects
  const mergeTestProjects = [
    ...sampleProjects,
    {
      id: 'p3',
      name: '江南精密',
      level: '二级',
      role: '组员',
      stage: '正式评估',
      start: '2026-12-18',
      end: '2026-12-19',
      status: '进行中',
      settle: '未结',
      note: '',
      feeManual: null
    }
  ];
  const mergeTestTravels = [
    // Single-stage project with 3 travel rows (rows 2..4): A, C, D, E, F should all merge 2:4
    {
      id: 'mt1',
      date: '2026-12-19',
      name: '江南精密',
      stage: '正式评估',
      level: '二级',
      cat: '住宿',
      catCustom: '',
      amount: 420,
      detail: '酒店一晚',
      reimb: '未报'
    },
    {
      id: 'mt2',
      date: '2026-12-18',
      name: '江南精密',
      stage: '正式评估',
      level: '二级',
      cat: '高铁',
      catCustom: '',
      amount: 210,
      detail: '往返车票',
      reimb: '未报'
    },
    {
      id: 'mt3',
      date: '2026-12-18',
      name: '江南精密',
      stage: '正式评估',
      level: '二级',
      cat: '打车',
      catCustom: '',
      amount: 65,
      detail: '车站至厂区',
      reimb: '未报'
    },
    // Dual-stage project with interleaved dates (rows 5..8): A & C & E merge 5:8; D & F merge per stage (5:6 and 7:8)
    {
      id: 'mt4',
      date: '2026-12-15',
      name: '示例制造厂',
      stage: '正式评估',
      level: '三级',
      cat: '住宿',
      catCustom: '',
      amount: 600,
      detail: '正式评估住宿',
      reimb: '未报'
    },
    {
      id: 'mt5',
      date: '2026-12-02',
      name: '示例制造厂',
      stage: '预评估',
      level: '三级',
      cat: '打车',
      catCustom: '',
      amount: 55,
      detail: '预审返程',
      reimb: '已结'
    },
    {
      id: 'mt6',
      date: '2026-12-13',
      name: '示例制造厂',
      stage: '正式评估',
      level: '三级',
      cat: '高铁',
      catCustom: '',
      amount: 300,
      detail: '正式评估去程',
      reimb: '未报'
    },
    {
      id: 'mt7',
      date: '2026-12-01',
      name: '示例制造厂',
      stage: '预评估',
      level: '三级',
      cat: '高铁',
      catCustom: '',
      amount: 300,
      detail: '预审去程',
      reimb: '已结'
    },
    // Single-row project (row 9): must not emit 1-row merge ranges
    {
      id: 'mt8',
      date: '2026-12-10',
      name: '单笔独立项目',
      stage: '正式评估',
      level: '一级',
      planText: '2026/12/10 ~ 2026/12/11',
      cat: '打车',
      catCustom: '',
      amount: 40,
      detail: '市内交通',
      reimb: '已报'
    }
  ];
  const mergedTrvBytes = EvalXlsx.buildTravelsXlsxBytes(mergeTestTravels, mergeTestProjects);
  const sheetXmlText = Buffer.from(mergedTrvBytes).toString('utf8');
  const mergeRefs = Array.from(sheetXmlText.matchAll(/<mergeCell ref="([^"]+)"\/>/g), (m) => m[1]);
  assert.deepEqual(mergeRefs, [
    'A2:A4',
    'C2:C4',
    'D2:D4',
    'E2:E4',
    'F2:F4',
    'A5:A8',
    'C5:C8',
    'D5:D6',
    'D7:D8',
    'E5:E8',
    'F5:F6',
    'F7:F8'
  ]);

  // Roundtrip re-import from merged xlsx preserves every travel row and its stage
  const parsedMergedTrv = await Importer.parseXlsxAsync(mergedTrvBytes.buffer);
  const reimportedMergedTrv = EvalXlsx.parseEvalTravelsGrid(parsedMergedTrv.rows, [], mergeTestProjects, {
    date1904: parsedMergedTrv.date1904
  });
  assert.equal(reimportedMergedTrv.summary.importCount, 8);
  assert.equal(
    reimportedMergedTrv.toImport.filter((t) => t.name === '示例制造厂' && t.stage === '正式评估').length,
    2
  );
  assert.equal(
    reimportedMergedTrv.toImport.filter((t) => t.name === '示例制造厂' && t.stage === '预评估').length,
    2
  );

  // CSV continuation rows (where Excel clears non-top-left cells of merged columns) preserve stage, level, and plan
  const csvGridRows = [
    ['序号', '差旅日期', '项目名称', '评估阶段', '等级', '评估计划', '差旅类别', '差旅金额（元）', '差旅具体内容', '报销状态'],
    ['1', '2026/12/15', '未建档项目', '正式评估', '三级', '2026/12/13 ~ 2026/12/15', '住宿', '600', '第1晚', '未报'],
    ['', '2026/12/14', '', '', '', '', '打车', '80', '往返', '未报'],
    ['', '2026/12/02', '', '预评估', '', '2026/12/01 ~ 2026/12/02', '高铁', '300', '预审往返', '已结'],
    ['', '2026/12/01', '', '', '', '', '打车', '50', '预审市内', '已结']
  ];
  const csvContRes = EvalXlsx.parseEvalTravelsGrid(csvGridRows, [], [], {});
  assert.equal(csvContRes.summary.importCount, 4);
  assert.equal(csvContRes.toImport[1].name, '未建档项目');
  assert.equal(csvContRes.toImport[1].stage, '正式评估');
  assert.equal(csvContRes.toImport[1].level, '三级');
  assert.equal(csvContRes.toImport[1].planText, '2026/12/13 ~ 2026/12/15');
  assert.equal(csvContRes.toImport[2].stage, '预评估');
  assert.equal(csvContRes.toImport[2].level, '三级');
  assert.equal(csvContRes.toImport[2].planText, '2026/12/01 ~ 2026/12/02');
  assert.equal(csvContRes.toImport[3].stage, '预评估');
  assert.equal(csvContRes.toImport[3].level, '三级');
  assert.equal(csvContRes.toImport[3].planText, '2026/12/01 ~ 2026/12/02');

  // AC-34: 报销状态归一
  const normTrv = EvalXlsx.parseEvalTravelsGrid(
    [
      ['差旅日期', '项目名称', '差旅金额', '差旅类别', '报销状态', '具体内容'],
      ['2026/12/14', '示例制造厂', '128.5', '打车', '已报销', '机场往返']
    ],
    [],
    sampleProjects,
    {}
  );
  assert.equal(normTrv.toImport[0].reimb, '已报');
  assert.ok(normTrv.notes.some((n) => n.includes('已报销')));

  // AC-35: 缺少差旅金额列直接报错
  assert.throws(
    () =>
      EvalXlsx.parseEvalTravelsGrid(
        [
          ['差旅日期', '项目名称', '差旅类别'],
          ['2026/12/14', '示例制造厂', '打车']
        ],
        [],
        sampleProjects,
        {}
      ),
    /差旅金额/
  );
});

test('Backend eval platform: strict user_id isolation, protected assessment category, and bidirectional calendar sync', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryan-eval-test-'));
  const dbPath = path.join(tmpDir, 'calendar.db');
  const backupDir = path.join(tmpDir, 'backups');

  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'AdminPassword123!';

  const { app, db } = createApp({ dbPath, backupDir });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const admin = createClient(baseUrl);
  const alice = createClient(baseUrl);
  const bob = createClient(baseUrl);

  await admin.req('POST', '/api/auth/login', { username: 'admin', password: 'AdminPassword123!' });
  await admin.req('POST', '/api/admin/users', {
    username: 'alice',
    displayName: '爱丽丝',
    password: 'AlicePassword123',
    role: 'user'
  });
  await admin.req('POST', '/api/admin/users', {
    username: 'bob',
    displayName: '鲍勃',
    password: 'BobPassword123',
    role: 'user'
  });
  await alice.req('POST', '/api/auth/login', { username: 'alice', password: 'AlicePassword123' });
  await bob.req('POST', '/api/auth/login', { username: 'bob', password: 'BobPassword123' });

  // 1. Protected assessment category: CAN rename and change color, cannot delete
  const renameProtected = await alice.req('PATCH', '/api/categories/cat-assessment', { name: '评估出差' });
  assert.equal(renameProtected.status, 200);
  assert.equal(renameProtected.json.category.name, '评估出差');
  assert.equal(renameProtected.json.category.protected, true);
  const emptyRename = await alice.req('PATCH', '/api/categories/cat-assessment', { name: '   ' });
  assert.equal(emptyRename.status, 400);
  const delProtected = await alice.req('DELETE', '/api/categories/cat-assessment');
  assert.equal(delProtected.status, 400);
  assert.match(delProtected.json.error, /评估出差/);
  const colorProtected = await alice.req('PATCH', '/api/categories/cat-assessment', { color: '#EA580C' });
  assert.equal(colorProtected.status, 200);
  assert.equal(colorProtected.json.category.color, '#EA580C');
  assert.equal(colorProtected.json.category.protected, true);

  // 2. Create dual-stage eval project -> automatically syncs to calendar events with title keeping stage & category cat-assessment
  const pPre = await alice.req('POST', '/api/eval/projects', {
    name: '华东新能源装备',
    level: '三级',
    role: '组长',
    stage: '预评估',
    start: '2026-12-01',
    end: '2026-12-02',
    status: '待开始',
    settle: '未结',
    note: '前期访谈',
    today: '2026-11-24'
  });
  assert.equal(pPre.status, 201);
  assert.equal(pPre.json.event.categoryId, 'cat-assessment');
  assert.equal(pPre.json.event.title, '华东新能源装备（预评估）');
  assert.equal(pPre.json.event.startDate, '2026-12-01');
  assert.equal(pPre.json.event.endDate, '2026-12-02');
  assert.equal(pPre.json.event.evalProjectId, pPre.json.project.id);
  // Renamed category keeps its custom name after state reload and project sync
  const renamedState = (await alice.req('GET', '/api/state')).json;
  const renamedCat = renamedState.categories.find((c) => c.id === 'cat-assessment');
  assert.equal(renamedCat.name, '评估出差');
  assert.equal(renamedState.categories.filter((c) => c.id === 'cat-assessment').length, 1);

  const pFormal = await alice.req('POST', '/api/eval/projects', {
    name: '华东新能源装备',
    level: '三级',
    role: '组长',
    stage: '正式评估',
    start: '2026-12-13',
    end: '2026-12-15',
    status: '待开始',
    settle: '未结',
    note: '现场核验',
    today: '2026-11-24'
  });
  assert.equal(pFormal.status, 201);
  assert.equal(pFormal.json.event.title, '华东新能源装备（正式评估）');

  // Verify ICS subscription automatically carries the synced assessment events
  const aliceMe = await alice.req('GET', '/api/auth/me');
  const icsText = await (await fetch(`${baseUrl}/ics/${aliceMe.json.user.icsToken}.ics`)).text();
  assert.ok(icsText.includes('华东新能源装备（预评估）'));
  assert.ok(icsText.includes('华东新能源装备（正式评估）'));

  // 3. Strict user_id isolation: Bob sees 0 projects, 0 events, and cannot touch Alice's project
  const bobEval = await bob.req('GET', '/api/eval/state?today=2026-11-24');
  assert.equal(bobEval.status, 200);
  assert.equal(bobEval.json.projects.length, 0);
  const bobCal = await bob.req('GET', '/api/state');
  assert.equal(bobCal.json.events.length, 0);
  assert.equal(
    (await bob.req('PATCH', `/api/eval/projects/${pPre.json.project.id}`, { status: '已完成' })).status,
    404
  );
  assert.equal(
    (await bob.req('DELETE', `/api/eval/projects/${pPre.json.project.id}`)).status,
    404
  );

  // 4. Merged-mode status sync updates BOTH pre and formal records (AC-06)
  const grpUpd = await alice.req('PATCH', `/api/eval/projects/${pPre.json.project.id}`, {
    status: '已完成',
    syncGroupStatus: true,
    today: '2026-11-24'
  });
  assert.equal(grpUpd.status, 200);
  assert.equal(grpUpd.json.affectedCount, 2);
  assert.ok(grpUpd.json.evalState.projects.every((p) => p.status === '已完成'));

  // 5. Auto-promote 待开始 -> 进行中 when start <= today (AC-07)
  const pastProj = await alice.req('POST', '/api/eval/projects', {
    name: '已进场待自动推进项目',
    level: '二级',
    role: '组员',
    stage: '预评估',
    start: '2026-11-20',
    end: '2026-11-20',
    status: '待开始',
    settle: '未结',
    today: '2026-11-24'
  });
  assert.equal(pastProj.status, 201);
  // buildEvalStateResponse runs autoPromote immediately
  const promoted = pastProj.json.evalState.projects.find((p) => p.id === pastProj.json.project.id);
  assert.equal(promoted.status, '进行中');

  // 6. Calendar-side protections & bidirectional deletion
  const linkedEvtId = pastProj.json.event.id;
  // Cannot change category of linked event
  const badCatChange = await alice.req('PATCH', `/api/events/${linkedEvtId}`, {
    categoryId: 'cat-rest'
  });
  assert.equal(badCatChange.status, 400);

  // Add a manual non-eval event and a travel record for that project
  await alice.req('POST', '/api/events', {
    title: '普通手工会议',
    categoryId: 'cat-consulting',
    startDate: '2026-11-25',
    allDay: true
  });
  const trvRes = await alice.req('POST', '/api/eval/travels', {
    date: '2026-11-20',
    name: '已进场待自动推进项目',
    stage: '预评估',
    cat: '高铁',
    amount: 326.5,
    detail: '往返二等座',
    reimb: '未报'
  });
  assert.equal(trvRes.status, 201);

  // Deleting linked calendar event ALSO deletes eval project, while preserving historical travel!
  const delEvt = await alice.req('DELETE', `/api/events/${linkedEvtId}`);
  assert.equal(delEvt.status, 200);
  assert.equal(delEvt.json.deletedEvalProjectId, pastProj.json.project.id);

  const afterDelEval = await alice.req('GET', '/api/eval/state?today=2026-11-24');
  assert.equal(afterDelEval.json.projects.some((p) => p.id === pastProj.json.project.id), false);
  assert.equal(afterDelEval.json.travels.length, 1); // 历史差旅保留 (§3.5)

  // Clear all calendar events skips eval-linked events
  const clrCal = await alice.req('DELETE', '/api/events');
  assert.equal(clrCal.status, 200);
  assert.equal(clrCal.json.deleted, 1); // only 普通手工会议
  assert.equal(clrCal.json.skippedEvalCount, 2); // 华东新能源装备 预/正式评估 retained

  // 7. Settings save, reset, JSON backup restore, and clear all eval data (AC-37, AC-38, AC-40)
  const saveSet = await alice.req('PUT', '/api/eval/settings', {
    daysRules: EvalCore.createDefaultSettings().daysRules,
    feeRates: Object.assign({}, EvalCore.createDefaultSettings().feeRates, {
      三级: { 组员: 1500, 组长: 3500 }
    })
  });
  assert.equal(saveSet.status, 200);
  assert.equal(saveSet.json.settings.feeRates['三级']['组长'], 3500);

  const resetSet = await alice.req('POST', '/api/eval/settings/reset', {});
  assert.equal(resetSet.status, 200);
  assert.equal(resetSet.json.settings.feeRates['三级']['组长'], 3000);

  const snapshotBeforeClear = (await alice.req('GET', '/api/eval/state?today=2026-11-24')).json;
  const clearAll = await alice.req('DELETE', '/api/eval/all?today=2026-11-24');
  assert.equal(clearAll.status, 200);
  assert.equal(clearAll.json.evalState.projects.length, 0);
  assert.equal(clearAll.json.evalState.travels.length, 0);
  assert.equal(clearAll.json.calendarState.events.length, 0);

  const restoreRes = await alice.req('POST', '/api/eval/backup/restore', {
    projects: snapshotBeforeClear.projects,
    travels: snapshotBeforeClear.travels,
    settings: snapshotBeforeClear.settings,
    today: '2026-11-24'
  });
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.json.projects, 2);
  assert.equal(restoreRes.json.travels, 1);
  assert.equal(restoreRes.json.calendarState.events.length, 2);
});

test('Legacy ledger migration, eval-aware backup restore, linked event date write-back, and same-name category takeover', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryan-eval-legacy-test-'));
  const dbPath = path.join(tmpDir, 'calendar.db');
  const backupDir = path.join(tmpDir, 'backups');

  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'AdminPassword123!';

  const { app, db } = createApp({ dbPath, backupDir });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const admin = createClient(baseUrl);
  const carol = createClient(baseUrl);
  await admin.req('POST', '/api/auth/login', { username: 'admin', password: 'AdminPassword123!' });
  await admin.req('POST', '/api/admin/users', {
    username: 'carol',
    displayName: 'Carol',
    password: 'CarolPassword123',
    role: 'user'
  });
  await carol.req('POST', '/api/auth/login', { username: 'carol', password: 'CarolPassword123' });
  const carolId = db.prepare("SELECT id FROM users WHERE username = 'carol'").get().id;

  // 1. Legacy ledger import: assessment-category rows become eval projects, other categories stay untouched
  const legacyEntries = [
    {
      title: '旧台账项目A',
      categoryId: 'cat-assessment',
      startDate: '2020-10-01',
      endDate: '2020-10-03',
      notes: '阶段：正式评估 | 等级：3级 | 角色：组长 | 现场核验',
      ledgerKey: '旧台账项目A||正式评估||2020-10-01||2020-10-03',
      ledgerMeta: { projectName: '旧台账项目A', stage: '正式评估', level: '3级', role: '组长' }
    },
    {
      title: '旧台账项目B',
      categoryId: 'cat-assessment',
      startDate: '2020-11-05',
      endDate: '',
      notes: '阶段：评估',
      ledgerKey: '旧台账项目B||评估||2020-11-05||',
      ledgerMeta: { projectName: '旧台账项目B', stage: '评估', level: '', role: '' }
    },
    {
      title: '咨询台账C',
      categoryId: 'cat-consulting',
      startDate: '2020-12-01',
      endDate: '',
      notes: '',
      ledgerKey: '咨询台账C||咨询||2020-12-01||',
      ledgerMeta: { projectName: '咨询台账C', stage: '咨询', level: '', role: '' }
    }
  ];
  const imp1 = await carol.req('POST', '/api/events/import-ledger', { entries: legacyEntries });
  assert.equal(imp1.status, 200);

  const evalState1 = (await carol.req('GET', '/api/eval/state')).json;
  assert.equal(evalState1.projects.length, 2);
  const projA = evalState1.projects.find((p) => p.name === '旧台账项目A');
  assert.equal(projA.level, '三级');
  assert.equal(projA.role, '组长');
  assert.equal(projA.stage, '正式评估');
  assert.equal(projA.end, '2020-10-03');
  assert.equal(projA.status, '已完成');
  assert.equal(projA.settle, '未结');
  assert.equal(projA.note, '现场核验');
  const projB = evalState1.projects.find((p) => p.name === '旧台账项目B');
  assert.equal(projB.level, '二级');
  assert.equal(projB.role, '组员');
  assert.equal(projB.stage, '预评估');
  assert.equal(projB.end, '2020-11-05');
  assert.match(projB.note, /请核对：等级、角色、阶段/);

  const calState1 = (await carol.req('GET', '/api/state')).json;
  const assessEvents1 = calState1.events.filter((e) => e.categoryId === 'cat-assessment');
  assert.equal(assessEvents1.length, 2);
  assert.ok(assessEvents1.every((e) => e.evalProjectId));
  const evA = assessEvents1.find((e) => e.evalProjectId === projA.id);
  assert.equal(evA.title, '旧台账项目A（正式评估）');
  const consultEvent = calState1.events.find((e) => e.categoryId === 'cat-consulting');
  assert.equal(consultEvent.evalProjectId, '');

  // 2. Re-importing the same legacy ledger must not create duplicate events or projects
  const imp2 = await carol.req('POST', '/api/events/import-ledger', { entries: legacyEntries.slice(0, 2) });
  assert.equal(imp2.status, 200);
  assert.equal((await carol.req('GET', '/api/eval/state')).json.projects.length, 2);
  assert.equal(
    (await carol.req('GET', '/api/state')).json.events.filter((e) => e.categoryId === 'cat-assessment').length,
    2
  );

  // 3. Startup-style migration over raw legacy rows is idempotent
  const { withTransaction, migrateLegacyLedgerEvents } = require('../db');
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO events (id, user_id, title, category_id, start_date, end_date, all_day,
       start_time, end_time, notes, source, ledger_key, ledger_meta, created_at, updated_at)
     VALUES ('evt-raw-legacy', ?, '旧台账项目D', 'cat-assessment', '2099-01-10', '2099-01-12', 1,
       '', '', '', 'ledger', 'k', ?, ?, ?)`
  ).run(carolId, JSON.stringify({ projectName: '旧台账项目D', stage: '预评估', level: '一级', role: '组员' }), now, now);
  const firstRun = withTransaction(db, () => migrateLegacyLedgerEvents(db, carolId, '2026-11-24'));
  assert.equal(firstRun.migrated, 1);
  const secondRun = withTransaction(db, () => migrateLegacyLedgerEvents(db, carolId, '2026-11-24'));
  assert.equal(secondRun.migrated + secondRun.linked + secondRun.removedDuplicates, 0);
  const projD = db.prepare("SELECT * FROM eval_projects WHERE user_id = ? AND name = '旧台账项目D'").get(carolId);
  assert.equal(projD.status, '待开始');

  // 4. Calendar backup restore skips eval-linked events instead of resurrecting them as plain events
  const backupEvents = calState1.events.map((e) => Object.assign({}, e, { id: e.id + '-old' }));
  const restore = await carol.req('POST', '/api/backup/restore', {
    mode: 'merge',
    categories: calState1.categories,
    events: backupEvents
  });
  assert.equal(restore.status, 200);
  assert.equal(restore.json.skippedEvalEvents, 2);
  assert.equal(
    restore.json.state.events.filter((e) => e.categoryId === 'cat-assessment' && !e.evalProjectId).length,
    0
  );

  // 5. Editing a linked event in the calendar writes dates back to the project; title edits are rejected
  const moved = await carol.req('PATCH', `/api/events/${evA.id}`, {
    startDate: '2020-10-05',
    endDate: '2020-10-08'
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.evalProjectUpdated, true);
  assert.equal(moved.json.event.startDate, '2020-10-05');
  const projAAfter = (await carol.req('GET', '/api/eval/state')).json.projects.find((p) => p.id === projA.id);
  assert.equal(projAAfter.start, '2020-10-05');
  assert.equal(projAAfter.end, '2020-10-08');

  const singleDay = await carol.req('PATCH', `/api/events/${evA.id}`, { startDate: '2020-10-06', endDate: '' });
  assert.equal(singleDay.status, 200);
  const projASingle = (await carol.req('GET', '/api/eval/state')).json.projects.find((p) => p.id === projA.id);
  assert.equal(projASingle.end, '2020-10-06');

  const retitle = await carol.req('PATCH', `/api/events/${evA.id}`, { title: '随便改个标题' });
  assert.equal(retitle.status, 400);

  // 6. A user-made category with the protected name is adopted instead of duplicated
  db.prepare("DELETE FROM categories WHERE user_id = ? AND id = 'cat-assessment'").run(carolId);
  const ownCat = await carol.req('POST', '/api/categories', { name: '外出评估', color: '#123456' });
  assert.equal(ownCat.status, 201);
  const ownCatId = ownCat.json.category.id;
  const plainEvt = await carol.req('POST', '/api/events', {
    title: '自建类别下的日程',
    categoryId: ownCatId,
    startDate: '2026-12-20',
    allDay: true
  });
  assert.equal(plainEvt.status, 201);
  const calState2 = (await carol.req('GET', '/api/state')).json;
  const sameNamed = calState2.categories.filter((c) => c.name === '外出评估');
  assert.equal(sameNamed.length, 1);
  assert.equal(sameNamed[0].id, 'cat-assessment');
  assert.equal(sameNamed[0].color, '#123456');
  assert.equal(calState2.events.find((e) => e.id === plainEvt.json.event.id).categoryId, 'cat-assessment');
});

test('EvalCore travel ordering: dates follow the toggle, same-day rows keep manual order', () => {
  const rows = [
    { id: 'a', date: '2026-11-23', sortOrder: 2, name: 'P' },
    { id: 'b', date: '2026-11-23', sortOrder: 1, name: 'P' },
    { id: 'c', date: '2026-11-24', sortOrder: 1, name: 'P' },
    { id: 'd', date: '2026-11-23', sortOrder: 3, name: 'P' }
  ];
  const ids = (dir) => rows.slice().sort((x, y) => EvalCore.compareTravels(x, y, dir)).map((r) => r.id);
  assert.deepEqual(ids('desc'), ['c', 'b', 'a', 'd']);
  assert.deepEqual(ids('asc'), ['b', 'a', 'd', 'c']);

  // Move d above a (its visible neighbour); b stays first
  assert.deepEqual(EvalCore.buildTravelDayOrder(rows, 'd', 'a', false), {
    date: '2026-11-23',
    ids: ['b', 'd', 'a']
  });
  // Move b below a; d (which may be hidden by a filter) keeps its place after them
  assert.deepEqual(EvalCore.buildTravelDayOrder(rows, 'b', 'a', true).ids, ['a', 'b', 'd']);
  // Rows on different days cannot be swapped
  assert.equal(EvalCore.buildTravelDayOrder(rows, 'a', 'c', true), null);
  assert.equal(EvalCore.buildTravelDayOrder(rows, 'a', 'missing', true), null);
});

test('Travel same-day manual ordering API: append on create, reorder, date change, import, restore, isolation', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryan-eval-order-test-'));
  const dbPath = path.join(tmpDir, 'calendar.db');
  const backupDir = path.join(tmpDir, 'backups');

  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'AdminPassword123!';

  const { app, db } = createApp({ dbPath, backupDir });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const admin = createClient(baseUrl);
  const dave = createClient(baseUrl);
  const erin = createClient(baseUrl);
  await admin.req('POST', '/api/auth/login', { username: 'admin', password: 'AdminPassword123!' });
  for (const u of ['dave', 'erin']) {
    await admin.req('POST', '/api/admin/users', {
      username: u,
      displayName: u,
      password: 'OrderPassword123',
      role: 'user'
    });
  }
  await dave.req('POST', '/api/auth/login', { username: 'dave', password: 'OrderPassword123' });
  await erin.req('POST', '/api/auth/login', { username: 'erin', password: 'OrderPassword123' });

  const add = async (client, date, detail) => {
    const r = await client.req('POST', '/api/eval/travels', {
      date,
      name: '排序测试项目',
      stage: '正式评估',
      cat: '打车',
      amount: 10,
      detail,
      reimb: '未报'
    });
    assert.equal(r.status, 201);
    return r.json.travel;
  };
  const dayDetails = async (client, date) => {
    const st = (await client.req('GET', '/api/eval/state')).json;
    return st.travels
      .filter((x) => x.date === date)
      .sort((a, b) => EvalCore.compareTravels(a, b, 'asc'))
      .map((x) => x.detail);
  };

  // 1. New rows are appended to the end of their day
  const taxi = await add(dave, '2026-11-23', '打车去现场');
  const lunch = await add(dave, '2026-11-23', '午餐');
  const hotel = await add(dave, '2026-11-23', '酒店');
  const other = await add(dave, '2026-11-24', '返程');
  assert.deepEqual([taxi.sortOrder, lunch.sortOrder, hotel.sortOrder, other.sortOrder], [1, 2, 3, 1]);

  // 2. A back-filled row lands last and can be moved up
  const train = await add(dave, '2026-11-23', '补记：高铁');
  assert.equal(train.sortOrder, 4);
  const reorder = await dave.req('POST', '/api/eval/travels/reorder', {
    date: '2026-11-23',
    ids: [train.id, taxi.id, lunch.id, hotel.id]
  });
  assert.equal(reorder.status, 200);
  assert.deepEqual(await dayDetails(dave, '2026-11-23'), ['补记：高铁', '打车去现场', '午餐', '酒店']);

  // 3. Rows left out of the request keep their relative order after the listed ones
  const partial = await dave.req('POST', '/api/eval/travels/reorder', {
    date: '2026-11-23',
    ids: [hotel.id]
  });
  assert.equal(partial.status, 200);
  assert.deepEqual(await dayDetails(dave, '2026-11-23'), ['酒店', '补记：高铁', '打车去现场', '午餐']);

  // 4. Editing without a date change keeps the position; moving to another day appends there
  const sameDay = await dave.req('PATCH', `/api/eval/travels/${train.id}`, { amount: 99 });
  assert.equal(sameDay.status, 200);
  assert.equal(sameDay.json.travel.sortOrder, 2);
  const moved = await dave.req('PATCH', `/api/eval/travels/${hotel.id}`, { date: '2026-11-24' });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.travel.sortOrder, 2);
  assert.deepEqual(await dayDetails(dave, '2026-11-24'), ['返程', '酒店']);

  // 5. Validation: stale or foreign ids are rejected without changing anything
  const stale = await dave.req('POST', '/api/eval/travels/reorder', {
    date: '2026-11-23',
    ids: [hotel.id, taxi.id]
  });
  assert.equal(stale.status, 409);
  const foreign = await erin.req('POST', '/api/eval/travels/reorder', {
    date: '2026-11-23',
    ids: [taxi.id]
  });
  assert.equal(foreign.status, 409);
  const badDate = await dave.req('POST', '/api/eval/travels/reorder', { date: '2026/11/23', ids: [taxi.id] });
  assert.equal(badDate.status, 400);
  const dup = await dave.req('POST', '/api/eval/travels/reorder', {
    date: '2026-11-23',
    ids: [taxi.id, taxi.id]
  });
  assert.equal(dup.status, 400);
  assert.deepEqual(await dayDetails(dave, '2026-11-23'), ['补记：高铁', '打车去现场', '午餐']);

  // 6. Import appends rows to each day in file order
  const imp = await dave.req('POST', '/api/eval/travels/import', {
    mode: 'append',
    items: [
      { date: '2026-11-23', name: '排序测试项目', stage: '正式评估', cat: '餐饮', amount: 30, detail: '晚餐', reimb: '未报' },
      { date: '2026-11-23', name: '排序测试项目', stage: '正式评估', cat: '住宿', amount: 300, detail: '第二晚', reimb: '未报' }
    ]
  });
  assert.equal(imp.status, 200);
  assert.deepEqual(await dayDetails(dave, '2026-11-23'), ['补记：高铁', '打车去现场', '午餐', '晚餐', '第二晚']);

  // 7. JSON backup restore keeps sortOrder; legacy backups without it fall back to file order
  const snapshot = (await dave.req('GET', '/api/eval/state')).json;
  const restored = await dave.req('POST', '/api/eval/backup/restore', {
    projects: [],
    travels: snapshot.travels.slice().reverse(),
    settings: snapshot.settings
  });
  assert.equal(restored.status, 200);
  assert.deepEqual(await dayDetails(dave, '2026-11-23'), ['补记：高铁', '打车去现场', '午餐', '晚餐', '第二晚']);

  const legacyTravels = snapshot.travels
    .filter((x) => x.date === '2026-11-23')
    .sort((a, b) => EvalCore.compareTravels(a, b, 'asc'))
    .map(({ sortOrder, ...rest }) => rest);
  const restoredLegacy = await dave.req('POST', '/api/eval/backup/restore', {
    projects: [],
    travels: legacyTravels,
    settings: snapshot.settings
  });
  assert.equal(restoredLegacy.status, 200);
  assert.deepEqual(await dayDetails(dave, '2026-11-23'), ['补记：高铁', '打车去现场', '午餐', '晚餐', '第二晚']);
});

test('Upgrading an old database backfills travel sort_order from the previous display order', () => {
  const { initDatabase } = require('../db');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryan-eval-migrate-order-'));
  const dbPath = path.join(tmpDir, 'calendar.db');
  const backupDir = path.join(tmpDir, 'backups');
  try {
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'AdminPassword123!';
    const first = initDatabase({ dbPath, backupDir });
    const userId = first.db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
    // Simulate a database created before the column existed
    first.db.exec('ALTER TABLE eval_travels DROP COLUMN sort_order;');
    const ins = first.db.prepare(
      `INSERT INTO eval_travels (id, user_id, date, name, amount, detail, created_at, updated_at)
       VALUES (?, ?, ?, ?, 10, ?, ?, ?)`
    );
    ins.run('t-old', userId, '2026-11-23', '乙项目', 'older', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    ins.run('t-new', userId, '2026-11-23', '乙项目', 'newer', '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:00.000Z');
    ins.run('t-a', userId, '2026-11-23', '甲项目', 'A', '2026-11-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z');
    ins.run('t-solo', userId, '2026-11-24', '乙项目', 'solo', '2026-11-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z');
    first.db.close();

    const second = initDatabase({ dbPath, backupDir });
    const rows = second.db
      .prepare('SELECT id, sort_order FROM eval_travels WHERE user_id = ? ORDER BY date, sort_order')
      .all(userId)
      .map((r) => [r.id, r.sort_order]);
    second.db.close();
    // Same-day rows: project name in zh-CN order (甲 before 乙), then newest entry first, as the old UI showed them
    assert.deepEqual(rows, [
      ['t-a', 1],
      ['t-new', 2],
      ['t-old', 3],
      ['t-solo', 1]
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
