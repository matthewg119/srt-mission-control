// The scraper lane. Drop a CSV in #srt-scraper and it asks which of two jobs you want.
//
//   1️⃣ filter and verify   the seven checks, clean.csv + junk.csv, then MillionVerifier
//   2️⃣ score first          rank the companies on how visible they already are, cut the dominant
//                            ones, hand the rest to Apollo
//
// Workflow A replaces running `apollo_prefilter.py` on the Desktop. Same six checks in the same
// order, with two changes that only make sense once it lives in the app: dedup is a live query
// against `outreach_prospects` instead of a hand-exported `crm_hashes.txt` that goes stale the day
// it is written, and the survivors go to MillionVerifier without anybody uploading anything.
//
// ‼️ THE STAGE MACHINE IS THE POINT, NOT DECORATION. A batch walks
// awaiting_workflow -> (parsing -> mx -> filtered -> verifying -> done)
//                   or (scoring -> auditing -> scored -> awaiting_apollo_export),
// and every stage is re-enterable, because the slow steps outlive a serverless invocation in three
// different ways: the MX sweep is thousands of our own DNS lookups, MillionVerifier runs on
// somebody else's queue for minutes to hours, and DataForSEO's standard queue takes about five
// minutes per wave. A design that tried any of them in one request would fail by truncating (see
// store.ts) or by blocking a function for an hour. `advanceBatch` is called both from the drop, so
// a small file finishes in one shot, and from the 5-minute cron, so a big one finishes at all.
//
// ‼️ EVERY GATE IS UNCONDITIONAL, THE PICKER INCLUDED. No thresholds and no auto-detection: a gate
// that only fires on the ambiguous case is a tripwire, not a review step. That is the same call
// Matthew made when the MillionVerifier size threshold came out on 2026-08-27.

import { waitUntil } from "@vercel/functions";
import { slack } from "@/lib/slack-bot";
import { parseCsv, toCsv } from "./csv";
import { supabaseAdmin } from "@/lib/db";
import { filterRows } from "./filter";
import { hasMx } from "./mx";
import { crawlSite } from "@/lib/email-scrape";
import { checkMany } from "@/lib/outreach/suppression";
import { DEFAULT_VERTICAL, icpFor, knownVerticals, resolveVertical } from "./icp";
import { campaignFor, crmSourceFor, verticalDef, verticalSlugs } from "./verticals";
import {
  fromCsv,
  funnelLines,
  startRun,
  fromDataForSeo,
  storeRawLeads,
  type CsvColumns,
  type RawLeadInput,
} from "./pull";
import {
  QUALIFY_CHUNK,
  dropReviewLines,
  groupDrops,
  qualifyChunk,
  QUALIFY_MODEL,
} from "./qualify";
import { enrichLines, enrichOne, summarize, type EnrichAttempt, type EnrichResult } from "./enrich";
import {
  applyVerification,
  bindRunToBatch,
  dropReasons,
  applyFreeRejects,
  dropCrossRunDuplicates,
  dropWebsiteless,
  droppedRows,
  funnelFor,
  getRun,
  heldBackRows,
  pendingCatchall,
  pendingEnrich,
  pendingQualify,
  pendingSuppression,
  qualifyTally,
  tierTally,
  applyFreeRules,
  recordCallList,
  sweepCallListGap,
  recordCatchallRecheck,
  recordEnrichment,
  recordSuppression,
  resolvePermutations,
  recordHandoff,
  sendableRows,
  setOwnerName,
  unverifiedEmails,
  updateRun,
  writeVerdicts,
  type FreeRejectKind,
} from "./listprep";
import {
  columnVerdict,
  emailDomain,
  isDisposableDomain,
  resolveCityColumn,
  resolveStateColumn,
  resolveCompanyColumn,
  resolveEmailColumn,
  resolveWebsiteColumn,
} from "./rules";
import { allKeys, countTruncatedNames, dedupeColumns, isKeyActive, splitDuplicates } from "./dedup";
import { mailProviderOf, resolveMxBatch } from "./mx";
import { lookupOwner as nppesOwner } from "./nppes";
import {
  DFS_CATEGORIES,
  MAPS_GRAMMAR,
  MAPS_LIMIT_DEFAULT,
  MAPS_OFFSET_MAX,
  MAPS_PAGE_MAX,
  MAPS_RADIUS_KM_DEFAULT,
  locationNameOf,
  laneHelp,
  parseNextMetroCommand,
  type NextMetroCommand,
  looksLikeMapsCommand,
  parseMapsCommand,
  parseNaturalPull,
  unwrapCodeText,
  type MapsCommand,
} from "./maps-command";
import { categoriesKey, cellKey, childrenOf, type Cell } from "./cells";
import {
  CELL_BUDGET_DEFAULT,
  PROBE_BATCH_DEFAULT,
  cellPullCommand,
  nextCellAction,
  parseCellsCommand,
  stateProgress,
} from "./coverage";
import { bumpCellTotal, cellRows, cellsMissingState, insertCells, setCellState, type MeasuredCell } from "./cell-store";
// The auto-planner. Split the way maps-command.ts and lane.ts are: the arithmetic is pure and
// provable offline by scripts/_probe-pull-plan.ts, the storage is not, and this file is the Slack
// side of both.
import {
  PLAN_MAX_MEASURES,
  PLAN_MEASURE_BUDGET,
  PULL_BUDGET_GRAMMAR,
  expandBudget,
  parsePullBudgetCommand,
  planCardLines,
  planPull,
  type PullBudgetCommand,
} from "./pull-plan";
import {
  addPlanSpend,
  approvePlan,
  cancelPlan,
  claimNextStep,
  createPlan,
  finishStep,
  getPlan,
  insertSteps,
  livePlan,
  planByApprovalTs,
  planProgress,
  planSteps,
  recordMetroCircle,
  updatePlan,
  walkablePlans,
  type PlanRowDb,
  type PlanStepRowDb,
} from "./pull-plan-store";
// ‼️ THE PLAN READS THE SAME FUNCTIONS /dashboard/territory DOES, rather than a second query written
// for the Slack path. A card saying "240 left in Dallas" and a page saying something else is the
// failure this import prevents by construction.
import { SENDING, metroCircleRows, metroCircles, metroPlan, metroRows } from "./territory";
// The default source. Its endpoint is synchronous, so this half needs no webhook at all.
import { isConfigured as dfsPlacesConfigured, searchListings, type DfsListing } from "@/lib/dataforseo-places";
// The listings endpoint honours a coordinate and silently ignores a name, so this is not optional.
// reverseGeocode goes the other way, and exists only so the coverage card can report by state.
import { geocodeMetro, reverseGeocode } from "@/lib/geocode";
// The async submit. The transport already existed and is not rebuilt: the 4️⃣ door is the caller
// it never had.
import { submitMapsSearch } from "@/lib/outscraper";
import {
  activeCellProbe,
  activeMapsPull,
  mapsPullHistory,
  addScoreCost,
  allRows,
  applyMvResults,
  applyMx,
  applyGbpTaskIds,
  applyOptimizationScores,
  applyScores,
  applyTaskIds,
  auditableRows,
  batchByGateTs,
  batchByThreadTs,
  countByVerdict,
  countPending,
  countScorable,
  createBatch,
  getBatch,
  insertCompanyRows,
  insertRows,
  junkBreakdown,
  knownProspectEmails,
  latestBatch,
  loadKnownKeys,
  recordSeen,
  markAuditExhausted,
  markQueuedForApollo,
  pendingDomains,
  rowsByVerdict,
  unscoredRows,
  updateBatch,
  type BatchRow,
  type OptimizationWrite,
  type ScoreWrite,
  type StoredRow,
  type Workflow,
} from "./store";
import {
  buildApolloTargetsCsv,
  buildCleanCsv,
  buildDuplicatesCsv,
  buildJunkCsv,
  buildNewCsv,
  buildScoredCsv,
  buildVerifiedCsv,
  formatBreakdown,
  formatDedupeSplit,
  formatCutoffEcho,
  formatCutoffRefusal,
  formatGeoDrop,
  formatLatePick,
  formatMvSummary,
  formatPickRewind,
  formatCutoffCard,
  formatScoreSummary,
  type ScoredCsvRow,
  formatWorkflowPicker,
} from "./report";
import {
  downloadResult,
  fileInfo,
  isConfigured as mvConfigured,
  parseResultLines,
  uploadEmails,
  type MvFileInfo,
} from "./millionverifier";
import {
  accountRefusalHint,
  DataForSeoAccountError,
  BUSINESS_COST_USD,
  getGbpInfoTask,
  getTask,
  isConfigured as dfsConfigured,
  maxQueriesPerBatch,
  postGbpInfoTasks,
  postTasks,
  TASKS_PER_POST,
} from "./dataforseo";
import {
  buildProfileKeyword,
  countGaps,
  extractFirstH1,
  extractGbpSerpFacts,
  OPTIMIZATION_KEY_ORDER,
  presenceScore,
  readProfileUrl,
  readStoredComponents,
  sortByPresence,
  scoreOptimization,
  type GbpSerpFacts,
  type LandingPageFacts,
  type OptimizationKey,
} from "./gbp-audit";
import { researchWebsite, SiteFetchError } from "@/lib/audit-engine/site-research";
import { canonicalStateName, describeLocation, locationVerdict } from "./geo";
import {
  applyCutoff,
  buildScoreQuery,
  captionTemplate,
  CUTOFF_GRAMMAR,
  parseCutoff,
  scoreSerp,
  type CutoffIntent,
  type ScoredRow,
} from "./score";

const CSV_MIME = "text/csv";

/** Slack can hold a 1GB file. This lane cannot, and a huge drop is nearly always a wrong file. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ROWS = 50000;

/** How long one invocation may spend on a sweep before parking the rest for the next tick. */
const MX_BUDGET_MS = 200_000;

/** The reaction names Slack sends for number keycaps. Same map drop-studio.ts uses. */
const KEYCAPS: Record<string, number> = { one: 1, two: 2, three: 3 };

/** 1️⃣ / 2️⃣ / 3️⃣ on the cutoff card, as a percentage of the file to KEEP off the bottom. */
const CUTOFF_PRESETS: Record<number, number> = { 1: 30, 2: 50, 3: 70 };

/**
 * Which keycap on the PICKER means which workflow.
 *
 * ‼️ THIS TABLE EXISTS BECAUSE THE DISPATCH USED TO BE `keycap === 1 ? "filter" : "score"`, IN
 * FOUR PLACES, AND EVERY ONE FELL THROUGH TO SCORE. With two arms that was correct. With three it
 * is a way to spend money: a 3️⃣ that fell through would insert company rows and buy a DataForSEO
 * SERP for every one of them, with no error anywhere and a thread that reads as though the right
 * thing happened. A missing keycap must be an absent entry here, never a default branch.
 *
 * `_probe-scraper.ts` asserts PICK[3] === "listprep" for exactly that reason.
 */
const PICK: Record<number, Workflow> = { 1: "filter", 2: "score", 3: "listprep" };

export function scraperChannel(): string {
  return process.env.SLACK_SCRAPER_CHANNEL || "";
}

interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  filetype?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
}

function isCsv(f: SlackFile): boolean {
  const name = f.name ?? "";
  const mime = f.mimetype ?? "";
  return /\.csv$/i.test(name) || f.filetype === "csv" || mime === "text/csv" || mime === "application/csv";
}

async function say(
  batch: Pick<BatchRow, "slack_channel_id" | "slack_thread_ts">,
  text: string
): Promise<string | null> {
  const res = batch.slack_thread_ts
    ? await slack.postThreadReply(batch.slack_channel_id, batch.slack_thread_ts, text)
    : await slack.postMessage(batch.slack_channel_id, text);
  const ts = (res as { ok?: boolean; ts?: string }).ts;
  return typeof ts === "string" ? ts : null;
}

/**
 * Upload a generated CSV into the batch's thread.
 *
 * ‼️ `slack.uploadFile` RETURNS `{ok:false}`, IT DOES NOT THROW, and the share silently no-ops if
 * the bot is not a member even when the call reports ok. Same trap the webinar deck records. So
 * the join is unconditional and idempotent, and a failure is NAMED in the thread rather than
 * leaving a confident summary with no file under it.
 */
async function uploadCsv(batch: BatchRow, fileName: string, body: string): Promise<boolean> {
  await slack.joinChannel(batch.slack_channel_id);
  const res = await slack.uploadFile(
    batch.slack_channel_id,
    fileName,
    Buffer.from(body, "utf8"),
    CSV_MIME,
    batch.slack_thread_ts ?? undefined
  );
  const ok = (res as { ok?: boolean }).ok === true;
  if (!ok) {
    console.error("[scraper] uploadFile failed:", fileName, JSON.stringify(res));
    await say(
      batch,
      ":warning: Could not upload `" + fileName + "`: " +
        JSON.stringify((res as { error?: string }).error ?? res)
    );
  }
  return ok;
}

async function fail(batch: BatchRow, message: string): Promise<void> {
  console.error("[scraper] batch", batch.id, "failed:", message);
  await updateBatch(batch.id, { status: "error", error: message });
  await say(batch, ":x: " + message);
}

/**
 * A WRONG PICK, NOT A FAILED BATCH. Puts the batch back at the picker instead of killing it.
 *
 * ‼️ ONLY LEGAL BEFORE THE FIRST ROW IS INSERTED, AND THE REASON IS `ignoreDuplicates`. Both
 * inserters upsert on (batch_id, row_index) ignoring conflicts, so a rewind taken AFTER an insert
 * lets the other workflow's insert be silently DROPPED: workflow 1 would then sweep MX over company
 * rows carrying a null domain and publish a clean.csv of nothing, with no error anywhere. Every
 * other `fail()` in this file is at or past that line and stays terminal.
 *
 * ‼️ A REWIND NEEDS A CARD TO REWIND *TO*. The Apollo-export child batch (handleThreadedCsv)
 * is born with workflow 'filter' and NO picker: its thread already chose, and scoring an export of
 * contacts that were already scored is meaningless. A null `workflow_pick_ts` degrades to fail()
 * structurally, rather than by remembering to check parent_batch_id at each call site.
 *
 * ‼️ IT DOES NOT TOUCH `dedupe_ran_at`, `dedupe_dupe_indexes` OR `scraper_seen`. The drop
 * already recorded every new row in the ledger. Clearing the split would make the next
 * advanceBatch re-dedupe the file against the keys THIS BATCH JUST WROTE, report a near-total
 * duplicate count, and land in beginScoreWorkflow's `keep.length === 0` arm with a reason that is
 * a lie.
 */
async function rewindPick(
  batch: BatchRow,
  input: { reason: string; runnable: Array<{ workflow: Workflow; columns: Record<string, string> }> }
): Promise<void> {
  if (!batch.workflow_pick_ts) return fail(batch, input.reason);

  console.warn("[scraper] batch", batch.id, "rewound to the picker:", input.reason);

  // `error` is CLEARED. This is not an obstacle to work around, it is the same question being
  // asked again, and a stored error under a live picker would make `status` lie about both.
  await updateBatch(batch.id, { status: "awaiting_workflow", workflow: null, error: null });
  await say(batch, formatPickRewind(input));
}

/**
 * Re-read the dropped file.
 *
 * The drop stores headers and a file id and nothing else, because the column requirements belong to
 * a workflow that has not been chosen yet. Re-downloading on the pick costs one Slack call; the
 * alternative is inserting 50k rows for a workflow that may never be chosen, and it keeps
 * workflow A's body identical to what the 71-check probe already proves faithful to the Python.
 */
async function reloadCsv(batch: BatchRow): Promise<ReturnType<typeof parseCsv>> {
  if (!batch.slack_file_id) throw new Error("this batch has no Slack file id to re-read");
  const info = (await slack.filesInfo(batch.slack_file_id)) as {
    ok?: boolean;
    file?: SlackFile;
    error?: string;
  };
  const file = info.file;
  const url = file?.url_private_download ?? file?.url_private;
  if (!url) throw new Error("Slack would not give me that file again: " + (info.error ?? "no URL"));
  const buffer = await slack.downloadFile(url);
  return parseCsv(buffer.toString("utf8"));
}

// ── the drop ────────────────────────────────────────────────────────────────────────────────────

export interface ScraperEvent {
  channel: string;
  text: string;
  messageTs: string;
  threadTs: string | null;
  files: SlackFile[];
}

/**
 * Everything this channel does. Returns false when the message was not for it, so the caller can
 * fall through to the general assistant rather than this lane swallowing the channel.
 */
export async function handleScraperEvent(event: ScraperEvent): Promise<boolean> {
  const csvs = event.files.filter(isCsv);
  const inThread = Boolean(event.threadTs) && event.threadTs !== event.messageTs;

  // ‼️ A TOP-LEVEL DROP IS NEW; A THREADED DROP BELONGS TO ITS BATCH. Never guess. A CSV replied
  // into a thread that already has a batch is that batch's Apollo export, not a second job, and
  // starting a new batch for it would put a second picker under a workflow already in flight.
  if (csvs.length > 0 && inThread) {
    return handleThreadedCsv(event, csvs[0]);
  }

  if (csvs.length > 0) {
    for (const file of csvs) await startBatch(event, file);
    return true;
  }

  // Free text inside a thread is a cutoff instruction when that thread is waiting for one.
  if (inThread && event.text.trim()) {
    const handled = await handleThreadText(event);
    if (handled) return true;
  }

  // ‼️ A NEW TOP-LEVEL COMMAND, AND RETURNING true SWALLOWS THE MESSAGE FROM THE GENERAL
  // ASSISTANT. So the anchor has to be unambiguous against ordinary chat: looksLikeMapsCommand only
  // fires on a message starting with "pull maps", and anything that starts that way and is then
  // malformed gets the grammar back rather than a guess. Returning false here instead would send
  // "pull maps ..." to the chat assistant, which would answer it conversationally and buy nothing.
  // ‼️ HELP COMES FROM THE LANE, NOT THE ASSISTANT. Asked "workflows" on 2026-09-27 the general
  // assistant answered "I don't have a pull maps or lead scrape workflow", which was honest and
  // wrong: it cannot see this channel's features. A command surface has to describe itself.
  if (/^\s*(help|workflows?|commands?|\?)\s*$/i.test(unwrapCodeText(event.text))) {
    await slack.postMessage(event.channel, laneHelp());
    return true;
  }

  // ‼️ THE PLAN COMMANDS COME BEFORE parseNaturalPull, AND THE ORDER IS LOAD-BEARING RATHER THAN
  // TIDY. `parseNaturalPull` fires on the word "pull" next to a known vertical and then looks for a
  // city; `pull 2000 medspa` has no city, so it would be answered with "I can tell you want medspa
  // leads, but not from where" and the plan command would never be reachable. Naming WHERE is the
  // one thing this command exists not to make a person do.
  {
    const text = unwrapCodeText(event.text);

    const stop = /^\s*(?:stop|cancel)\s+plan(?:\s+([a-z]+))?\s*$/i.exec(text);
    if (stop) {
      const asked = (stop[1] ?? "").toLowerCase();
      const vertical = knownVerticals().includes(asked) ? asked : null;
      if (!vertical) {
        await slack.postMessage(
          event.channel,
          ":no_entry: which vertical. `stop plan " + knownVerticals().join("` or `stop plan ") + "`."
        );
        return true;
      }
      await postPlanStopped(event.channel, vertical);
      return true;
    }

    const status = /^\s*plan(?:\s+status)?(?:\s+([a-z]+))?\s*$/i.exec(text);
    if (status) {
      const asked = (status[1] ?? "").toLowerCase();
      const vertical = knownVerticals().includes(asked) ? asked : null;
      if (!vertical) {
        await slack.postMessage(
          event.channel,
          "Which vertical. `plan status " + knownVerticals().join("` or `plan status ") + "`."
        );
        return true;
      }
      await postPlanStatus(event.channel, vertical);
      return true;
    }

    // `call list sync`: reconcile every pulled call-route lead against the CRM, across all runs.
    // A read and an insert of what is missing. It spends nothing, so it has no card and no gate.
    const sync = /^(?:call\s*list\s*sync|sync\s*call\s*list)(?:\s+([a-z]+))?\s*$/i.exec(text);
    if (sync) {
      const asked = (sync[1] ?? "").toLowerCase();
      const verticals = knownVerticals().includes(asked) ? [asked] : knownVerticals();
      await postCallListSync(event.channel, verticals);
      return true;
    }

    const budget = parsePullBudgetCommand(event.text, knownVerticals());
    if (budget) {
      if (!budget.ok) {
        await slack.postMessage(
          event.channel,
          [":no_entry: " + budget.reason, "", PULL_BUDGET_GRAMMAR].join("\n")
        );
        return true;
      }
      await beginPullPlan(event, budget.command);
      return true;
    }
  }

  // A plain-English ask becomes the same estimate card, which is what makes guessing safe: it
  // shows back everything it inferred and buys nothing until somebody reacts.
  {
    const natural = parseNaturalPull(event.text);
    if (natural) {
      if (!natural.ok) {
        await slack.postMessage(event.channel, [":no_entry: " + natural.reason, "", MAPS_GRAMMAR].join("\n"));
        return true;
      }
      await beginMapsPull(event, natural.command);
      return true;
    }
  }

  // ‼️ THE QUEUE FORM IS TRIED BEFORE THE EXPLICIT ONE, because `pull maps medspa` with no metro is
  // not a malformed explicit command, it is a different command. parseNextMetroCommand returns null
  // for anything carrying a metro, so the two cannot both claim a message.
  {
    const queued = parseNextMetroCommand(event.text);
    if (queued) {
      if (!queued.ok) {
        await slack.postMessage(event.channel, [":no_entry: " + queued.reason, "", MAPS_GRAMMAR].join("\n"));
        return true;
      }
      await startNextCell(event, queued.command);
      return true;
    }
  }

  // `cells <vertical>`: measure circles. A different purchase from a pull, so a different card.
  {
    const cells = parseCellsCommand(unwrapCodeText(event.text));
    if (cells) {
      if (!cells.ok) {
        await slack.postMessage(event.channel, ":no_entry: " + cells.reason);
        return true;
      }
      await beginCellProbe(event, cells.command.vertical, cells.command.probeBatch);
      return true;
    }
  }

  // `coverage`, and `metros` kept as an alias because that is what the muscle memory types.
  if (/^\s*(coverage|metros?|cells)\s*(medspa|dentist)?\s*$/i.test(unwrapCodeText(event.text))) {
    await postCoverage(event.channel, unwrapCodeText(event.text));
    return true;
  }

  if (looksLikeMapsCommand(event.text)) {
    const parsed = parseMapsCommand(event.text);
    if (!parsed.ok) {
      await slack.postMessage(event.channel, [":no_entry: " + parsed.reason, "", MAPS_GRAMMAR].join("\n"));
      return true;
    }
    await beginMapsPull(event, parsed.command);
    return true;
  }

  if (/^\s*status\s*$/i.test(event.text)) {
    await reportStatus(event.channel);
    return true;
  }

  return false;
}

async function reportStatus(channel: string): Promise<void> {
  const batch = await latestBatch(channel);
  if (!batch) {
    await slack.postMessage(channel, "No batch has run in this channel yet. Drop a CSV here.");
    return;
  }
  const header =
    "*" + (batch.file_name ?? "last batch") + "*, status `" + batch.status + "`" +
    (batch.workflow ? ", workflow `" + batch.workflow + "`" : "");

  // ‼️ A LISTPREP BATCH OWNS NO `scraper_rows`, so the three counts below are all zero for it and
  // `status` would report a finished 900-lead run as having done nothing. Its numbers live on the
  // pipeline run instead.
  //
  // ‼️ AND A mapspull BATCH IS THE SAME CASE, which this test missed until 2026-09-28. A Maps pull
  // keeps its own workflow name for its whole life (that name is how `mapsPullHistory` finds it) while
  // travelling the listprep road from `qualifying` onward, so it owns a list_pipeline_run and no
  // scraper_rows either. `status` on a live 500-lead Dallas pull printed rows 0, clean 0, junk 0.
  let lines: string[];
  if ((batch.workflow === "listprep" || batch.workflow === "mapspull") && batch.list_run_id) {
    lines = [header, "```", ...funnelLines(await funnelFor(batch.list_run_id)), "```"];
  } else {
    const pending = await countPending(batch.id);
    const clean = await countByVerdict(batch.id, "clean");
    const junk = await countByVerdict(batch.id, "junk");
    lines = [
      header,
      "```",
      "rows      " + batch.total_rows,
      "clean     " + clean,
      "junk      " + junk,
      "pending   " + pending,
      "```",
    ];
  }
  if (batch.mv_status) lines.push("MillionVerifier: `" + batch.mv_status + "`");
  if (Number(batch.score_cost_usd ?? 0) > 0) {
    lines.push("DataForSEO spend: $" + Number(batch.score_cost_usd).toFixed(4));
  }
  if (batch.error) lines.push(":x: " + batch.error);
  await slack.postMessage(channel, lines.join("\n"));
}

/**
 * A top-level CSV drop. Reads the file and asks which workflow. It does NOT start one.
 *
 * ‼️ NO COLUMN IS RESOLVED AS A GATE HERE AND NO ROW IS INSERTED. Column requirements are per
 * workflow and are checked AFTER the pick, or a company list dies at the drop on "no email column"
 * before anybody can choose 2️⃣. The resolvers still run, but only so the card can SAY what it sees.
 */
async function startBatch(event: ScraperEvent, file: SlackFile): Promise<void> {
  const threadTs = event.threadTs ?? event.messageTs;
  const caption = event.text.trim();
  const batch = await createBatch({
    channel: event.channel,
    threadTs,
    fileId: file.id ?? null,
    fileName: file.name ?? null,
    status: "awaiting_workflow",
    batchLabel: caption || null,
    scoreQueryTemplate: captionTemplate(caption),
  });

  await say(batch, "Reading `" + (file.name ?? "the file") + "`...");

  try {
    if ((file.size ?? 0) > MAX_FILE_BYTES) {
      return fail(
        batch,
        "That file is " + Math.round((file.size ?? 0) / 1048576) + "MB. The cap is 25MB. Split the export."
      );
    }

    const url = file.url_private_download ?? file.url_private;
    if (!url) return fail(batch, "Slack gave no download URL for that file.");

    const buffer = await slack.downloadFile(url);
    const parsed = parseCsv(buffer.toString("utf8"));

    if (parsed.headers.length === 0) return fail(batch, "That file has no header row.");
    if (parsed.rows.length === 0) return fail(batch, "That file has headers and no rows.");
    if (parsed.rows.length > MAX_ROWS) {
      return fail(batch, parsed.rows.length + " rows. The cap is " + MAX_ROWS + ". Split the export.");
    }

    await updateBatch(batch.id, { total_rows: parsed.rows.length, headers: parsed.headers });

    const deduped = (await getBatch(batch.id)) ?? batch;
    await runDedupe(deduped, parsed);

    const fresh = (await getBatch(batch.id)) ?? deduped;
    await postWorkflowPicker(fresh, parsed.headers);
  } catch (e) {
    await fail(batch, (e as Error).message);
  }
}

/**
 * The split, before anybody picks anything.
 *
 * ‼️ THIS RUNS AT THE DROP AND NOT INSIDE A WORKFLOW, which is the whole point. Deduping after the
 * pick meant workflow 1 caught repeats on email alone and workflow 2 caught none at all, so a
 * company scored last week had a second DataForSEO SERP bought for it before anybody saw a number.
 * Nothing downstream can un-spend that.
 *
 * ‼️ NO COLUMN IS A GATE HERE. Reading the website / phone / email headers is a READ, exactly like
 * the picker's column preview: a file carrying none of them reports "all new" and reaches the
 * picker unchanged. Column REQUIREMENTS still belong to the workflow that needs them.
 *
 * Guarded on `dedupe_ran_at` the way every other post in this lane is guarded on its own column, so
 * a cron re-entry on `awaiting_workflow` re-reads one row and uploads nothing twice.
 */
