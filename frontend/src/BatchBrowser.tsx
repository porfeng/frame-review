import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowLeft,
  Bot,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Columns2,
  Crop,
  Grid2X2,
  Layers,
  Pencil,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import { api, errorMessage, formatReviewerModel, humanReviewAuthor, isAgentReviewRecord, isHumanReviewRecord, lockModalScroll, type Job } from './api';
import { formatModelName, useUI } from './i18n';
import { AssetImage } from './AssetImage';
import { Modal } from './Modal';
import { ReviewRequestPanel } from './ReviewRequestPanel';
import { QwenReviewPanel } from './QwenReviewPanel';
import { HumanReviewPanel } from './HumanReviewPanel';
import { ReviewIdentity, ReviewEvidence } from './ReviewIntegrity';
import { ScoreFilter, defaultScoreRange, matchesScoreRange, rangeActive, type ScoreRange } from './ScoreFilter';
import { ResultOrderSelect } from './ResultOrderSelect';
import { TaskProgress } from './TaskProgress';
import { CompareModal, type CompareItem } from './CompareModal';
import { BatchLightbox, versionDisplayLabel } from './BatchLightbox';
import { BatchExportModal, type ExportKeptItem, type ExportStartedMeta } from './BatchExportModal';
import { orderResults, verdictLabels, type ResultOrder } from './resultOrder';

type Batch = {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  status: string;
  images: number;
  assessments: number;
  reports: number;
  final_reviews?: number;
  is_empty_shell?: boolean;
  jobs: number;
};

type PhotoGroup = {
  rootId: string;
  primary: any; // primary in-batch scored item (used for sorting, checking, lightbox nav)
  cover: any; // visual cover version (prefers adopted crop if only crop is kept, else primary)
  versions: any[]; // full version family with deterministic labels
  keptVersions: any[];
  anySelected: boolean;
  missingFailures: any[];
};

const activeExportStates = new Set(['queued', 'running', 'pausing', 'cancelling']);
const time = (value: string) => new Date(value).toLocaleString();

export function rememberLastBatch(batch: { id: string; name: string }) {
  try {
    localStorage.setItem('frame-last-batch', JSON.stringify(batch));
  } catch {
    // ignore storage failures
  }
}

export function clearLastBatch() {
  try {
    localStorage.removeItem('frame-last-batch');
  } catch {
    // ignore storage failures
  }
}

export function readLastBatch(): { id: string; name: string } | null {
  try {
    const raw = localStorage.getItem('frame-last-batch');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.id && parsed?.name) return parsed;
  } catch {
    // ignore
  }
  return null;
}

function syncBatchUrl(batchId: string | null) {
  try {
    const url = new URL(window.location.href);
    if (batchId) url.searchParams.set('batch_id', batchId);
    else url.searchParams.delete('batch_id');
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
  } catch {
    // ignore
  }
}

function failedModelShortLabel(fail: { model_id?: string | null; node_type?: string | null }, t: (zh: string, en: string) => string) {
  if (fail.model_id === 'aesthetic_predictor') return 'AP V2.5';
  if (fail.model_id === 'qrealign') return 'Q-ReAlign';
  if (fail.model_id === 'topiq_nr') return 'TOPIQ';
  if (fail.model_id) return formatModelName(fail.model_id, null, true);
  return fail.node_type || t('评分', 'Score');
}

