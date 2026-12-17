import "dotenv/config";
import dayjs from "dayjs";
import { cleanOldLogs, writeLog } from "./lib/logger.js";
import { sendLineMessage } from "./lib/line.js";
import { loadLastResults, saveLastResults } from "./lib/state.js";
import { loadDashboardData, writeDashboardData } from "./lib/dashboard.js";
import { appendHistoryEntries } from "./lib/history.js";
import { sites } from "./config/sites.js";
import { checkSite as checkOkegawa } from "./sites/okegawa.js";
import { checkSite as checkHasuda } from "./sites/hasuda.js";
import { checkSite as checkAgeo } from "./sites/ageo.js";

const adapters = { okegawa: checkOkegawa, hasuda: checkHasuda, ageo: checkAgeo };
const DASHBOARD_URL = "https://egovo.github.io/GymAvailabilityMonitoringSystem/";
// LINEの無料メッセージ上限を圧迫しないよう、通知は桶川サンアリーナのみに限定する。
// 他施設(hasuda/ageo)はチェック・ダッシュボード更新は行うが、LINE通知は送らない。
const NOTIFY_SITE_ID = "okegawa";

// 週境界の再訪問等で同じ枠が複数回検出されることがあるため、通知・ダッシュボードに出す前に重複を除く
function dedupeResults(results) {
  const seen = new Set();
  return results.filter(r => {
    const key = resultKey(r);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// 開始・終了時刻(HH:MM)から空き枠の長さ(分)を計算し、ダッシュボードのフィルタ用に持たせる
function withDuration(results) {
  return results.map(r => {
    const [sh, sm] = r.timeStart.split(":").map(Number);
    const [eh, em] = r.timeEnd.split(":").map(Number);
    return { ...r, durationMinutes: eh * 60 + em - (sh * 60 + sm) };
  });
}

function resultKey(r) {
  return `${r.facilityName}|${r.roomName}|${r.date}|${r.timeStart}|${r.timeEnd}`;
}

// 前回チェック時との差分(追加/削除)を検知した際の通知。件数が多いと詳細列挙は
// メッセージが肥大化して読みにくいため、変化があった事実とダッシュボードへの
// リンクのみを伝え、詳細はダッシュボード側で確認してもらう設計にしている。
function buildDiffMessage() {
  return `🏀 体育館空き状況監視システム\n\n📊 ダッシュボードで確認: ${DASHBOARD_URL}`;
}

function diffResults(previous, current) {
  const prevKeys = new Set(previous.map(resultKey));
  const currKeys = new Set(current.map(resultKey));
  return {
    added: current.filter(r => !prevKeys.has(resultKey(r))),
    removed: previous.filter(r => !currKeys.has(resultKey(r)))
  };
}

// ダッシュボードの履歴タブに表示する最小限の項目だけを残す(元データを丸ごと持つと肥大化するため)
function slotSummary(r) {
  return { date: r.date, facilityName: r.facilityName, roomName: r.roomName, timeStart: r.timeStart, timeEnd: r.timeEnd };
}

function buildDiffHistoryEvent(siteConfig, added, removed) {
  return {
    id: `${siteConfig.id}-${Date.now()}`,
    type: "diff",
    siteId: siteConfig.id,
    siteName: siteConfig.name,
    timestamp: dayjs().format(),
    added: added.map(slotSummary),
    removed: removed.map(slotSummary)
  };
}

function buildErrorHistoryEvent(siteConfig, message) {
  return {
    id: `${siteConfig.id}-${Date.now()}`,
    type: "error",
    siteId: siteConfig.id,
    siteName: siteConfig.name,
    timestamp: dayjs().format(),
    message
  };
}

// ダッシュボード表示用に、通知の有無に関わらず毎回のチェック結果を返す
async function checkOneSite(siteConfig) {
  const adapter = adapters[siteConfig.adapter];
  if (!adapter) {
    writeLog(`[${siteConfig.id}] 未対応のアダプター: ${siteConfig.adapter}`);
    return { id: siteConfig.id, name: siteConfig.name, checkedAt: dayjs().format(), error: "未対応のアダプター", results: [], historyEvent: null };
  }

  writeLog(`=== [${siteConfig.id}] 処理開始 ===`);
  let results = [];
  let error = null;
  let historyEvent = null;
  try {
    results = withDuration(dedupeResults(await adapter(siteConfig)));
    const previous = loadLastResults(siteConfig.id);

    const shouldNotify = siteConfig.id === NOTIFY_SITE_ID;

    if (previous === null) {
      // 初回チェックは差分を出しようがないため、件数のみ知らせる
      if (results.length > 0) {
        if (shouldNotify) {
          const msg = `🏀 体育館空き状況監視システム\n\n初回チェックで${results.length}件の空き枠を検出しました。\n\n📊 ダッシュボードで確認: ${DASHBOARD_URL}`;
          await sendLineMessage(msg);
          writeLog(`[${siteConfig.id}] 初回チェック・通知送信完了`);
        } else {
          writeLog(`[${siteConfig.id}] 初回チェック・通知対象外のため通知せず`);
        }
        historyEvent = buildDiffHistoryEvent(siteConfig, results, []);
      } else {
        writeLog(`[${siteConfig.id}] 初回チェック・空きなし`);
      }
    } else {
      const { added, removed } = diffResults(previous, results);
      if (added.length === 0 && removed.length === 0) {
        writeLog(`[${siteConfig.id}] 前回と同じため通知せず`);
      } else {
        if (shouldNotify) {
          await sendLineMessage(buildDiffMessage());
          writeLog(`[${siteConfig.id}] 通知送信完了(追加${added.length}件/削除${removed.length}件)`);
        } else {
          writeLog(`[${siteConfig.id}] 差分あり(追加${added.length}件/削除${removed.length}件)だが通知対象外のため通知せず`);
        }
        historyEvent = buildDiffHistoryEvent(siteConfig, added, removed);
      }
    }

    saveLastResults(siteConfig.id, results);
  } catch (err) {
    error = err.message;
    writeLog(`[${siteConfig.id}] エラー発生: ${err.message}`);
    // 通知対象(桶川)のみLINEへ誘導。他施設のエラーはダッシュボード・履歴でのみ確認する
    if (siteConfig.id === NOTIFY_SITE_ID) {
      await sendLineMessage(`⚠️【システムエラー】${siteConfig.name}\n${err.message}\n\n📊 ダッシュボードで確認: ${DASHBOARD_URL}`);
    }
    historyEvent = buildErrorHistoryEvent(siteConfig, err.message);
  }
  writeLog(`=== [${siteConfig.id}] 処理終了 ===`);

  return { id: siteConfig.id, name: siteConfig.name, checkedAt: dayjs().format(), error, results, historyEvent };
}

async function main() {
  cleanOldLogs();

  const previous = loadDashboardData();
  const prevById = new Map((previous?.sites || []).map(s => [s.id, s]));

  const summaries = [];
  const historyEvents = [];
  // サイトごとに直列実行（同時多重アクセスによる相手サーバーへの負荷を避けるため）
  for (const siteConfig of sites) {
    const { historyEvent, ...summary } = await checkOneSite(siteConfig);
    if (historyEvent) historyEvents.push(historyEvent);

    if (summary.error && prevById.has(siteConfig.id)) {
      // 今回のチェックが失敗した場合、ダッシュボード表示は前回の正常な結果を維持する
      summaries.push({ ...prevById.get(siteConfig.id), error: summary.error, lastErrorAt: summary.checkedAt });
    } else {
      summaries.push(summary);
    }
  }

  writeDashboardData(summaries);
  appendHistoryEntries(historyEvents);
}

main();