async function runDedupe(batch: BatchRow, parsed: ReturnType<typeof parseCsv>): Promise<void> {
  if (batch.dedupe_ran_at) return;

  const cols = dedupeColumns(parsed.headers);
  const known = await loadKnownKeys(allKeys(parsed.rows, cols));
  const { fresh, dupes, keyless } = splitDuplicates({ rows: parsed.rows, cols, known });

  await say(
    batch,
    formatDedupeSplit({
      fileName: batch.file_name,
      total: parsed.rows.length,
      dupes,
      newCount: fresh.length,
      keyless,
      // ‼️ ONLY WHEN THE NAME IS ACTUALLY A KEY. A cut-off company name cannot hurt a match rule
      // that never reads the company name, and an alarm about it would be noise pointing at
      // nothing.
      truncatedNames: isKeyActive("companyCity") ? countTruncatedNames(parsed.rows, cols.company) : 0,
      // The card names the columns the keys were READ FROM, so an inactive key must not appear
      // there: it would claim a column was consulted when nothing looked at it.
      keyColumns: {
        website: isKeyActive("domain") ? cols.website : null,
        phone: isKeyActive("phone") ? cols.phone : null,
        email: isKeyActive("email") ? cols.email : null,
        company: isKeyActive("companyCity") ? cols.company : null,
        city: isKeyActive("companyCity") ? cols.city : null,
      },
    })
  );

  if (dupes.length > 0) {
    await uploadCsv(batch, "duplicates.csv", buildDuplicatesCsv(parsed.headers, dupes));
  }
  if (fresh.length > 0) {
    await uploadCsv(batch, "new.csv", buildNewCsv(parsed.headers, fresh));
  }

  // ‼️ RECORDED AFTER THE UPLOAD, NEVER BEFORE. A crash between the two leaves the ledger short and
  // these rows come back as new on the next drop, which is the direction this is allowed to fail
  // in. Recording first and then failing to post would bury leads that were never delivered
  // anywhere at all.
  await recordSeen(batch.id, fresh);

  await updateBatch(batch.id, {
    dedupe_dupe_indexes: dupes.map((d) => d.rowIndex),
    dedupe_dupe_count: dupes.length,
    dedupe_new_count: fresh.length,
    dedupe_ran_at: new Date().toISOString(),
  });
}

/**
 * The rows the drop already matched, as indexes into the original file.
 *
 * ‼️ INDEXES, NOT A SHORTENED ARRAY. `scraper_rows.row_index` is documented as the index into the
 * file as dropped, and re-slicing `parsed.rows` would renumber every row and quietly break the one
 * property that lets a row be found in the original file weeks later.
 */
function skipIndexesOf(batch: BatchRow): ReadonlySet<number> {
  return new Set(batch.dedupe_dupe_indexes ?? []);
}

/** Guarded on `workflow_pick_ts`, so a cron re-entry re-reads one row and posts nothing. */
async function postWorkflowPicker(batch: BatchRow, headers: string[]): Promise<void> {
  if (batch.workflow_pick_ts) return;
  const ts = await say(
    batch,
    formatWorkflowPicker({
      fileName: batch.file_name,
      totalRows: batch.total_rows,
      emailColumn: resolveEmailColumn(headers),
      companyColumn: resolveCompanyColumn(headers),
      cityColumn: resolveCityColumn(headers),
      websiteColumn: resolveWebsiteColumn(headers),
      headers,
      vertical: resolveVertical(batch.batch_label),
      duplicateCount: batch.dedupe_dupe_count,
      newCount: batch.dedupe_new_count,
    })
  );
  await updateBatch(batch.id, { workflow_pick_ts: ts });
}

/**
 * A CSV replied into a thread that already has a batch.
 *
 * The only thing that can legitimately be is the Apollo export for a batch parked at
 * `awaiting_apollo_export`. Anything else says so and does nothing, because guessing here starts a
 * job against the wrong file.
 */
async function handleThreadedCsv(event: ScraperEvent, file: SlackFile): Promise<boolean> {
  const threadTs = event.threadTs as string;
  const parent = await batchByThreadTs(event.channel, threadTs);
  if (!parent) return false;

  if (parent.status !== "awaiting_apollo_export") {
    await say(
      parent,
      "That CSV landed in a thread whose batch is at `" + parent.status + "`, so I left it alone. " +
        "An Apollo export belongs in a thread waiting for one; a new list belongs at the top level of the channel."
    );
    return true;
  }

  await updateBatch(parent.id, { apollo_export_file_id: file.id ?? null, status: "done" });

  // ‼️ A CHILD BATCH, NOT A REUSE OF THE PARENT'S ROWS. `scraper_rows` is keyed
  // (batch_id, row_index) and the Apollo export's indices collide with the scored companies', so
  // reusing the row would either overwrite the score audit trail or need an offset nobody could
  // read later. Two rows in the table, one thread on screen.
  const child = await createBatch({
    channel: event.channel,
    threadTs,
    fileId: file.id ?? null,
    fileName: file.name ?? null,
    status: "awaiting_workflow",
    workflow: "filter",
    batchLabel: parent.batch_label,
    parentBatchId: parent.id,
  });

  await say(child, "Apollo export received. Filtering it now, no picker: this thread already chose.");

  try {
    const url = file.url_private_download ?? file.url_private;
    if (!url) {
      await fail(child, "Slack gave no download URL for that file.");
      return true;
    }

    const buffer = await slack.downloadFile(url);
    const parsed = parseCsv(buffer.toString("utf8"));
    if (parsed.headers.length === 0) {
      await fail(child, "That file has no header row.");
      return true;
    }
    if (parsed.rows.length === 0) {
      await fail(child, "That file has headers and no rows.");
      return true;
    }
    if (parsed.rows.length > MAX_ROWS) {
      await fail(child, parsed.rows.length + " rows. The cap is " + MAX_ROWS + ". Split the export.");
      return true;
    }

    await updateBatch(child.id, { total_rows: parsed.rows.length, headers: parsed.headers });
    const fresh = (await getBatch(child.id)) ?? child;
    await beginFilterWorkflow(fresh, parsed);
  } catch (e) {
    await fail(child, (e as Error).message);
  }
  return true;
}

// ── the two workflow entries ────────────────────────────────────────────────────────────────────

/**
 * 1️⃣ Filter and verify. This is the old `startBatch` tail, unchanged in behaviour.
 *
 * The email column is resolved HERE rather than at the drop, which is the whole point of the
 * picker: a company list must be able to reach 2️⃣ without dying on this check first.
 */
/**
 * Hand a parsed file to the workflow that was picked. THE ONLY PLACE THAT DISPATCHES ON WORKFLOW.
 *
 * ‼️ EXHAUSTIVE `switch`, WITH A `never` DEFAULT, AND BOTH HALVES EARN THEIR KEEP. The three call
 * sites used to each write `if (workflow === "filter") … else beginScoreWorkflow(…)`, so a fourth
 * arm would silently run the scoring workflow and BUY A SERP PER ROW. Routing every caller through
 * one function makes adding an arm a compile error in exactly one place instead of a billing
 * surprise in three.
 */
async function beginWorkflow(
  workflow: Workflow,
  batch: BatchRow,
  parsed: ReturnType<typeof parseCsv>
): Promise<void> {
  switch (workflow) {
    case "filter":
      return beginFilterWorkflow(batch, parsed);
    case "score":
      return beginScoreWorkflow(batch, parsed);
    case "listprep":
      return beginListPrepWorkflow(batch, parsed);
    case "mapspull":
      // ‼️ REACHING HERE IS A BUG, NOT A CASE TO HANDLE. This function's whole signature is "here is
      // a parsed CSV, run an arm on it", and a Maps pull has no CSV. It is started by
      // `beginMapsPull` from a typed command. Throwing names the mistake instead of quietly running
      // a paid arm against whatever file happened to be in the thread.
      throw new Error("mapspull is not started from a dropped file");
    case "mapsprobe":
      // Same reasoning as mapspull above, one step earlier: a measurement step has no file and is
      // started by the `cells` command. Naming the mistake beats running a paid arm on a stray file.
      throw new Error("mapsprobe is not started from a dropped file");
    default: {
      const _never: never = workflow;
      throw new Error("unhandled workflow: " + String(_never));
    }
  }
}

async function beginFilterWorkflow(batch: BatchRow, parsed: ReturnType<typeof parseCsv>): Promise<void> {
  const verdict = columnVerdict("filter", parsed.headers);
  if (verdict.kind !== "ok") {
    // Naming what WAS found is the difference between a message he can act on and the Python's
    // "Column 'email' not in CSV", which required opening the file to find out what to change.
    const reason =
      "No email column in that file, so there is nothing to filter. Headers found: " +
      parsed.headers.map((h) => "`" + h + "`").join(", ");
    // A file with no company column either is a file this lane cannot work at all, and THAT is
    // genuinely terminal. `columnVerdict` makes the split, so the rewind can never be offered on a
    // pick that would bounce off the same refusal. See its comment for why that is the bound.
    if (verdict.kind === "terminal") {
      return fail(batch, reason + " No other workflow can run on it either: :two: needs a company " +
        "column and :three: needs a company column and a website column.");
    }
    return rewindPick(batch, { reason, runnable: verdict.runnable });
  }
  const emailColumn = verdict.columns.email;

  const knownEmails = await knownProspectEmails();
  // The drop's verdicts, carried in by index. `already_in_crm` still runs underneath: that one asks
  // outreach_prospects, this one asks what this lane has pulled before, and they are not the same
  // question.
  const filtered = filterRows({
    rows: parsed.rows,
    emailColumn,
    knownEmails,
    skipIndexes: skipIndexesOf(batch),
  });

  await insertRows(batch.id, filtered.rows);
  await updateBatch(batch.id, {
    status: "mx",
    workflow: "filter",
    email_column: emailColumn,
    total_rows: parsed.rows.length,
    headers: parsed.headers,
  });

  const fresh = await getBatch(batch.id);
  if (fresh) await advanceBatch(fresh);
}

/**
 * 2️⃣ Score first.
 *
 * Company is required the way email is for workflow A: there is nothing to search for without it.
 * City and website are optional, and their ABSENCE is a "not measured" signal in score.ts rather
 * than a zero, which is why neither is checked here.
 */
async function beginScoreWorkflow(batch: BatchRow, parsed: ReturnType<typeof parseCsv>): Promise<void> {
  const verdict = columnVerdict("score", parsed.headers);
  if (verdict.kind !== "ok") {
    const reason =
      "No company column in that file, so there is nothing to score. Headers found: " +
      parsed.headers.map((h) => "`" + h + "`").join(", ");
    // Symmetric with beginFilterWorkflow, and the symmetry is the point: exactly one refusal in
    // each workflow is a WRONG PICK rather than a broken file, and it is the required-column one.
    if (verdict.kind === "terminal") {
      return fail(batch, reason + " There is no email column either, so :one: cannot run on it, " +
        "and :three: needs this same company column.");
    }
    return rewindPick(batch, { reason, runnable: verdict.runnable });
  }
  const companyColumn = verdict.columns.company;

  const cityColumn = resolveCityColumn(parsed.headers);
  const websiteColumn = resolveWebsiteColumn(parsed.headers);
  const stateColumn = resolveStateColumn(parsed.headers);

  // ‼️ THE UNITED STATES FILTER RUNS HERE, AT THE INSERT, NOT AT PUBLISH TIME. SRT does not sell
  // outside the US, so a clinic in Riga is not a low-priority lead, it is not a lead, and sending it
  // to the bottom of the file sends it to the APOLLO PILE - paying to reveal contacts at exactly the
  // businesses that must never be called. Filtering at the insert also means no SERP and no profile
  // lookup is ever BOUGHT for a row that was always going to be deleted, which is the same reasoning
  // that puts the MillionVerifier gate before the upload rather than after it.
  //
  // ‼️ DECIDED ON THE `state` / `city` CELLS OF THIS FILE, NEVER ON THE SEARCH RESULT. Those are
  // different questions and swapping them gets both wrong: a business with no Google profile at all
  // can still be in Florida, and a business with a perfect profile can be in Prague. See `geo.ts`.
  const cellsOf = (raw: Record<string, string>) => ({
    state: stateColumn ? raw[stateColumn] : null,
    city: cityColumn ? raw[cityColumn] : null,
  });
  // ‼️ THE DROP'S DUPLICATES COME OUT BEFORE THE GEO FILTER AND BEFORE THE INSERT, for exactly the
  // reason stated above about Riga: a row that never enters `scraper_rows` never gets a SERP posted
  // for it, and DataForSEO bills at task_post. Skipping at publish time would report the same
  // numbers having already spent the money.
  const skip = skipIndexesOf(batch);
  const located = parsed.rows
    .map((raw, rowIndex) => ({ raw, rowIndex, verdict: locationVerdict(cellsOf(raw)) }))
    .filter((r) => !skip.has(r.rowIndex));

  const foreign = located.filter((r) => r.verdict === "not_us");
  const unlocated = located.filter((r) => r.verdict === "unknown");
  const keep = located.filter((r) => r.verdict !== "not_us");

  if (keep.length === 0) {
    // ‼️ THIS STAYS `fail()`. The missing-column refusals above became rewinds; do NOT
    // generalise that to here, because neither arm of this one is a wrong pick. Every row already
    // seen: workflow 1 reads the SAME skip set and junks every row as `duplicate_prior_batch`, so
    // it is a slower way of saying exactly this. Every row outside the US: workflow 1 does not read
    // `state` or `city` at all, so it would filter foreign leads and then pay MillionVerifier per
    // address to verify businesses SRT must never call, which is the Riga failure the comment above
    // exists to prevent. Being before the insert is NECESSARY for a rewind and not sufficient.
    //
    // Which of the two emptied it, named. "Nothing to score" with the wrong reason attached sends
    // somebody to check the geo filter over a file that was simply a re-drop.
    const why =
      located.length === 0
        ? "Every one of those " + parsed.rows.length + " rows has been through this lane before, " +
          "so there is nothing new to score."
        : "Every one of those " + located.length + " new rows names a place outside the United " +
          "States, so there is nothing left to score.";
    return fail(batch, why + " Nothing was queued and nothing was spent.");
  }

  await insertCompanyRows(
    batch.id,
    keep.map((r) => ({
      rowIndex: r.rowIndex,
      raw: r.raw,
      company: (r.raw[companyColumn] ?? "").trim() || null,
      city: cityColumn ? (r.raw[cityColumn] ?? "").trim() || null : null,
      website: websiteColumn ? (r.raw[websiteColumn] ?? "").trim() || null : null,
    }))
  );

  await updateBatch(batch.id, {
    status: "scoring",
    workflow: "score",
    total_rows: keep.length,
    headers: parsed.headers,
  });

  // ‼️ THE NAMES GO IN THE THREAD, NOT JUST THE COUNT, exactly as `junk.csv` prints its reasons.
  // The one way this filter can be wrong is a genuinely American row whose export left the state
  // cell blank and wrote a bare city, and a bare count would hide that behind a plausible number.
  // The list is the mitigation; do not reduce it to a total.
  if (foreign.length > 0 || unlocated.length > 0) {
    await say(
      batch,
      formatGeoDrop(
        foreign.map((r) => ({
          company: (r.raw[companyColumn] ?? "").trim() || "(no company)",
          where: describeLocation(cellsOf(r.raw)),
        })),
        unlocated.length,
        keep.length
      )
    );
  }

  const missing: string[] = [];
  if (!cityColumn) missing.push("city");
  if (!websiteColumn) missing.push("website");
  if (missing.length) {
    // Stated at the start rather than discovered in the CSV, because it changes what the numbers
    // mean: those components leave the denominator for every row in the file.
    await say(
      batch,
      "No `" + missing.join("` and no `") + "` column in that file. Those components will read " +
        "*not measured* for every row rather than scoring zero, so the scores stay comparable."
    );
  }

  const fresh = await getBatch(batch.id);
  if (fresh) await advanceBatch(fresh);
}

// ── the stage machine ───────────────────────────────────────────────────────────────────────────

/**
 * Move one batch as far as it can go inside this invocation.
 *
 * Re-entrant and idempotent at every stage: whatever it did not finish is left in a state the next
 * call resumes from. It never throws at the caller; a failure lands on the row and in the thread.
 */
export async function advanceBatch(batch: BatchRow, deadline = Date.now() + MX_BUDGET_MS): Promise<void> {
  try {
    if (batch.status === "awaiting_workflow") {
      // ‼️ THE DEDUPE HAS TO BE CAUGHT UP BEFORE THE PICKER GOES OUT. A drop that died between the
      // parse and the split would otherwise get a picker reading "all new" with an empty skip set,
      // and workflow 2 would then buy a SERP for every row the ledger already knew. Guarded on
      // `dedupe_ran_at`, so this re-downloads the file only when the split genuinely never ran.
      if (!batch.dedupe_ran_at && batch.slack_file_id) {
        await runDedupe(batch, await reloadCsv(batch));
        batch = (await getBatch(batch.id)) ?? batch;
      }
      // The picker card is guarded too, so this only does work when the drop-time post failed.
      if (batch.headers) await postWorkflowPicker(batch, batch.headers);
      return;
    }

    if (batch.status === "parsing") {
      // A pick that died between the status write and the workflow entry, which is a real shape
      // here because the pick re-downloads the file from Slack. Without this arm the batch sits at
      // `parsing` forever with a picker nobody can react to twice, and NOTHING would ever say so.
      // Re-driving is safe: both inserters upsert with ignoreDuplicates on (batch_id, row_index).
      if (!batch.workflow) return;
      // ‼️ A FILELESS BATCH MUST NEVER REACH reloadCsv, WHICH THROWS, AND WHOSE CATCH IS TERMINAL.
      // A Maps pull is born at `awaiting_pull_approval` and never passes through `parsing`, so
      // arriving here means something moved it by hand. Refused by name rather than dying as an
      // uncaught throw that reads like a Slack outage.
      if (!batch.slack_file_id) {
        await fail(batch, "this batch has no dropped file to re-read, so `parsing` cannot mean anything for it.");
        return;
      }
      const parsed = await reloadCsv(batch);
      await beginWorkflow(batch.workflow, batch, parsed);
      // Every entry drives the rest of the machine itself, so this call is done.
      return;
    }

    if (batch.status === "scoring") {
      const done = await sweepScoring(batch, deadline);
      if (!done) return;
      batch = (await getBatch(batch.id)) ?? batch;
    }

    // The GBP optimization audit, on the same rows in the same pass. It sits BETWEEN scoring and
    // scored because its lookup key is the cid the SERP returns, so it cannot run any earlier, and
    // `publishScores` has to run after it or the summary and scored.csv would go out carrying only
    // half of what was measured.
    if (batch.status === "auditing") {
      const done = await sweepAudit(batch, deadline);
      if (!done) return;
      batch = (await getBatch(batch.id)) ?? batch;
    }

    if (batch.status === "scored") {
      await publishScores(batch);
      return;
    }

    if (batch.status === "mx") {
      const done = await sweepMx(batch, deadline);
      if (!done) return;
      batch = (await getBatch(batch.id)) ?? batch;
    }

    if (batch.status === "filtered") {
      const advanced = await publishResults(batch);
      if (!advanced) return;
      batch = (await getBatch(batch.id)) ?? batch;
    }

    // --- Workflow C -------------------------------------------------------------------------
    //
    // Placed BEFORE the shared `verifying` arm, and each one returns rather than falling through,
    // because C shares three statuses with the other workflows and owns no `scraper_rows`.

    if (batch.status === "awaiting_pull_approval") {
      // ‼️ THIS ARM POSTS A GUARDED CARD AND RETURNS. It never advances, and nothing is bought until
      // somebody reacts. That is what makes `awaiting_pull_approval` safe to list in
      // ACTIVE_STATUSES: the cron may poll it forever and the only effect is re-reading one row.
      await postPullEstimate(batch);
      return;
    }

    if (batch.status === "pulling") {
      const done = await sweepPull(batch);
      if (!done) return;
      batch = (await getBatch(batch.id)) ?? batch;
    }

    if (batch.status === "qualifying") {
      const done = await sweepQualify(batch, deadline);
      if (!done) return;
      batch = (await getBatch(batch.id)) ?? batch;
    }

    if (batch.status === "qualified") {
      // ‼️ THIS ARM POSTS A GUARDED CARD AND RETURNS. It never advances. That is what makes
      // `qualified` safe to list in ACTIVE_STATUSES: the cron may poll it forever and the only
      // effect is re-reading one row.
      await postDropReview(batch);
      return;
    }

    if (batch.status === "enriching") {
      const done = await sweepEnrich(batch, deadline);
      if (!done) return;
      batch = (await getBatch(batch.id)) ?? batch;
    }

    if (batch.status === "catchall_recheck") {
      const done = await sweepCatchall(batch, deadline);
      if (!done) return;
      batch = (await getBatch(batch.id)) ?? batch;
    }

    if (batch.status === "suppressing") {
      const done = await sweepSuppression(batch, deadline);
      if (!done) return;
      await publishSendable(batch);
      return;
    }

    if (batch.status === "verifying") {
      // ‼️ BRANCH BEFORE READING A ROW. A listprep batch reaching `pollVerification` would pass its
      // `mv_file_id` guard, write MV verdicts into `scraper_rows` where it has NONE, match nothing,
      // post a summary with no CSV attached, and report itself done. Not an error anywhere: a
      // silent truncation of the whole run, which is the exact failure store.ts's header opens with.
      // ‼️ mapspull RUNS THE LISTPREP PIPELINE AND KEEPS ITS OWN WORKFLOW NAME, which is what this
      // test missed. A Maps pull is created with workflow "mapspull" and never renamed, because the
      // name is what tells `mapsPullHistory` which batches are pulls; but from `qualifying` onward it
      // travels the exact same road as a dropped CSV, through raw_leads and list_pipeline_runs. So
      // `=== "listprep"` sent every Maps batch to pollVerification, the scraper_rows path, which threw
      // "batch is verifying with no mv_file_id" and failed the run.
      //
      // It went unseen because no Maps pull had ever reached this stage: the first one sat unreleased
      // on its drop-review card for 26 hours. The first that did get released, a 500-lead Dallas pull
      // on 2026-09-28, died here with 64 addresses already found.
      //
      // The condition is "does this batch own a list_pipeline_run", and it is written as an explicit
      // list of workflows rather than as `batch.list_run_id != null` on purpose: this file's own rule
      // is that intent is branched on by NAME, never inferred from the absence of a value.
      if (batch.workflow === "listprep" || batch.workflow === "mapspull") {
        await pollListPrepVerification(batch);
        return;
      }
      await pollVerification(batch);
    }
  } catch (e) {
    await fail(batch, (e as Error).message);
  }
}

// ================================================================================================
// Workflow C: qualify before you enrich, and suppress against our own source of truth.
//
// ‼️ EVERY SWEEP BELOW TAKES THE SHARED DEADLINE AND PARKS RATHER THAN OVERRUNNING. The tick's
// budget is shared across every active batch, and a Vercel function is killed at 300s with no
// chance to write. Returning false leaves the worklist exactly as the database has it, so the next
// tick resumes without re-doing or re-buying anything. That is the same contract sweepMx and
// sweepScoring already keep.
// ================================================================================================

/**
 * 3️⃣ Build a send list.
 *
 * Opens the pipeline run and moves to `pulling`. Everything after this is the stage machine.
 */
async function beginListPrepWorkflow(
  batch: BatchRow,
  parsed: ReturnType<typeof parseCsv>
): Promise<void> {
  const verdict = columnVerdict("listprep", parsed.headers);
  if (verdict.kind !== "ok") {
    const reason =
      "That file is missing " + verdict.missing.join(" and ") + ", so :three: cannot build a send " +
      "list from it. A send list needs a business name to judge and a website to crawl for an " +
      "address. Headers found: " +
      parsed.headers.map((h) => "`" + h + "`").join(", ");
    if (verdict.kind === "terminal") {
      return fail(batch, reason + " No other workflow can run on it either.");
    }
    return rewindPick(batch, { reason, runnable: verdict.runnable });
  }

  // Guarded: a re-driven `parsing` arm must not open a second run. `list_run_id` is the guard, and
  // it is the column BATCH_COLUMNS has to carry or this check is always true. See store.ts.
  if (batch.list_run_id) {
    await updateBatch(batch.id, { status: "pulling" });
    const fresh = await getBatch(batch.id);
    if (fresh) await advanceBatch(fresh);
    return;
  }

  // The vertical is resolved ONCE, here, and written to the run. Every later stage reads it back
  // rather than re-deriving it: the alias table is editable, and a run whose rows were pulled under
  // one vertical and qualified under another is not something the drop-review card could explain.
  // Same contract as icp_text, which is copied onto the run for exactly this reason.
  const vertical = resolveVertical(batch.batch_label);
  const icp = icpFor(vertical.slug);
  if (!icp) {
    return fail(
      batch,
      "there is no buyer profile for the vertical `" +
        vertical.slug +
        "`, so nothing can be judged. Known verticals: " +
        knownVerticals().map((v) => "`" + v + "`").join(", ") +
        ". Add one in `src/lib/scraper/icp.ts`."
    );
  }

  const started = await startRun({
    label: batch.file_name,
    source: "csv",
    queries: batch.batch_label ? [batch.batch_label] : [],
    icp,
    vertical: vertical.slug,
    slackChannelId: batch.slack_channel_id,
    slackThreadTs: batch.slack_thread_ts,
  });
  if (!started.ok) return fail(batch, started.error);

  await bindRunToBatch(started.runId, batch.id);
  await updateBatch(batch.id, {
    status: "pulling",
    workflow: "listprep",
    list_run_id: started.runId,
    total_rows: parsed.rows.length,
    headers: parsed.headers,
  });

  await say(
    batch,
    [
      ":three: *Building a send list* from " +
        (parsed.rows.length - skipIndexesOf(batch).size) +
        " new rows.",
      "",
      vertical.matched
        ? "Vertical: `" + vertical.slug + "`, from the caption on the drop."
        : ":warning: Vertical: `" +
          vertical.slug +
          "` (the default). Nothing in the caption named one, so if this list is not " +
          vertical.slug +
          " then every row below is about to be judged against the wrong profile. Known " +
          "verticals: " +
          knownVerticals().map((v) => "`" + v + "`").join(", ") +
          ". Say one in the caption when you drop the file.",
      "",
      "Judging every one against this profile before anything is crawled or verified:",
      "```",
      icp,
      "```",
      "_Edit it in `src/lib/scraper/icp.ts`. The text above is stored on this run, so a later " +
        "edit changes the next run and never rewrites this one._",
    ].join("\n")
  );

  const fresh = await getBatch(batch.id);
  if (fresh) await advanceBatch(fresh);
}

// 4 the Maps front door
//
// IT IS A DOOR, NOT A SECOND ENGINE. Everything from `qualifying` onward reads `raw_leads` and
// `sendable_leads` and never touches a CSV, so the 3 stages serve this arm unchanged. The only thing
// this door adds is a way for rows to ARRIVE. Building a second qualify/enrich/verify path is the
// mistake this shape exists to prevent.