export function BatchBrowser({
  onNotify,
  onChanged,
  initialId,
  initialOnlyMissing = false,
  usageMode = 'local',
  onBatchListLoaded,
  onScopeBatchChange,
}: {
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onChanged: () => void;
  initialId?: string | null;
  initialOnlyMissing?: boolean;
  usageMode?: string;
  onBatchListLoaded?: (batches: Batch[], effectiveTotal?: number, emptyShellIds?: string[]) => void;
  onScopeBatchChange?: (batch: { id: string; name: string; count?: number } | null) => void;
}) {
  const { t } = useUI();
  const labels: Record<string, string> = {
    empty: t('尚无任务', 'Empty'),
    running: t('等待或运行中', 'Running'),
    paused: t('已暂停', 'Paused'),
    completed: t('已完成', 'Completed'),
    partial_failed: t('部分缺分', 'Partial'),
    cancelled: t('已取消', 'Cancelled'),
    partial_cancelled: t('部分取消', 'Partial Cancel'),
  };

  const [rows, setRows] = useState<Batch[]>([]);
  const [effectiveTotal, setEffectiveTotal] = useState(0);
  const [emptyShellIds, setEmptyShellIds] = useState<string[]>([]);
  const [showEmptyShells, setShowEmptyShells] = useState(false);
  const [more, setMore] = useState(false);
  const [selectedBatches, setSelectedBatches] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<any>(null);
  const [deleteReports, setDeleteReports] = useState(false);
  const [removeFromLibrary, setRemoveFromLibrary] = useState(false);
  const [trackedJobs, setTrackedJobs] = useState<Job[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const humanDialog = useRef<HTMLDialogElement>(null);
  const [humanImage, setHumanImage] = useState<any>(null);
  const [removeError, setRemoveError] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [listRenameId, setListRenameId] = useState<string | null>(null);
  const [listRenameDraft, setListRenameDraft] = useState('');
  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [pendingExportMeta, setPendingExportMeta] = useState<ExportStartedMeta | null>(null);
  const [completedExportMeta, setCompletedExportMeta] = useState<ExportStartedMeta | null>(null);

  // Top-first selection gallery state
  const [viewMode, setViewMode] = useState<'grid' | 'table'>('grid');
  const [onlyKept, setOnlyKept] = useState(false);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [scoreFilterOpen, setScoreFilterOpen] = useState(false);
  const [scoreRange, setScoreRange] = useState<ScoreRange>(defaultScoreRange);
  const [resultOrder, setResultOrder] = useState<ResultOrder>('qrealign_desc');
  const [checkedPhotos, setCheckedPhotos] = useState<Set<string>>(new Set());
  const [expandedRoots, setExpandedRoots] = useState<Set<string>>(new Set());
  const [lightboxTarget, setLightboxTarget] = useState<{ itemId: string; versionId?: string } | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [activeTool, setActiveTool] = useState<'qwen' | 'agent' | null>(null);
  const [toolIds, setToolIds] = useState<string[]>([]);
  const [moreToolsOpen, setMoreToolsOpen] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);

  const load = useCallback(
    async (offset = 0) => {
      try {
        setError('');
        const result = await api('/batches?limit=100&include_empty=true&offset=' + offset);
        setRows((previous) => offset ? [...previous, ...result.items] : result.items);
        if (!offset) onBatchListLoaded?.(result.items, result.effective_total, result.empty_shell_ids);
        setEffectiveTotal(result.effective_total ?? result.items.filter((b: Batch) => !b.is_empty_shell).length);
        setEmptyShellIds(result.empty_shell_ids ?? result.items.filter((b: Batch) => b.is_empty_shell).map((b: Batch) => b.id));
        setMore(result.has_more);
      } catch (e) {
        setError(errorMessage(e));
      }
    },
    [onBatchListLoaded],
  );

  const open = useCallback(
    async (id: string) => {
      setBusy(true);
      try {
        const loaded = await api('/batches/' + id);
        setDetail(loaded);
        rememberLastBatch({ id: loaded.id, name: loaded.name });
        syncBatchUrl(loaded.id);
        const rootSet = new Set((loaded.items ?? []).map((it: any) => it.root_id ?? it.parent_id ?? it.id));
        onScopeBatchChange?.({ id: loaded.id, name: loaded.name, count: rootSet.size || loaded.images || 0 });
      } catch (e) {
        onNotify(errorMessage(e), 'error');
      } finally {
        setBusy(false);
      }
    },
    [onNotify, onScopeBatchChange],
  );

  async function cleanupEmptyShells() {
    if (!emptyShellIds.length) return;
    setBusy(true);
    try {
      const result = await api('/batches/remove', 'POST', { batch_ids: emptyShellIds, delete_reports: false });
      const count = result.removed_batch_ids?.length ?? 0;
      setSelectedBatches((prev) => {
        const removed = new Set(result.removed_batch_ids as string[]);
        return new Set([...prev].filter((id) => !removed.has(id)));
      });
      await load();
      onChanged();
      onNotify(t(`已清理 ${count} 个无效/已取消的空批次（原图和有效评分均不受影响）`, `Cleaned up ${count} empty/cancelled batches`), 'success');
    } catch (e) {
      onNotify(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (initialId) void open(initialId);
  }, [initialId, open]);

  useEffect(() => {
    if (initialOnlyMissing && detail?.failed_items?.length) {
      setOnlyMissing(true);
    }
  }, [initialOnlyMissing, detail?.id]);

  useEffect(() => {
    if (!humanImage) return;
    if (!humanDialog.current?.open) humanDialog.current?.showModal();
    return lockModalScroll();
  }, [humanImage]);

  useEffect(() => {
    if (!preview) return;
    if (!dialog.current?.open) dialog.current?.showModal();
    return lockModalScroll();
  }, [preview]);

  useEffect(() => {
    if (!detail) return;
    const hasQR = detail.items?.some((it: any) => it.model_scores?.qrealign);
    const hasAP = detail.items?.some((it: any) => it.model_scores?.aesthetic_predictor);
    const hasQ = detail.items?.some((it: any) => it.model_scores?.topiq_nr);
    const defaultMetric = hasQR ? 'qrealign' : hasAP ? 'aesthetic_predictor' : 'quality';
    setResultOrder(hasQR ? 'qrealign_desc' : hasAP ? 'ap_desc' : hasQ ? 'quality_desc' : 'original');
    setScoreRange({ metric: defaultMetric, min: 0, max: 100 });
    setTrackedJobs([]);
    setRenaming(false);
    setNameDraft(detail.name ?? '');
    setCheckedPhotos(new Set());
    setExpandedRoots(new Set());
    setOnlyKept(false);
    setOnlyMissing(Boolean(initialOnlyMissing && detail.failed_items?.length));
    setLightboxTarget(null);
    setActiveTool(null);
    setMoreToolsOpen(false);
    setCompareOpen(false);
    setExportModalOpen(false);
  }, [detail?.id]);

  // Poll any active tracked export/crop/retry jobs OR running local scoring jobs in this batch
  const activeBatchJobs: Job[] = useMemo(() => {
    const merged = new Map<string, Job>();
    for (const j of detail?.jobs_detail ?? []) {
      if (activeExportStates.has(j.status)) merged.set(j.id, j);
    }
    for (const j of trackedJobs) {
      if (activeExportStates.has(j.status)) merged.set(j.id, j);
    }
    return [...merged.values()];
  }, [detail?.jobs_detail, trackedJobs]);

  const localScoringRunning = useMemo(
    () =>
      activeBatchJobs.some(
        (j) => !j.plan?.nodes?.some((n: any) => ['external_review', 'human_review', 'export_report', 'export_crops'].includes(n.type)),
      ),
    [activeBatchJobs],
  );

  const activeTrackedIds = activeBatchJobs.map((j) => j.id);
  const activeTrackedKey = activeTrackedIds.join(',');
  useEffect(() => {
    if (!activeTrackedKey || !detail?.id) return;
    let live = true;
    let inflight = false;
    const batchId = detail.id;
    const ids = activeTrackedKey.split(',');
    const timer = window.setInterval(async () => {
      if (inflight) return;
      inflight = true;
      try {
        const updatedList = await Promise.all(ids.map((id) => api<Job>('/jobs/' + id)));
        if (!live) return;
        const finished = updatedList.every((job) => !activeExportStates.has(job.status));
        const refreshed = await api('/batches/' + batchId);
        if (!live) return;
        setDetail(refreshed);
        if (finished && !refreshed.failed_items?.length) setOnlyMissing(false);
        setTrackedJobs((prev) => prev.map((job) => updatedList.find((updated) => updated.id === job.id) ?? job));
        if (finished) {
          const allOk = updatedList.every((j) => j.status === 'completed');
          if (allOk && pendingExportMeta) {
            setCompletedExportMeta(pendingExportMeta);
            setPendingExportMeta(null);
          }
          onNotify(
            allOk ? t('本批次任务已全部完成并刷新结果', 'Batch jobs completed') : t('部分任务仍有失败项，请查看缺分提示', 'Some jobs finished with warnings'),
            allOk ? 'success' : 'error',
          );
          onChanged();
        }
      } catch {
        // retry next tick
      } finally {
        inflight = false;
      }
    }, 1800);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [activeTrackedKey, detail?.id, onChanged, onNotify, pendingExportMeta, t]);

  const detailItems: any[] = detail?.items ?? [];
  const familyVersions: Record<string, any[]> = detail?.family_versions ?? {};
  const failedItems: any[] = detail?.failed_items ?? [];
  const exportFailures: any[] = detail?.export_failures ?? [];
  const hasQRColumn = useMemo(() => detailItems.some((it) => it.model_scores?.qrealign), [detailItems]);
  const hasAPColumn = useMemo(() => detailItems.some((it) => it.model_scores?.aesthetic_predictor), [detailItems]);

  const failedByAssetId = useMemo(() => {
    const map = new Map<string, any[]>();
    for (const fail of failedItems) {
      if (!fail.asset_id) continue;
      const list = map.get(fail.asset_id) ?? [];
      list.push(fail);
      map.set(fail.asset_id, list);
    }
    return map;
  }, [failedItems]);

  const missingSummaryText = useMemo(() => {
    if (!failedItems.length) return '';
    const byModel = new Map<string, string[]>();
    for (const f of failedItems) {
      const label = failedModelShortLabel(f, t);
      const list = byModel.get(label) ?? [];
      list.push(f.asset_name ?? f.asset_id ?? t('未知照片', 'Unknown'));
      byModel.set(label, list);
    }
    return [...byModel.entries()]
      .map(([model, names]) =>
        t(
          `${names.length} 张缺 ${model} 分（${names.slice(0, 3).join('、')}${names.length > 3 ? '…' : ''}）`,
          `${names.length} missing ${model} (${names.slice(0, 3).join(', ')})`,
        ),
      )
      .join('；');
  }, [failedItems, t]);

  const imageMap = useMemo(() => {
    const map = new Map<string, any>();
    for (const item of detailItems) map.set(item.id, item);
    for (const fam of Object.values(familyVersions)) {
      for (const ver of fam) {
        if (!map.has(ver.id)) map.set(ver.id, ver);
      }
    }
    return map;
  }, [detailItems, familyVersions]);

  const latestReviewsByModel = useMemo(() => {
    const map = new Map<string, any[]>();
    const seen = new Map<string, Set<string>>();
    for (const review of [...(detail?.final_reviews ?? [])].sort((a: any, b: any) => b.created_at.localeCompare(a.created_at))) {
      if (!isAgentReviewRecord(review)) continue;
      const modelLabel = formatReviewerModel(review.source, review.reviewer_name, review.model_label);
      const modelKey = modelLabel.toLowerCase();
      const sourceText = review.reviewer_name || review.source || modelLabel;
      for (const item of review.items) {
        const s = seen.get(item.image_id) ?? new Set<string>();
        if (s.has(modelKey)) continue;
        s.add(modelKey);
        seen.set(item.image_id, s);
        const list = map.get(item.image_id) ?? [];
        list.push({
          ...item,
          id: review.id,
          reviewer_type: review.reviewer_type,
          reviewer_name: review.reviewer_name,
          reviewer_id: review.reviewer_id,
          review_purpose: review.review_purpose,
          modelLabel,
          sourceText,
          created_at: review.created_at,
        });
        map.set(item.image_id, list);
      }
    }
    return map;
  }, [detail?.final_reviews]);

  const humanReviewsByImage = useMemo(() => {
    const map = new Map<string, any[]>();
    for (const review of [...(detail?.final_reviews ?? [])].sort((a: any, b: any) => b.created_at.localeCompare(a.created_at))) {
      if (!isHumanReviewRecord(review)) continue;
      const sourceText = review.reviewer_name || review.source || '';
      for (const item of review.items) {
        const list = map.get(item.image_id) ?? [];
        list.push({
          ...item,
          id: review.id,
          reviewer_type: 'human',
          reviewer_name: review.reviewer_name,
          reviewer_id: review.reviewer_id,
          review_purpose: review.review_purpose,
          source: review.source,
          sourceText,
          created_at: review.created_at,
        });
        map.set(item.image_id, list);
      }
    }
    return map;
  }, [detail?.final_reviews]);

  const latestReviews = useMemo(() => {
    const map = new Map<string, any>();
    for (const [id, list] of latestReviewsByModel.entries()) {
      if (list.length > 0) map.set(id, list[0]);
    }
    return map;
  }, [latestReviewsByModel]);

  const getModelValue = (item: any, metric: 'qrealign' | 'aesthetic_predictor' | 'quality'): number | undefined => {
    if (metric === 'quality') return item.model_scores?.topiq_nr?.value ?? item.scores?.technical_quality?.value;
    if (metric === 'qrealign') return item.model_scores?.qrealign?.value;
    return item.model_scores?.aesthetic_predictor?.value;
  };

  // Group batch items by original photo (root_id) so 3 originals + 1 crop render as 3 clean photo cards (expandable to 4 versions)
  const photoGroups: PhotoGroup[] = useMemo(() => {
    const byRoot = new Map<string, any[]>();
    for (const item of detailItems) {
      const rid = item.root_id ?? item.parent_id ?? item.id;
      const list = byRoot.get(rid) ?? [];
      list.push(item);
      byRoot.set(rid, list);
    }
    const groups: PhotoGroup[] = [];
    for (const [rootId, batchEntries] of byRoot.entries()) {
      // Pick primary in-batch item: prefer standardized > source > crop with most scores
      const primary = [...batchEntries].sort((a, b) => {
        const scoreCountDiff = Object.keys(b.model_scores ?? {}).length - Object.keys(a.model_scores ?? {}).length;
        if (scoreCountDiff !== 0) return scoreCountDiff;
        const rank = (it: any) => (it.kind === 'standardized' ? 0 : !it.parent_id ? 1 : 2);
        return rank(a) - rank(b);
      })[0];

      const rawFamily = familyVersions[rootId]?.length ? familyVersions[rootId] : batchEntries;
      let cropNo = 0;
      const versions = rawFamily.map((ver: any) => {
        const isCrop = ver.kind === 'crop' || (ver.kind !== 'standardized' && Boolean(ver.parent_id));
        if (isCrop) cropNo += 1;
        return {
          ...ver,
          isCrop,
          cropIndex: isCrop ? cropNo : undefined,
          versionLabel: versionDisplayLabel(ver, cropNo, t),
        };
      });
      const keptVersions = versions.filter((v) => v.selected);
      // Cover image: if the user adopted a specific version (e.g. Crop #1) and NOT primary, show that adopted version as cover!
      const cover = keptVersions.length === 1 ? keptVersions[0] : primary;
      const missingFailures = versions.flatMap((v) => failedByAssetId.get(v.id) ?? []);
      groups.push({
        rootId,
        primary,
        cover,
        versions,
        keptVersions,
        anySelected: keptVersions.length > 0,
        missingFailures,
      });
    }
    return groups;
  }, [detailItems, familyVersions, failedByAssetId, t]);

  // Exact list of every kept version across all photo families in this batch (for export & badge counts)
  const keptExportItems: ExportKeptItem[] = useMemo(() => {
    const seen = new Set<string>();
    const list: ExportKeptItem[] = [];
    for (const g of photoGroups) {
      for (const v of g.keptVersions) {
        if (seen.has(v.id)) continue;
        seen.add(v.id);
        list.push({
          id: v.id,
          name: g.primary.name,
          root_id: g.rootId,
          kind: v.kind,
          parent_id: v.parent_id,
          versionLabel: v.versionLabel,
          isCrop: v.isCrop,
          cropIndex: v.cropIndex,
        });
      }
    }
    return list;
  }, [photoGroups]);

  const totalVersionCount = useMemo(() => {
    const ids = new Set<string>();
    for (const g of photoGroups) g.versions.forEach((v) => ids.add(v.id));
    return ids.size;
  }, [photoGroups]);

  const info = (item: any, review = latestReviews.get(item.id)) => ({
    name: item.name,
    quality: getModelValue(item, 'quality'),
    qrealign: getModelValue(item, 'qrealign'),
    ap: getModelValue(item, 'aesthetic_predictor'),
    verdict: review?.verdict,
    needs_review: review?.needs_review,
    confidence: review?.confidence,
  });

  const filteredGroups = photoGroups.filter((g) => {
    if (onlyKept && !g.anySelected) return false;
    if (onlyMissing && g.missingFailures.length === 0) return false;
    // Filter by displayed cover version's score so unscored adopted crops match what the card shows
    return matchesScoreRange(scoreRange, getModelValue(g.cover, scoreRange.metric));
  });

  const sortedGroups = orderResults<PhotoGroup>(filteredGroups, resultOrder, (g) => info(g.cover, latestReviews.get(g.cover.id)));
  const sortedPrimaryItems = useMemo(() => sortedGroups.map((g) => g.primary), [sortedGroups]);

  // Flatten ALL versions across photo families for Table View so Grid, Table, Kept count, and Export stay 100% consistent
  const allVersionRows = useMemo(() => {
    const seen = new Set<string>();
    const list: any[] = [];
    for (const g of photoGroups) {
      for (const v of g.versions) {
        if (seen.has(v.id)) continue;
        seen.add(v.id);
        const batchRow = imageMap.get(v.id);
        list.push({
          ...batchRow,
          ...v,
          name: g.primary.name,
          reviews: batchRow?.reviews ?? [],
          model_scores: Object.keys(v.model_scores ?? {}).length ? v.model_scores : batchRow?.model_scores ?? {},
        });
      }
    }
    return list;
  }, [photoGroups, imageMap]);

  const filteredItemsFlat = allVersionRows.filter((item) => {
    if (onlyKept && !item.selected) return false;
    if (onlyMissing && !(failedByAssetId.get(item.id)?.length)) return false;
    return matchesScoreRange(scoreRange, getModelValue(item, scoreRange.metric));
  });
  const sortedItemsFlat = orderResults<any>(filteredItemsFlat, resultOrder, (item) => info(item));

  const sortedFindings = (items: any[]) =>
    orderResults(items, resultOrder, (item) => info(imageMap.get(item.image_id) ?? { name: item.image_id }, item));

  // Scope clarity: explicitly track hidden checked photos under active filters
  const visibleIdSet = useMemo(() => {
    const set = new Set<string>();
    if (viewMode === 'grid') {
      sortedGroups.forEach((g) => {
        set.add(g.primary.id);
        g.versions.forEach((v) => set.add(v.id));
      });
    } else {
      sortedItemsFlat.forEach((it) => set.add(it.id));
    }
    return set;
  }, [viewMode, sortedGroups, sortedItemsFlat]);
  const hiddenCheckedIds = useMemo(() => [...checkedPhotos].filter((id) => !visibleIdSet.has(id)), [checkedPhotos, visibleIdSet]);
  const visibleCheckedIds = useMemo(() => [...checkedPhotos].filter((id) => visibleIdSet.has(id)), [checkedPhotos, visibleIdSet]);

  const toggleBatchCheck = (id: string) =>
    setSelectedBatches((previous) => {
      const next = new Set(previous);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const togglePhotoCheck = (id: string) =>
    setCheckedPhotos((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const toggleExpandRoot = (rootId: string) =>
    setExpandedRoots((prev) => {
      const next = new Set(prev);
      next.has(rootId) ? next.delete(rootId) : next.add(rootId);
      return next;
    });

  // Updates BOTH detail.items and detail.family_versions so every view & export modal stays 100% synced
  const toggleKeepPhoto = async (id: string, currentSelected: boolean) => {
    try {
      const updated = await api('/assets/' + id, 'PATCH', { selected: !currentSelected });
      setDetail((curr: any) => {
        if (!curr) return curr;
        const nextItems = (curr.items ?? []).map((it: any) => (it.id === id ? { ...it, selected: updated.selected } : it));
        const nextFamily: Record<string, any[]> = {};
        for (const [rid, list] of Object.entries<any[]>(curr.family_versions ?? {})) {
          nextFamily[rid] = list.map((v) => (v.id === id ? { ...v, selected: updated.selected } : v));
        }
        return { ...curr, items: nextItems, family_versions: nextFamily };
      });
    } catch (e) {
      onNotify(errorMessage(e), 'error');
    }
  };

  async function retryFailedScores() {
    if (!detail || !failedItems.length) return;
    // Group failed items by (node_type, params) so we only rerun failed (asset, model) pairs inside this exact batch
    const grouped = new Map<string, { nodeType: string; params: Record<string, any>; assetIds: Set<string> }>();
    for (const f of failedItems) {
      if (!f.node_type || !f.asset_id) continue;
      const key = `${f.node_type}:${JSON.stringify(f.params ?? {})}`;
      const entry = grouped.get(key) ?? { nodeType: f.node_type, params: f.params ?? {}, assetIds: new Set<string>() };
      entry.assetIds.add(f.asset_id);
      grouped.set(key, entry);
    }
    if (!grouped.size) {
      onNotify(t('未能自动匹配可补跑的失败节点，请打开任务详情检查错误日志。', 'No retryable failed nodes found.'), 'error');
      return;
    }
    setBusy(true);
    try {
      const plans: any[] = [];
      let idx = 0;
      for (const { nodeType, params, assetIds } of grouped.values()) {
        idx += 1;
        plans.push({
          name: `${detail.name} · 补跑缺分 (${assetIds.size}张)`,
          batch_id: detail.id,
          scope: { image_ids: [...assetIds], input_policy: 'as_selected' },
          nodes: [{ id: `retry_${idx}`, type: nodeType, inputs: { images: 'input.images' }, params, cache_policy: 'reuse' }],
        });
      }
      for (const p of plans) {
        const validation = await api('/plans/validate', 'POST', p);
        const missing = validation.readiness.find((m: any) => !m.files_ready || m.missing_packages.length || m.runtime_notes.length);
        if (missing) throw new Error(`${missing.label} 尚未就绪`);
      }
      const created: Job[] = [];
      for (const p of plans) {
        created.push(await api<Job>('/jobs', 'POST', p));
      }
      setTrackedJobs((prev) => [...prev, ...created]);
      onNotify(t(`已提交 ${created.length} 个缺分补跑任务，仅重跑失败照片与对应模型`, `Queued ${created.length} retry job(s) for missing scores`), 'success');
      onChanged();
    } catch (e) {
      onNotify(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function saveBatchName() {
    if (!detail || !nameDraft.trim()) return;
    setBusy(true);
    try {
      const updated = await api('/batches/' + detail.id, 'PATCH', { name: nameDraft.trim() });
      setDetail((curr: any) => (curr ? { ...curr, name: updated.name } : curr));
      setRows((prev) => prev.map((b) => (b.id === detail.id ? { ...b, name: updated.name } : b)));
      rememberLastBatch({ id: detail.id, name: updated.name });
      onScopeBatchChange?.({ id: detail.id, name: updated.name });
      setRenaming(false);
      onNotify(t('批次名称已更新', 'Batch renamed'), 'success');
    } catch (e) {
      onNotify(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function saveListBatchName(batch: Batch) {
    const nextName = listRenameDraft.trim();
    if (!nextName || nextName === batch.name) {
      setListRenameId(null);
      return;
    }
    setBusy(true);
    try {
      const updated = await api('/batches/' + batch.id, 'PATCH', { name: nextName });
      setRows((prev) => prev.map((b) => (b.id === batch.id ? { ...b, name: updated.name } : b)));
      if (readLastBatch()?.id === batch.id) rememberLastBatch({ id: batch.id, name: updated.name });
      onScopeBatchChange?.({ id: batch.id, name: updated.name });
      setListRenameId(null);
      onNotify(t('项目名称已更新', 'Project renamed'), 'success');
      onChanged();
    } catch (e) {
      onNotify(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function clearSelectedPhotoReviews() {
    if (!detail || !checkedPhotos.size) return;
    setBusy(true);
    try {
      const res = await api(`/batches/${detail.id}/clear-reviews`, 'POST', { image_ids: [...checkedPhotos] });
      setClearModalOpen(false);
      setCheckedPhotos(new Set());
      const refreshed = await api('/batches/' + detail.id);
      setDetail(refreshed);
      onChanged();
      onNotify(
        t(
          `已清除这 ${res.cleared_images} 张照片在本批次的 LLM 评语（原图与本地评分均保留）`,
          `Cleared LLM reviews for ${res.cleared_images} photo(s) in this batch (originals & local scores kept)`,
        ),
        'success',
      );
    } catch (e) {
      onNotify(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function runCropOnChecked() {
    if (!detail || !checkedPhotos.size) return;
    setMoreToolsOpen(false);
    setBusy(true);
    try {
      const scopeIds = [...checkedPhotos];
      const plan = {
        name: `${detail.name} · AI 裁剪建议 (${scopeIds.length}张)`,
        batch_id: detail.id,
        scope: { image_ids: scopeIds, input_policy: 'as_selected' },
        nodes: [
          { id: 'box', type: 'crop_proposal', inputs: { images: 'input.images' }, params: {} },
          { id: 'preview', type: 'crop_preview', inputs: { images: 'input.images', boxes: 'box.boxes' }, params: {} },
        ],
      };
      const validation = await api('/plans/validate', 'POST', plan);
      const missing = validation.readiness.find((m: any) => !m.files_ready || m.missing_packages.length || m.runtime_notes.length);
      if (missing) throw new Error(`${missing.label} 尚未就绪`);
      const job = await api<Job>('/jobs', 'POST', plan);
      setTrackedJobs((prev) => [...prev, job]);
      onNotify(t(`已为勾选的 ${scopeIds.length} 张启动裁剪建议，结果将追加到本批次`, `Queued crop suggestions for ${scopeIds.length} photos`), 'success');
      onChanged();
    } catch (e) {
      onNotify(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function prepareDelete(ids: string[]) {
    setBusy(true);
    try {
      const result = await api('/batches/delete-preview', 'POST', { batch_ids: ids });
      setDeleteReports(false);
      setRemoveFromLibrary(false);
      setRemoveError('');
      setPreview(result);
    } catch (e) {
      onNotify(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setRemoveError('');
    try {
      const result = await api('/batches/remove', 'POST', {
        batch_ids: preview.batch_ids,
        delete_reports: deleteReports,
        remove_from_library: removeFromLibrary,
      });
      if (result.errors.length) {
        const message =
          '部分报告文件未删除，批次记录仍保留；已删除 ' +
          result.deleted_report_files.length +
          ' 个报告资源。' +
          result.errors.map((e: any) => e.directory + '：' + e.error).join('；');
        setRemoveError(message);
        onNotify(message, 'error');
        return;
      }
      dialog.current?.close();
      setPreview(null);
      setSelectedBatches((prev) => {
        const removed = new Set(result.removed_batch_ids as string[]);
        return new Set([...prev].filter((id) => !removed.has(id)));
      });
      if (detail && result.removed_batch_ids.includes(detail.id)) {
        setDetail(null);
        syncBatchUrl(null);
      }
      await load();
      onChanged();
      const libNote = result.removed_library_assets ? `，并从照片库移出 ${result.removed_library_assets} 张照片` : '';
      onNotify(`已移除 ${result.removed_batch_ids.length} 个批次${deleteReports ? '及其登记的报告文件' : '，本地报告文件保留'}${libNote}`, 'success');
    } catch (e) {
      setRemoveError(errorMessage(e));
      onNotify(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  const closeHuman = () => {
    humanDialog.current?.close();
    setHumanImage(null);
  };

  const closePreview = () => {
    if (busy) return;
    dialog.current?.close();
    setPreview(null);
  };

  const groupByPrimaryId = useMemo(() => new Map<string, PhotoGroup>(photoGroups.map((g) => [g.primary.id, g])), [photoGroups]);
  const versionInfoById = useMemo(() => {
    const map = new Map<string, { name: string; versionLabel: string; isCrop: boolean; version: any; primary: any }>();
    for (const g of photoGroups) {
      for (const v of g.versions) {
        map.set(v.id, { name: g.primary.name, versionLabel: v.versionLabel, isCrop: Boolean(v.isCrop), version: v, primary: g.primary });
      }
    }
    return map;
  }, [photoGroups]);

  const openScopedTool = (tool: 'qwen' | 'agent') => {
    setMoreToolsOpen(false);
    // Preserve exact checked version IDs (including crops checked inside Lightbox); otherwise send each photo's displayed cover version
    const scope =
      checkedPhotos.size > 0
        ? [...checkedPhotos]
        : photoGroups.length > 0
          ? photoGroups.map((g) => g.cover.id)
          : detail?.image_ids ?? [];
    setToolIds(Array.from(new Set(scope)));
    setActiveTool(tool);
  };

  const compareItems: CompareItem[] = useMemo(() => {
    const ids = [...checkedPhotos].slice(0, 4);
    return ids
      .map<CompareItem | null>((id) => {
        const vEntry = versionInfoById.get(id);
        if (vEntry) {
          const target = vEntry.version;
          const scoresObj = target.model_scores ?? {};
          return {
            id: target.id,
            name: target.id !== vEntry.primary.id ? `${vEntry.name} · ${vEntry.versionLabel}` : vEntry.name,
            width: target.width ?? vEntry.primary.width,
            height: target.height ?? vEntry.primary.height,
            selected: Boolean(target.selected),
            scores: Object.entries<any>(scoresObj).map(([model_id, s]) => ({
              model_id,
              size: s.size,
              value: s.value,
            })),
          };
        }
        const grp = groupByPrimaryId.get(id);
        if (grp) {
          const target = grp.cover;
          const scoresObj = target.model_scores ?? {};
          return {
            id: target.id,
            name: target.id !== grp.primary.id ? `${grp.primary.name} · ${target.versionLabel}` : grp.primary.name,
            width: target.width ?? grp.primary.width,
            height: target.height ?? grp.primary.height,
            selected: Boolean(target.selected),
            scores: Object.entries<any>(scoresObj).map(([model_id, s]) => ({
              model_id,
              size: s.size,
              value: s.value,
            })),
          };
        }
        const it = imageMap.get(id);
        if (!it) return null;
        return {
          id: it.id,
          name: it.name,
          width: it.width,
          height: it.height,
          selected: Boolean(it.selected),
          scores: Object.entries<any>(it.model_scores ?? {}).map(([model_id, s]) => ({
            model_id,
            size: s.size,
            value: s.value,
          })),
        };
      })
      .filter((x): x is CompareItem => Boolean(x));
  }, [checkedPhotos, groupByPrimaryId, imageMap]);

  const activeJobRunning = trackedJobs.some((j) => activeExportStates.has(j.status));
  const scopeLabel = checkedPhotos.size > 0 ? t(`勾选的 ${checkedPhotos.size} 张`, `${checkedPhotos.size} Checked`) : t(`整批 ${photoGroups.length} 张`, `All ${photoGroups.length}`);
  const isExternalOnly = usageMode === 'external';

  return (
    <section className="batch-browser" aria-label={t('评审批次与报告', 'Review Batches & Reports')}>
      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
      {detail ? (
        <>
          {/* 1. Compact Batch Header + Primary Export CTA */}
          <div className="batch-top-bar">
            <button
              className="secondary"
              onClick={() => {
                setDetail(null);
                syncBatchUrl(null);
              }}
            >
              <ArrowLeft size={14} />
              {t('全部批次', 'All Batches')}
            </button>
            <div className="batch-title-inline">
              {renaming ? (
                <div className="batch-rename-row">
                  <input
                    value={nameDraft}
                    maxLength={160}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void saveBatchName();
                      if (e.key === 'Escape') setRenaming(false);
                    }}
                  />
                  <button className="primary" disabled={busy || !nameDraft.trim()} onClick={() => void saveBatchName()}>
                    {t('保存', 'Save')}
                  </button>
                  <button className="secondary" disabled={busy} onClick={() => setRenaming(false)}>
                    {t('取消', 'Cancel')}
                  </button>
                </div>
              ) : (
                <>
                  <h2>{detail.name}</h2>
                  <button
                    className="text-btn"
                    onClick={() => {
                      setNameDraft(detail.name);
                      setRenaming(true);
                    }}
                  >
                    {t('重命名', 'Rename')}
                  </button>
                </>
              )}
              <small className="tabular">
                {photoGroups.length} {t('张原片', 'photos')}
                {totalVersionCount > photoGroups.length ? ` · ${totalVersionCount} ${t('个版本', 'versions')}` : ''} · ★ {t('已保留', 'Kept')}{' '}
                {keptExportItems.length} · {time(detail.created_at)}
              </small>
            </div>
            <div className="batch-top-actions">
              <button className="icon-btn" title={t('刷新本批次', 'Refresh batch')} disabled={busy} onClick={() => open(detail.id)}>
                <RefreshCw size={15} />
              </button>
              <button
                className="primary"
                disabled={busy || activeJobRunning || !detail.image_ids.length}
                onClick={() => setExportModalOpen(true)}
              >
                <ArrowDownToLine size={15} />
                {activeJobRunning ? t('导出处理中…', 'Exporting…') : t('导出本批…', 'Export Batch…')}
              </button>
              <button className="secondary danger-text" title={t('删除本批次', 'Delete batch')} disabled={busy} onClick={() => prepareDelete([detail.id])}>
                <Trash2 size={14} />
              </button>
            </div>
          </div>

          {/* Partial-failure / missing-score warning bar */}
          {failedItems.length > 0 && (
            <section className="batch-missing-banner" role="status">
              <div className="batch-missing-text">
                <AlertTriangle size={16} />
                <div>
                  <strong>{t(`部分评分缺失（${failedItems.length} 项未完成）`, `Partial Missing Scores (${failedItems.length})`)}</strong>
                  <span>{missingSummaryText}</span>
                </div>
              </div>
              <div className="banner-actions">
                <button type="button" className={onlyMissing ? 'secondary active' : 'secondary'} onClick={() => setOnlyMissing((v) => !v)}>
                  {onlyMissing ? t('显示全部照片', 'Show All') : t('只看缺分照片', 'Show Missing Only')}
                </button>
                {!isExternalOnly && (
                  <button type="button" className="primary" disabled={busy || activeJobRunning} onClick={() => void retryFailedScores()}>
                    <RotateCcw size={14} />
                    {t('仅补跑缺分项', 'Retry Missing Only')}
                  </button>
                )}
              </div>
            </section>
          )}

          {exportFailures.length > 0 && (
            <section className="batch-missing-banner" role="alert">
              <div className="batch-missing-text">
                <AlertTriangle size={16} />
                <div>
                  <strong>{t(`导出失败（${exportFailures.length} 项）`, `Export Failed (${exportFailures.length})`)}</strong>
                  <span>{exportFailures[exportFailures.length - 1]?.message}</span>
                </div>
              </div>
              <div className="banner-actions">
                <button type="button" className="primary" disabled={busy || activeJobRunning} onClick={() => setExportModalOpen(true)}>
                  {t('修改路径重新导出', 'Change Path & Retry Export')}
                </button>
              </div>
            </section>
          )}

          {activeBatchJobs.map((j) => (
            <div className="active-task-banner" key={j.id}>
              <b>{j.name}</b>
              <TaskProgress progress={j.progress} />
            </div>
          ))}

          {completedExportMeta && (
            <section className="completed-job-banner" role="status">
              <div>
                <strong>
                  {t('导出完成', 'Export Complete')} ·{' '}
                  {[
                    completedExportMeta.copiedCount > 0 ? t(`已复制 ${completedExportMeta.copiedCount} 张`, `Copied ${completedExportMeta.copiedCount}`) : '',
                    completedExportMeta.reportCount > 0 ? t(`报告含 ${completedExportMeta.reportCount} 张`, `Report includes ${completedExportMeta.reportCount}`) : '',
                  ]
                    .filter(Boolean)
                    .join('，')}
                </strong>
                {completedExportMeta.destDir && <small style={{ display: 'block', color: 'var(--ink-soft)' }}>{completedExportMeta.destDir}</small>}
              </div>
              <div className="banner-actions">
                {completedExportMeta.destDir && (
                  <button
                    type="button"
                    className="primary"
                    onClick={async () => {
                      try {
                        await api('/artifacts/open-directory', 'POST', { path: completedExportMeta.destDir });
                      } catch (e) {
                        onNotify(errorMessage(e), 'error');
                      }
                    }}
                  >
                    {t('打开精选目录', 'Open Export Folder')}
                  </button>
                )}
                <button type="button" className="icon-btn" aria-label={t('关闭提示', 'Dismiss')} onClick={() => setCompletedExportMeta(null)}>
                  <X size={15} />
                </button>
              </div>
            </section>
          )}

          {/* 2. Selection & Model-Explicit Sort Toolbar — Explicit scope on buttons! */}
          <div className="library-controls batch-controls">
            <div className="segmented-control" role="tablist" aria-label={t('结果视图', 'View mode')}>
              <button type="button" role="tab" aria-selected={viewMode === 'grid'} className={viewMode === 'grid' ? 'active' : ''} onClick={() => setViewMode('grid')}>
                <Grid2X2 size={13} /> {t('按原片看图', 'By Photo')}
              </button>
              <button type="button" role="tab" aria-selected={viewMode === 'table'} className={viewMode === 'table' ? 'active' : ''} onClick={() => setViewMode('table')}>
                <Table2 size={13} /> {t('按版本表格', 'Versions Table')}
              </button>
            </div>

            <button type="button" className={onlyKept ? 'control-pill active' : 'control-pill'} aria-pressed={onlyKept} onClick={() => setOnlyKept((v) => !v)}>
              <Star size={14} fill={onlyKept ? 'currentColor' : 'none'} />
              {t(`只看已保留 (${keptExportItems.length})`, `Kept Only (${keptExportItems.length})`)}
            </button>

            {failedItems.length > 0 && (
              <button type="button" className={onlyMissing ? 'control-pill active' : 'control-pill'} aria-pressed={onlyMissing} onClick={() => setOnlyMissing((v) => !v)}>
                <AlertTriangle size={13} />
                {t(`缺分项 (${failedItems.length})`, `Missing (${failedItems.length})`)}
              </button>
            )}

            <ResultOrderSelect value={resultOrder} onChange={setResultOrder} label="" />

            <button
              type="button"
              className={scoreFilterOpen || rangeActive(scoreRange) ? 'control-pill active' : 'control-pill'}
              aria-expanded={scoreFilterOpen}
              onClick={() => setScoreFilterOpen((v) => !v)}
            >
              <SlidersHorizontal size={14} />
              {rangeActive(scoreRange)
                ? `${formatModelName(scoreRange.metric === 'quality' ? 'topiq_nr' : scoreRange.metric, null, true)} ${scoreRange.min}–${scoreRange.max}`
                : t('分数区间', 'Score Range')}
            </button>

            <div className="controls-right">
              {(() => {
                const visibleList = viewMode === 'grid' ? sortedGroups : sortedItemsFlat;
                const allVisibleChecked =
                  visibleList.length > 0 &&
                  (viewMode === 'grid'
                    ? sortedGroups.every((g) => g.versions.some((v) => checkedPhotos.has(v.id)) || checkedPhotos.has(g.primary.id))
                    : sortedItemsFlat.every((it) => checkedPhotos.has(it.id)));
                if (allVisibleChecked) {
                  return (
                    <button
                      type="button"
                      className="text-btn select-all-link"
                      onClick={() => {
                        if (hiddenCheckedIds.length === 0) {
                          setCheckedPhotos(new Set());
                        } else {
                          // Uncheck all currently visible items while preserving awareness of hidden ones
                          setCheckedPhotos((prev) => {
                            const next = new Set(prev);
                            visibleCheckedIds.forEach((id) => next.delete(id));
                            return next;
                          });
                        }
                      }}
                    >
                      <X size={14} />
                      {t(`取消全选 (${visibleCheckedIds.length})`, `Deselect Visible (${visibleCheckedIds.length})`)}
                    </button>
                  );
                }
                return (
                  <>
                    <button
                      type="button"
                      className="text-btn select-all-link"
                      disabled={!visibleList.length}
                      onClick={() => {
                        setCheckedPhotos((prev) => {
                          const next = new Set(prev);
                          if (viewMode === 'grid') {
                            sortedGroups.forEach((g) => {
                              if (!g.versions.some((v) => next.has(v.id))) next.add(g.cover.id);
                            });
                          } else {
                            sortedItemsFlat.forEach((it) => next.add(it.id));
                          }
                          return next;
                        });
                      }}
                    >
                      <CheckCheck size={14} />
                      {t(`全选可见 (${visibleList.length})`, `Select Visible (${visibleList.length})`)}
                    </button>
                    {checkedPhotos.size > 0 && (
                      <button type="button" className="text-btn" onClick={() => setCheckedPhotos(new Set())}>
                        {t(`取消选择 (${checkedPhotos.size})`, `Clear (${checkedPhotos.size})`)}
                      </button>
                    )}
                  </>
                );
              })()}
              <button
                type="button"
                className="secondary"
                title={localScoringRunning ? t('本地评分完成后可发起 Agent 复核', 'Review unlocks once local scoring finishes') : undefined}
                onClick={() => openScopedTool('agent')}
              >
                <Bot size={14} />
                {localScoringRunning
                  ? t(`评分完成后可复核${scopeLabel}`, `Review Ready After Scoring (${scopeLabel})`)
                  : t(`复核${scopeLabel}`, `Agent Review (${scopeLabel})`)}
              </button>
            </div>
          </div>

          {scoreFilterOpen && (
            <div className="score-filter-drawer">
              <ScoreFilter
                value={scoreRange}
                onChange={setScoreRange}
                sort={resultOrder}
                onSort={(value) => setResultOrder(value as ResultOrder)}
                compact
              />
            </div>
          )}

          <p className="batch-legend">
            <span>{t('点击照片看大图（←/→ 翻图 · Space ★保留当前查看版本）', 'Click photo for Lightbox (←/→ Nav · Space Keep active version)')}</span>
            <span>
              <Square size={12} /> <b>{t('勾选', 'Check')}</b> = {t('下一步处理范围', 'action scope')}
            </span>
            <span>
              <Star size={12} /> <b>{t('★ 保留', 'Keep')}</b> = {t('实际导出版本', 'exported version')}
            </span>
            <span className="tabular">
              {viewMode === 'grid'
                ? t(
                    `显示 ${sortedGroups.length} / ${photoGroups.length} 张原片${totalVersionCount > photoGroups.length ? `（共 ${totalVersionCount} 个版本）` : ''}`,
                    `Showing ${sortedGroups.length} / ${photoGroups.length} photos (${totalVersionCount} versions)`,
                  )
                : t(`显示 ${sortedItemsFlat.length} / ${allVersionRows.length} 个版本`, `${sortedItemsFlat.length} / ${allVersionRows.length} versions`)}
            </span>
          </p>

          {(viewMode === 'grid' ? !sortedGroups.length : !sortedItemsFlat.length) ? (
            <div className="empty-section">
              <p>
                {onlyMissing
                  ? t('没有缺分或失败的照片。', 'No photos with missing scores.')
                  : onlyKept
                    ? t('本批次还没有标星「★ 保留」的照片。', 'No starred keepers in this batch yet.')
                    : t('当前分数范围内没有照片，请调整或重置范围。', 'No photos in this score range.')}
              </p>
              <button
                className="secondary"
                onClick={() => {
                  setOnlyKept(false);
                  setOnlyMissing(false);
                  setScoreRange({ ...scoreRange, min: 0, max: 100 });
                }}
              >
                {t('显示本批全部照片', 'Show All in Batch')}
              </button>
            </div>
          ) : viewMode === 'grid' ? (
            <div className="photo-grid batch-photo-grid">
              {sortedGroups.map((group) => {
                const item = group.primary;
                const cover = group.cover;
                const checkedVer = group.versions.find((v) => checkedPhotos.has(v.id)) ?? (checkedPhotos.has(item.id) ? item : null);
                const isChecked = Boolean(checkedVer);
                const itemReviews = latestReviewsByModel.get(cover.id) ?? [];
                const itemHumanReviews = humanReviewsByImage.get(cover.id) ?? [];
                const review = itemReviews[0];
                const showingCropCover = cover.id !== item.id && Boolean(cover.isCrop);
                const coverScores = cover.model_scores ?? {};
                const qr = coverScores.qrealign;
                const ap = coverScores.aesthetic_predictor;
                const q = coverScores.topiq_nr;
                const hasCoverScores = Boolean(q || qr || ap);
                const origRefQr = showingCropCover && !hasCoverScores ? item.model_scores?.qrealign : undefined;
                const origRefAp = showingCropCover && !hasCoverScores ? item.model_scores?.aesthetic_predictor : undefined;
                const origRefQ = showingCropCover && !hasCoverScores ? item.model_scores?.topiq_nr : undefined;
                const isExpanded = expandedRoots.has(group.rootId);
                const hasMultiVersions = group.versions.length > 1;
                const adoptedCrop = group.keptVersions.find((v) => v.isCrop);

                return (
                  <article
                    key={group.rootId}
                    className={`photo-card static-controls ${isChecked ? 'checked' : ''} ${group.anySelected ? 'kept-card' : ''}`}
                  >
                    <button
                      type="button"
                      className="photo-open"
                      aria-label={t(`查看大图 ${item.name}`, `Open ${item.name} in lightbox`)}
                      onClick={() => setLightboxTarget({ itemId: item.id, versionId: cover.id })}
                    />
                    <div className="photo-image">
                      <AssetImage loading="lazy" src={`/api/assets/${cover.id}/image`} alt={item.name} />
                      <button
                        type="button"
                        className="check-photo"
                        aria-label={t('勾选 ', 'Check ') + item.name}
                        aria-pressed={isChecked}
                        title={
                          checkedVer
                            ? t(`已勾选版本：${checkedVer.versionLabel ?? '原图'}（点击取消勾选）`, `Checked: ${checkedVer.versionLabel ?? 'Original'}`)
                            : t(`勾选当前版本：${cover.versionLabel ?? '原图'}`, `Check ${cover.versionLabel ?? 'Original'}`)
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          togglePhotoCheck(checkedVer ? checkedVer.id : cover.id);
                        }}
                      >
                        {isChecked ? <Check size={14} /> : <Square size={14} />}
                      </button>
                      <button
                        type="button"
                        className={`keep-photo ${cover.selected ? 'kept' : ''}`}
                        aria-label={t('标记保留 ', 'Keep ') + item.name}
                        aria-pressed={Boolean(cover.selected)}
                        title={t(`保留当前封面版本：${cover.versionLabel ?? '原图'}`, `Keep ${cover.versionLabel ?? 'Original'}`)}
                        onClick={(e) => {
                          e.stopPropagation();
                          void toggleKeepPhoto(cover.id, Boolean(cover.selected));
                        }}
                      >
                        <Star size={15} fill={cover.selected ? 'currentColor' : 'none'} />
                      </button>
                      <span className={`image-format ${adoptedCrop ? 'is-adopted-crop' : ''}`}>
                        {adoptedCrop
                          ? `★ ${adoptedCrop.versionLabel}`
                          : cover.kind === 'standardized'
                            ? t('标准化', 'STD')
                            : cover.parent_id
                              ? t('裁剪', 'CROP')
                              : t('原图', 'ORIG')}
                      </span>
                    </div>
                    <div className="photo-info">
                      <h3 title={item.name}>{item.name}</h3>
                      <div className="photo-scores tabular">
                        {q && (
                          <span className="score-tag" title="TOPIQ-NR">
                            TOPIQ <b>{q.value.toFixed(1)}</b>
                          </span>
                        )}
                        {qr && (
                          <span className="score-tag" title={formatModelName('qrealign', qr.size)}>
                            {formatModelName('qrealign', qr.size, true)} <b>{qr.value.toFixed(1)}</b>
                          </span>
                        )}
                        {ap && (
                          <span className="score-tag" title="Aesthetic Predictor V2.5 · ×10">
                            AP <b>{ap.value.toFixed(1)}</b>
                          </span>
                        )}
                        {group.missingFailures.map((fail, idx) => (
                          <span key={idx} className="missing-score-chip" title={fail.message}>
                            {t(`缺 ${failedModelShortLabel(fail, t)}`, `No ${failedModelShortLabel(fail, t)}`)}
                          </span>
                        ))}
                        {!hasCoverScores && !group.missingFailures.length && (
                          showingCropCover ? (
                            <>
                              <span className="missing-score-chip">{t('裁剪版 · 未评分', 'Crop · Unscored')}</span>
                              {origRefQr && (
                                <span className="score-tag muted-ref" title={t('这是原图评分，不是裁剪版评分', 'Original photo score (not crop score)')}>
                                  {t('原图', 'Orig')} {formatModelName('qrealign', origRefQr.size, true)} <b>{origRefQr.value.toFixed(1)}</b>
                                </span>
                              )}
                              {!origRefQr && origRefAp && (
                                <span className="score-tag muted-ref" title={t('这是原图评分，不是裁剪版评分', 'Original photo score (not crop score)')}>
                                  {t('原图', 'Orig')} AP <b>{origRefAp.value.toFixed(1)}</b>
                                </span>
                              )}
                              {!origRefQr && !origRefAp && origRefQ && (
                                <span className="score-tag muted-ref" title={t('这是原图评分，不是裁剪版评分', 'Original photo score (not crop score)')}>
                                  {t('原图', 'Orig')} TOPIQ <b>{origRefQ.value.toFixed(1)}</b>
                                </span>
                              )}
                            </>
                          ) : (
                            <span>{t('未评分', 'Unscored')}</span>
                          )
                        )}
                      </div>

                      {(hasMultiVersions || review || itemHumanReviews.length > 0 || item.reviews?.length > 0) && (
                        <div className="batch-card-foot">
                          {hasMultiVersions ? (
                            <button
                              type="button"
                              className="card-version-toggle"
                              aria-expanded={isExpanded}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleExpandRoot(group.rootId);
                              }}
                            >
                              <Layers size={12} />
                              {t(`${group.versions.length} 个版本`, `${group.versions.length} versions`)}
                              {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                            </button>
                          ) : (
                            <span />
                          )}
                          {itemReviews.length > 0 || itemHumanReviews.length > 0 ? (
                            <div className="photo-llm-row" onClick={(e) => e.stopPropagation()}>
                              {itemReviews.map((rv, rIdx) => (
                                <details key={`${rv.modelLabel}-${rIdx}`} className={`card-llm-dropdown v-${rv.verdict || 'pending'}`}>
                                  <summary title={`${t('点击展开详情 · 评价模型', 'Click to expand · Model')}: ${rv.sourceText}`}>
                                    ✦ {rv.modelLabel} · {verdictLabels[rv.verdict] ?? rv.verdict}
                                  </summary>
                                  <div className="card-llm-body">
                                    {rv.recommendation && (
                                      <p>
                                        <b>{t('建议', 'Rec')}:</b> {rv.recommendation}
                                      </p>
                                    )}
                                    {rv.observation && <p>{rv.observation}</p>}
                                    <small>{rv.sourceText}</small>
                                  </div>
                                </details>
                              ))}
                              {itemHumanReviews.map((rv, hIdx) => {
                                const author = humanReviewAuthor(rv, t('本机用户', 'Local User'));
                                const purposeLabel = rv.review_purpose === 'spot_check' ? t('人工抽查', 'Spot Check') : t('人工核查', 'Human');
                                return (
                                  <details key={`human-${rv.id ?? author}-${hIdx}`} className={`card-llm-dropdown card-human-dropdown v-${rv.verdict || 'pending'}`}>
                                    <summary title={`${purposeLabel} · ${rv.sourceText || author}`}>
                                      {purposeLabel} · {author} · {verdictLabels[rv.verdict] ?? rv.verdict}
                                    </summary>
                                    <div className="card-llm-body">
                                      {rv.observation && <p>{rv.observation}</p>}
                                      {rv.evidence_scope && (
                                        <small>
                                          {t('查看范围', 'Scope')}: {rv.evidence_scope}
                                        </small>
                                      )}
                                      <small>
                                        {rv.sourceText || author}
                                        {rv.reviewer_id ? ` · ${rv.reviewer_id}` : ''}
                                      </small>
                                    </div>
                                  </details>
                                );
                              })}
                            </div>
                          ) : item.reviews?.length > 0 ? (
                            <span className="muted-mini">{t(`${item.reviews.length} 条点评`, `${item.reviews.length} notes`)}</span>
                          ) : null}
                        </div>
                      )}

                      {hasMultiVersions && isExpanded && (
                        <div className="card-version-drawer" onClick={(e) => e.stopPropagation()}>
                          {group.versions.map((ver) => {
                            const vScores = Object.entries<any>(ver.model_scores ?? {});
                            return (
                              <div key={ver.id} className={`card-version-row ${ver.selected ? 'is-kept' : ''}`}>
                                <button
                                  type="button"
                                  className="card-version-open"
                                  onClick={() => setLightboxTarget({ itemId: item.id, versionId: ver.id })}
                                >
                                  <img src={`/api/assets/${ver.id}/image`} alt={ver.versionLabel} loading="lazy" />
                                  <div>
                                    <b>{ver.versionLabel}</b>
                                    <small className="tabular">
                                      {vScores.length > 0
                                        ? vScores.map(([mid, s]) => `${formatModelName(mid, s.size, true)} ${s.value.toFixed(1)}`).join(' · ')
                                        : t('本批未评分', 'Not scored in batch')}
                                    </small>
                                  </div>
                                </button>
                                <button
                                  type="button"
                                  className={ver.selected ? 'keep-pill selected compact' : 'keep-pill compact'}
                                  onClick={() => void toggleKeepPhoto(ver.id, Boolean(ver.selected))}
                                >
                                  <Star size={12} fill={ver.selected ? 'currentColor' : 'none'} />
                                  {ver.isCrop
                                    ? ver.selected
                                      ? t('已采用', 'Adopted')
                                      : t('采用', 'Adopt')
                                    : ver.selected
                                      ? t('已留', 'Kept')
                                      : t('保留', 'Keep')}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="batch-results-wrap">
              <table className="batch-results">
                <thead>
                  <tr>
                    <th style={{ width: 38 }}>{t('勾', 'Sel')}</th>
                    <th>{t('照片与版本', 'Photo & Version')}</th>
                    <th>{t('TOPIQ 画质', 'TOPIQ')}</th>
                    {(hasQRColumn || !hasAPColumn) && <th>{t('Q-ReAlign 审美', 'Q-ReAlign')}</th>}
                    {hasAPColumn && <th>{t('AP V2.5 审美', 'AP V2.5')}</th>}
                    <th>{t('我的决定', 'My Pick')}</th>
                    <th>{t('Agent 建议', 'Agent')}</th>
                    <th>{t('本批点评', 'Critiques')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedItemsFlat.map((item) => {
                    const q = item.model_scores?.topiq_nr;
                    const qr = item.model_scores?.qrealign;
                    const ap = item.model_scores?.aesthetic_predictor;
                    const review = latestReviews.get(item.id);
                    const fails = failedByAssetId.get(item.id) ?? [];
                    return (
                      <tr key={item.id}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={'勾选 ' + item.name}
                            checked={checkedPhotos.has(item.id)}
                            onChange={() => togglePhotoCheck(item.id)}
                          />
                        </td>
                        <td>
                          <div className="table-thumb-cell">
                            <button
                              type="button"
                              className="table-thumb-btn"
                              onClick={() => setLightboxTarget({ itemId: item.id, versionId: item.id })}
                              title={t('点击查看大图', 'Open lightbox')}
                            >
                              <img className="table-thumb" src={`/api/assets/${item.id}/image`} alt={item.name} loading="lazy" />
                            </button>
                            <div>
                              <button
                                type="button"
                                className="text-btn table-name-btn"
                                onClick={() => setLightboxTarget({ itemId: item.id, versionId: item.id })}
                              >
                                {item.name}
                              </button>
                              <small>{item.versionLabel ?? (item.kind === 'standardized' ? t('标准化版', 'Standardized') : item.parent_id ? t('裁剪版', 'Crop') : t('原图', 'Original'))}</small>
                              {fails.map((f, idx) => (
                                <span key={idx} className="missing-score-chip" title={f.message}>
                                  {t(`缺 ${failedModelShortLabel(f, t)}`, `Missing ${failedModelShortLabel(f, t)}`)}
                                </span>
                              ))}
                              <button className="text-btn" onClick={() => setHumanImage(item)}>
                                {t('人工核查', 'Note')}
                              </button>
                            </div>
                          </div>
                        </td>
                        <td className="tabular">{q ? <b>{q.value.toFixed(1)}</b> : '—'}</td>
                        {(hasQRColumn || !hasAPColumn) && (
                          <td className="tabular">
                            {qr ? (
                              <>
                                <b>{qr.value.toFixed(1)}</b>
                                <small>{formatModelName('qrealign', qr.size, true)}</small>
                              </>
                            ) : (
                              '—'
                            )}
                          </td>
                        )}
                        {hasAPColumn && (
                          <td className="tabular">
                            {ap ? (
                              <>
                                <b>{ap.value.toFixed(1)}</b>
                                <small>×10</small>
                              </>
                            ) : (
                              '—'
                            )}
                          </td>
                        )}
                        <td>
                          <button
                            type="button"
                            className={item.selected ? 'keep-pill selected' : 'keep-pill'}
                            onClick={() => void toggleKeepPhoto(item.id, Boolean(item.selected))}
                          >
                            <Star size={13} fill={item.selected ? 'currentColor' : 'none'} />
                            {item.selected ? t('已保留', 'Kept') : t('保留', 'Keep')}
                          </button>
                        </td>
                        <td>
                          {review ? verdictLabels[review.verdict] ?? review.verdict : '—'}
                          {review?.needs_review && <small>{t('待复核', 'Needs check')}</small>}
                        </td>
                        <td>
                          {item.reviews?.length ? (
                            <details>
                              <summary>{t(`展开 ${item.reviews.length} 条`, `${item.reviews.length} notes`)}</summary>
                              {item.reviews.map((r: any) => (
                                <article key={r.id}>
                                  <b>{formatModelName(r.model)}</b>
                                  <pre>{r.text}</pre>
                                </article>
                              ))}
                            </details>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* 3. Collapsible Secondary Sections BELOW Results */}
          <details className="batch-drawer-section" open={Boolean(detail.final_reviews?.length)}>
            <summary>
              {t(`本批次最终复核记录（${detail.final_reviews?.length ?? 0} 条）`, `Final Visual Reviews (${detail.final_reviews?.length ?? 0})`)}
            </summary>
            {detail.review_coverage && (
              <p className="review-coverage">
                人工核查 {detail.review_coverage.human}/{detail.review_coverage.total}（{detail.review_coverage.human_percent}%） · Agent看图{' '}
                {detail.review_coverage.agent} · 人工抽查 {detail.review_coverage.human_spot_check}
                <small>{detail.review_coverage.identity_note}</small>
              </p>
            )}
            {!detail.final_reviews?.length ? (
              <p className="modal-note">{t('此批次尚无外部 Agent 或人工最终复核；勾选犹豫的照片后点击「请 Agent 看图」。', 'No final reviews yet.')}</p>
            ) : (
              detail.final_reviews.map((review: any) => (
                <article className="batch-final-review" key={review.id}>
                  <b>{review.source}</b>
                  <ReviewIdentity review={review} />
                  <small>
                    {time(review.created_at)} · {review.saw_images ? '自报已看图' : '未声明看图'}
                  </small>
                  <p>{review.evidence_scope}</p>
                  <pre>{review.summary}</pre>
                  {review.recommendation && <p>{review.recommendation}</p>}
                  <details>
                    <summary>展开 {review.items.length} 条逐图发现</summary>
                    {sortedFindings(review.items).map((item: any, index: number) => (
                      <section key={item.image_id + '-' + index}>
                        <b>{imageMap.get(item.image_id)?.name ?? item.image_id}</b>
                        <p>
                          TOPIQ {imageMap.get(item.image_id)?.model_scores?.topiq_nr?.value?.toFixed(1) ?? '—'} · QR{' '}
                          {imageMap.get(item.image_id)?.model_scores?.qrealign?.value?.toFixed(1) ?? '—'}
                          {hasAPColumn && ` · AP ${imageMap.get(item.image_id)?.model_scores?.aesthetic_predictor?.value?.toFixed(1) ?? '—'}`} ·{' '}
                          {verdictLabels[item.verdict] ?? '待复核'}
                        </p>
                        <ReviewEvidence item={item} />
                        <pre>{item.observation}</pre>
                        <p>评分依据：{item.score_review || '未提供'}</p>
                        <p>模型分歧：{item.conflicts || '未提供'}</p>
                        <p>取舍建议：{item.recommendation || '待复核'}</p>
                      </section>
                    ))}
                  </details>
                </article>
              ))
            )}
          </details>

          <details className="batch-drawer-section" open={Boolean(detail.artifacts?.length)}>
            <summary>
              {t(`本批次已导出文件与报告（${detail.artifacts?.length ?? 0} 份）`, `Exported Files & Reports (${detail.artifacts?.length ?? 0})`)}
            </summary>
            {!detail.artifacts?.length ? (
              <p className="modal-note">{t('点击右上角「导出本批…」即可同时复制保留照片或生成离线报告。', 'Click Export Batch above to copy keepers or build reports.')}</p>
            ) : (
              <div className="batch-report-list">
                {detail.artifacts.map((a: any) => (
                  <article key={a.id}>
                    <b>{a.kind === 'report' ? t('选片报告', 'Review Report') : t('导出清单', 'Export Manifest')}</b>
                    <small>{t('生成：', 'Created: ')}{time(a.created_at)}</small>
                    <code>{a.path}</code>
                    <a className="secondary" target="_blank" rel="noreferrer" href={'/api/artifacts/' + a.id + (a.kind === 'report' ? '/report.html' : '')}>
                      {t('打开文件', 'Open')}
                    </a>
                  </article>
                ))}
              </div>
            )}
          </details>

          {/* 4. Floating Batch Action Dock with explicit Hidden-Selection Warning & Streamlined Menu */}
          {checkedPhotos.size > 0 && (
            <div className={`selection-dock ${hiddenCheckedIds.length > 0 ? 'has-hidden-warn' : ''}`} role="region" aria-label={t('勾选照片的下一步操作', 'Actions for checked photos')}>
              <div className="dock-summary">
                <span className="dock-count tabular">
                  {t('已勾选', 'Checked')} <b>{checkedPhotos.size}</b> {t('张', '')}
                </span>
                {hiddenCheckedIds.length > 0 && (
                  <span className="hidden-scope-badge" title={hiddenCheckedIds.map((id) => imageMap.get(id)?.name ?? id).join('、')}>
                    <AlertTriangle size={13} />
                    {t(`${hiddenCheckedIds.length} 张已被筛选隐藏`, `${hiddenCheckedIds.length} hidden by filter`)}
                  </span>
                )}
                {hiddenCheckedIds.length > 0 && visibleCheckedIds.length > 0 && (
                  <button type="button" className="dock-link" onClick={() => setCheckedPhotos(new Set(visibleCheckedIds))}>
                    {t('仅留可见', 'Visible Only')}
                  </button>
                )}
                <button type="button" className="dock-link" onClick={() => setCheckedPhotos(new Set())}>
                  {t('取消全选', 'Deselect All')}
                </button>
              </div>
              <div className="dock-actions">
                {checkedPhotos.size >= 2 && checkedPhotos.size <= 4 && (
                  <button type="button" className="secondary" onClick={() => setCompareOpen(true)}>
                    <Columns2 size={14} />
                    {t('并排对比', 'Compare')}
                  </button>
                )}
                <button type="button" className="secondary danger-text" disabled={busy} onClick={() => setClearModalOpen(true)}>
                  <Trash2 size={14} />
                  {t('删除…', 'Delete…')}
                </button>
                <button type="button" className="primary" onClick={() => openScopedTool('agent')}>
                  <Bot size={14} />
                  {t(`请 Agent 看图 (${checkedPhotos.size}张)`, `Agent Review (${checkedPhotos.size})`)}
                </button>
                {!isExternalOnly && (
                  <div className="dock-more-wrap">
                    <button type="button" className="secondary" aria-expanded={moreToolsOpen} onClick={() => setMoreToolsOpen((v) => !v)}>
                      {t('更多工具', 'More')} <ChevronDown size={13} className={moreToolsOpen ? 'chevron-rotated' : ''} />
                    </button>
                    {moreToolsOpen && (
                      <div className="dock-more-menu" role="menu">
                        <button type="button" role="menuitem" onClick={() => openScopedTool('qwen')}>
                          <Sparkles size={14} />
                          {t(`写 Qwen 点评 (${checkedPhotos.size}张)`, `Qwen Critique (${checkedPhotos.size})`)}
                        </button>
                        <button type="button" role="menuitem" disabled={busy} onClick={() => void runCropOnChecked()}>
                          <Crop size={14} />
                          {t(`看 AI 裁剪建议 (${checkedPhotos.size}张)`, `AI Crop Suggest (${checkedPhotos.size})`)}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* On-demand Tool Modal with EXPLICIT File List Scope Preview */}
          {activeTool && (
            <Modal
              title={
                activeTool === 'qwen'
                  ? t(`Qwen 点评 · ${toolIds.length} 张（追加到本批次）`, `Qwen Critique · ${toolIds.length} photos`)
                  : t(`请 Agent 看图复核 · ${toolIds.length} 张（本批次）`, `Agent Visual Review · ${toolIds.length} photos`)
              }
              className="composer-modal"
              onClose={() => setActiveTool(null)}
            >
              <div className="scope-confirm-box">
                <strong>
                  {t(
                    `本次将发送以下 ${toolIds.length} 张照片（批次：${detail.name}）`,
                    `Sending these ${toolIds.length} photos (Batch: ${detail.name})`,
                  )}
                </strong>
                <div className="scope-preview-list">
                  {toolIds.slice(0, 14).map((id) => {
                    const it = imageMap.get(id);
                    const verInfo = versionInfoById.get(id);
                    const hidden = !visibleIdSet.has(id) && !visibleIdSet.has(it?.root_id ?? it?.parent_id ?? id);
                    return (
                      <span key={id} className={`scope-file-chip ${verInfo?.isCrop ? 'is-crop-item' : ''} ${hidden ? 'is-hidden-item' : ''}`}>
                        {verInfo?.name ?? it?.name ?? id}
                        {verInfo?.versionLabel && <small>{verInfo.versionLabel}</small>}
                        {hidden && <small>{t('当前筛选已隐藏', 'hidden')}</small>}
                      </span>
                    );
                  })}
                  {toolIds.length > 14 && <span className="scope-file-chip muted">+{toolIds.length - 14} {t('张', 'more')}</span>}
                </div>
              </div>
              {activeTool === 'qwen' ? (
                <QwenReviewPanel
                  key={detail.id + ':' + toolIds.join(',')}
                  imageIds={toolIds}
                  batchId={detail.id}
                  defaultEnabled
                  onChanged={() => {
                    api('/batches/' + detail.id).then(setDetail).catch((e) => setError(errorMessage(e)));
                    onChanged();
                  }}
                />
              ) : (
                <ReviewRequestPanel
                  key={detail.id + ':' + toolIds.join(',')}
                  batchId={detail.id}
                  imageIds={toolIds}
                  defaultOpenSetup
                  localScoringRunning={localScoringRunning}
                  onChanged={() => {
                    api('/batches/' + detail.id).then(setDetail).catch((e) => setError(errorMessage(e)));
                    onChanged();
                  }}
                />
              )}
            </Modal>
          )}

          {/* Batch Fullscreen Lightbox */}
          {lightboxTarget && (
            <BatchLightbox
              items={viewMode === 'grid' ? sortedPrimaryItems : sortedItemsFlat}
              activeId={lightboxTarget.itemId}
              initialVersionId={lightboxTarget.versionId}
              familyVersions={familyVersions}
              batchId={detail.id}
              checkedIds={checkedPhotos}
              latestReviews={latestReviews}
              reviewsByModel={latestReviewsByModel}
              humanReviewsByImage={humanReviewsByImage}
              onSelectId={(nextId) => setLightboxTarget({ itemId: nextId, versionId: nextId })}
              onToggleCheck={togglePhotoCheck}
              onToggleKeep={toggleKeepPhoto}
              onBatchChanged={() => {
                api('/batches/' + detail.id).then(setDetail).catch((e) => setError(errorMessage(e)));
                onChanged();
              }}
              onClose={() => setLightboxTarget(null)}
            />
          )}

          {/* Dual-Deliverable Unified Export Modal */}
          {exportModalOpen && (
            <BatchExportModal
              batch={detail}
              keptItems={keptExportItems}
              onStarted={(jobs, summary, meta) => {
                setTrackedJobs((prev) => [...prev, ...jobs]);
                setPendingExportMeta(meta ?? null);
                setCompletedExportMeta(null);
                setExportModalOpen(false);
                onNotify(t(`已开始导出：${summary}`, `Export started: ${summary}`), 'success');
                onChanged();
              }}
              onClose={() => setExportModalOpen(false)}
            />
          )}

          {compareOpen && compareItems.length >= 2 && (
            <CompareModal items={compareItems} onToggleKeep={toggleKeepPhoto} onClose={() => setCompareOpen(false)} />
          )}

          {clearModalOpen && detail && (
            <Modal
              title={
                checkedPhotos.size >= photoGroups.length
                  ? t(`已全选本批次全部 ${checkedPhotos.size} 张照片`, `All ${checkedPhotos.size} Photos Selected`)
                  : t(`清理已选 ${checkedPhotos.size} 张照片`, `Clean Up ${checkedPhotos.size} Selected Photo(s)`)
              }
              onClose={() => !busy && setClearModalOpen(false)}
            >
              <p className="modal-note">
                {checkedPhotos.size >= photoGroups.length
                  ? t(
                      `你已全选「${detail.name}」内的全部 ${checkedPhotos.size} 张照片。你可以只清除它们的 LLM 评语，或者直接删除整个审片批次（原图始终保留）。`,
                      `All ${checkedPhotos.size} photos in "${detail.name}" are selected. Clear only their LLM reviews, or delete the entire batch.`,
                    )
                  : t(
                      `你可以只清除所选 ${checkedPhotos.size} 张照片在本批次内的 LLM 评语（保留照片、本地评分和其他照片的评语），也可以直接删除整个批次。`,
                      `Clear only the LLM reviews of these ${checkedPhotos.size} photos in this batch, or delete the entire batch.`,
                    )}
              </p>
              <div className="action-row" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
                <button type="button" className="secondary" disabled={busy} onClick={() => setClearModalOpen(false)}>
                  {t('取消', 'Cancel')}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => void clearSelectedPhotoReviews()}>
                  {t(`只删除这 ${checkedPhotos.size} 张的 LLM 评语`, `Clear LLM Reviews Only (${checkedPhotos.size})`)}
                </button>
                <button
                  type="button"
                  className="danger-solid"
                  disabled={busy}
                  onClick={() => {
                    setClearModalOpen(false);
                    void prepareDelete([detail.id]);
                  }}
                >
                  {t('删除整个批次…', 'Delete Entire Batch…')}
                </button>
              </div>
            </Modal>
          )}
        </>
      ) : (
        <>
          <p className="batch-intro">
            {t('每个审片项目（批次）保存一轮独立审片的结果、保留决定、复核记录与导出报告。点击任意项目即可切换全局工作集并进入选片视图。', 'Each project batch isolates scores, keepers, reviews, and reports. Click any project to switch workspace & pick keepers.')}
          </p>
          <div className="batch-toolbar">
            <span>
              {t(
                `有效项目 ${effectiveTotal} 个${emptyShellIds.length ? `（另隐藏 ${emptyShellIds.length} 个空/已取消记录）` : ''} · 已选 ${selectedBatches.size} 个`,
                `${effectiveTotal} projects${emptyShellIds.length ? ` (${emptyShellIds.length} empty/cancelled hidden)` : ''} · ${selectedBatches.size} selected`,
              )}
            </span>
            {emptyShellIds.length > 0 && (
              <>
                <button type="button" className={showEmptyShells ? 'control-pill active' : 'control-pill'} onClick={() => setShowEmptyShells((v) => !v)}>
                  {showEmptyShells
                    ? t(`隐藏空/已取消 (${emptyShellIds.length})`, `Hide Empty (${emptyShellIds.length})`)
                    : t(`显示空/已取消 (${emptyShellIds.length})`, `Show Empty (${emptyShellIds.length})`)}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => void cleanupEmptyShells()}>
                  {t(`一键清理 ${emptyShellIds.length} 个无效空批次`, `Clean ${emptyShellIds.length} Empty`)}
                </button>
              </>
            )}
            <button
              className="secondary"
              onClick={() =>
                setSelectedBatches(new Set((showEmptyShells ? rows : rows.filter((b) => !b.is_empty_shell)).map((b) => b.id)))
              }
            >
              {t('全选当前列表', 'Select All')}
            </button>
            <button className="secondary" onClick={() => setSelectedBatches(new Set())}>
              {t('取消选择', 'Clear')}
            </button>
            <button className="secondary danger-text" disabled={busy || !selectedBatches.size} onClick={() => prepareDelete([...selectedBatches])}>
              {t('删除所选批次…', 'Delete Selected…')}
            </button>
            <button className="secondary" disabled={busy} onClick={() => load()}>
              {t('刷新', 'Refresh')}
            </button>
          </div>
          {!(showEmptyShells ? rows : rows.filter((b) => !b.is_empty_shell)).length && !error && (
            <p>{t('尚无有效审片项目。在顶部切换器导入照片并点击「快速评分」或「请 Agent 看图」后会自动建立项目。', 'No active projects yet. Import photos and start scoring or Agent review.')}</p>
          )}
          <div className="batch-list">
            {(showEmptyShells ? rows : rows.filter((b) => !b.is_empty_shell)).map((batch) => (
              <article className={`batch-row ${batch.is_empty_shell ? 'is-empty-shell' : ''}`} key={batch.id}>
                <input
                  type="checkbox"
                  aria-label={'选择批次 ' + batch.name + ' ' + batch.id}
                  checked={selectedBatches.has(batch.id)}
                  onChange={() => toggleBatchCheck(batch.id)}
                />
                {listRenameId === batch.id ? (
                  <div className="batch-rename-row" style={{ flex: 1 }}>
                    <input
                      autoFocus
                      maxLength={160}
                      value={listRenameDraft}
                      onChange={(e) => setListRenameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveListBatchName(batch);
                        if (e.key === 'Escape') setListRenameId(null);
                      }}
                    />
                    <button type="button" className="primary" disabled={busy || !listRenameDraft.trim()} onClick={() => void saveListBatchName(batch)}>
                      {t('保存', 'Save')}
                    </button>
                    <button type="button" className="secondary" disabled={busy} onClick={() => setListRenameId(null)}>
                      {t('取消', 'Cancel')}
                    </button>
                  </div>
                ) : (
                  <>
                    <button className="batch-open" disabled={busy} onClick={() => open(batch.id)}>
                      <strong>
                        {batch.name}
                        {batch.is_empty_shell && <span className="batch-shell-pill">{t('空/已取消', 'Empty/Cancelled')}</span>}
                      </strong>
                      <span>{t('创建：', 'Created: ')}{time(batch.created_at)}</span>
                      <small>
                        {batch.images} {t('张照片', 'photos')} · {batch.assessments} {t('条评分', 'scores')} · {batch.reports} {t('份报告', 'reports')} ·{' '}
                        {labels[batch.status] ?? batch.status}
                      </small>
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => {
                        setListRenameId(batch.id);
                        setListRenameDraft(batch.name);
                      }}
                    >
                      <Pencil size={13} />
                      {t('重命名', 'Rename')}
                    </button>
                    <button className="secondary danger-text" disabled={busy} onClick={() => prepareDelete([batch.id])}>
                      {t('删除…', 'Delete…')}
                    </button>
                  </>
                )}
              </article>
            ))}
          </div>
          {more && (
            <button className="secondary" onClick={() => load(rows.length)}>
              {t('加载更多批次', 'Load More')}
            </button>
          )}
        </>
      )}

      {humanImage && (
        <dialog
          ref={humanDialog}
          className="batch-delete-dialog"
          aria-label="人工核查记录"
          onCancel={closeHuman}
          onMouseDown={(e) => {
            if (e.target === humanDialog.current) closeHuman();
          }}
        >
          <div className="review-request-heading">
            <h2>{t('人工核查记录', 'Human Review Note')}</h2>
            <button className="secondary" onClick={closeHuman}>
              {t('关闭', 'Close')}
            </button>
          </div>
          <HumanReviewPanel
            key={humanImage.id}
            imageId={humanImage.id}
            name={humanImage.name}
            batchId={detail?.id}
            embedded
            onChanged={() => open(detail.id)}
          />
        </dialog>
      )}

      {preview && (
        <dialog
          ref={dialog}
          className="batch-delete-dialog"
          aria-labelledby="batch-delete-heading"
          onCancel={(event) => {
            if (busy) {
              event.preventDefault();
              return;
            }
            setPreview(null);
          }}
          onMouseDown={(e) => {
            if (e.target === dialog.current) closePreview();
          }}
        >
          <h2 id="batch-delete-heading">{t(`删除 ${preview.batches.length} 个批次`, `Delete ${preview.batches.length} Batches`)}</h2>
          <ul>
            {preview.batches.map((b: any) => (
              <li key={b.id}>
                {b.name} · {time(b.created_at)}
                <small>{b.id}</small>
              </li>
            ))}
          </ul>
          <label className="check-label">
            <input type="radio" name="batch-delete-mode" checked={!deleteReports} disabled={busy} onChange={() => setDeleteReports(false)} />
            只移除页面记录，保留本地报告文件
          </label>
          <label className="check-label">
            <input type="radio" name="batch-delete-mode" checked={deleteReports} disabled={busy} onChange={() => setDeleteReports(true)} />
            同时删除这些批次已登记的本地报告（{preview.report_count} 份）
          </label>
          {(preview.exclusive_asset_count ?? 0) > 0 && (
            <label className="check-label" style={{ marginTop: 8 }}>
              <input
                type="checkbox"
                checked={removeFromLibrary}
                disabled={busy}
                onChange={(e) => setRemoveFromLibrary(e.target.checked)}
              />
              同时把仅属于这些批次的 {preview.exclusive_asset_count} 张照片从照片库移出（不删磁盘原图）
            </label>
          )}
          <p>磁盘原照片、模型和共用评分缓存始终保留。被其他项目共用的照片不会被移出照片库。</p>
          {deleteReports && (
            <>
              <p className="batch-warning">将实际删除以下独立报告目录，无法从页面撤销：</p>
              <ul>
                {preview.directories.map((p: string) => (
                  <li key={p}>
                    <code>{p}</code>
                  </li>
                ))}
              </ul>
              {preview.blocked.map((b: any) => (
                <p className="batch-warning" key={b.directory}>
                  {b.directory}：{b.reason}
                </p>
              ))}
            </>
          )}
          <p className="modal-note">{preview.note}</p>
          {removeError && (
            <p role="alert" className="field-error">
              {removeError}
            </p>
          )}
          <div className="batch-toolbar">
            <button className="secondary" disabled={busy} onClick={closePreview}>
              保留批次
            </button>
            <button className="danger-solid" disabled={busy || (deleteReports && preview.blocked.length > 0)} onClick={remove}>
              {busy ? '正在处理…' : deleteReports ? '删除批次及报告文件' : '只移除页面记录'}
            </button>
          </div>
        </dialog>
      )}
    </section>
  );
}