/** How long a pull may sit waiting for its webhook before the batch is failed. */
const PULL_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/**
 * How many times an APPROVED pull may be driven at the vendor before the batch is refused by name.
 *
 * ‼️ THREE, BECAUSE THE FAILURE THIS EXISTS FOR IS A SINGLE BAD SECOND. Batch
 * 7a472c40-0ef8-40ce-ac57-88950642a8df died on one `DataForSEO returned HTTP 500`, with cost_usd 0
 * and raw_count 0, and `error` is not in ACTIVE_STATUSES, so the cron could never look at it again:
 * an approved pull of a whole metro thrown away by a transient vendor error. Two retries five
 * minutes apart cover that without being a strategy for a vendor that is genuinely refusing.
 *
 * ‼️ AND IT IS A CAP, NOT A SCHEDULE. The retry happens on the next ordinary cron tick, so
 * there is no sleep, no backoff timer and nothing holding a lambda open. The spacing is whatever the
 * cron's interval already is.
 */
const PULL_MAX_ATTEMPTS = 3;

/** The new door's own switch. Deliberately NOT MAPS_PULL_ENABLED, which guards a different lane. */
function mapsPullEnabled(): boolean {
  return process.env.LISTPREP_MAPS_ENABLED === "1";
}

/**
 * Where Outscraper delivers. The run id rides in the query string so a replay finds its own row.
 *
 * Derived from OUTSCRAPER_WEBHOOK_URL when its own var is unset, the same way pull-medspa and
 * pull-trt derive theirs. That is worth the three lines: the deployment already has the base URL, so
 * turning this door on is one new env var (LISTPREP_MAPS_ENABLED) rather than two, and one fewer
 * thing to get wrong is one fewer pull that dies six hours later holding a batch open.
 */
function pullWebhookUrl(runId: string): string | null {
  const base =
    (process.env.LISTPREP_MAPS_WEBHOOK_URL ?? "").trim() ||
    (process.env.OUTSCRAPER_WEBHOOK_URL ?? "").trim().replace(/\/outscraper(-[a-z]+)?$/, "/outscraper-listprep");
  if (!base) return null;
  const token = (process.env.OUTSCRAPER_WEBHOOK_SECRET ?? "").trim();
  const sep = base.includes("?") ? "&" : "?";
  return base + sep + "run=" + encodeURIComponent(runId) + (token ? "&token=" + encodeURIComponent(token) : "");
}

/**
 * A typed `pull maps` command: open a run and a fileless batch, then ask before spending.
 *
 * NOTHING IS BOUGHT HERE. The batch lands on `awaiting_pull_approval` and an estimate card is the
 * only thing posted. Outscraper is called by `releaseMapsPull`, from the check mark, which is the
 * posture MillionVerifier already has in this lane: nothing that spends money is automatic, at any
 * size.
 */
async function beginMapsPull(event: ScraperEvent, command: MapsCommand): Promise<void> {
  const icp = icpFor(command.vertical);
  if (!icp) {
    await slack.postMessage(
      event.channel,
      "There is no buyer profile for `" + command.vertical + "` any more, so a pull could not be judged."
    );
    return;
  }

  // fileId NULL, AND THE DATABASE WAS ALWAYS FINE WITH IT. slack_file_id is nullable and createBatch
  // already took `string | null`; it was lane.ts that could not produce one, because every path into
  // createBatch came from a dropped file.
  const batch = await createBatch({
    channel: event.channel,
    threadTs: event.threadTs ?? event.messageTs,
    fileId: null,
    fileName: null,
    status: "awaiting_pull_approval",
    batchLabel: event.text.trim(),
    scoreQueryTemplate: null,
  });
  await updateBatch(batch.id, { workflow: "mapspull" });

  const started = await startRun({
    label: command.searchQuery,
    // ‼️ THE SOURCE COMES FROM THE COMMAND, NOT A LITERAL. This was hardcoded "outscraper" before a
    // second source existed, and it survived the source dispatch being added: a DataForSEO pull
    // recorded itself as an Outscraper one. That is the exact column the attribution this build exists
    // for reads, so "which vendor produced the leads that converted" would have answered wrongly and
    // confidently. raw_leads.source was right the whole time, which is what made it invisible.
    source: command.source,
    queries: [command.searchQuery],
    icp,
    vertical: command.vertical,
    slackChannelId: batch.slack_channel_id,
    slackThreadTs: batch.slack_thread_ts,
  });
  if (!started.ok) {
    await fail(batch, started.error);
    return;
  }
  await bindRunToBatch(started.runId, batch.id);
  await updateBatch(batch.id, { list_run_id: started.runId });

  const fresh = (await getBatch(batch.id)) ?? batch;
  await postPullEstimate(fresh, command);
}


/**
 * Start the next metro this vertical has not had yet.
 *
 * ‼️ IT REFUSES WHILE ANOTHER PULL IS RUNNING, and that is the whole campaign mechanism. Two pulls in
 * flight means two qualification sweeps, two crawls and two MillionVerifier uploads competing for one
 * cron budget, and no way to say which metro the lane is on. So a campaign is not a scheduler: it is
 * a command you give again, which each time takes the next unclaimed metro and refuses if the last
 * one has not finished. Nothing to start, nothing to stop, nothing to leave running by accident.
 */
async function startNextCell(event: ScraperEvent, want: NextMetroCommand): Promise<void> {
  const running = await activeMapsPull();
  if (running) {
    const where = parseMapsCommand(running.batch_label ?? "");
    await slack.postMessage(
      event.channel,
      ":hourglass: *A pull is already running*" +
        (where.ok ? " for `" + where.command.metro + "`" : "") +
        " at stage `" + running.status + "`. One at a time, so the crawl and the verifier are not " +
        "fighting each other for the same cron budget. Ask again when it lands."
    );
    return;
  }

  const categories = DFS_CATEGORIES[want.vertical] ?? [];
  if (!categories.length) {
    await slack.postMessage(
      event.channel,
      ":no_entry: there are no DataForSEO categories mapped for `" + want.vertical + "`, so there is " +
        "nothing to measure. Add them to the vertical's `dfsCategories` in `src/lib/scraper/verticals.ts`."
    );
    return;
  }
  const catsKey = categoriesKey(categories);

  const [rows, history] = await Promise.all([cellRows(want.vertical, catsKey), mapsPullHistory()]);
  const action = nextCellAction({
    vertical: want.vertical,
    categoriesKey: catsKey,
    rows,
    history,
    limit: want.limit,
    probeBatch: PROBE_BATCH_DEFAULT,
  });

  if (action.kind === "refuse") {
    await slack.postMessage(event.channel, ":no_entry: " + action.reason);
    return;
  }

  if (action.kind === "done") {
    await slack.postMessage(
      event.channel,
      ":checkered_flag: *Every measured cell is paged out for `" + want.vertical + "`* (" +
        action.cells + " cells, " + action.records.toLocaleString() + " businesses). `coverage " +
        want.vertical + "` shows it by state."
    );
    return;
  }

  // ‼️ AN UNMEASURED FRONTIER REFUSES TO SPEND RATHER THAN MEASURING ITSELF. `pull maps` buys
  // records; measuring is a different purchase with a different card and its own check mark. Rolling
  // them together would mean one reaction authorised an unbounded number of probes, which is exactly
  // the property this lane's gates exist to prevent.
  if (action.kind === "probe") {
    await slack.postMessage(
      event.channel,
      ":straight_ruler: *The next cells have not been measured yet.* " + action.cells.length +
        " circles, about $" + action.costUsd.toFixed(2) + " to count. Nothing was bought.\n" +
        "  Run `cells " + want.vertical + "` to measure them, then ask again."
    );
    return;
  }

  // Rebuilt as a normal command string so there is exactly ONE parser, and so the stored label is the
  // same shape a person would have typed. That label is what `cellDepthFrom` joins on, so it has to
  // round-trip byte-identically.
  const text = cellPullCommand({
    vertical: want.vertical,
    query: want.vertical,
    cell: action.cell,
    limit: action.limit,
    offset: action.offset,
    source: want.source,
  });
  const parsed = parseMapsCommand(text);
  if (!parsed.ok) {
    await slack.postMessage(
      event.channel,
      ":no_entry: I built a command for `" + action.cell.key + "` that I cannot read back: " + parsed.reason
    );
    return;
  }

  const where = action.cell.stateName ?? "not yet placed";
  await slack.postMessage(
    event.channel,
    ":round_pushpin: Next up: *" + where + "*, cell `" + action.cell.key + "`  (page " +
      action.pageOf[0] + " of " + action.pageOf[1] + " of " + action.cell.totalCount.toLocaleString() +
      " businesses" + (action.offset > 0 ? ", from result " + (action.offset + 1) : "") + ")"
  );
  await beginMapsPull({ ...event, text }, parsed.command);
}

/**
 * Open a measurement step: one card, one check mark, up to `probeBatch` circles counted.
 *
 * ‼️ IT IS A BATCH AND A RUN LIKE EVERYTHING ELSE, AND THAT IS NOT CEREMONY. Money may only be spent
 * behind a reaction; `batchByGateTs` resolves a reaction through a batch; and `scraper_batches` may not
 * grow a fifth gate `*_ts` (GATE_COLUMNS says so). So a measurement step reuses the pull gate
 * wholesale: `awaiting_pull_approval`, `pull_approval_ts`, `spend_approved_at` and `cost_usd` already
 * mean exactly "the card, the check mark, and what it cost".
 *
 * ‼️ workflow = "mapsprobe", AND THE DISTINCT VALUE IS FOR CORRECTNESS RATHER THAN TIDINESS.
 * `mapsPullHistory` filters `workflow = 'mapspull'` and re-parses each label into an offset and a
 * limit. A measurement's label is not a page of records; read as one it would credit paging depth to a
 * cell that was only counted, and the walk would skip 500 real businesses believing they were bought.
 * A separate value is what makes a probe INVISIBLE to that query.
 */
async function beginCellProbe(event: ScraperEvent, vertical: string, probeBatch: number): Promise<void> {
  if (!knownVerticals().includes(vertical)) {
    await slack.postMessage(
      event.channel,
      ":no_entry: `" + vertical + "` is not a vertical I have a buyer profile for. Known: " +
        knownVerticals().map((v) => "`" + v + "`").join(", ") + "."
    );
    return;
  }
  const categories = DFS_CATEGORIES[vertical] ?? [];
  if (!categories.length) {
    await slack.postMessage(
      event.channel,
      ":no_entry: there are no DataForSEO categories mapped for `" + vertical + "`, so there is nothing " +
        "to measure. Add them to the vertical's `dfsCategories` in `src/lib/scraper/verticals.ts`."
    );
    return;
  }

  const running = await activeCellProbe();
  if (running) {
    await slack.postMessage(
      event.channel,
      ":hourglass: *A measurement step is already running* at stage `" + running.status + "`. One at a " +
        "time, so two steps cannot measure the same circles and pay twice. Ask again when it lands."
    );
    return;
  }

  const catsKey = categoriesKey(categories);
  const [rows, history] = await Promise.all([cellRows(vertical, catsKey), mapsPullHistory()]);
  const action = nextCellAction({
    vertical,
    categoriesKey: catsKey,
    rows,
    history,
    limit: MAPS_LIMIT_DEFAULT,
    probeBatch,
  });

  if (action.kind === "refuse") {
    await slack.postMessage(event.channel, ":no_entry: " + action.reason);
    return;
  }
  if (action.kind !== "probe") {
    await slack.postMessage(
      event.channel,
      ":white_check_mark: Nothing needs measuring for `" + vertical + "` right now. " +
        (action.kind === "done"
          ? "Every measured cell is paged out too."
          : "The next cell is already measured, so `pull maps " + vertical + "` will work it.")
    );
    return;
  }

  // The label is not a pull command and must never parse as one. It carries the vertical and the count
  // so the card can be rebuilt after a restart, and nothing else.
  const label = "cells " + vertical + " | probes " + action.cells.length;
  const created = await createBatch({
    channel: event.channel,
    threadTs: event.messageTs,
    fileId: null,
    fileName: null,
    status: "awaiting_pull_approval",
    batchLabel: label,
  });
  // No falsy guard on `created`: createBatch returns a BatchRow or throws, the same as it does for the
  // other three callers here. A guard would be unreachable code carrying a message nobody can ever see.
  await updateBatch(created.id, { workflow: "mapsprobe" });

  const started = await startRun({
    label: label + " (measurement only)",
    source: "dataforseo",
    queries: action.cells.map(cellKey),
    icp: null,
    vertical,
    slackChannelId: event.channel,
    slackThreadTs: event.messageTs,
  });
  if (!started.ok) {
    await fail(created, started.error);
    return;
  }
  await bindRunToBatch(started.runId, created.id);
  await updateBatch(created.id, { list_run_id: started.runId });

  const fresh = (await getBatch(created.id)) ?? created;
  await postCellProbeEstimate(fresh, action.cells, action.costUsd, vertical);
}

/**
 * The measurement spend card. Guarded on its own `pull_approval_ts`, posts once, advances never.
 *
 * Structurally identical to postPullEstimate and postDropReview, which is what makes
 * `awaiting_pull_approval` safe to leave in ACTIVE_STATUSES: the cron may re-enter forever and the
 * only effect is re-reading one row.
 */
async function postCellProbeEstimate(
  batch: BatchRow,
  cells: readonly Cell[],
  costUsd: number,
  vertical: string
): Promise<void> {
  const runId = batch.list_run_id;
  if (!runId) return;
  const run = await getRun(runId);
  if (!run || run.pull_approval_ts) return; // Already asked. This is the guard.

  const radii = [...new Set(cells.map((c) => c.radiusKm))].sort((a, b) => b - a);
  const ts = await say(
    batch,
    [
      ":straight_ruler: *Measure " + cells.length + " circles* for `" + vertical + "`",
      "  Cost: about $" + costUsd.toFixed(2) + "  ($0.0124 each: one task fee plus one record)",
      "  Radius: " + radii.map((r) => r + "km").join(", "),
      "  This buys COUNTS, not businesses. No leads are pulled and nothing enters the pipeline.",
      "",
      "  " + cells.slice(0, 8).map((c) => "`" + cellKey(c) + "`").join("  ") +
        (cells.length > 8 ? "  _and " + (cells.length - 8) + " more_" : ""),
      "",
      "React :white_check_mark: to measure them.",
    ].join("\n")
  );
  if (ts) await updateRun(runId, { pull_approval_ts: ts });
}

/**
 * Spend the measurement. THIS is the function that costs money on the probe path.
 *
 * ‼️ GUARDED TWICE, the same way releaseMapsPull is: once on the batch status by the reaction router,
 * and once here on `spend_approved_at`, so a double reaction cannot buy the same counts twice.
 */
async function releaseCellProbes(batch: BatchRow): Promise<void> {
  const runId = batch.list_run_id;
  if (!runId) {
    await fail(batch, "this measurement step has no run");
    return;
  }
  const run = await getRun(runId);
  if (!run) {
    await fail(batch, "the run row for this measurement step has gone");
    return;
  }
  if (run.spend_approved_at) return; // Already released.

  if (!dfsPlacesConfigured()) {
    await say(batch, ":no_entry: *DataForSEO is not configured*, so nothing was measured.");
    await fail(batch, "DataForSEO has no credentials");
    return;
  }

  const vertical = run.vertical_slug ?? "";
  const categories = DFS_CATEGORIES[vertical] ?? [];
  if (!categories.length) {
    await fail(batch, "no DataForSEO categories are mapped for `" + vertical + "`");
    return;
  }
  const catsKey = categoriesKey(categories);

  // ‼️ THE CELLS ARE RE-DERIVED FROM THE WALK, NOT READ OFF THE CARD. The card is a picture of a
  // decision; the walk is the decision. Re-asking means a probe step released after somebody else
  // measured the same circles measures what is still owed rather than what was owed an hour ago.
  const [rows, history] = await Promise.all([cellRows(vertical, catsKey), mapsPullHistory()]);
  const action = nextCellAction({
    vertical,
    categoriesKey: catsKey,
    rows,
    history,
    limit: MAPS_LIMIT_DEFAULT,
    probeBatch: PROBE_BATCH_DEFAULT,
  });
  if (action.kind !== "probe") {
    await say(batch, ":white_check_mark: Those circles are already measured. Nothing was bought.");
    await updateRun(runId, { pull_finished_at: new Date().toISOString(), stage: "done" });
    await updateBatch(batch.id, { status: "done" });
    return;
  }

  const now = new Date().toISOString();
  await updateRun(runId, { spend_approved_at: now, spend_approved_by: "slack_reaction", started_at: now });
  await updateBatch(batch.id, { status: "pulling" });

  const byKey = new Map(rows.map((r) => [r.key, r]));
  const measured: MeasuredCell[] = [];
  let spent = 0;
  let failures = 0;

  for (const cell of action.cells) {
    // ‼️ limit 1, WHICH IS THE WHOLE TRICK. total_count is returned for the price of one task plus one
    // record, and it answers "how many are here" exactly, before a single business is bought.
    const found = await searchListings({
      categories,
      locationCoordinate: cellKey(cell),
      limit: 1,
    });
    spent += found.costUsd;
    if (!found.ok) {
      // ‼️ A FAILED TASK IS NOT BILLED (measured 2026-09-28: five HTTP 500s cost $0.0000), and a cell
      // with no row is simply still unmeasured, so it comes back on the next step. Nothing to record.
      failures += 1;
      continue;
    }
    // Which parent asked for this one, for the card. Provenance only; the walk never reads it.
    const parent = [...byKey.values()].find((r) => childrenOf(r).some((k) => cellKey(k) === cellKey(cell)));
    measured.push({
      cell,
      verticalSlug: vertical,
      categoriesKey: catsKey,
      totalCount: found.totalCount,
      parentKey: parent?.key ?? null,
      depth: parent ? parent.depth + 1 : 0,
      costUsd: found.costUsd,
    });
  }

  const stored = await insertCells(measured);
  if (stored.error) {
    await fail(batch, stored.error);
    return;
  }

  await updateRun(runId, {
    pull_finished_at: new Date().toISOString(),
    raw_count: 0,
    cost_usd: spent,
    stage: "done",
  });
  await updateBatch(batch.id, { status: "done" });

  const over = measured.filter((m) => m.totalCount > CELL_BUDGET_DEFAULT.cellMax && m.cell.radiusKm > CELL_BUDGET_DEFAULT.floorKm);
  const empty = measured.filter((m) => m.totalCount === 0);
  const found = measured.reduce((a, m) => a + m.totalCount, 0);

  await say(
    batch,
    [
      "Measured *" + measured.length + "* circles for $" + spent.toFixed(4) + ".",
      "  " + found.toLocaleString() + " businesses inside them.",
      empty.length ? "  " + empty.length + " are empty and are finished for good." : "",
      over.length
        ? "  " + over.length + " are over the " + CELL_BUDGET_DEFAULT.cellMax +
          " budget and will be split into four each (" + over.length * 4 + " more circles to measure)."
        : "  None are over budget, so all of them can be paged as they are.",
      failures ? "  :warning: " + failures + " could not be measured and were not recorded. Failed tasks are not billed." : "",
      "",
      "`coverage " + vertical + "` for the map. `pull maps " + vertical + "` to start pulling.",
    ].filter(Boolean).join("\n")
  );

  // Place the new cells on the map, for free, so the coverage card can report by state.
  await nameCellStates(vertical);
}

/**
 * Give every unplaced cell a state, from its own centre.
 *
 * ‼️ FREE AND CACHED FOR A YEAR, so this runs after every measurement step rather than being a chore
 * somebody has to remember. A place does not move. A failure leaves `state_name` null, which IS the
 * worklist, so the next step picks it up again rather than writing a guess.
 */
async function nameCellStates(vertical: string): Promise<void> {
  let todo: Array<{ id: string; lat: number; lon: number }>;
  try {
    todo = await cellsMissingState(vertical, 40);
  } catch {
    return; // Placing cells is a nicety; it must never fail a step that already spent money.
  }

  for (const cell of todo) {
    const place = await reverseGeocode(cell.lat, cell.lon);
    if (!place) continue;
    // ‼️ A NON-US CENTRE IS RECORDED AS `offshore` RATHER THAN LEFT NULL. About a quarter of the seed
    // grid is ocean, Canada or Mexico. Left null they would sit in the unplaced worklist forever, being
    // re-looked-up every step; named once, they become a useful line on the card: measured, empty,
    // done. canonicalStateName is what stops "Ontario" and "Baja California" being printed as states.
    const state = place.countryCode === "us" ? canonicalStateName(place.stateName) : null;
    try {
      await setCellState(cell.id, state ?? "offshore");
    } catch {
      return;
    }
  }
}

// ── the pull plan: `pull 2000 medspa` ────────────────────────────────────────────────────────────
//
// ‼️ IT PLANS, IT DOES NOT BUY. Everything in this section ends at a card. The check mark queues the
// plan and the cron walks it one chunk at a time, which is the same posture every other spend in
// this lane has, applied to a LIST of spends rather than to one.
//
// ‼️ AND THE WHOLE REASON IT EXISTS IS THAT THE ARITHMETIC IS THE PART A PERSON DOES BADLY. The four
// Dallas chunks run on 2026-10-08 had their offsets worked out by hand from a circle size that
// turned out to be stale, and `limit 3000` against a metro holding 1,990 is how batch 7a472c40 died.
// Reading the plan, subtracting, splitting into 300s and typing four commands with the right offsets
// is exactly the work a machine should be doing.

/**
 * How long a step may sit in `running` before the walk gives up on it.
 *
 * ‼️ A STUCK STEP WOULD OTHERWISE BE INVISIBLE RATHER THAN BLOCKING, WHICH IS WORSE. `claimNextStep`
 * only takes PENDING steps, so a step whose lambda was killed mid-pull does not stop the walk: the
 * plan sails past it and finishes reporting success over a chunk nobody bought. Thirty minutes is
 * well past any synchronous DataForSEO call (the longest measured is a five-request deep-offset probe
 * at just over five minutes) and well short of a human noticing.
 */
const PLAN_STEP_STUCK_MS = 30 * 60 * 1000;

/**
 * Build a plan and post its card. Nothing is bought.
 *
 * ‼️ THE PLAN IS COMPUTED FROM THE SAME READS /dashboard/territory USES, not from a second query
 * written for this path. `metroRows` plus `metroCircles` into `metroPlan` is literally the page's own
 * line, so a card that says "240 left in Dallas" and a page that says something else is not possible.
 */
async function beginPullPlan(event: ScraperEvent, command: PullBudgetCommand): Promise<void> {
  const def = verticalDef(command.vertical);
  if (!def) {
    await slack.postMessage(
      event.channel,
      ":no_entry: there is no registry entry for `" + command.vertical + "`, so a plan could not name " +
        "what to search for. Add it in `src/lib/scraper/verticals.ts`."
    );
    return;
  }

  const existing = await livePlan(command.vertical);
  if (existing) {
    const progress = await planProgress(existing.id);
    await slack.postMessage(
      event.channel,
      ":hourglass: *There is already a live plan for `" + command.vertical + "`* at status `" +
        existing.status + "`: " + progress.done + " of " + progress.total + " steps done, " +
        progress.pending + " still to run. One plan per vertical, or two walks would each compute " +
        "their offsets from a frontier the other is moving.\n" +
        "  `plan status " + command.vertical + "` for the detail, `stop plan " + command.vertical +
        "` to cancel what has not run."
    );
    return;
  }

  const [rows, circles] = await Promise.all([
    metroRows(command.vertical),
    metroCircles(command.vertical),
  ]);
  const plan = planPull({
    vertical: command.vertical,
    requested: command.count,
    rows: metroPlan(rows, circles),
    def,
  });

  if (plan.outcome.kind === "metros_exhausted") {
    await postVerticalExhausted(event.channel, command.vertical, def.label, plan.metros.length);
    return;
  }
  if (plan.outcome.kind === "nothing_to_do") {
    await slack.postMessage(
      event.channel,
      ":no_entry: *Nothing could be planned*: " + plan.outcome.reason + ". Nothing was bought."
    );
    return;
  }

  const created = await createPlan({
    vertical: command.vertical,
    requested: command.count,
    channel: event.channel,
    threadTs: event.threadTs ?? event.messageTs,
    estimatedCostUsd: plan.totalCostUsd,
    steps: plan.steps,
  });

  const posted = await slack.postMessage(
    event.channel,
    planCardLines(plan, {
      verticalLabel: def.label,
      verifierCreditsLeft: SENDING.verifierCreditsLeft,
      verifierCreditsReadOn: SENDING.verifierCreditsReadOn,
    }).join("\n")
  );
  const messageTs = (posted as { ts?: string }).ts;
  if (typeof messageTs === "string") {
    await updatePlan(created.id, { approval_ts: messageTs });
  } else {
    // ‼️ A CARD THAT DID NOT POST IS A PLAN NOBODY CAN APPROVE, AND IT IS CANCELLED RATHER THAN LEFT.
    // Left alive it would hold the one-live-plan-per-vertical index against every later attempt,
    // and the only symptom would be "there is already a live plan" for a plan with no card.
    await cancelPlan(command.vertical);
    await slack.postMessage(
      event.channel,
      ":x: I could not post the plan card, so the plan was cancelled rather than left with no way to " +
        "approve it. Try again."
    );
  }
}

/**
 * Every planned metro is measured and empty. Say what that actually means, which depends on the
 * cell walk and not on this file.
 *
 * ‼️ "NO MORE LEADS IN THIS VERTICAL" IS A BIG CLAIM AND IT IS MADE IN TWO STAGES, because the 16
 * metros in METROS are not the United States. They are the near-term queue INSIDE the national cell
 * crawl, which models the country properly as a quadtree. Telling somebody to add a new vertical
 * while thousands of unmeasured circles sit in the crawl would be false and expensive. So: metros
 * exhausted says "go national"; metros exhausted AND the cell walk done says "this vertical is out".
 */
async function postVerticalExhausted(
  channel: string,
  vertical: string,
  label: string,
  metroCount: number
): Promise<void> {
  const categories = DFS_CATEGORIES[vertical] ?? [];
  const catsKey = categoriesKey(categories);
  const [rows, history] = await Promise.all([cellRows(vertical, catsKey), mapsPullHistory()]);
  const action = nextCellAction({
    vertical,
    categoriesKey: catsKey,
    rows,
    history,
    limit: MAPS_LIMIT_DEFAULT,
    probeBatch: PROBE_BATCH_DEFAULT,
  });

  const others = verticalSlugs().filter((v) => v !== vertical);

  if (action.kind === "done") {
    await slack.postMessage(
      channel,
      [
        ":checkered_flag: *There are no more leads to pull for `" + vertical + "`.*",
        "  All " + metroCount + " planned metros are measured and empty, and every measured circle " +
          "in the national crawl is paged out (" + action.cells + " cells, " +
          action.records.toLocaleString() + " businesses).",
        "",
        "  *Add a new vertical to do any more pulls.* One object in " +
          "`src/lib/scraper/verticals.ts`: an ICP, a DataForSEO category list, the search strings and " +
          "a campaign name. " +
          (others.length
            ? "The ones already registered are " + others.map((v) => "`" + v + "`").join(", ") + "."
            : "There are no other verticals registered."),
        "  A live vertical's category list may NOT be edited to widen it: `scraper_cells` is keyed on " +
          "that list, so widening `" + vertical + "` would turn every stored count into the answer to " +
          "a question nobody asked. A wider list needs a NEW SLUG.",
      ].join("\n")
    );
    return;
  }

  await slack.postMessage(
    channel,
    [
      ":checkered_flag: *All " + metroCount + " planned metros are finished for `" + vertical + "`* (" +
        label + ").",
      "  That is the METRO queue, not the country. The national cell crawl is what is left, and it " +
        "models US coverage properly as a quadtree rather than as sixteen cities.",
      action.kind === "probe"
        ? "  Next: `cells " + vertical + "` measures " + action.cells.length + " more circles for " +
          "about $" + action.costUsd.toFixed(2) + "."
        : "  Next: `pull maps " + vertical + " | limit 300` works the next measured circle.",
      "  `coverage " + vertical + "` shows how much of the map is measured and pulled, by state.",
    ].join("\n")
  );
}

/** The check mark on a plan card. Queues the walk. Still buys nothing: the cron does that, one step at a time. */
async function releasePullPlan(plan: PlanRowDb): Promise<void> {
  const took = await approvePlan(plan.id, "slack_reaction");
  // ‼️ NOT AN ERROR, AND NOT SILENT EITHER. A second check mark in the same tick loses the
  // conditional update and lands here. Saying nothing is what ate a :two: on 2026-09-04 and left a
  // picker dead forever, so this reports the state rather than returning quietly.
  if (!took) {
    const fresh = await getPlan(plan.id);
    await slack.postMessage(
      plan.slack_channel_id,
      ":white_check_mark: Already queued (status `" + (fresh?.status ?? "gone") + "`). " +
        "Nothing was bought twice."
    );
    return;
  }

  const progress = await planProgress(plan.id);
  await slack.postMessage(
    plan.slack_channel_id,
    [
      ":white_check_mark: *Queued.* " + progress.pending + " steps, walked one at a time by the cron " +
        "every 5 minutes.",
      "  A pull is serialised on purpose, so each chunk waits for the last one to land rather than " +
        "fighting it for the same tick.",
      "  `plan status " + plan.vertical_slug + "` to see where it is. `stop plan " +
        plan.vertical_slug + "` cancels whatever has not run.",
    ].join("\n")
  );

  // Start immediately rather than waiting up to five minutes for the next tick. The walk is
  // idempotent and claims its own step, so doing it here and in the cron cannot double-run one.
  await advancePullPlans();
}

/**
 * Walk every live plan by one step. Called by cron/scraper-tick, and once from the check mark.
 *
 * ‼️ ONE STEP PER CALL PER PLAN, NOT A DRAIN LOOP, AND THAT IS THE SERIALISATION. A loop here would
 * start the second chunk while the first one was still in the same lambda, which is exactly what
 * `activeMapsPull` exists to prevent. The cron's five minute interval IS the pacing.
 */
export async function advancePullPlans(): Promise<{ plans: number; stepped: number }> {
  let plans: PlanRowDb[];
  try {
    plans = await walkablePlans();
  } catch (e) {
    // ‼️ A MISSING TABLE MUST NOT KILL THE TICK. The batch drain beside this in the cron is what
    // keeps every in-flight pull moving, and failing the whole route because a feature's migration
    // has not been run yet would stop the lane dead over something nobody is using.
    console.error("[scraper] advancePullPlans:", (e as Error).message);
    return { plans: 0, stepped: 0 };
  }

  let stepped = 0;
  for (const plan of plans) {
    try {
      if (await advanceOnePlan(plan)) stepped += 1;
    } catch (e) {
      console.error("[scraper] plan", plan.id, "failed:", (e as Error).message);
      await updatePlan(plan.id, {
        status: "error",
        error: (e as Error).message,
        finished_at: new Date().toISOString(),
      });
      await slack.postMessage(
        plan.slack_channel_id,
        ":x: *The pull plan for `" + plan.vertical_slug + "` stopped*: " + (e as Error).message +
          "\n  Whatever already landed is kept. `pull <n> " + plan.vertical_slug + "` starts a new one."
      );
    }
  }
  return { plans: plans.length, stepped };
}

async function advanceOnePlan(plan: PlanRowDb): Promise<boolean> {
  await reconcileStuckSteps(plan);

  const progress = await planProgress(plan.id);
  if (progress.pending === 0 && progress.running === 0) {
    await finishPlan(plan);
    return false;
  }

  // ‼️ THE LANE-WIDE GATE, CHECKED HERE RATHER THAN INSIDE THE STEP. Two pulls in flight means two
  // qualification sweeps, two crawls and two MillionVerifier uploads competing for one cron budget.
  // A plan is a queue in FRONT of that gate, never a way around it.
  //
  // ‼️ AND THE GATE IS NOT NARROWED TO "ACTUALLY WORKING" BATCHES, WHICH WAS THE OBVIOUS REFINEMENT
  // AND IS WRONG. A batch sitting at `verifying` is waiting on MillionVerifier's queue rather than
  // competing for a cron tick, so letting the walk past it looks free. It is not: MillionVerifier
  // is the real budget at 10,500 bulk credits, a chunk yields roughly 130 addresses, and a 34 chunk
  // plan allowed to run ahead of its own verification would upload about 4,400 of them before
  // anybody saw the first result come back. The queue is not the scarce thing, the credits are.
  const blocker = (await activeMapsPull()) ?? (await activeCellProbe());
  if (blocker) {
    await notePlanBlocked(plan, "batch `" + blocker.id + "` at stage `" + blocker.status + "`");
    return false;
  }

  const step = await claimNextStep(plan.id);
  if (!step) return false;

  if (plan.status === "approved") await updatePlan(plan.id, { status: "running" });
  // Moving again. Cleared here rather than where the block is detected, so the column always
  // describes the present rather than the last thing that went wrong.
  if (plan.blocked_by) await updatePlan(plan.id, { blocked_by: null, blocked_since: null });

  try {
    await runPlanStep(plan, step);
  } catch (e) {
    await finishStep(step.id, { status: "error", note: (e as Error).message });
    await slack.postMessage(
      plan.slack_channel_id,
      ":warning: Step " + step.seq + " (" + step.kind + ", " + step.metro_label + ") failed: " +
        (e as Error).message + "\n  The plan carries on with the next step."
    );
  }
  return true;
}

/**
 * How long a MillionVerifier file may sit before the lane says something.
 *
 * ‼️ FOUR HOURS IS "UNUSUAL", NOT "DEAD", AND THE DIFFERENCE IS THE WHOLE DESIGN. Measured
 * 2026-10-08: file 32277475 took 29 hours and then completed perfectly, and our cron drained it 83
 * seconds later. So this number must never gate anything; it only decides when a human is worth
 * telling. Set it too low and the channel cries wolf, set it too high and a plan sits all day with
 * nobody knowing why.
 */
const MV_STALL_MS = 4 * 60 * 60 * 1000;

/**
 * A verification that is taking longer than any before it. Said once, and nothing is abandoned.
 *
 * ‼️ THIS IS AN ALARM AND NOT A TIMEOUT, WHICH IS WHY IT CHANGES NO STATE BUT ITS OWN. A timeout
 * cannot finish a verification. All it can do is throw away addresses that have already been paid
 * for in MillionVerifier credits, and the uploaded file is the receipt for them. So the poll keeps
 * polling forever, exactly as it did, and the only thing that changes is that somebody is told.
 * Giving up is a person's decision and this is how they get the chance to make it.
 */
async function noteVerificationStall(batch: BatchRow): Promise<void> {
  if (!batch.mv_uploaded_at || batch.mv_stall_alerted_at) return;
  const waitedMs = Date.now() - new Date(batch.mv_uploaded_at).getTime();
  if (!Number.isFinite(waitedMs) || waitedMs < MV_STALL_MS) return;

  // Stamped BEFORE the post, not after. A Slack failure must not leave this unstamped, or the next
  // tick tries again and the "once" becomes every five minutes for as long as the file is slow.
  await updateBatch(batch.id, { mv_stall_alerted_at: new Date().toISOString() });

  const hours = Math.round(waitedMs / 3_600_000);
  await say(
    batch,
    [
      ":hourglass_flowing_sand: *MillionVerifier has had this file for " + hours + " hours* and is " +
        "still reporting `" + (batch.mv_status ?? "unknown") + "`.",
      "  File `" + (batch.mv_file_id ?? "?") + "`. Nothing is lost and nothing is being re-spent: " +
        "the credits are already paid and that file is the receipt, so this keeps polling and will " +
        "finish by itself the moment they answer. The longest one so far took 29 hours.",
      "  Worth a look at app.millionverifier.com if it goes much past a day. While it sits here it " +
        "also holds up any pull plan, because pulls run one at a time.",
    ].join("\n")
  );
}

/**
 * Say, once, that the walk is held up and by what.
 *
 * ‼️ ONCE PER BLOCKER, NOT ONCE PER TICK. The cron runs every five minutes and a MillionVerifier
 * file can sit for a day: measured 2026-10-09, batch 8d166a8b was 27 hours into `verifying` with
 * nothing returned. Posting on every tick would be 324 messages about one stuck file, and a channel
 * that cries wolf is a channel whose next real alarm is scrolled past. Posting nothing is what this
 * exists to fix. So the message fires when the blocker CHANGES, and `plan status` answers the rest.
 *
 * ‼️ AND IT IS NOT AN ERROR. The plan is healthy and correctly waiting its turn; `status` stays
 * `approved` or `running` and `error` is left alone, because writing a failure here would make a
 * queued plan look like a broken one and hide the real failures when they come.
 */
async function notePlanBlocked(plan: PlanRowDb, blocker: string): Promise<void> {
  if (plan.blocked_by === blocker) return;

  await updatePlan(plan.id, { blocked_by: blocker, blocked_since: new Date().toISOString() });

  const progress = await planProgress(plan.id);
  await slack.postMessage(
    plan.slack_channel_id,
    [
      ":hourglass_flowing_sand: *The pull plan for `" + plan.vertical_slug + "` is waiting its turn.*",
      "  " + blocker + " is still in the pipeline, and pulls run one at a time on purpose: " +
        "MillionVerifier credits are the real budget, so a plan is not allowed to run ahead of its " +
        "own verification and upload thousands of addresses before the first result comes back.",
      "  " + progress.pending + " of " + progress.total + " steps are still to run. Nothing is lost " +
        "and nothing extra is being spent. The walk starts again by itself the moment that batch lands.",
      "  `status` for that batch, `plan status " + plan.vertical_slug + "` for this plan.",
    ].join("\n")
  );
}

/**
 * A step that has been `running` too long did not finish, and the walk has to say so.
 *
 * Same doctrine as `sweepPullMaps` refusing to finish a half-run measurement step: whatever landed
 * is stored and was not paid for twice, so the honest outcome is to name the step as failed rather
 * than either re-driving it (spending on a tick nobody reacted to) or leaving it to read as success.
 */
async function reconcileStuckSteps(plan: PlanRowDb): Promise<void> {
  const cutoff = new Date(Date.now() - PLAN_STEP_STUCK_MS).toISOString();
  const { data, error } = await supabaseAdmin
    .from("scraper_pull_plan_steps")
    .update({
      status: "error",
      note:
        "this step stopped part way through and was not finished. Anything it already bought is " +
        "stored. Run the plan command again to pick up what is left.",
      finished_at: new Date().toISOString(),
    })
    .eq("plan_id", plan.id)
    .eq("status", "running")
    .lt("started_at", cutoff)
    .select("id");
  if (error) return;
  if (data?.length) {
    console.error("[scraper] plan", plan.id, "reconciled", data.length, "stuck steps");
  }
}

async function runPlanStep(plan: PlanRowDb, step: PlanStepRowDb): Promise<void> {
  // ‼️ EXHAUSTIVE, WITH A `never`, for the fourth time in this file and the same reason as the other
  // three: a kind that fell through would silently mark a step done without doing it, and the plan
  // would report success over records nobody bought.
  switch (step.kind) {
    case "measure":
      return measureMetroCircle(plan, step);
    case "pull_budget":
      return expandPlanBudget(plan, step);
    case "pull":
      return startPlanPull(plan, step);
    default: {
      const _never: never = step.kind;
      throw new Error("unhandled plan step kind: " + String(_never));
    }
  }
}

/**
 * Buy one metro circle's size. $0.0124: one task fee plus one record.
 *
 * ‼️ THIS IS THE SPEND THE DESIGN ARGUED FOR AND IT IS DELIBERATELY TINY AND LOUD. The alternative
 * was allocating only to measured metros and reporting the rest of the budget as unspendable, which
 * is honest but leaves the operator doing the measuring by hand. A penny to turn "nobody knows what
 * Houston holds" into a number is the right trade, and the card said it would happen before it did.
 */
async function measureMetroCircle(plan: PlanRowDb, step: PlanStepRowDb): Promise<void> {
  if (!dfsPlacesConfigured()) {
    throw new Error("DataForSEO is not configured, so nothing could be measured");
  }
  const categories = DFS_CATEGORIES[plan.vertical_slug] ?? [];
  if (!categories.length) {
    throw new Error("no DataForSEO categories are mapped for `" + plan.vertical_slug + "`");
  }

  // ‼️ GEOCODE BEFORE SPENDING AND REFUSE RATHER THAN GUESS, the same rule pullFromDataForSeo
  // states: the listings endpoint IGNORES a location name and answers globally, so a query with no
  // coordinate does not fail, it counts med spas in Doncaster and Shenzhen.
  //
  // ‼️ UNLESS THIS CIRCLE HAS BEEN MEASURED BEFORE, IN WHICH CASE ITS OWN CENTRE IS REUSED. The
  // centre of Houston does not move, and re-resolving the name could quietly return a different
  // point: Nominatim's answer for a city is its own choice of centroid and it is free to change it.
  // Two counts of "Houston" taken against two different circles would look like index drift and be
  // a different question entirely.
  const known = (await metroCircleRows(plan.vertical_slug)).find((c) => c.metroKey === step.metro_key);
  const locationName = known?.locationName || locationNameOf(step.where_text);
  const place = known ? { lat: known.lat, lon: known.lon } : await geocodeMetro(locationName);
  if (!place) {
    throw new Error(
      "I could not find `" + step.where_text + "` on the map, so I will not guess a coordinate and " +
        "measure the wrong city"
    );
  }

  const radiusKm = known?.radiusKm || MAPS_RADIUS_KM_DEFAULT;
  const found = await searchListings({
    categories,
    locationCoordinate: place.lat + "," + place.lon + "," + radiusKm,
    // limit 1: total_count comes back on every response, so the count costs one record.
    limit: 1,
  });
  if (!found.ok) {
    // A failed task is not billed (measured 2026-09-28: five HTTP 500s cost $0.0000), so the circle
    // is simply still unmeasured and the next plan offers to measure it again.
    throw new Error(
      "DataForSEO could not measure " + step.metro_label + ": " + (found.error ?? "no reason given")
    );
  }

  await recordMetroCircle({
    verticalSlug: plan.vertical_slug,
    metroKey: step.metro_key,
    metroLabel: step.metro_label,
    locationName,
    lat: place.lat,
    lon: place.lon,
    radiusKm,
    categoriesKey: categoriesKey(categories),
    totalCount: found.totalCount,
    costUsd: found.costUsd,
  });

  await finishStep(step.id, {
    status: "done",
    costUsd: found.costUsd,
    note: found.totalCount + " in the circle",
  });
  await addPlanSpend(plan.id, found.costUsd, 0);

  await slack.postMessage(
    plan.slack_channel_id,
    ":straight_ruler: *" + step.metro_label + "* holds *" + found.totalCount.toLocaleString() +
      "* businesses in a " + radiusKm + "km circle for `" + plan.vertical_slug + "`, measured for $" +
      found.costUsd.toFixed(4) + ". Nobody had ever counted it."
  );
}

/**
 * Turn a reservation into real chunks, now that the circle has a number.
 *
 * ‼️ FREE, AND IT IS THE STEP THAT MAKES THE WHOLE PLAN HONEST. At plan time this metro's size was
 * unknown, so the card said "up to N records once we know what is there" instead of inventing a
 * chunk count. This is where the real one appears.
 */
async function expandPlanBudget(plan: PlanRowDb, step: PlanStepRowDb): Promise<void> {
  const def = verticalDef(plan.vertical_slug);
  const budget = step.budget_records ?? 0;
  if (!def || budget <= 0) {
    await finishStep(step.id, { status: "skipped", note: "no budget was reserved" });
    return;
  }

  const [rows, circles] = await Promise.all([
    metroRows(plan.vertical_slug),
    metroCircles(plan.vertical_slug),
  ]);
  const row = metroPlan(rows, circles).find((p) => p.key === step.metro_key);
  const total = row?.circleTotal ?? null;

  if (total === null) {
    await finishStep(step.id, {
      status: "skipped",
      note: "the circle for this metro still has no measurement, so no chunks could be worked out",
    });
    await slack.postMessage(
      plan.slack_channel_id,
      ":warning: *" + step.metro_label + " was never measured*, so the " + budget.toLocaleString() +
        " records held for it could not be placed. Nothing was bought. The measurement step before " +
        "this one must have failed."
    );
    return;
  }

  const chunks = expandBudget({
    vertical: plan.vertical_slug,
    query: def.searchQueries[0],
    where: step.where_text,
    metroKey: step.metro_key,
    metroLabel: step.metro_label,
    totalCount: total,
    alreadyPulled: row?.pulled ?? 0,
    budget,
    startSeq: Number(step.seq),
  });

  const records = chunks.reduce((a, c) => a + (c.limit ?? 0), 0);
  await insertSteps(plan.id, chunks);

  // ‼️ THE LEFTOVER MOVES ON, AND WITHOUT THIS THE PLAN WOULD QUIETLY UNDER-DELIVER. A reservation
  // takes the WHOLE remaining budget, because nobody knew how big this metro was. When the answer
  // comes back smaller than the reservation (Houston holding 400 against 1,760 held), the other
  // 1,360 records are authorised, unspent, and would simply evaporate: the operator asked for 2,000
  // and would get 640 with nothing saying why.
  //
  // ‼️ RE-PLANNED RATHER THAN RE-RESERVED, so the same rules apply to the leftover as applied to the
  // original ask: measured metros get chunks, an unmeasured one gets measured first, and a finished
  // one is skipped. The metro just expanded is passed in as FULLY ALLOCATED, or the planner would
  // hand it the leftover it has already been given.
  const leftover = budget - records;
  const leftoverSteps: typeof chunks = [];
  if (leftover > 0) {
    const spentMeasures = (await planSteps(plan.id)).filter((s) => s.kind === "measure").length;
    const allowance = Math.max(0, PLAN_MEASURE_BUDGET - spentMeasures);
    const next = planPull({
      vertical: plan.vertical_slug,
      requested: leftover,
      def,
      maxMeasures: Math.min(PLAN_MAX_MEASURES, allowance),
      rows: metroPlan(rows, circles).map((p) =>
        p.key === step.metro_key
          ? { ...p, remaining: 0, pulled: (row?.pulled ?? 0) + records }
          : p
      ),
    });
    // Sorted after this reservation's own chunks, so the walk keeps its order.
    leftoverSteps.push(
      ...next.steps.map((st, i) => ({ ...st, seq: Number(step.seq) + (chunks.length + i + 1) / 1000 }))
    );
    if (leftoverSteps.length) await insertSteps(plan.id, leftoverSteps);
  }

  await finishStep(step.id, {
    status: "done",
    note:
      chunks.length + " chunks, " + records + " records" +
      (leftover > 0 ? "; " + leftover + " left over, " + leftoverSteps.length + " steps added" : ""),
  });

  await slack.postMessage(
    plan.slack_channel_id,
    [
      chunks.length === 0
        ? ":information_source: *" + step.metro_label + " has nothing left to pull* (" +
          total.toLocaleString() + " in the circle, " + (row?.pulled ?? 0).toLocaleString() +
          " already pulled)."
        : ":heavy_plus_sign: *" + step.metro_label + "*: " + chunks.length +
          (chunks.length === 1 ? " chunk" : " chunks") + ", " + records.toLocaleString() +
          " records, about $" + chunks.reduce((a, c) => a + c.costUsd, 0).toFixed(2) + ".",
      leftover > 0 && leftoverSteps.length > 0
        ? "  " + leftover.toLocaleString() + " of the reserved records did not fit here, so they " +
          "moved on to " + [...new Set(leftoverSteps.map((s) => s.metroLabel))].join(", ") + "."
        : leftover > 0
          ? "  :warning: " + leftover.toLocaleString() + " of the reserved records could not be " +
            "placed anywhere else and will not be spent. Either the remaining metros are finished " +
            "or the plan has used its " + PLAN_MEASURE_BUDGET + " measurements."
          : "",
    ].filter(Boolean).join("\n")
  );
}

/**
 * Run one chunk. THIS is the function in the plan path that spends money on records.
 *
 * ‼️ IT GOES THROUGH THE SAME DOOR A TYPED COMMAND DOES, including the same parser. The command text
 * stored on the step is parsed by `parseMapsCommand` and written to `batch_label` verbatim, because
 * that label is what `mapsPullHistory` re-reads to compute paging depth. A plan that wrote a label
 * its own parser could not read back would give every chunk a depth of zero and re-buy the top of
 * the list forever.
 *
 * ‼️ AND THERE IS NO SECOND CHECK MARK, WHICH IS THE WHOLE POINT OF THE PLAN CARD. The approval that
 * authorised this was the one on the plan, and the spend is attributed to it BY NAME rather than
 * claiming a Slack reaction that never happened on this chunk.
 */
async function startPlanPull(plan: PlanRowDb, step: PlanStepRowDb): Promise<void> {
  const text = step.command_text ?? "";
  const parsed = parseMapsCommand(text);
  if (!parsed.ok) {
    throw new Error("I built a chunk command I cannot read back (`" + text + "`): " + parsed.reason);
  }
  const command = parsed.command;

  const icp = icpFor(command.vertical);
  if (!icp) throw new Error("there is no buyer profile for `" + command.vertical + "` any more");

  const batch = await createBatch({
    channel: plan.slack_channel_id,
    threadTs: plan.slack_thread_ts,
    fileId: null,
    fileName: null,
    status: "awaiting_pull_approval",
    batchLabel: text,
  });
  await updateBatch(batch.id, { workflow: "mapspull" });

  const started = await startRun({
    label: command.searchQuery,
    source: command.source,
    queries: [command.searchQuery],
    icp,
    vertical: command.vertical,
    slackChannelId: batch.slack_channel_id,
    slackThreadTs: batch.slack_thread_ts,
  });
  if (!started.ok) {
    await fail(batch, started.error);
    throw new Error(started.error);
  }
  await bindRunToBatch(started.runId, batch.id);
  await updateBatch(batch.id, { list_run_id: started.runId });

  const progress = await planProgress(plan.id);
  await say(
    batch,
    ":arrow_forward: *Plan step " + (progress.done + 1) + " of " + progress.total + "*: " +
      step.metro_label + ", " + (step.pull_limit ?? 0) + " records from result " +
      ((step.pull_offset ?? 0) + 1) + ".\n  `" + text + "`"
  );

  // ‼️ THE STEP IS MARKED DONE BEFORE THE PULL RUNS, NOT AFTER, AND THE ORDER IS DELIBERATE. The
  // same reasoning pullFromDataForSeo gives for raising its attempt counter before the fetch: a
  // lambda killed mid-pull must not leave a step the walk will claim again and buy twice. Marked
  // first, a death leaves a step recorded as run and a batch the ordinary cron will finish; marked
  // after, it leaves a step that looks pending with records already bought against it.
  await finishStep(step.id, { status: "done", batchId: batch.id, recordsPulled: step.pull_limit ?? 0 });

  const fresh = (await getBatch(batch.id)) ?? batch;
  // Released directly, with no card, because the plan card already carried the approval.
  await releaseMapsPull(fresh, "pull_plan:" + plan.id);

  const after = await getRun(started.runId);
  await addPlanSpend(plan.id, Number(after?.cost_usd ?? 0), Number(after?.raw_count ?? 0));
}

/** The plan ran out of steps. Say what it did, and where those metros stand now. */
async function finishPlan(plan: PlanRowDb): Promise<void> {
  const steps = await planSteps(plan.id);
  const fresh = (await getPlan(plan.id)) ?? plan;
  const errored = steps.filter((s) => s.status === "error");
  const skipped = steps.filter((s) => s.status === "skipped");

  await updatePlan(plan.id, { status: "done", finished_at: new Date().toISOString() });

  const [rows, circles] = await Promise.all([
    metroRows(plan.vertical_slug),
    metroCircles(plan.vertical_slug),
  ]);
  const after = metroPlan(rows, circles);
  const touched = new Set(steps.map((s) => s.metro_key));

  await slack.postMessage(
    plan.slack_channel_id,
    [
      ":checkered_flag: *The pull plan for `" + plan.vertical_slug + "` is done.*",
      "  Asked for " + plan.requested_records.toLocaleString() + " records, pulled " +
        Number(fresh.records_pulled ?? 0).toLocaleString() + ", spent $" +
        Number(fresh.spent_usd ?? 0).toFixed(2) + " against an estimate of $" +
        Number(fresh.estimated_cost_usd ?? 0).toFixed(2) + ".",
      errored.length ? "  :warning: " + errored.length + " steps failed and are named on the plan." : "",
      skipped.length ? "  " + skipped.length + " steps were skipped." : "",
      "",
      "*Where those metros stand now*",
      "```",
      ...after
        .filter((p) => touched.has(p.key))
        .map(
          (p) =>
            p.label.padEnd(22) +
            p.pulled.toLocaleString().padStart(7) + " pulled" +
            (p.remaining === null ? "   not measured" : "   " + p.remaining.toLocaleString() + " left")
        ),
      "```",
      "`pull <n> " + plan.vertical_slug + "` plans the next one.",
    ].filter(Boolean).join("\n")
  );
}

/** `plan status medspa`: where the walk has got to. Reads, spends nothing. */
async function postPlanStatus(channel: string, vertical: string): Promise<void> {
  const plan = await livePlan(vertical);
  if (!plan) {
    await slack.postMessage(
      channel,
      "There is no live plan for `" + vertical + "`. `pull <n> " + vertical + "` starts one."
    );
    return;
  }
  const steps = await planSteps(plan.id);
  const done = steps.filter((s) => s.status === "done").length;

  const mark = (s: PlanStepRowDb): string =>
    s.status === "done" ? "done " :
    s.status === "running" ? "RUN  " :
    s.status === "error" ? "FAIL " :
    s.status === "skipped" ? "skip " : "     ";

  const what = (s: PlanStepRowDb): string =>
    s.kind === "pull"
      ? String(s.pull_limit ?? 0) + " from result " + String((s.pull_offset ?? 0) + 1)
      : s.kind === "pull_budget"
        ? "up to " + String(s.budget_records ?? 0) + " once measured"
        : "count the circle";

  await slack.postMessage(
    channel,
    [
      "*Pull plan for `" + vertical + "`*, status `" + plan.status + "`" +
        (plan.finished_at ? ", finished " + new Date(plan.finished_at).toLocaleString() : "") +
        (plan.approved_at
          ? ", approved " + new Date(plan.approved_at).toLocaleString() +
            (plan.approved_by ? " by `" + plan.approved_by + "`" : "")
          : ""),
      "  " + done + " of " + steps.length + " steps done. Asked for " +
        plan.requested_records.toLocaleString() + " records, " +
        Number(plan.records_pulled ?? 0).toLocaleString() + " pulled, $" +
        Number(plan.spent_usd ?? 0).toFixed(2) + " spent of about $" +
        Number(plan.estimated_cost_usd ?? 0).toFixed(2) + " estimated.",
      // ‼️ THE FIRST QUESTION A MOTIONLESS PLAN RAISES IS "why", AND IT IS ANSWERED HERE RATHER
      // THAN LEFT TO SOMEBODY READING SCROLLBACK FOR THE ONE HOLD MESSAGE.
      plan.blocked_by
        ? "  :hourglass_flowing_sand: *Held up by " + plan.blocked_by + "*" +
          (plan.blocked_since
            ? ", since " + new Date(plan.blocked_since).toLocaleString()
            : "") +
          ". Pulls run one at a time; this starts again by itself when that batch lands."
        : "",
      "```",
      ...steps.slice(0, 25).map(
        (s) =>
          mark(s) + s.kind.padEnd(12) + s.metro_label.padEnd(20) + what(s) +
          (s.note && s.status !== "done" ? "   " + s.note : "")
      ),
      steps.length > 25 ? "  ... and " + (steps.length - 25) + " more" : "",
      "```",
      "`stop plan " + vertical + "` cancels whatever has not run.",
    ].filter(Boolean).join("\n")
  );
}

// ── the call list, reconciled ────────────────────────────────────────────────────────────────────
//
// ‼️ THE QUESTION IS "IS ANY PULLED BUSINESS MISSING FROM THE BOOK", AND IT IS A DIFFERENT QUESTION
// FROM THE ONE recordCallList ANSWERS. That function runs at the end of a run and covers everything
// from that moment on. What it cannot cover is a row whose ROUTE WAS DECIDED AFTER its run
// finished: a lead parked as unjudged, re-qualified on a later tick and routed to `call`, is never
// looked at again by anything. Measured 2026-10-09: 423 leads on the call route, 367 with a usable
// phone, 6 of those in no CRM row at all.

/**
 * How many leads a reconciliation may add before it says so in the channel.
 *
 * ‼️ SILENT WHEN IT FINDS NOTHING, AND THAT IS THE WHOLE REASON IT CAN RUN ON A CRON. A sweep that
 * posts "0 added" every five minutes is a sweep somebody turns off, and then the one tick that
 * would have found six missing leads is the tick nobody reads.
 */
const SYNC_REPORT_THRESHOLD = 1;

/**
 * Reconcile every vertical's call list against the CRM and report what changed.
 *
 * `quiet` is what the cron passes: it posts only when something was actually added, so an idle
 * lane says nothing. A typed command always answers, because somebody asked.
 */
async function postCallListSync(
  channel: string,
  verticals: readonly string[],
  quiet = false
): Promise<number> {
  const lines: string[] = [];
  let addedTotal = 0;
  let missingPhones = 0;

  for (const vertical of verticals) {
    const res = await sweepCallListGap(vertical);
    if (res.error) {
      if (!quiet) lines.push("  *" + vertical + "*: :x: " + res.error);
      continue;
    }
    addedTotal += res.added;
    missingPhones += res.noPhone;
    const source = crmSourceFor(vertical);
    lines.push(
      "  *" + vertical + "*: " + res.scanned.toLocaleString() + " on the call route, " +
        res.added.toLocaleString() + " added" +
        (res.alreadyKnown ? ", " + res.alreadyKnown.toLocaleString() + " already there" : "") +
        (res.noPhone ? ", " + res.noPhone.toLocaleString() + " with no phone number" : "") +
        (source ? "  _(`" + source + "`)_" : "")
    );
  }

  if (quiet && addedTotal < SYNC_REPORT_THRESHOLD) return addedTotal;

  await slack.postMessage(
    channel,
    [
      addedTotal > 0
        ? ":inbox_tray: *" + addedTotal.toLocaleString() + " leads were missing from the CRM and " +
          "have been added.*"
        : ":white_check_mark: *The call list and the CRM agree.* Nothing was missing.",
      ...lines,
      "",
      // ‼️ THE NO-PHONE ROWS ARE NAMED RATHER THAN QUIETLY INCLUDED OR QUIETLY DROPPED. They ARE
      // written now, because "no lead sitting around" was the ask, and their reason line says so in
      // capitals so the person dialling knows before they pick up the phone rather than after.
      missingPhones > 0
        ? "_" + missingPhones.toLocaleString() + " of these have no phone number on the row. They " +
          "are still written, and their reason starts \"NO PHONE on the row, look it up\" so the " +
          "board says why there is nothing to dial._"
        : "",
      "_Deduped on both the Google place id and the last ten digits of the phone, so running this " +
        "again adds nothing._",
    ].filter(Boolean).join("\n")
  );
  return addedTotal;
}

/**
 * The cron's version: reconcile when the lane is quiet, say nothing unless something was missing.
 *
 * ‼️ ONLY WHEN NOTHING IS IN FLIGHT, AND THE REASON IS CORRECTNESS RATHER THAN LOAD. A sweep run
 * mid-pipeline would read rows the qualification sweep has not finished routing and insert a lead
 * whose route is about to change, which is the one way this can write a row it should not have.
 * Waiting for the lane to be idle costs nothing: idle is most ticks.
 */
export async function reconcileCallLists(): Promise<number> {
  const channel = scraperChannel();
  if (!channel) return 0;
  try {
    return await postCallListSync(channel, knownVerticals(), true);
  } catch (e) {
    console.error("[scraper] reconcileCallLists:", (e as Error).message);
    return 0;
  }
}

/** `stop plan medspa`. A running step finishes; nothing after it starts. */
async function postPlanStopped(channel: string, vertical: string): Promise<void> {
  const { plan, stepsLeft } = await cancelPlan(vertical);
  if (!plan) {
    await slack.postMessage(channel, "There is no live plan for `" + vertical + "` to stop.");
    return;
  }
  await slack.postMessage(
    channel,
    ":octagonal_sign: *Stopped the pull plan for `" + vertical + "`.* " + stepsLeft +
      " steps were cancelled before they ran. Anything already pulled is kept and is in the pipeline.\n" +
      "  A step that was already running finishes, because its records are bought.\n" +
      "  $" + Number(plan.spent_usd ?? 0).toFixed(2) + " spent, " +
      Number(plan.records_pulled ?? 0).toLocaleString() + " records pulled."
  );
}

/**
 * How much of the country is measured and paged, by state.
 *
 * ‼️ TWO DIFFERENT QUESTIONS, PRINTED SIDE BY SIDE AND LABELLED. The cell figures say how much of the
 * MAP is measured and paged; `raw_leads.state` says how many LEADS have actually been pulled per
 * state. They will disagree, because a cell's state comes from its centre and a lead's comes from its
 * address. One number pretending to be both is the failure to avoid here.
 */
async function postCoverage(channel: string, text: string): Promise<void> {
  const asked = knownVerticals().find((v) => new RegExp("\\b" + v + "\\b", "i").test(text));
  const history = await mapsPullHistory();
  const lines: string[] = [];

  for (const vertical of knownVerticals()) {
    if (asked && vertical !== asked) continue;
    const categories = DFS_CATEGORIES[vertical] ?? [];
    if (!categories.length) continue;
    const catsKey = categoriesKey(categories);
    const rows = await cellRows(vertical, catsKey);

    if (!rows.length) {
      lines.push(
        "*" + vertical + "*: nothing measured yet. `cells " + vertical + "` measures the first " +
          PROBE_BATCH_DEFAULT + " circles for about $" +
          (PROBE_BATCH_DEFAULT * CELL_BUDGET_DEFAULT.probeUsd).toFixed(2) + "."
      );
      continue;
    }

    const prog = stateProgress({ vertical, categoriesKey: catsKey, rows, history });
    const totals = prog.reduce(
      (a, s) => ({
        cells: a.cells + s.cells,
        split: a.split + s.split,
        done: a.done + s.done,
        businesses: a.businesses + s.businesses,
        paged: a.paged + s.paged,
      }),
      { cells: 0, split: 0, done: 0, businesses: 0, paged: 0 }
    );

    lines.push(
      "*" + vertical + "* `" + catsKey + "`",
      "  " + totals.cells + " cells measured, " + totals.split + " split, " +
        totals.businesses.toLocaleString() + " businesses found, " +
        totals.paged.toLocaleString() + " pulled."
    );
    for (const s of prog.slice(0, 20)) {
      const leaves = s.cells - s.split;
      lines.push(
        "  • *" + s.state + "*  " + s.paged.toLocaleString() + " of " +
          s.businesses.toLocaleString() + " pulled" +
          (leaves ? "  _(" + s.done + " of " + leaves + " cells done" + (s.split ? ", " + s.split + " split" : "") + ")_" : "")
      );
    }
    if (prog.length > 20) lines.push("  _and " + (prog.length - 20) + " more._");
  }

  if (!lines.length) lines.push("No verticals have DataForSEO categories mapped, so there is nothing to crawl.");

  lines.push("");
  // ‼️ THE CAVEAT IS ON THE CARD, because a 384km seed circle spans four states and somebody reading
  // "Texas" off one would otherwise take it as a boundary claim rather than a bucket label.
  lines.push(
    "_A cell is filed under the state its CENTRE falls in, so a large unsplit circle is a rough " +
      "bucket rather than a boundary. It is near-exact at the " + CELL_BUDGET_DEFAULT.floorKm +
      "km floor, which is where the businesses are._"
  );
  lines.push("`pull maps <vertical>` works the next cell. `cells <vertical>` measures more of them.");
  await slack.postMessage(channel, lines.join("\n"));
}

/**
 * The spend card, guarded so the cron may re-enter forever and change nothing.
 *
 * Structurally identical to postDropReview: guarded on its own *_ts, posts once, advances never.
 * That is what makes `awaiting_pull_approval` safe to list in ACTIVE_STATUSES.
 */
async function postPullEstimate(batch: BatchRow, command?: MapsCommand): Promise<void> {
  const runId = batch.list_run_id;
  if (!runId) return;
  const run = await getRun(runId);
  if (!run) return;
  if (run.pull_approval_ts) return; // Already asked. This is the guard.

  let parsed = command ?? null;
  if (!parsed) {
    const reparsed = parseMapsCommand(batch.batch_label ?? "");
    if (reparsed.ok) parsed = reparsed.command;
  }
  if (!parsed) {
    await fail(batch, "I cannot re-read the pull command off this batch, so I will not guess what to buy.");
    return;
  }

  const ts = await say(
    batch,
    [
      ":four: *Pull local businesses*",
      "  Source: `" + parsed.source + "`" +
        // ‼️ ONE TASK FEE PER PAGE, NOT ONE PER PULL. The endpoint clamps a task to 1,000 records, so a
        // 5,000-record command is five tasks and five fees. Charging one would under-quote the card by
        // four fees, and a spend card that under-quotes is worse than one that does not quote at all.
        (parsed.source === "dataforseo"
          ? "  (about $" +
            // ‼️ THE PRICE COMES FROM SENDING, NOT FROM A LITERAL HERE, AND THE TWO HAD ALREADY
            // DRIFTED. This line read `0.00036` while SENDING.dfsPerThousand says 0.37 per thousand,
            // which is 0.00037, and the comment directly above it says "$0.37 per thousand" too. A
            // tenth of a cent per thousand records is nothing; two copies of one price quietly
            // disagreeing on the card that authorises the spend is not, and the plan card prices the
            // same chunks from the same constant.
            (Math.ceil(parsed.limit / MAPS_PAGE_MAX) * SENDING.dfsPerTask +
              (parsed.limit * SENDING.dfsPerThousand) / 1000).toFixed(3) +
            " for this pull" +
            (parsed.limit > MAPS_PAGE_MAX ? ", in " + Math.ceil(parsed.limit / MAPS_PAGE_MAX) + " pages" : "") +
            ")"
          : ""),
      "  Vertical: `" + parsed.vertical + "`",
      parsed.source === "dataforseo"
        ? "  Where: `" + parsed.locationName + "`\n  Categories: `" + parsed.categories.join("`, `") + "`"
        : "  Search: `" + parsed.searchQuery + "`",
      // The offset is on the card because it changes WHICH rows are bought, and a human approving a
      // second pull of the same metro needs to see that it is a different slice, not a re-buy.
      "  Limit: *" + parsed.limit + "* records" +
        (parsed.offset > 0
          ? ", starting at result " + (parsed.offset + 1) + " (the shallower ones are already in)"
          : ""),
      "",
      // ‼️ THE RECORDS ARE THE CHEAP HALF AND THE CARD SAYS SO. Qualification is a Claude sweep over
      // every row this returns, so the limit is a decision about model spend, not about record price.
      "Both vendors bill per record, so nothing is bought until you react. Every row returned then " +
        "goes through the qualification sweep, which is the part that actually costs money.",
      ":white_check_mark: to pull. The results go into :three:, the same engine a dropped CSV uses.",
    ].join("\n")
  );
  if (ts) await updateRun(runId, { pull_approval_ts: ts });
}

/**
 * The check mark on the estimate card. THIS is the function that spends money.
 *
 * THE WEBHOOK URL CARRIES THE RUN ID, so a callback finds its own run without a lookup table and a
 * replay lands on the same row. pull_request_id is stored so a pull that never comes back can be
 * named in its failure message rather than guessed at.
 */
async function releaseMapsPull(
  batch: BatchRow,
  /**
   * What goes in the spend ledger as `spend_approved_by`.
   *
   * ‼️ A PARAMETER RATHER THAN A LITERAL, BECAUSE THE PLAN PATH RELEASES WITHOUT A REACTION ON THIS
   * CARD. The approval was real and a human gave it; it was given on the plan card, which authorised
   * this chunk and twenty others. Hardcoding "slack_reaction" here would put a human release in the
   * ledger for a chunk no human looked at, which is exactly the kind of quietly-wrong attribution
   * that made a DataForSEO pull record itself as an Outscraper one.
   */
  approvedBy = "slack_reaction"
): Promise<void> {
  const runId = batch.list_run_id;
  if (!runId) return fail(batch, "this pull has no run to attach results to");
  const run = await getRun(runId);
  if (!run) return fail(batch, "the run row for this pull has gone");

  // THE SECOND GUARD, AND IT IS NOT THE STATUS CHECK IN THE REACTION HANDLER. Two check marks
  // arriving in the same tick both see `awaiting_pull_approval`; only one of them may submit.
  if (run.spend_approved_at) return;

  const reparsed = parseMapsCommand(batch.batch_label ?? "");
  if (!reparsed.ok) return fail(batch, "I cannot re-read the pull command: " + reparsed.reason);
  const command = reparsed.command;

  // ‼️ EXHAUSTIVE, WITH A `never`, for the third time in this file and for the same reason as the
  // other two: a source that fell through would run the WRONG vendor's path, and one of them submits
  // to a webhook the other never registered.
  switch (command.source) {
    case "dataforseo":
      return pullFromDataForSeo(batch, runId, command, approvedBy);
    case "outscraper":
      break;
    default: {
      const _never: never = command.source;
      throw new Error("unhandled pull source: " + String(_never));
    }
  }

  // Outscraper only from here down: submit, then wait for the callback.
  //
  // ‼️ IT REFUSES LOUDLY AND WRITES THE REASON DOWN. The two paused med-spa routes answer
  // {ok:true, paused:...} and say nothing, which for a NEW door would leave this batch polling for six
  // hours over an unset env var. The operator is told, and the run carries the reason.
  if (!mapsPullEnabled()) {
    await updateRun(runId, { error: "LISTPREP_MAPS_ENABLED is not set to 1" });
    await say(
      batch,
      ":no_entry: *The Outscraper door is switched off*, so nothing was bought. Set " +
        "`LISTPREP_MAPS_ENABLED=1` to turn it on, or drop `| via outscraper` to use DataForSEO, which " +
        "is already configured and roughly eight times cheaper. That switch is also NOT " +
        "`MAPS_PULL_ENABLED`, which still guards the old paused med spa and TRT pulls."
    );
    await fail(batch, "the Outscraper door is disabled");
    return;
  }

  const webhook = pullWebhookUrl(runId);
  if (!webhook) {
    return fail(
      batch,
      "neither `LISTPREP_MAPS_WEBHOOK_URL` nor `OUTSCRAPER_WEBHOOK_URL` is set, so Outscraper would " +
        "have nowhere to deliver and the pull would be bought and lost."
    );
  }

  const now = new Date().toISOString();
  await updateRun(runId, { spend_approved_at: now, spend_approved_by: approvedBy });

  const res = await submitMapsSearch([command.searchQuery], { limit: command.limit, webhook });
  if (!res.ok || !res.requestId) {
    // Nothing was bought, so the approval is taken back rather than left to block a retry.
    await updateRun(runId, { spend_approved_at: null });
    return fail(batch, "Outscraper refused the request: " + (res.error ?? "no id returned"));
  }

  await updateRun(runId, { pull_request_id: res.requestId, stage: "pulling", started_at: now });
  await updateBatch(batch.id, { status: "pulling" });
  await say(
    batch,
    "Submitted to Outscraper (`" + res.requestId + "`). It calls back when the pull finishes, so this " +
      "thread goes quiet for a few minutes."
  );
}

/**
 * The DataForSEO half of the check mark: fetch, store and mark finished, all in one pass.
 *
 * ‼️ SYNCHRONOUS, SO THERE IS NO WEBHOOK AND NOTHING TO LOSE IN TRANSIT. The Outscraper path submits
 * and waits for a callback, which is why it needs pull_request_id, a six hour timeout and a route that
 * cannot be allowed to swallow a delivery. None of that applies here: if this function returns, the
 * rows are in raw_leads, and if it throws, nothing was marked and the reaction can be given again.
 *
 * It still writes pull_finished_at, because sweepPullMaps is the one thing that advances the stage and
 * it reads that marker regardless of which vendor filled the table. One poll, two doors.
 */
/**
 * The terminal refusal, naming the attempts it used.
 *
 * ‼️ IT NAMES THE COUNT BECAUSE "it failed" AND "it failed three times" ASK FOR DIFFERENT THINGS.
 * The first invites another check mark on the same card. The second says the vendor is not having a
 * bad second, and the thing to change is the command: a smaller limit, a different offset, or a wait.
 */
function pullRefusalLine(command: MapsCommand, attempts: number, lastError: string | null): string {
  return (
    "DataForSEO would not answer this pull after " + attempts + " attempt" +
    (attempts === 1 ? "" : "s") + ", so I have stopped asking. " +
    (lastError ? "The last answer was: " + lastError + ". " : "") +
    "Nothing further was bought. `" + command.metro + "` at `limit " + command.limit + " | offset " +
    command.offset + "` is the command to change: a smaller limit is the usual fix, because a limit " +
    "far past what the metro contains is a deep offset the vendor is likelier to refuse."
  );
}

/**
 * A vendor that refused: park the pull for another tick, or refuse it by name.
 *
 * ‼️ PARKING MEANS LEAVING THE BATCH IN `pulling`, WHICH IS THE WHOLE FIX. `pulling` is in
 * ACTIVE_STATUSES (src/lib/scraper/store.ts) and `error` is not, so the old `fail()` here moved the
 * row off the cron's worklist and the retry became unreachable. Measured on batch
 * 7a472c40-0ef8-40ce-ac57-88950642a8df: one HTTP 500, cost_usd 0, raw_count 0, and an approved pull
 * of a whole metro gone.
 *
 * ‼️ AND THE ERROR IS NOT STORED ON THE RUN WHEN IT PARKS. sweepPullMaps fails a batch whose run
 * carries an `error`, so writing the reason there would have the next tick kill the batch this
 * function just kept alive. The Slack thread is the record of a parked attempt; `error` stays for
 * the terminal one.
 *
 * ‼️ THE FAILED ATTEMPT'S COST IS STILL RECORDED. DataForSEO charges a task fee per call whether
 * or not the page answered, so an attempt that delivered nothing was not free, and a run that
 * forgets it reports the metro as cheaper than it was.
 */
async function parkOrRefusePull(
  batch: BatchRow,
  runId: string,
  command: MapsCommand,
  pageError: string,
  costUsd: number
): Promise<void> {
  const run = await getRun(runId);
  const used = run?.pull_attempts ?? 1;
  const spent = Number(run?.cost_usd ?? 0) + costUsd;

  if (used >= PULL_MAX_ATTEMPTS) {
    const line = pullRefusalLine(command, used, pageError);
    await updateRun(runId, {
      cost_usd: spent,
      error: line,
      stage: "error",
      finished_at: new Date().toISOString(),
      // Taken back, because nothing was bought under it. The batch is in `error` by the time this
      // lands, so no reaction can act on it either way; clearing it keeps the ledger honest rather
      // than leaving a release standing over a purchase that never happened.
      spend_approved_at: null,
    });
    await fail(batch, line);
    return;
  }

  await updateRun(runId, { cost_usd: spent });
  await updateBatch(batch.id, { status: "pulling" });
  await say(
    batch,
    ":hourglass_flowing_sand: *DataForSEO refused that page and nothing was stored.* " + pageError +
      "\n  Attempt " + used + " of " + PULL_MAX_ATTEMPTS + ". The approval still stands, so the next " +
      "cron tick tries again by itself. Nothing to do here unless this says attempt " +
      PULL_MAX_ATTEMPTS + "."
  );
}

async function pullFromDataForSeo(
  batch: BatchRow,
  runId: string,
  command: MapsCommand,
  /** See releaseMapsPull: the plan path releases a chunk with no reaction on that chunk's card. */
  approvedBy = "slack_reaction"
): Promise<void> {
  if (!dfsPlacesConfigured()) {
    await updateRun(runId, { error: "DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD are not set" });
    await say(
      batch,
      ":no_entry: *DataForSEO is not configured*, so nothing was bought. Set `DATAFORSEO_LOGIN` and " +
        "`DATAFORSEO_PASSWORD`, or run the command again with `| via outscraper`."
    );
    await fail(batch, "DataForSEO has no credentials");
    return;
  }

  // ‼️ GEOCODE BEFORE SPENDING, AND REFUSE RATHER THAN GUESS. The listings endpoint ignores a location
  // NAME and answers globally, so a pull with no coordinate does not fail, it quietly buys med spas in
  // Doncaster and Shenzhen and charges for them. The coordinate is the filter; without one there is
  // nothing to buy.
  // ‼️ A CELL ALREADY IS A COORDINATE, SO THERE IS NOTHING TO RESOLVE AND NOTHING TO GUESS. When the
  // metro slot held a lat,lon,radiusKm triple the geocoder is skipped entirely, and `command.metro` is
  // handed to the vendor verbatim, because cellKey is byte-identical to `location_coordinate`.
  const place = command.cell
    ? { lat: command.cell.lat, lon: command.cell.lon, label: command.metro }
    : await geocodeMetro(command.locationName);
  if (!place) {
    await fail(
      batch,
      "I could not find `" + command.metro + "` on the map, so I will not guess a coordinate and buy " +
        "the wrong city. Try it as `City ST`, for example `Dallas TX`."
    );
    return;
  }

  // ‼️ THE CAP IS CHECKED BEFORE THE COUNT IS RAISED AND THE COUNT IS RAISED BEFORE THE MONEY
  // IS ASKED FOR. Checked first, a run already at the cap cannot be driven again by a second caller;
  // raised before the fetch, a lambda killed mid-fetch still leaves the attempt recorded. The other
  // order is a spin: an attempt counted on the way out is never counted on the attempts that die,
  // so the cap is never reached and the cron asks forever.
  const before = await getRun(runId);
  const attempt = (before?.pull_attempts ?? 0) + 1;
  if (attempt > PULL_MAX_ATTEMPTS) {
    await fail(batch, pullRefusalLine(command, attempt - 1, before?.error ?? null));
    return;
  }

  const now = new Date().toISOString();
  // ‼️ THE APPROVAL AND THE CLOCK ARE WRITTEN ONCE, ON THE FIRST ATTEMPT ONLY, and both for a
  // concrete reason. started_at is the boundary dropCrossRunDuplicates compares against
  // (`created_at < started_at`), so moving it forward on a retry would change which copy of a
  // duplicated clinic counts as the earliest one. And re-stamping spend_approved_at on a tick nobody
  // reacted to would have the spend ledger claim a second human release that never happened.
  const approval: Record<string, unknown> = { pull_attempts: attempt, error: null };
  if (!before?.spend_approved_at) {
    approval.spend_approved_at = now;
    approval.spend_approved_by = approvedBy;
  }
  if (!before?.started_at) approval.started_at = now;
  await updateRun(runId, approval);
  await updateBatch(batch.id, { status: "pulling" });

  // ‼️ THE OFFSET IS WHAT MAKES A SECOND PULL DIFFERENT ROWS RATHER THAN THE SAME 500 AGAIN. Without
  // it every pull of a metro returns the same top slice, so a deeper pull would buy a duplicate list
  // and pay for it (raw_leads is unique on run_id + place_id only WITHIN a run, so the same
  // businesses land again as new rows under the new run). Measured against DataForSEO on 2026-09-28:
  // offsets 0 / 100 / 200 for Dallas returned 300 distinct businesses with zero overlap.
  // ‼️ ONE COMMAND, SEVERAL CALLS, BECAUSE THE ENDPOINT CLAMPS `limit` TO 1000 PER TASK. Asking for
  // 5,000 in one call does not fail, it silently returns 1,000, which would look exactly like a cell
  // that ran out of businesses and would mark it finished with 4,000 unbought. So the clamp is
  // honoured here rather than discovered downstream.
  //
  // ‼️ AND IT STOPS ON THE VENDOR'S OWN NUMBER, NEVER ON A SHORT PAGE. total_count is exact, so the
  // loop ends when the offset reaches it; a page that comes back short of its limit for any other
  // reason (a transient error, a deep offset) must not be read as "there is no more".
  const coordinate = place.lat + "," + place.lon + "," + command.radiusKm;
  const items: DfsListing[] = [];
  let costUsd = 0;
  let totalCount = 0;
  let calls = 0;
  let pageError: string | null = null;

  // ‼️ A HARD CALL BUDGET, BECAUSE EVERY ITERATION SPENDS A TASK FEE. The loop advances by the rows
  // actually delivered, so a vendor returning one row a page would otherwise make a call per row:
  // 5,000 HTTP requests, 5,000 task fees, and a lambda that dies long before it finishes. Two spare
  // calls above the arithmetic minimum absorb a short page without allowing a spin.
  const maxCalls = Math.ceil(command.limit / MAPS_PAGE_MAX) + 2;

  for (let got = 0; got < command.limit; ) {
    if (calls >= maxCalls) break;
    const offset = command.offset + got;
    // The offset ceiling is measured, not guessed: 100,000 succeeded and 110,000 did not.
    if (offset >= MAPS_OFFSET_MAX) break;
    const want = Math.min(MAPS_PAGE_MAX, command.limit - got);

    const page = await searchListings({
      categories: command.categories,
      locationCoordinate: coordinate,
      limit: want,
      offset,
    });
    calls += 1;
    costUsd += page.costUsd;

    if (!page.ok) {
      // ‼️ A FAILED PAGE AFTER A GOOD ONE KEEPS WHAT IT ALREADY BOUGHT. Those records are paid for and
      // discarding them would mean re-buying them. The error is reported on the card instead, and the
      // cell is left short of its measurement, so the walk offers the remainder again rather than
      // treating the cell as finished.
      pageError = page.error ?? "DataForSEO refused the query";
      break;
    }

    totalCount = Math.max(totalCount, page.totalCount);
    items.push(...page.items);
    got += page.items.length;

    // Exhausted: the vendor has no more rows inside this circle.
    if (!page.items.length) break;
    if (offset + page.items.length >= page.totalCount) break;
  }

  if (!items.length) {
    // ‼️ AN EMPTY ANSWER AND A REFUSED QUERY ARE DIFFERENT THINGS, and this used to treat them
    // as one. `pageError` is the discriminator: set means the vendor failed to answer, absent means
    // it answered "nothing here". A metro with no med spas is a REAL result and retrying it three
    // times buys the same nothing three times; a 500 is a bad second and killing the batch for it
    // throws away an approved pull. Same tri-state doctrine as mxRecords in mx.ts, where null and []
    // mean opposite things.
    if (pageError) {
      return parkOrRefusePull(batch, runId, command, pageError, costUsd);
    }
    await updateRun(runId, { spend_approved_at: null });
    await fail(batch, "DataForSEO returned no businesses for this search");
    return;
  }

  const found = { items, totalCount, costUsd, ok: true as const };

  const rows = found.items
    .map((item) =>
      fromDataForSeo(item, {
        runId,
        sourceQuery: command.query,
        sourceMetro: command.metro,
        verticalSlug: command.vertical,
      })
    )
    .filter((r): r is NonNullable<typeof r> => r !== null);

  const stored = await storeRawLeads(rows);

  // pull_finished_at is set even on an empty result, for the reason sweepPullMaps states: an empty
  // metro is a real answer, and a row count can never be the marker.
  await updateRun(runId, {
    pull_finished_at: new Date().toISOString(),
    raw_count: stored.inserted,
    // ‼️ ADDED, NEVER ASSIGNED. A pull that failed twice and succeeded on the third attempt was
    // charged a task fee for all three, and overwriting here would report the metro as costing only
    // what the winning attempt cost. See RunRow.cost_usd.
    cost_usd: Number(before?.cost_usd ?? 0) + found.costUsd,
    // ‼️ THE CIRCLE'S OWN SIZE, WHICH WAS BEING THROWN AWAY ON EVERY NAMED-METRO PULL. total_count
    // comes back free on every DataForSEO response, and until now it only reached the Slack card:
    // "Dallas, Texas, United States within 40km has 1,765 matching these categories in total" lived
    // in one message and nowhere else. It is the denominator behind "is this metro finished", which
    // is the single decision /dashboard/territory exists to support.
    //
    // ‼️ A MAXIMUM, FOR THE REASON scraper_cells TAKES ONE. The vendor's index is live and read
    // 159,075 then 159,074 seconds apart on 2026-09-28. Following an upward drift loses nothing;
    // writing a downward one would make a finished metro look unfinished and buy it again.
    metro_total_count: Math.max(found.totalCount, before?.metro_total_count ?? 0),
    error: stored.error ?? null,
  });

  // ‼️ EVERY RECORD PULL RE-MEASURES ITS OWN CELL FOR FREE, because total_count comes back on every
  // response. Raised by max() only: the index is live, so following an upward drift means no row is
  // lost, while a downward one must never lower the number a finished cell was finished against.
  if (command.cell) {
    await bumpCellTotal({
      verticalSlug: command.vertical,
      categoriesKey: categoriesKey(command.categories),
      cellKey: command.metro,
      observed: found.totalCount,
    });
  }

  await say(
    batch,
    [
      "Pulled *" + stored.inserted + "* businesses from DataForSEO for $" + found.costUsd.toFixed(4) +
        (calls > 1 ? "  _(" + calls + " pages)_" : "") + ".",
      pageError ? "  :warning: a page failed and the rest was kept: " + pageError : "",
      "  `" + place.label + "` within " + command.radiusKm + "km has *" + found.totalCount +
        "* matching these categories in total, so raise `limit` to go deeper or `radius` to go wider.",
      stored.skipped ? "  " + stored.skipped + " were already in this run and were not stored twice." : "",
    ].filter(Boolean).join("\n")
  );

  const fresh = await getBatch(batch.id);
  if (fresh) await advanceBatch(fresh);
}

/**
 * Stage 1 for a Maps pull: wait for the webhook, then hand over to `qualifying`.
 *
 * THE MARKER IS pull_finished_at, NEVER raw_count. A metro with no results is a REAL ANSWER, and
 * polling on a row count would leave that batch inside ACTIVE_STATUSES forever, with the cron
 * re-reading it every five minutes and nothing to say.
 *
 * AND IT HAS A TIMEOUT, because a webhook that never arrives is the other way to poll forever. The
 * thing being trusted here is Outscraper's delivery, and that is not ours.
 */
async function sweepPullMaps(batch: BatchRow): Promise<boolean> {
  const runId = batch.list_run_id;
  if (!runId) {
    await fail(batch, "this pull has no run");
    return false;
  }

  // ‼️ A MEASUREMENT STEP THAT IS STILL IN `pulling` DIED MID-STEP, AND THE CRON MUST NOT FINISH IT.
  // `releaseCellProbes` does all its work inside the reaction and marks itself done; reaching here in
  // `pulling` means the lambda was cut off part way through. The circles already measured ARE STORED
  // (they are written per step, and the unique index makes a re-run idempotent), so the honest outcome
  // is to fail this batch by name and let somebody run `cells` again. Re-driving it here would spend
  // money on a tick nobody reacted to, which is the one thing the cron may never do.
  if (batch.workflow === "mapsprobe") {
    await fail(
      batch,
      "this measurement step stopped part way through. Whatever it had already counted is stored and " +
        "was not paid for twice, so nothing is lost. Run the `cells` command again to measure the rest."
    );
    return false;
  }
  const run = await getRun(runId);
  if (!run) {
    await fail(batch, "the run row for this pull has gone");
    return false;
  }
  if (run.error) {
    await fail(batch, run.error);
    return false;
  }

  if (!run.pull_finished_at) {
    // ‼️ A DataForSEO PULL HAS NOTHING TO WAIT FOR, AND THAT IS WHY IT IS BRANCHED ON HERE. That
    // door is synchronous: pullFromDataForSeo either returns with the rows in raw_leads or it parks
    // the batch for another attempt. Falling through to the Outscraper wait below would sit for six
    // hours and then blame a webhook that was never registered, which is what a parked DataForSEO
    // pull used to do before it was made parkable at all.
    //
    // ‼️ THE SOURCE IS RE-READ FROM THE COMMAND, THE SAME WAY releaseMapsPull READS IT. The two
    // doors are told apart BY NAME, never by which columns happen to be null: `pull_request_id` is
    // absent on a DataForSEO run and also absent on an Outscraper run whose submit failed.
    const reparsed = parseMapsCommand(batch.batch_label ?? "");
    if (reparsed.ok && reparsed.command.source === "dataforseo") {
      // ‼️ THE CRON MAY HONOUR AN APPROVAL. IT MAY NEVER GIVE ONE. A batch sitting in `pulling`
      // with no `spend_approved_at` is a batch nobody released, and re-driving it here would be the
      // cron spending money on a tick nobody reacted to: the one thing this lane forbids outright.
      // Retrying a pull whose approval is already on file is the opposite, it is finishing what was
      // released. PULL_MAX_ATTEMPTS is what keeps that from becoming an open tab.
      if (!run.spend_approved_at) return false;
      // It advances the batch itself when the rows land, and parks or refuses when they do not.
      await pullFromDataForSeo(batch, runId, reparsed.command);
      return false;
    }

    const startedAt = run.started_at ? Date.parse(run.started_at) : Date.now();
    if (Number.isFinite(startedAt) && Date.now() - startedAt > PULL_TIMEOUT_MS) {
      await fail(
        batch,
        "Outscraper never delivered request `" + (run.pull_request_id ?? "unknown") + "`, and it has been " +
          Math.round((Date.now() - startedAt) / 3600000) + " hours. Nothing was qualified and nothing " +
          "further was spent. Re-run the command to try again."
      );
      return false;
    }
    return false; // Still waiting. The cron asks again on the next tick.
  }

  const funnel = await funnelFor(runId);
  if (!funnel.raw) {
    await say(
      batch,
      ":mag: *That pull came back empty.* Outscraper found nothing for `" + (run.label ?? "that search") +
        "`, so nothing was qualified and nothing more will be spent. A different search term or metro is " +
        "the thing to change."
    );
    await updateRun(runId, { stage: "done", finished_at: new Date().toISOString() });
    await updateBatch(batch.id, { status: "done" });
    return false;
  }

  await say(
    batch,
    "Pulled *" + funnel.raw + "* businesses. Qualifying them against the `" +
      (run.vertical_slug ?? DEFAULT_VERTICAL) + "` profile next."
  );
  await updateRun(runId, { stage: "qualifying", raw_count: funnel.raw });
  await updateBatch(batch.id, { status: "qualifying", total_rows: funnel.raw });
  return true;
}

/**
 * Stage 1, whichever door the rows came through.
 *
 * ‼️ AN EXHAUSTIVE SWITCH WITH A `never` DEFAULT, FOR THE REASON beginWorkflow STATES. This is the
 * second place in the lane that dispatches on the arm, and a fall-through here would be the same
 * class of bug as the four `else -> score` ones: a Maps batch running the CSV path would call
 * reloadCsv, throw on a null slack_file_id, and fail() terminally.
 *
 * ‼️ AND IT BRANCHES ON THE WORKFLOW, NEVER ON `slack_file_id === null`. Inferring intent from the
 * absence of a value is exactly the bug family this file's comments are about: a CSV batch whose
 * file id failed to store would silently become a Maps pull.
 */
async function sweepPull(batch: BatchRow): Promise<boolean> {
  switch (batch.workflow) {
    case "mapspull":
    // ‼️ A MEASUREMENT STEP IN `pulling` DIED MID-STEP, and sweepPullMaps refuses it by name at the
    // top rather than finishing it. Routed here on purpose rather than to the fail() arm below, so
    // the message says what actually happened and what is safe to re-run.
    case "mapsprobe":
      return sweepPullMaps(batch);
    case "listprep":
      return sweepPullCsv(batch);
    case "filter":
    case "score":
    case null:
      // `pulling` belongs to workflow C, to 4️⃣ and to the measurement step (which handles itself in
      // sweepPullMaps above). Anything else here is a batch that was moved into a status its arm does
      // not own, which is a bug worth naming rather than guessing past.
      await fail(batch, "a `" + String(batch.workflow) + "` batch reached the pull stage, which it does not own.");
      return false;
    default: {
      const _never: never = batch.workflow;
      throw new Error("unhandled workflow at the pull stage: " + String(_never));
    }
  }
}

/** Stage 1 for a dropped file: the CSV into `raw_leads`. Synchronous, so it finishes in one tick. */
async function sweepPullCsv(batch: BatchRow): Promise<boolean> {
  if (!batch.list_run_id) {
    await fail(batch, "the pipeline run is missing, so there is nothing to pull into.");
    return false;
  }

  const parsed = await reloadCsv(batch);
  const cols = dedupeColumns(parsed.headers);
  if (!cols.company || !cols.website) {
    await fail(batch, "the company or website column vanished between the pick and the pull.");
    return false;
  }

  // Read the vertical back off the run rather than re-resolving it from the caption. beginListPrep
  // already decided, and this arm can be re-driven on a later tick.
  const verticalSlug = (await getRun(batch.list_run_id))?.vertical_slug || DEFAULT_VERTICAL;

  const headers = parsed.headers;
  const pick = (names: string[]): string | null =>
    headers.find((h) => names.includes(h.trim().toLowerCase())) ?? null;

  const csvCols: CsvColumns = {
    company: cols.company,
    website: cols.website,
    city: cols.city,
    state: resolveStateColumn(headers),
    phone: cols.phone,
    email: cols.email,
    // Maps-shaped extras. Absent is normal and costs verdict quality, not correctness: qualify.ts
    // feeds category and review count to the model, so a file without them is judged on less.
    rating: pick(["rating", "stars", "average rating"]),
    reviews: pick(["reviews", "review count", "reviews count", "number of reviews", "user ratings total"]),
    categories: pick(["categories", "category", "type", "types", "subtypes", "primary type"]),
    placeId: pick(["place_id", "place id", "google_id", "google id", "cid"]),
  };

  // ‼️ THE DROP'S DUPLICATES NEVER ENTER raw_leads. Same reasoning as beginScoreWorkflow's Riga
  // comment: a row that is not in the table is never qualified, never crawled, and never has a
  // MillionVerifier credit spent on it. Filtering here is cheaper than filtering at every stage.
  const skip = skipIndexesOf(batch);
  const inputs: RawLeadInput[] = [];
  parsed.rows.forEach((row, i) => {
    if (skip.has(i)) return;
    const mapped = fromCsv(row, {
      runId: batch.list_run_id as string,
      rowIndex: i,
      cols: csvCols,
      sourceQuery: batch.batch_label,
      verticalSlug,
    });
    if (mapped) inputs.push(mapped);
  });

  const stored = await storeRawLeads(inputs);
  if (stored.error) {
    await fail(batch, stored.error);
    return false;
  }

  const nameless = parsed.rows.length - skip.size - inputs.length;
  await updateRun(batch.list_run_id, { stage: "qualifying", raw_count: inputs.length });
  await updateBatch(batch.id, { status: "qualifying" });

  await say(
    batch,
    ":inbox_tray: " + stored.inserted + " leads in, qualifying against the profile now." +
      (nameless > 0 ? "  _" + nameless + " had no business name and could not be stored._" : "")
  );
  return true;
}

/** Stage 2: keep or drop, in chunks, writing each chunk before the next is asked for. */
async function sweepQualify(batch: BatchRow, deadline: number): Promise<boolean> {
  const runId = batch.list_run_id;
  if (!runId) return false;

  // The free rules first, exactly as filter.ts runs its string checks before the DNS lookup.
  await dropWebsiteless(runId);

  // ‼️ THE CROSS-RUN DUPLICATE, WHICH IS FREE FOR THE SAME REASON AND SAVES THE SAME MONEY.
  // Overlapping cells deliver the same clinic under several runs by design, and raw_leads is unique on
  // (run_id, place_id) only WITHIN a run, so without this every duplicate is judged again at full
  // price. It writes an ordinary drop reason, so it groups on the drop-review card like any verdict.
  //
  // ‼️ AND IT RUNS BEFORE applyFreeRules BELOW, WHICH IS NOT THE ORDER IT WAS WRITTEN IN. A
  // second copy of a clinic that reached the per-row rules first would be routed to the CALL list,
  // where the earlier copy already sits, and the person dialling would ring the same front desk
  // twice. Dropped first, it never reaches them. The cheaper query also happens to be the one that
  // can be answered in bulk, so this is the right order on both counts.
  const reDropped = await dropCrossRunDuplicates(runId);
  if (reDropped > 0) {
    await say(
      batch,
      ":recycle: " + reDropped + " of these were already pulled under an earlier run, from a cell that " +
        "overlaps this one. Dropped before the model was asked, so they cost nothing to judge."
    );
  }

  // ‼️ THE TWO RULES SQL CANNOT ANSWER. The aggregator host list is TypeScript
  // (NON_IDENTIFYING_HOSTS in dedup.ts, 27 entries) and "how many rows in this pull share this
  // domain" needs the pull in hand. Replayed over the Dallas 500 on 2026-10-08 they decide 33 rows:
  //
  //   17  Instagram, Facebook, Vagaro or Square only      -> the call list, not the bin
  //   16  usdermatologypartners.com x6, handandstone.com x4, massageenvy x3, thefacehaus.com x3
  //
  // ‼️ THE SAVING IS SMALL AND THE ROUTING IS THE POINT. 33 of 500 is about 7% of the model calls,
  // which at four cents a batch is pennies. What actually changes is where those 17 go: they used to
  // be dropped with a Haiku reason and never looked at again, and they are real trading clinics with
  // phone numbers. The other 16 of the 32 shared-domain rows are PAIRS, left for the model on
  // purpose, because the ICP's buyer is "one to three locations" and a two-site group is exactly it.
  const free = await applyFreeRules(runId);
  if (free.call + free.drop > 0) {
    await say(
      batch,
      ":scissors: " + (free.call + free.drop) + " were decided for free before the model was asked.  " +
        free.call + " to the call list (a booking page or a social profile rather than their own " +
        "domain), " + free.drop + " dropped (one domain across three or more locations)."
    );
  }

  while (Date.now() < deadline) {
    const chunk = await pendingQualify(runId, QUALIFY_CHUNK);
    if (!chunk.length) break;

    // ‼️ NO FALLBACK PROFILE. This used to fall back to the med spa ICP when icp_text was somehow
    // missing, which would judge a dentist list against the wrong buyer and spend a model call per
    // row doing it, with drop reasons that read like a bad list rather than a bad lookup. startRun
    // writes icp_text on every run, so a null here means something is wrong that guessing hides.
    const icp = (await getRun(runId))?.icp_text;
    if (!icp) {
      await fail(batch, "this run has no buyer profile on file, so nothing can be judged.");
      return false;
    }
    // ‼️ THE VERTICAL IS READ OFF THE RUN, NEVER RE-RESOLVED FROM THE CAPTION. beginListPrep
    // decided it once and wrote it there, for the reason it states: the alias table is editable, and
    // a run whose rows were pulled under one vertical and tiered under another is not something the
    // drop-review card could explain. Same contract as icp_text.
    const runVertical = (await getRun(runId))?.vertical_slug ?? DEFAULT_VERTICAL;
    let verdicts = await qualifyChunk(chunk, icp, runVertical);

    // ‼️ ONE RETRY, THEN THE ROW IS PARKED AS UNJUDGED. A model timeout is usually transient, so
    // re-asking once inside the same tick is worth it. Re-asking FOREVER is not: without the
    // second write below, a chunk the model deterministically chokes on comes back every five
    // minutes and the batch never leaves `qualifying`.
    const unjudged = verdicts.filter((v) => v.keep === null).map((v) => v.id);
    if (unjudged.length) {
      const retry = await qualifyChunk(chunk.filter((c) => unjudged.includes(c.id)), icp, runVertical);
      const byId = new Map(retry.map((v) => [v.id, v]));
      verdicts = verdicts.map((v) => (v.keep === null && byId.get(v.id) ? byId.get(v.id)! : v));
    }
    // Anything still unjudged gets a reason written WITHOUT a keep, which is the middle state that
    // takes it off the worklist while keeping it out of the drop counts. See listprep.ts.
    verdicts = verdicts.map((v) =>
      v.keep === null && !v.reason ? { ...v, reason: "the model did not return a verdict twice" } : v
    );

    await writeVerdicts(verdicts, QUALIFY_MODEL);
  }

  const left = await pendingQualify(runId, 1);
  if (left.length) return false; // Budget ran out. Same worklist next tick, nothing re-asked.

  const tally = await qualifyTally(runId);
  await updateRun(runId, { stage: "qualified", qualified_count: tally.kept });
  await updateBatch(batch.id, { status: "qualified" });
  return true;
}

/** The human checkpoint. Guarded on `drop_review_ts`, posts once, advances never. */
async function postDropReview(batch: BatchRow): Promise<void> {
  const runId = batch.list_run_id;
  if (!runId) return;
  const run = await getRun(runId);
  if (!run || run.drop_review_ts) return;

  const tally = await qualifyTally(runId);
  const tiers = await tierTally(runId);
  const reasons = await dropReasons(runId);
  const groups = groupDrops(
    reasons.map((r) => ({ keep: false, reason: r.reason, businessName: r.name }))
  );

  const dropped = await droppedRows(runId);
  if (dropped.length) {
    await uploadCsv(
      batch,
      "dropped.csv",
      toCsv(["business_name", "website", "city", "state", "qualify_reason"], dropped)
    );
  }

  const ts = await say(
    batch,
    dropReviewLines({
      raw: tally.raw,
      kept: tally.kept,
      unjudged: tally.unjudged,
      groups,
      tiers,
    }).join("\n")
  );
  if (ts) await updateRun(runId, { drop_review_ts: ts });
}

/** Stage 4: the owner's name, then the address. Both free. */
async function sweepEnrich(batch: BatchRow, deadline: number): Promise<boolean> {
  const runId = batch.list_run_id;
  if (!runId) return false;

  while (Date.now() < deadline) {
    const batchOf = await pendingEnrich(runId, 25);
    if (!batchOf.length) break;

    for (const lead of batchOf) {
      if (Date.now() >= deadline) break;

      // ‼️ ONE PASS OVER THE SITE, ANSWERING BOTH QUESTIONS. This used to be two: scrapeOwnerName
      // walked seven paths, then the site-scrape rung walked seven more, five of them the same URLs,
      // with no HTTP cache between them. At a 6000 ms timeout that is 84 seconds for one dead site,
      // and the deadline below is checked per LEAD rather than per page, so three dead sites in a
      // row ate a whole 240 second tick and the batch made no progress.
      //
      // ‼️ THE NAME STILL COMES BEFORE THE ADDRESS, AND STILL IS NOT A WATERFALL RUNG. `ownerName`
      // is an INPUT the later rungs search on (a permutation rung cannot permute without it), it
      // decides whether a same-domain address ranks as the owner or below info@, and a site that
      // yields a name but no address must still store the name. A Provider that returns null on
      // "no email" cannot carry any of that.
      let ownerName = lead.ownerName;
      let siteEmail: { email: string; source: string | null } | null | undefined;
      if (lead.website) {
        try {
          const pass = await crawlSite(lead.website, { deadline, ownerName });
          if (!ownerName && pass.ownerName) {
            ownerName = pass.ownerName;
            await setOwnerName(lead.id, ownerName);
          }
          // ‼️ A MISS IS RECORDED AS null, NOT LEFT undefined. Leaving it undefined tells the rung
          // "nobody has crawled this", and it fetches the whole site again.
          siteEmail = pass.email ? { email: pass.email, source: pass.source } : null;
        } catch {
          // A site that refuses a crawl is not a failed lead, and it is not a crawled one either:
          // leaving siteEmail undefined lets the rung try, which is the old behaviour.
        }
      }

      // ‼️ THE REGISTRY IS ASKED ONLY WHEN THE SITE DID NOT SAY, AND THAT ORDER IS THE WHOLE POINT.
      // A clinic's own About page naming its founder is better evidence than a federal filing, and it
      // has already been fetched by the crawl above. This rung exists for the ~45 companies per 100
      // that the crawl leaves nameless, measured on the 500-record Dallas pull. Free, cached for six
      // months, and a refusal when the business name does not match is an ordinary outcome: plenty of
      // facial and skin care businesses employ no licensed clinician and so have no NPI at all.
      if (!ownerName) {
        const owner = await nppesOwner({
          businessName: lead.businessName,
          city: lead.city ?? null,
          state: lead.state ?? null,
        });
        if (owner) {
          ownerName = owner.firstName + " " + owner.lastName;
          await setOwnerName(lead.id, ownerName);
        }
      }

      // Who runs this domain's mail decides which rungs are worth asking. One cached DNS lookup per
      // domain, and the free pre-filter before the upload reads the same cache entry.
      const mailProvider = lead.domain ? await mailProviderOf(lead.domain) : null;

      const fileEmail = sourceEmailOf(lead.raw, batch.headers ?? []);
      const result = await enrichOne({
        id: lead.id,
        businessName: lead.businessName,
        domain: lead.domain ?? "",
        ownerName,
        city: lead.city,
        state: lead.state,
        website: lead.website,
        fileEmail,
        siteEmail,
        mailProvider,
      });
      await recordEnrichment({
        runId,
        rawLeadId: lead.id,
        hit: result.hit,
        attempts: result.attempts,
      });
    }
  }

  const left = await pendingEnrich(runId, 1);
  if (left.length) return false;

  const funnel = await funnelFor(runId);
  await updateRun(runId, { stage: "verifying", enriched_count: funnel.enriched });

  const unverified = await unverifiedEmails(runId);
  if (!unverified.length) {
    // Nothing to verify means nothing to send, and saying so beats an empty MillionVerifier card.
    await say(
      batch,
      ":warning: *No addresses were found* on any of the " + funnel.qualified +
        " kept sites, so there is nothing to verify. `dropped.csv` above shows what was cut; if " +
        "that looks wrong the ICP is the thing to change."
    );
    await updateRun(runId, { stage: "done", finished_at: new Date().toISOString() });
    await updateBatch(batch.id, { status: "done" });
    return false;
  }

  await updateBatch(batch.id, { status: "verifying", mv_awaiting_approval: true });
  const mvTs = await say(
    batch,
    [
      ...enrichLines(summarize(await enrichAttemptsFor(runId))),
      "",
      ":white_check_mark: to verify those " + unverified.length +
        " addresses with MillionVerifier. Nothing is uploaded until you react.",
    ].join("\n")
  );
  // ‼️ THE CARD'S ts IS THE GATE, AND NOT STORING IT MADE THIS CARD UNREACTABLE. `batchByGateTs`
  // resolves a reaction by matching the message ts against the gate columns, so a card whose ts was
  // never written resolves to NO gate: the ✅ is read, matched against nothing, and silently ignored.
  // The card sat there looking like it was waiting for a human who had already clicked it. Measured on
  // the first 500-lead Dallas pull, 2026-09-28: 64 addresses found, and the run could not be released.
  // The sibling card in releaseMvUpload has always stored its ts; this one never did.
  if (mvTs) await updateBatch(batch.id, { mv_approval_ts: mvTs });
  return false;
}

/** What the free pre-filter threw away, for the card. Counts, never rates. */
interface FreeRejectTally {
  bad_syntax: number;
  disposable: number;
  no_mx: number;
  duplicate_in_run: number;
}

/**
 * Throw away everything answerable for $0 before the upload.
 *
 * ‼️ MILLIONVERIFIER BILLS PER ADDRESS UPLOADED, NOT PER ADDRESS THAT COMES BACK OK. So a syntax
 * failure, a disposable domain, a domain with no MX and a duplicate within this run are all things
 * we currently PAY to be told. 23% of the med spa batch has no MX at all.
 *
 * ‼️ AN UNDETERMINED MX VERDICT IS UPLOADED, NOT REJECTED. `resolveMxBatch` returns null for
 * "could not tell", and mx.ts exists to keep that separate from false. Collapsing the two here is
 * worse than it looks: after this filter a false no-MX does not merely mislabel a row, it DROPS a
 * deliverable address before anything can correct it.
 *
 * Order is cheapest first: no lookup, then a set membership, then a map lookup, then DNS.
 */
async function freeRejects(
  rows: readonly { id: string; email: string }[],
  deadline: number
): Promise<{ rejects: { id: string; kind: FreeRejectKind }[]; tally: FreeRejectTally }> {
  const tally: FreeRejectTally = { bad_syntax: 0, disposable: 0, no_mx: 0, duplicate_in_run: 0 };
  const rejects: { id: string; kind: FreeRejectKind }[] = [];
  const keep: { id: string; email: string; domain: string }[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const email = row.email.trim().toLowerCase();
    const domain = emailDomain(email);
    if (!domain) {
      rejects.push({ id: row.id, kind: "bad_syntax" });
      tally.bad_syntax++;
      continue;
    }
    if (isDisposableDomain(domain)) {
      rejects.push({ id: row.id, kind: "disposable" });
      tally.disposable++;
      continue;
    }
    // ‼️ THE GRAIN OF sendable_leads IS ONE ROW PER RAW LEAD, so two locations of one chain sharing
    // info@chain.com are two rows and MillionVerifier bills for both.
    if (seen.has(email)) {
      rejects.push({ id: row.id, kind: "duplicate_in_run" });
      tally.duplicate_in_run++;
      continue;
    }
    seen.add(email);
    keep.push({ id: row.id, email, domain });
  }

  // One batched DNS pass over the distinct domains, so a chain's ten locations cost one lookup.
  const domains = new Set(keep.map((k) => k.domain));
  const mx = await resolveMxBatch(domains, { deadline });
  for (const k of keep) {
    if (mx.verdicts.get(k.domain) === false) {
      rejects.push({ id: k.id, kind: "no_mx" });
      tally.no_mx++;
    }
  }

  return { rejects, tally };
}

/** The line that makes the saving visible instead of asserted. */
function freeRejectLine(tally: FreeRejectTally, uploading: number): string[] {
  const total = tally.bad_syntax + tally.disposable + tally.no_mx + tally.duplicate_in_run;
  if (!total) return ["All " + uploading + " addresses cleared the free checks, so none were dropped."];
  const parts: string[] = [];
  if (tally.no_mx) parts.push(tally.no_mx + " no MX");
  if (tally.bad_syntax) parts.push(tally.bad_syntax + " bad syntax");
  if (tally.disposable) parts.push(tally.disposable + " disposable");
  if (tally.duplicate_in_run) parts.push(tally.duplicate_in_run + " duplicate in this run");
  return [
    ":moneybag: *" + total + " rejected for free* before anything was bought (" + parts.join(", ") + ").",
    "  Uploading " + uploading + ". MillionVerifier bills per address uploaded, so those " + total +
      " were the ones worth not sending.",
  ];
}

/** Stage 5: MillionVerifier, reusing workflow 1's gate and client. */
async function pollListPrepVerification(batch: BatchRow): Promise<void> {
  const runId = batch.list_run_id;
  if (!runId) return;
  if (batch.mv_awaiting_approval) return; // Still behind the ✅.

  if (!batch.mv_file_id) {
    const rows = await unverifiedEmails(runId);
    if (!rows.length) {
      await updateBatch(batch.id, { status: "catchall_recheck" });
      return;
    }

    // ‼️ THE FREE FILTER RUNS BEFORE THE UPLOAD, AND ITS VERDICTS ARE WRITTEN DOWN. Filtering in
    // memory alone would save nothing: unverifiedEmails selects on `verified_at is null`, so an
    // unwritten reject comes back on the next tick and gets uploaded then.
    const { rejects, tally } = await freeRejects(rows, Date.now() + MX_BUDGET_MS);
    if (rejects.length) await applyFreeRejects(runId, rejects);

    const rejected = new Set(rejects.map((r) => r.id));
    const toUpload = rows.filter((r) => !rejected.has(r.id));

    if (!toUpload.length) {
      await say(
        batch,
        [
          ...freeRejectLine(tally, 0),
          "",
          ":warning: *Nothing is left to verify*, so nothing was uploaded and nothing was spent.",
        ].join("\n")
      );
      await updateBatch(batch.id, { status: "catchall_recheck" });
      const afterAll = await getBatch(batch.id);
      if (afterAll) await advanceBatch(afterAll);
      return;
    }

    if (rejects.length) await say(batch, freeRejectLine(tally, toUpload.length).join("\n"));

    const info = await uploadEmails(
      toUpload.map((r) => r.email),
      (batch.file_name ?? "sendable") + ".txt"
    );
    await updateBatch(batch.id, {
      mv_file_id: info.file_id,
      mv_status: info.status,
      // The clock the stall alarm measures against. Written with the file id, in the same update,
      // so a batch can never carry one without the other.
      mv_uploaded_at: new Date().toISOString(),
    });
    return;
  }

  const info = await fileInfo(batch.mv_file_id);
  await updateBatch(batch.id, { mv_status: info.status, mv_counts: info as unknown as Record<string, unknown> });
  if (info.status !== "finished") {
    await noteVerificationStall(batch);
    return;
  }

  const text = await downloadResult(batch.mv_file_id, "all");
  const verdicts = parseResultLines(text);
  await applyVerification(runId, verdicts);

  // ‼️ ONE ADDRESS PER COMPANY, BEFORE ANYTHING COUNTS THE FUNNEL. The guessing rung writes every
  // pattern it wants tested, so a company can hold six candidate rows until the verdicts land. This
  // keeps the best one and suppresses the rest; without it a guessed lead would be counted six times
  // and mailed six times.
  const resolved = await resolvePermutations(runId);
  if (resolved.suppressed) {
    await say(
      batch,
      "Resolved " + resolved.kept + " guessed " + (resolved.kept === 1 ? "address" : "addresses") +
        " down to one each, dropping " + resolved.suppressed + " runner" +
        (resolved.suppressed === 1 ? "" : "s") + " up."
    );
  }

  const funnel = await funnelFor(runId);
  await updateRun(runId, { stage: "catchall_recheck", verified_count: funnel.verified });
  await updateBatch(batch.id, { status: "catchall_recheck" });

  const fresh = await getBatch(batch.id);
  if (fresh) await advanceBatch(fresh);
}

/**
 * Stage 5b: a second look at the catch-alls, free.
 *
 * ‼️ AN MX LOOKUP CANNOT PROVE AN ADDRESS EXISTS, AND THIS DOES NOT CLAIM IT DOES. A domain with no
 * mail exchanger cannot receive mail, so `invalid` is sound. A domain WITH one is still catch-all
 * and stays catch-all: the recheck resolved nothing, which is a finding rather than a failure, and
 * the tri-state is what lets it be recorded as one. MillionVerifier's paid single-address verify is
 * the upgrade if catch-all volume ever justifies it.
 */
async function sweepCatchall(batch: BatchRow, deadline: number): Promise<boolean> {
  const runId = batch.list_run_id;
  if (!runId) return false;

  const rows = await pendingCatchall(runId);
  for (const row of rows) {
    if (Date.now() >= deadline) return false;
    const domain = row.email.split("@")[1] ?? "";
    if (!domain) {
      await recordCatchallRecheck(row.id, "invalid");
      continue;
    }
    const verdict = await hasMx(domain);
    // null is "we could not tell", which is NOT evidence of anything. Stamped anyway so the row
    // leaves the worklist; it stays catch_all, which is the honest answer.
    //
    // ‼️ THE `false` BRANCH IS NOW ALL BUT UNREACHABLE, AND IT IS KEPT ON PURPOSE. The free
    // pre-filter in pollListPrepVerification drops no-MX domains before the upload, so a row
    // arriving here as catch_all has already had an MX answer. It can still fire on a domain whose
    // MX was UNDETERMINED at filter time (uploaded deliberately, see freeRejects) and resolves to a
    // definite no by the time this runs. Kept rather than deleted, and noted rather than left to
    // read as dead code the next person removes.
    await recordCatchallRecheck(row.id, verdict === false ? "invalid" : "catch_all");
  }

  await updateRun(runId, { stage: "suppressing" });
  await updateBatch(batch.id, { status: "suppressing" });
  return true;
}

/** Stage 6: has anyone here been contacted before, on any channel. */
async function sweepSuppression(batch: BatchRow, deadline: number): Promise<boolean> {
  const runId = batch.list_run_id;
  if (!runId) return false;

  while (Date.now() < deadline) {
    const rows = await pendingSuppression(runId, 200);
    if (!rows.length) break;

    const { hits } = await checkMany(
      rows.map((r) => ({
        id: r.id,
        email: r.email,
        domain: r.domain,
        companyName: r.companyName,
        phone: r.phone,
      }))
    );
    for (const row of rows) {
      // ‼️ EVERY ROW CHECKED IS STAMPED, INCLUDING THE CLEAN ONES. `suppressed_at` is the worklist
      // marker; `suppressed_reason` is the verdict. Stamping only the hits would leave the clean
      // rows indistinguishable from the unchecked ones and the sweep would never finish.
      await recordSuppression(row.id, hits.get(row.id)?.reason ?? null);
    }
  }

  const left = await pendingSuppression(runId, 1);
  return left.length === 0;
}

/** The terminal artifact, plus the negative that goes with it. */
async function publishSendable(batch: BatchRow): Promise<void> {
  const runId = batch.list_run_id;
  if (!runId) return;

  const rows = await sendableRows(runId);
  const held = await heldBackRows(runId);
  const funnel = await funnelFor(runId);

  if (rows.length) {
    await uploadCsv(batch, "sendable.csv", toCsv(SENDABLE_HEADERS, rows as unknown as Array<Record<string, string>>));
  }
  if (held.length) {
    await uploadCsv(
      batch,
      "held-back.csv",
      toCsv(
        ["business_name", "website", "city", "state", "email", "email_status", "suppressed_reason"],
        held
      )
    );
  }

  // ‼️ THE BOARD IS WRITTEN BEFORE THE BATCH IS CALLED DONE. suppression.ts answers "have we mailed
  // this person" out of `outreach_prospects`, and until now nothing wrote a row there except a
  // REPLY, so everyone who ignored us stayed invisible to the next list. Measured on production
  // 2026-09-19: that table held zero rows while a 136 address campaign had already gone out.
  //
  // ‼️ THE CAMPAIGN IS THE VERTICAL'S, NOT THE BATCH LABEL, AND THE OLD VALUE WAS BREAKING A
  // REPORT. This used to pass `batch.batch_label`, so outreach_prospects.campaign held strings like
  // "pull maps medspa | Dallas TX | med spa | limit 500". reachinbox_campaign_funnel GROUPS on that
  // column, so every pull became its own campaign of one and the funnel could never report a rate
  // over more than one metro. Provenance never needed the campaign name to carry it: source_query
  // and source_metro are on every raw lead already.
  //
  // ‼️ IT FALLS BACK TO THE LABEL RATHER THAN TO null. A vertical with no registry entry cannot
  // reach this line (startRun refuses without an ICP), but if one ever did, an unlabelled handoff is
  // a row suppression can still read and a funnel that is merely ugly. A null campaign is a row the
  // digest skips.
  const runVertical = (await getRun(runId))?.vertical_slug;
  const campaign = campaignFor(runVertical) ?? batch.batch_label ?? batch.file_name;
  const handoff = await recordHandoff(runId, rows, campaign);

  // ‼️ AND THE CALL LIST GOES TO THE CRM, BY DEFAULT, ON EVERY RUN. Matthew, 2026-10-09: "please
  // make sure all of them pulled ones go to mission control and from now on on default when we pull
  // to call those leads". Until this line, /dashboard/worklist could not see a single business this
  // lane found: 323 phone numbers sat in raw_leads with nothing to dial them.
  //
  // ‼️ IT IS NOT BEHIND ITS OWN REACTION, AND THAT IS DELIBERATE RATHER THAN AN OVERSIGHT. Two
  // gates already stand in front of this point, both of them human: the drop-review check mark and
  // the MillionVerifier one. A third card asking "and shall I also put the callable ones on the
  // board" is a card that gets ticked every time without being read, which is worse than no card.
  // Writing to our own CRM costs nothing and sends nothing; the spend gates guard spending.
  //
  // ‼️ IT RUNS BESIDE recordHandoff RATHER THAN AT THE DROP REVIEW, where the call list is first
  // KNOWN. Earlier would get the numbers on the board sooner, and it would also put them there
  // before `applyFreeRejects` has had a chance to route the no-MX domains to 'call', so the board
  // would be missing the rows whose email turned out to be undeliverable. One place, at the end,
  // after every router has had its say.
  const calls = await recordCallList(runId, runVertical);

  await updateRun(runId, {
    stage: "done",
    sendable_count: rows.length,
    finished_at: new Date().toISOString(),
  });
  await updateBatch(batch.id, { status: "done" });

  const valid = rows.filter((r) => r.email_status === "valid").length;
  await say(
    batch,
    [
      rows.length
        ? ":white_check_mark: *" + rows.length + " sendable leads* in `sendable.csv`. " +
          valid + " verified valid, " + (rows.length - valid) + " catch-all."
        : ":warning: *Nothing survived to the send list.* `held-back.csv` and `dropped.csv` above " +
          "say where they went.",
      "",
      ...funnelLines(funnel),
      ...(rows.length
        ? [
            "",
            handoff.error
              ? ":rotating_light: *" +
                handoff.recorded +
                " of " +
                rows.length +
                " recorded as contacted, then it failed:* " +
                handoff.error +
                "  The rest are NOT on the board, so a future list will not suppress them and they " +
                "can be mailed twice. Worth fixing before the next drop."
              : ":ledger: All " +
                handoff.recorded +
                " are now on the outreach board as contacted, so the next list suppresses them." +
                (handoff.alreadyKnown
                  ? "  " + handoff.alreadyKnown + " were already there."
                  : "") +
                "  *If you do not actually upload this file, say so:* they are suppressed from now " +
                "on either way.",
          ]
        : []),
      // ‼️ THE CALL LIST IS REPORTED EVEN WHEN NOTHING WAS ADDED, because "0 added, 46 already
      // there" and silence look identical on a card and mean opposite things. The second is the
      // lane working; the first, unexplained, is the lane looking broken.
      ...(calls.error
        ? [
            "",
            ":rotating_light: *The call list did not reach the CRM:* " + calls.error +
              "  Those businesses are still in `raw_leads` with `route = call`, so nothing is lost. " +
              "`bun run scripts/backfill-call-list.ts --write` puts them on the board.",
          ]
        : calls.added || calls.alreadyKnown || calls.noPhone
          ? [
              "",
              ":telephone_receiver: *" + calls.added + " callable businesses added to the CRM* and " +
                "they are on " + "`/dashboard/worklist` now." +
                (calls.alreadyKnown ? "  " + calls.alreadyKnown + " were already in there." : "") +
                (calls.noPhone
                  ? "  " + calls.noPhone + " have no phone number on the listing and were left off " +
                    "the board rather than added as rows nobody can dial; they are still in " +
                    "`dropped.csv` and in the cold-call export."
                  : ""),
              "_These are the ones with no email route at all: no website, a booking page or social " +
                "profile instead of a domain, a domain that cannot receive mail, or Tier C. For a " +
                "three-person clinic a call often beats a cold email._",
            ]
          : []),
      "",
      "_Upload `sendable.csv` to ReachInbox. Split on `email_status` if you want the catch-alls in " +
        "their own campaign._",
    ].join("\n")
  );
}

// ‼️ THE ORDER IS THE CSV'S COLUMN ORDER AND THE MERGE FIELDS GO LAST, so an existing
// ReachInbox mapping keeps working when a column is appended. Inserting one in the middle would
// shift every mapping to its right on the next upload, silently.
const SENDABLE_HEADERS = [
  "email", "first_name", "last_name", "company", "owner_name", "website", "domain",
  "city", "state", "phone", "email_status", "provider", "qualify_reason",
  // The opening line, from data bought with the record and free. See SendableExportRow.
  "competitor_name", "competitor_rating", "competitor_reviews", "google_listing",
];

/**
 * The address the SOURCE already carried, if it had one.
 *
 * ‼️ THIS WAS csvEmailOf, AND IT BLINDED THE CHEAPEST RUNG FOR EVERY NON-CSV SOURCE. It resolved an
 * email COLUMN out of `batch.headers`, which is null when there is no dropped file, so the `file`
 * rung went dark for a Maps pull and would have gone dark for an Instagram pull too. That matters
 * most for Instagram, where the business-profile contact button is owner-declared and most leads
 * have no website at all, so the file rung is the ONLY rung that can answer. `raw_leads.raw` already
 * holds the whole source record, and OutscraperRecord already declares `email`, so nothing new has
 * to be stored for this to work.
 */
function sourceEmailOf(raw: Record<string, unknown>, headers: string[]): string | null {
  const fromColumn = headers.length ? resolveEmailColumn(headers) : null;
  const candidates = fromColumn ? [fromColumn, "email"] : ["email", "email_1", "emails"];
  for (const key of candidates) {
    const v = raw[key];
    if (typeof v === "string" && v.includes("@")) return v.trim().toLowerCase();
    // Outscraper sometimes hands back a list rather than a scalar.
    if (Array.isArray(v)) {
      const first = v.find((x) => typeof x === "string" && x.includes("@"));
      if (typeof first === "string") return first.trim().toLowerCase();
    }
  }
  return null;
}

/** The attempt trail for the run, so `summarize` can report per-rung coverage. */
async function enrichAttemptsFor(runId: string): Promise<EnrichResult[]> {
  const { data } = await supabaseAdmin
    .from("raw_leads")
    .select("id, enrich_attempts")
    .eq("run_id", runId)
    .not("enriched_at", "is", null);
  const { data: hits } = await supabaseAdmin
    .from("sendable_leads")
    .select("raw_lead_id, email, first_name, last_name, provider, provider_cost_usd")
    .eq("run_id", runId);
  const byRaw = new Map((hits ?? []).map((h) => [String((h as Record<string, unknown>).raw_lead_id), h]));

  return (data ?? []).map((r) => {
    const row = r as Record<string, unknown>;
    const hit = byRaw.get(String(row.id)) as Record<string, unknown> | undefined;
    return {
      id: String(row.id),
      hit: hit
        ? {
            email: String(hit.email ?? ""),
            firstName: (hit.first_name as string | null) ?? null,
            lastName: (hit.last_name as string | null) ?? null,
            title: null,
            provider: String(hit.provider ?? ""),
            costUsd: Number(hit.provider_cost_usd ?? 0),
          }
        : null,
      attempts: (row.enrich_attempts as EnrichAttempt[]) ?? [],
    };
  });
}

/** How long an undetermined MX answer is re-asked before the domain is treated as unable to take mail. */
const MX_GIVE_UP_MS = 30 * 60 * 1000;

/** Returns true when nothing is pending any more and the batch has moved to `filtered`. */
async function sweepMx(batch: BatchRow, deadline: number): Promise<boolean> {
  const domains = await pendingDomains(batch.id);

  if (domains.length > 0) {
    const { verdicts, undetermined } = await resolveMxBatch(domains, { deadline });
    await applyMx(batch.id, verdicts);
    if (undetermined > 0) {
      // ‼️ A NULL VERDICT USED TO BE RE-ASKED FOREVER, AND FIVE DOMAINS HELD 6,072 CLEAN ROWS FOR AN
      // HOUR (2026-12-28). All five were lame delegations: their own name servers refuse every
      // query, so neither the system resolver nor DoH can ever answer, and "ask again next tick"
      // never ends. A blip clears in minutes; past MX_GIVE_UP_MS nobody can deliver mail to that
      // domain either, which is exactly what `no_mx` means for a send list. The clock is the
      // batch's `updated_at`, stamped when it entered `mx` and not touched again until it leaves.
      const parkedMs = Date.now() - Date.parse(batch.updated_at);
      if (parkedMs > MX_GIVE_UP_MS) {
        const stuck = new Map<string, boolean | null>();
        for (const [domain, v] of verdicts) if (v === null) stuck.set(domain, false);
        await applyMx(batch.id, stuck);
        console.warn("[scraper]", batch.id, stuck.size, "domains undetermined past the give-up window, junked as no_mx");
      } else {
        console.warn("[scraper]", batch.id, undetermined, "domains undetermined, will re-ask next tick");
      }
    }
  }

  const pending = await countPending(batch.id);
  if (pending > 0) {
    // Parked, not stuck. The cron picks it up in five minutes and asks about the rest.
    console.log("[scraper]", batch.id, pending, "rows still pending MX");
    return false;
  }

  const clean = await countByVerdict(batch.id, "clean");
  const junk = await countByVerdict(batch.id, "junk");
  await updateBatch(batch.id, { status: "filtered", clean_count: clean, junk_count: junk });
  return true;
}

// ── workflow B: the scoring sweep ───────────────────────────────────────────────────────────────

/**
 * Post the SERPs that have not been posted and collect the ones that are ready.
 *
 * Returns true when every scorable row has a score and the batch has moved to `scored`.
 *
 * ‼️ THE SPEND CAP IS CHECKED BEFORE THE FIRST POST AND REFUSES WITH THE COUNT. DataForSEO charges
 * at task_post, so a cap enforced after the fact is not a cap. Refusing rather than truncating is
 * deliberate: a silently half-scored file produces a ranking whose bottom half is missing, and the
 * bottom is the pile that gets scraped.
 */
async function sweepScoring(batch: BatchRow, deadline: number): Promise<boolean> {
  if (!dfsConfigured()) {
    // Handled, not a bug. The list is still worth having in file order.
    await updateBatch(batch.id, { status: "scored" });
    await say(
      batch,
      "`DATAFORSEO_LOGIN` / `DATAFORSEO_PASSWORD` are not set, so nothing was scored, nothing was " +
        "audited and nothing was spent. `scored.csv` will come out in file order with every row " +
        "marked *not measured* on both scores."
    );
    return true;
  }

  const scorable = await countScorable(batch.id);
  const cap = maxQueriesPerBatch();
  if (scorable > cap) {
    return (
      await fail(
        batch,
        scorable + " companies is over the " + cap + " cap, and DataForSEO bills on the way in. " +
          "Each business costs one SERP plus at most one profile lookup, about $0.0027, so this " +
          "file would be roughly $" + (scorable * BUSINESS_COST_USD).toFixed(2) + ". Raise " +
          "`DATAFORSEO_MAX_QUERIES_PER_BATCH` or split the file."
      ),
      false
    );
  }

  const pending = await unscoredRows(batch.id);
  if (pending.length === 0) {
    await updateBatch(batch.id, { status: "auditing" });
    return true;
  }

  // 1. Queue everything that has never been queued. Guarded on a null task id, the same shape as
  //    MillionVerifier's `mv_file_id` guard, so a retried tick cannot buy the same list twice.
  const unposted = pending.filter((r) => !r.dataforseo_task_id);
  for (let i = 0; i < unposted.length; i += TASKS_PER_POST) {
    if (Date.now() > deadline) break;
    const slice = unposted.slice(i, i + TASKS_PER_POST);

    let posted;
    try {
      posted = await postTasks(
        slice.map((row) => ({
          tag: row.id,
          keyword: buildScoreQuery(batch.score_query_template, {
            company: row.company ?? "",
            city: row.city,
          }),
          locationName: null,
        }))
      );
    } catch (e) {
      // ‼️ AN ACCOUNT REFUSAL PARKS THE BATCH, IT DOES NOT KILL IT. Measured on the first live
      // call: a new DataForSEO account authenticates, answers the free endpoints, and then refuses
      // task_post with "verify your account". Failing the batch would mean every file dropped
      // before somebody clicked a link in their user panel has to be re-dropped afterwards.
      // Staying at `scoring` means the cron resumes it by itself once the account clears, and
      // nothing was spent, so nothing is lost by waiting.
      if (e instanceof DataForSeoAccountError) {
        const hint = accountRefusalHint(e.message);
        // The note goes out ONCE. `error` is the impediment, `status` is where the batch is; the
        // `status` command already prints both, and a card every five minutes is a card nobody
        // reads. Cleared the moment scoring succeeds.
        if (batch.error !== hint) {
          await updateBatch(batch.id, { error: hint });
          await say(batch, ":pause_button: " + hint);
        }
        return false;
      }
      throw e;
    }

    // Written IMMEDIATELY. The account is already charged; an id that never lands is money spent on
    // a company that never scores and leaves no trace anywhere.
    const ids = new Map<string, string>();
    let cost = 0;
    for (const p of posted) {
      if (p.taskId) ids.set(p.tag, p.taskId);
      cost += p.costUsd;
    }
    await applyTaskIds(ids);
    await addScoreCost(batch.id, cost);
    // Whatever was blocking has cleared, so the parked note stops being true.
    if (batch.error) await updateBatch(batch.id, { error: null });

    const failures = posted.filter((p) => !p.taskId);
    if (failures.length) {
      console.error("[scraper]", batch.id, failures.length, "tasks refused:", failures[0].error);
    }
  }

  // 2. Collect whatever is ready. Free, and a task stays fetchable for 30 days, so there is no
  //    hurry and no penalty for a tick that only gets through half of them.
  const collectable = (await unscoredRows(batch.id)).filter((r) => r.dataforseo_task_id);
  const writes: ScoreWrite[] = [];
  let stillPending = 0;

  for (const row of collectable) {
    if (Date.now() > deadline) {
      stillPending++;
      continue;
    }
    const result = await getTask(row.dataforseo_task_id as string);
    if (result.state === "pending") {
      stillPending++;
      continue;
    }
    if (result.state === "failed") {
      // A refused task is not a zero. The row keeps a null score and is reported as not measured.
      console.error("[scraper]", batch.id, "task failed for", row.company, result.error);
      continue;
    }
    const payload = result.payload ?? {};
    const scored = scoreSerp(payload, {
      company: row.company ?? "",
      website: row.website,
    });
    // ‼️ A NULL SCORE IS NOT WRITTEN. Nothing could be measured, so the next tick asks again.
    if (scored.score === null) continue;

    // The free half of the GBP optimization audit, off the SERP we have already paid for and are
    // already holding. No extra call, no extra cost, and it hands the `auditing` stage the cid it
    // needs so that stage never has to re-collect this task.
    const gbp = extractGbpSerpFacts(payload, { company: row.company, city: row.city });

    writes.push({
      rowId: row.id,
      score: scored.score,
      components: { ...scored.components, measured: scored.measured },
      gbpCid: gbp.cid,
      gbpPlaceId: gbp.placeId,
      gbpSerp: gbp as unknown as Record<string, unknown>,
    });
  }

  if (writes.length) await applyScores(writes);

  const left = await unscoredRows(batch.id);
  if (left.length > 0 && stillPending > 0) {
    console.log("[scraper]", batch.id, left.length, "rows still waiting on DataForSEO");
    return false;
  }
  if (left.length > 0 && writes.length > 0) {
    // Progress was made and nothing is queued; go round again on the next tick rather than
    // declaring a partially scored file finished.
    return false;
  }

  // ‼️ SCORING HANDS OFF TO `auditing`, NOT TO `scored`, AND THE ORDER IS FORCED RATHER THAN CHOSEN.
  // The profile lookup is keyed by the cid the SERP returns, so it cannot run until scoring has
  // collected. `publishScores` then runs ONCE, after both, with everything on it.
  await updateBatch(batch.id, { status: "auditing" });
  return true;
}

/**
 * How much wall clock a single landing-page crawl may be allowed to want.
 *
 * `researchWebsite` fetches the homepage on a 20s budget with one retry, then up to two inner pages,
 * so one slow site can want most of a minute. A row is skipped untouched rather than started when
 * less than this is left, which is what stops one site eating a whole tick.
 */
const CRAWL_BUDGET_MS = 60_000;

/**
 * The GBP optimization audit.
 *
 * Mirrors `sweepScoring` step for step, because it has the same shape of problem: it spends money at
 * task_post, it waits on somebody else's queue, and it has to survive being killed halfway through.
 * Post the profile lookups that have not been posted, collect the ones that are ready, crawl the
 * landing page, score, park.
 *
 * Returns true when every auditable row is resolved and the batch has moved to `scored`.
 */
async function sweepAudit(batch: BatchRow, deadline: number): Promise<boolean> {
  if (!dfsConfigured()) {
    // Handled, not a bug. Same degrade the scoring sweep makes, and it cannot be reached in
    // practice, because scoring would have said so first and moved straight to `scored`.
    await updateBatch(batch.id, { status: "scored" });
    return true;
  }

  // ‼️ THE CAP COUNTS BUSINESSES AND IS RE-CHECKED BEFORE THE FIRST POST. Scoring already checked
  // this same number for these same rows, so reaching it here means something changed underneath.
  // Cheap, and DataForSEO bills on the way in, so a redundant check is the correct kind of paranoia.
  const auditable = await countScorable(batch.id);
  const cap = maxQueriesPerBatch();
  if (auditable > cap) {
    return (
      await fail(
        batch,
        auditable + " companies is over the " + cap + " cap, so the profile audit stopped before " +
          "buying anything. The dominance scores already on the rows are unaffected. Raise " +
          "`DATAFORSEO_MAX_QUERIES_PER_BATCH` or split the file."
      ),
      false
    );
  }

  const pending = await auditableRows(batch.id);
  if (pending.length === 0) {
    await updateBatch(batch.id, { status: "scored" });
    return true;
  }

  // 1. Queue every profile lookup that has never been queued.
  //
  //    ‼️ ONLY FOR A ROW THAT CARRIES A cid OR A place_id. A row with neither gets NO TASK AT ALL
  //    and its three profile components stay unmeasured. Looking a business up by name silently
  //    returns a different business with a similar name in a nearby city and then scores somebody
  //    else's profile against this lead: nothing errors, every column fills in, and the card is
  //    about the wrong company. That is the one failure in this feature that is invisible and wrong
  //    at the same time.
  const unposted = pending.filter((r) => !r.gbp_task_id && profileKeywordFor(r) !== null);
  for (let i = 0; i < unposted.length; i += TASKS_PER_POST) {
    if (Date.now() > deadline) break;
    const slice = unposted.slice(i, i + TASKS_PER_POST);

    let posted;
    try {
      posted = await postGbpInfoTasks(
        slice.map((row) => ({ tag: row.id, keyword: profileKeywordFor(row) as string }))
      );
    } catch (e) {
      // ‼️ AN ACCOUNT REFUSAL PARKS THE BATCH, IT DOES NOT KILL IT. Verbatim the rule sweepScoring
      // holds, and it matters more here: the dominance scores are already written, so failing this
      // batch would throw away work that was already paid for.
      if (e instanceof DataForSeoAccountError) {
        const hint = accountRefusalHint(e.message);
        if (batch.error !== hint) {
          await updateBatch(batch.id, { error: hint });
          await say(batch, ":pause_button: " + hint);
        }
        return false;
      }
      throw e;
    }

    // Written IMMEDIATELY, before anything else. The account is already charged.
    const ids = new Map<string, string>();
    let cost = 0;
    for (const p of posted) {
      if (p.taskId) ids.set(p.tag, p.taskId);
      cost += p.costUsd;
    }
    await applyGbpTaskIds(ids);
    await addScoreCost(batch.id, cost);
    if (batch.error) await updateBatch(batch.id, { error: null });

    const failures = posted.filter((p) => !p.taskId);
    if (failures.length) {
      console.error("[scraper]", batch.id, failures.length, "profile tasks refused:", failures[0].error);
    }
  }

  // 2. Collect, crawl and score.
  const collectable = await auditableRows(batch.id);
  const writes: OptimizationWrite[] = [];
  let stillPending = 0;

  for (const row of collectable) {
    if (Date.now() > deadline) {
      stillPending++;
      continue;
    }

    let profile = null;
    let profileResolved = true;
    if (row.gbp_task_id) {
      const result = await getGbpInfoTask(row.gbp_task_id);
      if (result.state === "pending") {
        stillPending++;
        continue;
      }
      if (result.state === "failed") {
        // A refused task is not an empty profile. The three profile components stay unmeasured.
        console.error("[scraper]", batch.id, "profile task failed for", row.company, result.error);
        profileResolved = false;
      } else {
        profile = result.payload;
      }
    } else if (profileKeywordFor(row) !== null) {
      // Posted this tick but the id write has not landed yet, or the POST ran out of deadline.
      stillPending++;
      continue;
    }

    const serp = storedSerpFacts(row);
    const page = await auditLandingPage(serp, profile, deadline);
    if (page === "no-time") {
      // ‼️ NOTHING IS WRITTEN. Re-collecting a finished task next tick is FREE, whereas writing the
      // row now would file `landing_page` as permanently unmeasured and turn a wall-clock accident
      // into a finding somebody reads off a card.
      stillPending++;
      continue;
    }

    const result = scoreOptimization({ serp, profile, page, fallbackCity: row.city });

    if (result.score === null) {
      // Asked, and nothing was measurable. Write the components alone so the row leaves the
      // worklist; the score stays null and prints as "not measured". See the tri-state on StoredRow.
      await markAuditExhausted(row.id, {
        ...result.components,
        measured: result.measured,
        profile_task: profileResolved ? "ready" : "failed",
      });
      continue;
    }

    writes.push({
      rowId: row.id,
      score: result.score,
      components: { ...result.components, measured: result.measured },
    });
  }

  if (writes.length) await applyOptimizationScores(writes);

  const left = await auditableRows(batch.id);
  if (left.length > 0 && stillPending > 0) {
    console.log("[scraper]", batch.id, left.length, "rows still waiting on the profile lookup");
    return false;
  }
  if (left.length > 0 && writes.length > 0) {
    // Progress was made and nothing is queued; go round again rather than declaring a partially
    // audited file finished.
    return false;
  }

  await updateBatch(batch.id, { status: "scored" });
  return true;
}

/** The stored SERP facts, back as the shape `scoreOptimization` reads. */
function storedSerpFacts(row: StoredRow): GbpSerpFacts | null {
  const raw = row.gbp_serp;
  if (!raw) return null;
  return {
    cid: row.gbp_cid ?? (typeof raw.cid === "string" ? raw.cid : null),
    placeId: row.gbp_place_id ?? (typeof raw.placeId === "string" ? raw.placeId : null),
    category: typeof raw.category === "string" ? raw.category : null,
    city: typeof raw.city === "string" ? raw.city : null,
    description: typeof raw.description === "string" ? raw.description : null,
    url: typeof raw.url === "string" ? raw.url : null,
    cidSource:
      raw.cidSource === "knowledge_graph" || raw.cidSource === "local_pack" ? raw.cidSource : null,
  };
}

function profileKeywordFor(row: StoredRow): string | null {
  if (row.gbp_cid) return "cid:" + row.gbp_cid;
  if (row.gbp_place_id) return "place_id:" + row.gbp_place_id;
  return buildProfileKeyword(storedSerpFacts(row));
}

/**
 * Crawl the landing page and read its title and first h1.
 *
 * ‼️ THE URL COMES FROM THE PROFILE OR THE KNOWLEDGE GRAPH, NEVER FROM `scraper_rows.website`. That
 * column is whatever the dropped CSV happened to carry, and this component is a claim about the page
 * GOOGLE points a searcher at. Crawling a different one would score a site the buyer never reaches.
 *
 * ‼️ A SITE THAT WILL NOT LOAD IS UNMEASURED, NEVER FAILED, the same line the audit engine holds
 * with CRAWL_BLOCK_LINE. `researchWebsite` THROWS `SiteFetchError` rather than returning a blocked
 * result, so the catch is the unmeasured path and not an error path.
 *
 * Returns "no-time" when there is not enough deadline left to start, which writes nothing at all.
 */
async function auditLandingPage(
  serp: GbpSerpFacts | null,
  profile: Record<string, unknown> | null,
  deadline: number
): Promise<LandingPageFacts | null | "no-time"> {
  const url = readProfileUrl(profile) ?? serp?.url ?? null;
  if (!url) return null;
  if (Date.now() > deadline - CRAWL_BUDGET_MS) return "no-time";

  try {
    const research = await researchWebsite(url);
    return {
      crawled: true,
      title: research.title,
      // The h1 is re-extracted from the raw homepage HTML on purpose: `research.headings` has
      // already merged h1/h2/h3 into one untagged array, and the h1 alone is what this measures.
      // A page with no h1 at all is a real answer and scores zero; it is not a failure to look.
      h1: extractFirstH1(research.homepageHtml),
    };
  } catch (e) {
    if (e instanceof SiteFetchError) return { crawled: false, title: null, h1: null };
    // Anything else is still a failure to LOOK. It must not read as a finding about their page.
    console.error("[scraper] landing page crawl threw for", url, (e as Error).message);
    return { crawled: false, title: null, h1: null };
  }
}

/**
 * The rows of a scored batch, in scored.csv order: MOST PRESENCE FIRST, unmeasured last.
 *
 * ‼️ THE SORT KEY IS PRESENCE AS OF 2026-08-28, AND IT USED TO BE DOMINANCE. Matthew's call, and
 * the reason is that he wanted ONE number: take the top off, leave the bottom for Apollo. The rule
 * this replaces said the second score must never be averaged in and never be the sort key, and the
 * reason that rule no longer bites is that presence is NOT an average of the two scores - it is one
 * `earned / attempted` over all twelve components, so a row measured on half of them needs no
 * invented value for the other half. See `presenceScore`.
 *
 * `dominance_score` and `optimization_score` are still written, still columns, and still cuttable
 * by name. They simply no longer decide the order.
 */
async function scoredRowsInOrder(batchId: string): Promise<StoredRow[]> {
  return sortByPresence(await allRows(batchId), (r) => {
    const presence = presenceScore(r.score_components, r.optimization_components);
    return {
      presence: presence.score,
      reviewsEarned: presence.reviewsEarned,
      dominance: r.dominance_score,
    };
  });
}

/** One row as every axis sees it. ONE definition, so the sort, the cutoff and the CSV agree. */
function presenceOf(row: StoredRow) {
  return presenceScore(row.score_components, row.optimization_components);
}

/** The cutoff's view of a stored row. Built in one place so the echo and the commit cannot drift. */
function toCutoffRow(row: StoredRow): ScoredRow {
  const presence = presenceOf(row);
  return {
    id: row.id,
    company: row.company,
    score: row.dominance_score,
    optimization: row.optimization_score,
    presence: presence.score,
  };
}

/**
 * Post the summary, then scored.csv, then the cutoff card, then stop.
 *
 * The card goes LAST, under the file, the same order `publishResults` uses for the MillionVerifier
 * gate and for the same reason: "react on THIS message" has to sit below the thing it is asking you
 * to read first.
 *
 * Guarded twice, also like `publishResults`: `csv_posted_at` so the file cannot be posted twice and
 * `scoring_approval_ts` so the card cannot. A cron re-entry every five minutes does nothing but
 * re-read one row.
 */
async function publishScores(batch: BatchRow): Promise<void> {
  const headers = batch.headers ?? [];
  const rows = await scoredRowsInOrder(batch.id);
  const measured = rows.filter((r) => r.dominance_score !== null);

  if (!batch.csv_posted_at) {
    const scores = measured.map((r) => r.dominance_score as number);
    const optimized = rows.filter((r) => r.optimization_score !== null);
    const optScores = optimized.map((r) => r.optimization_score as number);
    const presences = rows
      .map((r) => presenceOf(r).score)
      .filter((v): v is number => v !== null);
    await say(
      batch,
      formatScoreSummary({
        fileName: batch.file_name,
        queryTemplate: buildScoreQuery(batch.score_query_template, {
          company: "{company}",
          city: "{city}",
        }),
        scored: measured.length,
        unmeasured: rows.length - measured.length,
        presenceScored: presences.length,
        presenceUnmeasured: rows.length - presences.length,
        presenceHigh: presences.length ? Math.max(...presences) : null,
        presenceLow: presences.length ? Math.min(...presences) : null,
        costUsd: Number(batch.score_cost_usd ?? 0),
        high: scores.length ? Math.max(...scores) : null,
        low: scores.length ? Math.min(...scores) : null,
        optimized: optimized.length,
        optimizationUnmeasured: rows.length - optimized.length,
        optimizationHigh: optScores.length ? Math.max(...optScores) : null,
        optimizationLow: optScores.length ? Math.min(...optScores) : null,
        // Every row that was AUDITED, not only the ones that scored: a row whose components were
        // written with a null score still measured something on the components that ran.
        gaps: countGaps(
          rows
            .filter((r) => r.optimization_components)
            .map((r) => ({ components: readStoredComponents(r.optimization_components) }))
        ),
      })
    );

    await uploadCsv(batch, "scored.csv", buildScoredCsv(headers, rows.map(toScoredCsvRow), "both"));
    await updateBatch(batch.id, { csv_posted_at: new Date().toISOString() });
  }

  if (!batch.scoring_approval_ts) {
    const ts = await say(batch, formatCutoffCard());
    await updateBatch(batch.id, { scoring_approval_ts: ts });
  }
}

/**
 * One stored row as both CSVs see it.
 *
 * ONE function rather than two call sites building the object, so `scored.csv` and `dominant.csv`
 * cannot start disagreeing about what a row says. `dominant.csv` is the input to a separate project
 * and a column that means something different in the two files would be found there, not here.
 */
function toScoredCsvRow(row: StoredRow): ScoredCsvRow {
  const components = readStoredComponents(row.optimization_components);
  const notes: Partial<Record<OptimizationKey, string>> = {};
  for (const key of OPTIMIZATION_KEY_ORDER) {
    const c = components[key];
    // A row that was never audited gets a blank cell rather than an invented verdict. "not
    // measured: ..." is reserved for a component that was actually asked and could not answer.
    if (c) notes[key] = c.note;
  }
  const presence = presenceOf(row);
  return {
    raw: row.raw,
    score: row.dominance_score,
    measured: readMeasured(row),
    optimization: row.optimization_score,
    optimizationMeasured: readOptimizationMeasured(row),
    // Computed from the same two blobs the sort read, in the same function, so the rank and the
    // number the rank claims to count cannot come apart.
    presence: presence.score,
    presenceMeasured: presence.score === null ? "not measured" : presence.measured,
    optNotes: notes,
  };
}

/** `optimization_components.measured` as written by sweepAudit, with an honest fallback. */
function readOptimizationMeasured(row: StoredRow): string {
  const m = row.optimization_components && (row.optimization_components as { measured?: unknown }).measured;
  if (typeof m === "string") return m;
  return row.optimization_score === null ? "not measured" : "";
}

/** `score_components.measured` as written by sweepScoring, with an honest fallback. */
function readMeasured(row: StoredRow): string {
  const m = row.score_components && (row.score_components as { measured?: unknown }).measured;
  if (typeof m === "string") return m;
  return row.dominance_score === null ? "not measured" : "";
}

// ── workflow B: the cutoff ──────────────────────────────────────────────────────────────────────

/** Free text in a thread. Only a batch parked at `scored` has anything to do with it. */
async function handleThreadText(event: ScraperEvent): Promise<boolean> {
  const batch = await batchByThreadTs(event.channel, event.threadTs as string);
  if (!batch || batch.status !== "scored") return false;

  const intent = parseCutoff(event.text);
  if (!intent) {
    await say(batch, formatCutoffRefusal(event.text, CUTOFF_GRAMMAR));
    return true;
  }
  await proposeCutoff(batch, intent, event.text.trim());
  return true;
}

/**
 * Work out the split and echo it back. Nothing is deleted until the echo card is reacted on.
 *
 * ‼️ THIS IS THE SECOND GATE, NOT A CONFIRMATION OF THE FIRST. The descending sort already means
 * "the first 10" and the rows he is reading are the same thing, so this is no longer disambiguating
 * a direction. It survives because the count is the one number nobody can recover afterwards.
 */
async function proposeCutoff(batch: BatchRow, intent: CutoffIntent, spoken: string): Promise<void> {
  const rows = await scoredRowsInOrder(batch.id);
  const plan = applyCutoff(rows.map(toCutoffRow), intent);

  const ts = await say(batch, formatCutoffEcho(plan, spoken));
  await updateBatch(batch.id, { score_cutoff: spoken, cutoff_confirm_ts: ts });
}

/**
 * The cutoff is confirmed. Post both piles.
 *
 * ‼️ BOTH FILES, NEVER JUST THE SURVIVORS. The split is the product: the dominant pile feeds the
 * cold-email project and the rest gets scraped. Posting only apollo_targets.csv would throw away
 * half of what the scoring was for.
 */
async function commitCutoff(batch: BatchRow): Promise<void> {
  if (!batch.score_cutoff) return;
  const intent = parseCutoff(batch.score_cutoff);
  if (!intent) return fail(batch, "I could no longer read the stored cutoff `" + batch.score_cutoff + "`.");

  const headers = batch.headers ?? [];
  const rows = await scoredRowsInOrder(batch.id);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const plan = applyCutoff(rows.map(toCutoffRow), intent);

  const toCsvRows = (ids: ScoredRow[]) =>
    ids
      .map((s) => byId.get(s.id))
      .filter((r): r is StoredRow => Boolean(r))
      .map(toScoredCsvRow);

  if (plan.dropped.length > 0) {
    await uploadCsv(batch, "dominant.csv", buildScoredCsv(headers, toCsvRows(plan.dropped), "both"));
  }

  const keptRows = plan.kept.map((s) => byId.get(s.id)).filter((r): r is StoredRow => Boolean(r));
  await markQueuedForApollo(batch.id, keptRows.map((r) => r.id));
  await uploadCsv(
    batch,
    "apollo_targets.csv",
    buildApolloTargetsCsv(keptRows.map((r) => ({ company: r.company, website: r.website })))
  );

  await updateBatch(batch.id, { status: "awaiting_apollo_export" });
  await say(
    batch,
    "*" + plan.dropped.length + " dropped, " + plan.kept.length + " to scrape.*\n" +
      "`dominant.csv` is the pile for the email project, every original column kept.\n" +
      "`apollo_targets.csv` is the search list.\n\n" +
      "Reveal the contacts in Apollo and drop the export back *in this thread*. It picks up from " +
      "there and goes straight into the filter, no picker."
  );
}

// ── workflow A, unchanged below this line ───────────────────────────────────────────────────────

/**
 * Post the breakdown and both CSVs, then decide about MillionVerifier.
 *
 * Returns true when the batch moved on to `verifying`. It returns FALSE both when the run is
 * finished locally (no key, nothing clean) and when it is waiting on a ✅, because in neither case
 * is there anything more for this invocation to do.
 */
async function publishResults(batch: BatchRow): Promise<boolean> {
  const headers = batch.headers ?? [];

  // Guarded so a re-entry after an approval wait cannot post the same two files again.
  if (!batch.csv_posted_at) {
    const cleanRows = await rowsByVerdict(batch.id, "clean");
    const junkRows = await rowsByVerdict(batch.id, "junk");
    const breakdown = await junkBreakdown(batch.id);

    await say(
      batch,
      formatBreakdown({
        fileName: batch.file_name,
        emailColumn: batch.email_column,
        total: batch.total_rows,
        clean: cleanRows.length,
        junk: junkRows.length,
        breakdown,
      })
    );

    if (cleanRows.length > 0) await uploadCsv(batch, "clean.csv", buildCleanCsv(headers, cleanRows));
    if (junkRows.length > 0) await uploadCsv(batch, "junk.csv", buildJunkCsv(headers, junkRows));

    await updateBatch(batch.id, { csv_posted_at: new Date().toISOString() });
  }

  const cleanCount = await countByVerdict(batch.id, "clean");

  if (cleanCount === 0) {
    await updateBatch(batch.id, { status: "done" });
    await say(batch, "Nothing survived the filter, so there is nothing to verify.");
    return false;
  }

  if (!mvConfigured()) {
    await updateBatch(batch.id, { status: "done" });
    await say(batch, "`MILLIONVERIFIER_API_KEY` is not set, so upload `clean.csv` there by hand.");
    return false;
  }

  // ‼️ EVERY BATCH STOPS HERE. THE UPLOAD IS NEVER AUTOMATIC, AT ANY SIZE.
  //
  // This was a size cap once (`SCRAPER_MV_MAX_EMAILS`, gate above N, send below it) and Matthew
  // reversed it on 2026-08-27: the point of layer 1 is a list a person READS before layer 2 is
  // paid for, and a threshold means the small runs, which is most of them, get spent before
  // anyone has opened clean.csv. A gate that only fires on the unusual case is not a review step,
  // it is a tripwire.
  //
  // So the card goes up with the count on it and nothing moves until a human reacts. The batch
  // parks in `filtered` indefinitely, which is correct: approval can come days later, and the two
  // guards below mean a cron re-entry every five minutes does nothing but re-read a row.
  if (!batch.mv_approval_ts) {
    const ts = await say(
      batch,
      "*" +
        cleanCount +
        " addresses passed the filter.* Read `clean.csv` above before this goes anywhere.\n" +
        "MillionVerifier bills per address, so nothing is sent until you react " +
        ":white_check_mark: on THIS message."
    );
    await updateBatch(batch.id, { mv_awaiting_approval: true, mv_approval_ts: ts });
    return false;
  }

  // The card is up and nobody has reacted yet.
  if (batch.mv_awaiting_approval) return false;

  const cleanRows = await rowsByVerdict(batch.id, "clean");
  const emails = cleanRows.map((r) => r.email).filter((e): e is string => Boolean(e));

  const info = await uploadEmails(emails, (batch.file_name ?? "clean") + ".txt");
  if (!info.file_id) throw new Error("MillionVerifier returned no file_id");

  await updateBatch(batch.id, {
    status: "verifying",
    mv_file_id: info.file_id,
    mv_status: info.status,
    mv_awaiting_approval: false,
  });

  const eta = info.estimated_time_sec ? ", est. " + Math.ceil(info.estimated_time_sec / 60) + " min" : "";
  await say(batch, "Sent " + emails.length + " addresses to MillionVerifier" + eta + ".");
  return true;
}

async function pollVerification(batch: BatchRow): Promise<void> {
  if (!batch.mv_file_id) throw new Error("batch is verifying with no mv_file_id");

  const info: MvFileInfo = await fileInfo(batch.mv_file_id);
  await updateBatch(batch.id, { mv_status: info.status });

  if (info.status === "in_progress" || info.status === "in_queue_to_start" || info.status === "paused") {
    return;
  }
  if (info.status !== "finished") {
    return fail(batch, "MillionVerifier returned `" + info.status + "`" + (info.error ? ": " + info.error : ""));
  }

  // `all` first, so every clean row gets its verdict recorded and not only the ones that passed.
  // A row that came back `invalid` is the most useful thing this whole lane learns.
  const all = parseResultLines(await downloadResult(batch.mv_file_id, "all"));
  await applyMvResults(batch.id, all);

  const counts = {
    ok: info.ok,
    catch_all: info.catch_all,
    unknown: info.unknown,
    invalid: info.invalid,
    disposable: info.disposable,
  };
  await updateBatch(batch.id, { status: "done", mv_counts: counts });

  const headers = batch.headers ?? [];
  const cleanRows = await rowsByVerdict(batch.id, "clean");
  const okRows = cleanRows.filter((r) => r.mv_result === "ok");

  await say(batch, formatMvSummary(batch.file_name, counts));
  if (okRows.length > 0) await uploadCsv(batch, "verified-ok.csv", buildVerifiedCsv(headers, okRows));
}

// ── the gate router ─────────────────────────────────────────────────────────────────────────────

/**
 * Every reaction this lane acts on.
 *
 * ‼️ THE GATE IS RESOLVED FROM WHICH CARD WAS REACTED TO, NEVER GUESSED. Four gate cards now live
 * in one thread and they mean four different things, one of which SPENDS MONEY. `batchByGateTs`
 * answers both questions at once; a handler that resolved the batch and then inferred the card
 * would eventually release a MillionVerifier upload on a reaction meant for the picker.
 *
 * Returns false for anything not aimed at this lane, so the general reaction handlers still run.
 */
export async function handleScraperReaction(input: {
  reaction: string;
  channel: string;
  slackTs: string;
}): Promise<boolean> {
  if (!scraperChannel() || input.channel !== scraperChannel()) return false;

  const keycap = KEYCAPS[input.reaction];
  const isCheck = input.reaction === "white_check_mark";
  if (!keycap && !isCheck) return false;

  // ‼️ THE PLAN CARD IS RESOLVED BEFORE THE BATCH GATES, AND IT IS NOT ONE OF THEM. A plan is not a
  // batch: it outlives the batches it spawns and its approval ts lives on its own table, so
  // `batchByGateTs` cannot see it. Checked first because it is one indexed lookup against six.
  if (isCheck) {
    let plan: PlanRowDb | null = null;
    try {
      plan = await planByApprovalTs(input.channel, input.slackTs);
    } catch (e) {
      // A missing table means the migration has not been run. Fall through to the batch gates
      // rather than swallowing every reaction in the channel.
      console.error("[scraper] planByApprovalTs:", (e as Error).message);
    }
    if (plan) {
      // Guarded on the STATUS, the same way the pull gate is: a second check mark on a plan card
      // whose walk has already started must not re-queue it.
      if (plan.status !== "awaiting_approval") return true;
      waitUntil(
        releasePullPlan(plan).catch((e) =>
          slack.postMessage(plan!.slack_channel_id, ":x: the plan could not be queued: " + (e as Error).message)
        )
      );
      return true;
    }
  }

  const found = await batchByGateTs(input.channel, input.slackTs);
  if (!found) return false;
  const { batch, gate } = found;

  switch (gate) {
    case "workflow_pick": {
      const picked = PICK[keycap ?? 0];
      if (!picked) return false;
      // ‼️ STILL GUARDED, BUT IT SAYS SO NOW. A second reaction on the picker must not re-parse
      // and re-insert the whole file. For one release this returned here SILENTLY, and on
      // 2026-09-04 that ate a :two: on a batch workflow 1 had just refused for a missing email
      // column: no message, no log an operator can see, an `error` row the cron will never touch
      // again, and a picker that was dead forever. In this lane the reaction IS the interface, so a
      // swallowed gate reaction is the one failure that cannot be afforded.
      if (batch.workflow) {
        waitUntil(noteLatePick(batch, picked));
        return true;
      }
      waitUntil(runWorkflowPick(batch, picked));
      return true;
    }

    case "scoring_approval": {
      if (!keycap) return false;
      const pct = CUTOFF_PRESETS[keycap];
      if (!pct) return false;
      if (batch.status !== "scored") return true;
      waitUntil(
        proposeCutoff(batch, { kind: "keep_bottom_pct", pct }, "keep the bottom " + pct + "%").catch((e) =>
          fail(batch, (e as Error).message)
        )
      );
      return true;
    }

    case "cutoff_confirm": {
      if (!isCheck) return false;
      if (batch.status !== "scored") return true;
      waitUntil(commitCutoff(batch).catch((e) => fail(batch, (e as Error).message)));
      return true;
    }

    case "mv_approval": {
      if (!isCheck) return false;
      if (!batch.mv_awaiting_approval) return false;
      waitUntil(releaseMvUpload(batch));
      return true;
    }

    case "drop_review": {
      if (!isCheck) return false;
      // Guarded on the STATUS, not on the reaction: a second ✅ on a review card for a batch
      // already past `qualified` must not restart the crawl.
      if (batch.status !== "qualified") return true;
      waitUntil(releaseEnrichment(batch).catch((e) => fail(batch, (e as Error).message)));
      return true;
    }

    case "pull_approval": {
      if (!isCheck) return false;
      // ‼️ GUARDED ON THE STATUS, BECAUSE THIS IS THE REACTION THAT BUYS RECORDS FROM OUTSCRAPER. A
      // second ✅ on the estimate card must not submit the same queries twice, and the status has
      // already moved to `pulling` by the time the first submit returns.
      if (batch.status !== "awaiting_pull_approval") return true;
      // ‼️ ONE GATE, TWO PURCHASES, AND THE WORKFLOW DECIDES WHICH. A measurement step reuses this
      // gate wholesale because scraper_batches may not grow a fifth *_ts (see GATE_COLUMNS), so the
      // branch has to be on the workflow rather than on anything about the reaction.
      if (batch.workflow === "mapsprobe") {
        waitUntil(releaseCellProbes(batch).catch((e) => fail(batch, (e as Error).message)));
        return true;
      }
      waitUntil(releaseMapsPull(batch).catch((e) => fail(batch, (e as Error).message)));
      return true;
    }
  }
}

/** The ✅ on the drop-review card: the kept rows go into the crawl. */
async function releaseEnrichment(batch: BatchRow): Promise<void> {
  if (batch.list_run_id) await updateRun(batch.list_run_id, { stage: "enriching" });
  await updateBatch(batch.id, { status: "enriching" });
  const fresh = await getBatch(batch.id);
  if (fresh) await advanceBatch(fresh);
}

/**
 * A reaction on a picker that has already been picked.
 *
 * ‼️ IT SAYS ONE LINE AND CHANGES NOTHING. This is a no-op being NAMED, not a state transition:
 * it must never write `workflow`, never write `status`, and above all never clear `error`, or a
 * stray tap on a dead batch erases the record of how it died. The rewind above is the only thing
 * allowed to re-arm a picker, and only from inside a workflow that refused before its first insert.
 */
async function noteLatePick(batch: BatchRow, picked: Workflow): Promise<void> {
  console.log(
    "[scraper] batch", batch.id, "late pick", picked, "on a batch already at", batch.workflow,
    "status", batch.status
  );
  await say(
    batch,
    formatLatePick({
      batchId: batch.id,
      fileName: batch.file_name,
      picked,
      running: batch.workflow as Workflow,
      status: batch.status,
      error: batch.error,
    })
  );
}

async function releaseMvUpload(batch: BatchRow): Promise<void> {
  await updateBatch(batch.id, { mv_awaiting_approval: false });
  const fresh = await getBatch(batch.id);
  if (fresh) await advanceBatch(fresh);
}

/** Re-read the file and hand it to the chosen workflow. */
async function runWorkflowPick(batch: BatchRow, workflow: Workflow): Promise<void> {
  try {
    await updateBatch(batch.id, { workflow, status: "parsing" });
    const parsed = await reloadCsv(batch);
    const fresh = (await getBatch(batch.id)) ?? batch;
    await beginWorkflow(workflow, fresh, parsed);
  } catch (e) {
    await fail(batch, (e as Error).message);
  }
}
