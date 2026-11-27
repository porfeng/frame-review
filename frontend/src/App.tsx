import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Aperture,
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Columns2,
  Crop,
  FolderOpen,
  Globe,
  Grid2X2,
  Images,
  LoaderCircle,
  Maximize2,
  Menu,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Trash2,
  Upload,
  Workflow,
  X,
  Zap,
} from 'lucide-react';
import { api, errorMessage, humanReviewAuthor, isAgentReviewRecord, isHumanReviewRecord, type Asset, type Job, type Node } from './api';
import { formatModelName, useUI, type Theme } from './i18n';
import { AssetImage } from './AssetImage';
import { LibraryEmpty, LibraryError, LibrarySkeleton } from './LibraryStates';
import { PreparationPanel } from './PreparationPanel';
import { UsageModes, type UsageMode } from './UsageModes';
import { SetupAdvice } from './SetupAdvice';
import { BatchBrowser, clearLastBatch, readLastBatch, rememberLastBatch } from './BatchBrowser';
import {
  WorkspaceSwitcher,
  readSavedScope,
  saveWorkspaceScope,
  type BatchSummary,
  type FolderEntry,
  type WorkspaceScope,
} from './WorkspaceSwitcher';
import { ConfirmDialog, Modal } from './Modal';
import { HardwareSettings } from './HardwareSettings';
import { TaskProgress } from './TaskProgress';
import { ReviewRequestPanel } from './ReviewRequestPanel';
import { QwenReviewPanel } from './QwenReviewPanel';
import { QwenJobResults, hasQwenReview } from './QwenJobResults';
import { ReviewImageViewer } from './ReviewImageViewer';
import { CachePolicySelect, type CachePolicy } from './CachePolicySelect';
import { ScoreFilter, defaultScoreRange, rangeActive, scoreRangeParams, type ScoreRange } from './ScoreFilter';
import { ContentLinks } from './ContentLinks';
import { HumanReviewPanel } from './HumanReviewPanel';
import { CropEditor } from './CropEditor';
import { CompareModal, type CompareItem } from './CompareModal';
import { parseNodeDraft } from './nodeDraft';

const presetModels: Record<string, string[]> = {
  both: ['topiq_nr', 'qrealign'],
  quality: ['topiq_nr'],
  aesthetic: ['qrealign'],
  detail: ['qwen'],
  diagnose: ['qinsight'],
  crop: ['framelite'],
  crop_score: ['framelite', 'qrealign'],
  report: [],
  export_images: [],
};

const AESTHETIC_PRESETS = new Set(['both', 'aesthetic', 'crop_score']);

function Score({ label, modelLabel, value }: { label: string; modelLabel: string; value?: number }) {
  const pct = value === undefined ? 0 : Math.max(0, Math.min(100, value));
  return (
    <div className="score-cell">
      <div className="score-cell-head">
        <span>{label}</span>
        <span className="score-model-chip">{modelLabel}</span>
      </div>
      <strong className="tabular">{value === undefined ? '—' : value.toFixed(1)}</strong>
      <div className="score-track">
        <i style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function hasOpenDialog() {
  return Boolean(document.querySelector('[role="dialog"]:not(dialog), dialog[open]'));
}

type ImportResult = { asset_ids?: string[]; imported: number; skipped_count: number; skipped: { name: string; reason: string }[]; truncated?: boolean };
type RecentImport = { ids: string[]; count: number; label: string };
type DetailTab = 'overview' | 'review' | 'crop';
type AestheticId = 'qrealign' | 'aesthetic_predictor';
const activeJobStatuses = new Set(['queued', 'running', 'reviewing', 'awaiting_agent', 'pausing', 'cancelling']);

export default function App() {
  const { lang, setLang, t, theme, setTheme } = useUI();

  const statusLabel: Record<string, string> = useMemo(
    () => ({
      awaiting_agent: t('等待Agent接单', 'Awaiting Agent'),
      reviewing: t('Agent看图复核中', 'Agent Reviewing'),
      queued: t('等待运行', 'Queued'),
      running: t('处理中', 'Running'),
      pausing: t('正在暂停', 'Pausing'),
      paused: t('已暂停', 'Paused'),
      completed: t('已完成', 'Completed'),
      partial_failed: t('部分完成', 'Partial'),
      failed: t('运行失败', 'Failed'),
      cancelled: t('已取消', 'Cancelled'),
      cancelling: t('正在取消', 'Cancelling'),
    }),
    [lang],
  );

  const presets = useMemo(
    () => [
      ['both', t('画质 + 审美', 'Quality + Aesthetic')],
      ['quality', t('只评画质', 'Quality Only')],
      ['aesthetic', t('只评审美', 'Aesthetic Only')],
      ['detail', t('Qwen 文字审美', 'Qwen Visual Critique')],
      ['diagnose', t('Q-Insight 补充诊断（可选）', 'Q-Insight Diagnostics')],
      ['crop', t('FrameLite 只出框', 'FrameLite Crop Box')],
      ['crop_score', t('裁剪 + 审美复评', 'Crop + Aesthetic Recheck')],
      ['report', t('导出报告', 'Export Report')],
      ['export_images', t('复制导出图片', 'Export Copies')],
    ],
    [lang],
  );

  const presetName = useCallback((id: string) => presets.find(([key]) => key === id)?.[1] ?? t('图片评审', 'Photo Review'), [presets, lang]);

  const sortOptions = useMemo(
    () => [
      ['newest', t('导入时间（新→旧）', 'Imported (Newest)')],
      ['oldest', t('导入时间（旧→新）', 'Imported (Oldest)')],
      ['name_asc', t('文件名 A→Z', 'Filename A→Z')],
      ['name_desc', t('文件名 Z→A', 'Filename Z→A')],
      ['qrealign_desc', t('按 Q-ReAlign 审美：高→低', 'Q-ReAlign Aesthetic: High→Low')],
      ['qrealign_asc', t('按 Q-ReAlign 审美：低→高', 'Q-ReAlign Aesthetic: Low→High')],
      ['ap_desc', t('按 AP V2.5 审美：高→低', 'AP V2.5 Aesthetic: High→Low')],
      ['ap_asc', t('按 AP V2.5 审美：低→高', 'AP V2.5 Aesthetic: Low→High')],
      ['quality_desc', t('按 TOPIQ 画质：高→低', 'TOPIQ Quality: High→Low')],
      ['quality_asc', t('按 TOPIQ 画质：低→高', 'TOPIQ Quality: Low→High')],
    ],
    [lang],
  );

  const [page, setPage] = useState(() => (new URLSearchParams(window.location.search).has('batch_id') ? 'exports' : 'library'));
  const [libraryView, setLibraryView] = useState('source');
  const [preparationIds, setPreparationIds] = useState<string[] | null>(null);
  const [inputPolicy, setInputPolicy] = useState('current');
  const [assets, setAssets] = useState<Asset[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [models, setModels] = useState<any[]>([]);
  const [catalog, setCatalog] = useState<any[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [active, setActive] = useState<Asset | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab>('overview');
  const [viewerOpen, setViewerOpen] = useState(false);
  const [scoreFilterOpen, setScoreFilterOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [queryDraft, setQueryDraft] = useState('');
  const [onlyKept, setOnlyKept] = useState(false);
  const [sortBy, setSortBy] = useState('newest');
  const [scoreState, setScoreState] = useState('all');
  const [selectingAll, setSelectingAll] = useState(false);
  const [scoreRange, setScoreRange] = useState<ScoreRange>(defaultScoreRange);
  const [appliedRange, setAppliedRange] = useState<ScoreRange>(defaultScoreRange);

  const rangeMounted = useRef(false);
  useEffect(() => {
    if (!rangeMounted.current) {
      rangeMounted.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      setAppliedRange(scoreRange);
      setOffset(0);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [scoreRange]);

  const queryMounted = useRef(false);
  useEffect(() => {
    if (!queryMounted.current) {
      queryMounted.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      setQuery(queryDraft.trim());
      setOffset(0);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [queryDraft]);

  const [navOpen, setNavOpen] = useState(false);
  const [dragOverlay, setDragOverlay] = useState(false);
  const dragDepth = useRef(0);
  const [importOpen, setImportOpen] = useState(false);
  const [directory, setDirectory] = useState('');
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [importError, setImportError] = useState('');
  const [composer, setComposer] = useState(false);
  const [composerMode, setComposerMode] = useState<'simple' | 'advanced'>('simple');
  const [preset, setPreset] = useState('both');
  const [nodes, setNodes] = useState<Node[]>([]);
  const [advanced, setAdvanced] = useState(false);
  // Multi-select aesthetic models: Q-ReAlign, AP V2.5, or BOTH!
  const [aestheticModels, setAestheticModels] = useState<AestheticId[]>(['qrealign']);
  const [qSize, setQSize] = useState<'mini' | 'lite' | 'pro'>('mini');
  const [settings, setSettings] = useState<any>({});
  const [worker, setWorker] = useState(false);
  const [toast, setToast] = useState<{ message: string; tone: 'info' | 'success' | 'error' } | null>(null);

  const [importBusy, setImportBusy] = useState(false);
  const [planBusy, setPlanBusy] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [downloadMirror, setDownloadMirror] = useState(true);
  const [modelDownloads, setModelDownloads] = useState<Record<string, any>>({});

  const [jobDetail, setJobDetail] = useState<Job | null>(null);
  const [focusBatchId, setFocusBatchId] = useState<string | null>(() => new URLSearchParams(window.location.search).get('batch_id'));
  const [focusBatchOnlyMissing, setFocusBatchOnlyMissing] = useState(false);
  const [batchName, setBatchName] = useState('');
  const [batchChoices, setBatchChoices] = useState<any[]>([]);
  const [reportBatchId, setReportBatchId] = useState('');
  const [reportCheck, setReportCheck] = useState({ key: '', error: '' });
  const [composerIds, setComposerIds] = useState<string[]>([]);
  const [jsonDraft, setJsonDraft] = useState('');
  const [presetLoading, setPresetLoading] = useState(false);
  const [jsonError, setJsonError] = useState('');
  useEffect(() => {
    if (advanced) setJsonDraft(JSON.stringify(nodes, null, 2));
  }, [nodes, advanced]);

  const [autoReport, setAutoReport] = useState(false);
  const [cachePolicy, setCachePolicy] = useState<CachePolicy>('reuse');
  const [usageModes, setUsageModes] = useState<UsageMode[]>([]);
  const [adviceRevision, setAdviceRevision] = useState(0);
  const usageMode = settings.usage_mode ?? 'local';
  const currentMode = usageModes.find((m) => m.id === usageMode);
  const allowsModel = (id: string) => !id || usageMode === 'local' || Boolean(currentMode?.allowed_models.includes(id));
  const allowsPreset = (id: string) =>
    (presetModels[id] ?? []).every((model) =>
      model === 'qrealign' ? aestheticModels.every((m) => allowsModel(m)) : allowsModel(model),
    );
  const visibleCatalog = catalog.filter((n) => allowsModel(n.model));
  const [qwenIds, setQwenIds] = useState<string[] | null>(null);
  const [agentReviewIds, setAgentReviewIds] = useState<string[] | null>(null);
  const [reportIds, setReportIds] = useState<string[] | null>(null);
  const [reportLocation, setReportLocation] = useState('project');
  const [reportDirectory, setReportDirectory] = useState('');
  const [reportRelated, setReportRelated] = useState(true);
  const [parentAsset, setParentAsset] = useState<Asset | null>(null);
  const [tagDraft, setTagDraft] = useState('');
  const [removeAssetIds, setRemoveAssetIds] = useState<string[]>([]);
  const [cancelJob, setCancelJob] = useState<Job | null>(null);
  const [deleteBatchPreview, setDeleteBatchPreview] = useState<any>(null);
  const [deleteBatchReports, setDeleteBatchReports] = useState(false);
  const [deleteBatchRemovePhotos, setDeleteBatchRemovePhotos] = useState(false);
  const [deleteBatchBusy, setDeleteBatchBusy] = useState(false);
  const [deleteBatchError, setDeleteBatchError] = useState('');
  const [renamingSidebarId, setRenamingSidebarId] = useState<string | null>(null);
  const [renamingSidebarDraft, setRenamingSidebarDraft] = useState('');
  const [keepPulseId, setKeepPulseId] = useState<string | null>(null);
  const [recentImport, setRecentImport] = useState<RecentImport | null>(() => {
    const saved = readSavedScope();
    return saved?.kind === 'import' ? { ids: saved.ids, count: saved.ids.length, label: saved.label } : null;
  });
  const [focusImportOnly, setFocusImportOnly] = useState(false);
  const [activeScope, setActiveScope] = useState<WorkspaceScope>(() => {
    const urlBatch = new URLSearchParams(window.location.search).get('batch_id');
    if (urlBatch) return { kind: 'batch', batchId: urlBatch, label: urlBatch };
    return readSavedScope() ?? { kind: 'all' };
  });
  const scopeAutoInitialized = useRef(Boolean(readSavedScope() || new URLSearchParams(window.location.search).get('batch_id')));
  const [recentBatches, setRecentBatches] = useState<BatchSummary[]>([]);
  const [effectiveBatchTotal, setEffectiveBatchTotal] = useState(0);
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [allPhotoCount, setAllPhotoCount] = useState<number | null>(null);
  const [activeBatchPhotoCount, setActiveBatchPhotoCount] = useState<number | null>(null);
  const [skillSyncStatus, setSkillSyncStatus] = useState<any>(null);
  const [skillSyncBusyId, setSkillSyncBusyId] = useState<string | null>(null);
  const [appendToActiveBatch, setAppendToActiveBatch] = useState(true);
  const [lastBatch, setLastBatch] = useState<{ id: string; name: string } | null>(() => readLastBatch());
  const activeBatchId = activeScope.kind === 'batch' ? activeScope.batchId : null;
  const [watchedJobId, setWatchedJobId] = useState<string | null>(null);
  const [completedBanner, setCompletedBanner] = useState<{
    batchId: string;
    name: string;
    total: number;
    isPartial?: boolean;
    missingSummary?: string;
    failedCount?: number;
  } | null>(null);
  const [compareAssets, setCompareAssets] = useState<Asset[] | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const compareRequest = useRef(0);

  const uploadRef = useRef<HTMLInputElement>(null);
  const detailTrigger = useRef<HTMLElement | null>(null);
  const detailCloseRef = useRef<HTMLButtonElement>(null);
  const navToggleRef = useRef<HTMLButtonElement>(null);
  const navCloseRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const navWasOpen = useRef(false);
  const lastToggledId = useRef<string | null>(null);
  const pendingPageEdge = useRef<'first' | 'last' | null>(null);
  const refreshSequence = useRef(0);
  const jobPollInFlight = useRef(false);
  const [libraryRevision, setLibraryRevision] = useState(0);
  const [detailRevision, setDetailRevision] = useState(0);
  const detailTarget = useRef<string | null>(null);
  const detailSequence = useRef(0);
  const presetSequence = useRef(0);
  const lastLoadError = useRef('');
  const toastTimer = useRef<number | undefined>(undefined);

  const notify = useCallback((message: string, tone: 'info' | 'success' | 'error' = 'info') => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    setToast({ message, tone });
    toastTimer.current = window.setTimeout(() => setToast(null), 5800);
  }, []);

  useEffect(() => () => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
  }, []);

  const aestheticLabelSummary = useMemo(
    () =>
      aestheticModels
        .map((id) => (id === 'qrealign' ? formatModelName('qrealign', qSize, true) : formatModelName('aesthetic_predictor', null, true)))
        .join(' + '),
    [aestheticModels, qSize],
  );

  const quickPresets = useMemo(
    () => [
      ['both', t('画质 + 审美', 'Quality + Aesthetic'), `TOPIQ + ${aestheticLabelSummary}`],
      ['quality', t('只评画质', 'Quality Only'), t('TOPIQ-NR 技术画质总分', 'TOPIQ-NR technical quality score')],
      ['aesthetic', t('只评审美', 'Aesthetic Only'), `${aestheticLabelSummary}`],
      ['detail', t('Qwen 文字点评', 'Qwen Critique'), t('Qwen3.5 说明可见事实、优点和取舍', 'Qwen3.5 visual facts, pros & trade-offs')],
      ['crop', t('AI 裁剪建议', 'AI Crop Suggest'), t('FrameLite 出框并生成候选预览', 'FrameLite crop boxes & preview')],
      ['report', t('生成报告', 'Export Report'), t('整理已有结果，不运行模型', 'Package existing scores without running models')],
    ],
    [aestheticLabelSummary, lang],
  );

  const qrealignModelInfo = models.find((m) => m.id === 'qrealign');
  const qrealignTiers: { size: 'mini' | 'lite' | 'pro'; label: string; files_ready: boolean; ready: boolean; missing_count: number }[] =
    qrealignModelInfo?.available_sizes ?? [
      { size: 'mini', label: 'Mini · 0.8B', files_ready: Boolean(qrealignModelInfo?.files_ready), ready: Boolean(qrealignModelInfo?.files_ready), missing_count: 0 },
      { size: 'lite', label: 'Lite · 4B', files_ready: false, ready: false, missing_count: 1 },
      { size: 'pro', label: 'Pro · 9B', files_ready: false, ready: false, missing_count: 1 },
    ];
  const apModelInfo = models.find((m) => m.id === 'aesthetic_predictor');
  const apReady = Boolean(apModelInfo?.files_ready && !apModelInfo?.missing_packages?.length && !apModelInfo?.runtime_notes?.length);
  const qrAnyTierReady = qrealignTiers.some((tier) => tier.ready);
  const qrSelectedTierReady = Boolean(qrealignTiers.find((tier) => tier.size === qSize)?.ready);
  const anyModelDownloading = Object.values(modelDownloads).some((d: any) => d?.status === 'downloading' || d?.status === 'cancelling');

  const startModelDownload = async (modelId: string) => {
    try {
      const state = await api('/models/download', 'POST', { model_id: modelId, mirror: downloadMirror });
      setModelDownloads((prev) => ({ ...prev, [modelId]: state }));
      notify(t(`已开始下载 ${state.label}（${downloadMirror ? '国内镜像' : '官方源'}）`, `Downloading ${state.label}`), 'info');
    } catch (e) {
      notify(errorMessage(e), 'error');
    }
  };

  const cancelModelDownload = async (modelId: string) => {
    try {
      const state = await api(`/models/download/${modelId}/cancel`, 'POST');
      setModelDownloads((prev) => ({ ...prev, [modelId]: state }));
    } catch (e) {
      notify(errorMessage(e), 'error');
    }
  };

  useEffect(() => {
    if (page !== 'models' && !anyModelDownloading) return;
    let live = true;
    const poll = async () => {
      try {
        const res = await api<{ downloads: Record<string, any> }>('/models/downloads');
        if (!live) return;
        setModelDownloads((prev) => {
          const next = res.downloads ?? {};
          const justFinished = Object.entries(next).some(
            ([mid, st]: [string, any]) => st?.status === 'completed' && prev[mid]?.status === 'downloading',
          );
          if (justFinished) {
            void api('/models').then((m) => {
              if (live) setModels(m);
            });
            setAdviceRevision((v) => v + 1);
            notify(t('模型权重已下载完成，现已就绪可用', 'Model download finished and ready'), 'success');
          }
          return next;
        });
      } catch {
        // ignore transient poll error
      }
    };
    void poll();
    if (!anyModelDownloading) return () => { live = false; };
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void poll();
    }, 1200);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [page, anyModelDownloading, notify, t]);

  const switchScope = useCallback((next: WorkspaceScope, openExports = false) => {
    setActiveScope(next);
    saveWorkspaceScope(next);
    setOffset(0);
    setSelected(new Set());
    setFocusImportOnly(next.kind === 'import');
    if (next.kind === 'batch') {
      setFocusBatchId(next.batchId);
      rememberLastBatch({ id: next.batchId, name: next.label });
      setLastBatch({ id: next.batchId, name: next.label });
      if (openExports) setPage('exports');
    } else if (next.kind === 'all') {
      setFocusBatchId(null);
    }
  }, []);

  const scopeQueryParams = useCallback((): Record<string, string> => {
    if (activeScope.kind === 'batch') return { batch_id: activeScope.batchId };
    if (activeScope.kind === 'folder') return { folder: activeScope.path };
    if (activeScope.kind === 'import' && activeScope.ids.length) return { ids: activeScope.ids.join(',') };
    return {};
  }, [activeScope]);

  const refreshLibrary = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    try {
      const params = new URLSearchParams({
        offset: String(offset),
        limit: '48',
        q: query,
        selected: String(onlyKept),
        view: libraryView,
        sort: sortBy,
        score_state: scoreState,
        ...scoreRangeParams(appliedRange),
        ...scopeQueryParams(),
      });
      const photos = await api('/assets?' + params);
      if (sequence !== refreshSequence.current) return;
      if (offset > 0 && offset >= photos.total) {
        setOffset(Math.max(0, Math.floor((photos.total - 1) / 48) * 48));
        return;
      }
      setAssets(photos.items);
      setTotal(photos.total);
      if (activeScope.kind === 'all' && !query && !onlyKept && libraryView === 'source' && scoreState === 'all' && !rangeActive(appliedRange)) {
        setAllPhotoCount(photos.total);
      }
      setLoaded(true);
      setLoadError('');
      lastLoadError.current = '';
    } catch (error) {
      if (sequence !== refreshSequence.current) return;
      const message = errorMessage(error);
      setLoadError(message);
      if (lastLoadError.current !== message) {
        lastLoadError.current = message;
        notify(message, 'error');
      }
    }
  }, [offset, query, onlyKept, notify, libraryView, sortBy, scoreState, appliedRange, scopeQueryParams, activeScope.kind]);

  const refreshTasks = useCallback(async () => {
    if (jobPollInFlight.current) return;
    jobPollInFlight.current = true;
    try {
      const [tasks, health] = await Promise.allSettled([api<Job[]>('/jobs'), api<{ worker_alive: boolean }>('/health')]);
      if (tasks.status === 'fulfilled') {
        setJobs((previous) => {
          const next = tasks.value;
          return previous.length === next.length &&
            previous.every(
              (job, index) =>
                !activeJobStatuses.has(job.status) &&
                job.id === next[index].id &&
                job.updated_at === next[index].updated_at &&
                job.status === next[index].status,
            )
            ? previous
            : next;
        });
      }
      setWorker(health.status === 'fulfilled' && health.value.worker_alive);
    } finally {
      jobPollInFlight.current = false;
    }
  }, []);

  const refresh = useCallback(() => {
    setLibraryRevision((value) => value + 1);
    void refreshTasks();
  }, [refreshTasks]);

  const hasAnyActiveJob = jobs.some((j) => activeJobStatuses.has(j.status));
  const photoProgress = JSON.stringify(
    jobs
      .filter((job) =>
        job.plan?.nodes?.some(
          (node) =>
            catalog.some((def) => def.type === node.type && def.model) ||
            ['standardize_inputs', 'auto_prepare_inputs', 'inspect_inputs', 'crop_preview'].includes(node.type),
        ),
      )
      .map((job) => [job.id, job.status, job.active_node, job.completed, Object.keys(job.outputs).length]),
  );

  useEffect(() => {
    void refreshTasks();
    const interval = hasAnyActiveJob ? 3500 : 15000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshTasks();
    }, interval);
    const onVis = () => {
      if (document.visibilityState === 'visible') void refreshTasks();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [refreshTasks, hasAnyActiveJob]);

  useEffect(() => {
    if (page !== 'library') return;
    void refreshLibrary();
    return () => {
      refreshSequence.current++;
    };
  }, [page, refreshLibrary, libraryRevision, photoProgress]);

  useEffect(() => {
    if (page !== 'library') return;
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible') setLibraryRevision((value) => value + 1);
    };
    window.addEventListener('focus', refreshIfVisible);
    const timer = window.setInterval(refreshIfVisible, 30000);
    return () => {
      window.removeEventListener('focus', refreshIfVisible);
      clearInterval(timer);
    };
  }, [page]);

  const filterMounted = useRef(false);
  useEffect(() => {
    if (!filterMounted.current) {
      filterMounted.current = true;
      return;
    }
    setSelected(new Set());
    lastToggledId.current = null;
  }, [query, onlyKept, libraryView, scoreState, appliedRange]);

  const refreshRecentBatches = useCallback(async () => {
    try {
      const [res, folderRes] = await Promise.all([
        api<{ items: BatchSummary[]; effective_total?: number }>('/batches?limit=50&include_empty=false'),
        api<{ items: FolderEntry[] }>('/folders').catch(() => ({ items: [] })),
      ]);
      const valid = (res.items ?? []).filter((b) => !b.is_empty_shell && b.images > 0);
      setRecentBatches(valid);
      setEffectiveBatchTotal(res.effective_total ?? valid.length);
      setFolders(folderRes.items ?? []);
      const saved = readLastBatch();
      if (saved && valid.some((b) => b.id === saved.id)) {
        setLastBatch(saved);
      } else if (valid.length > 0) {
        const nextLast = { id: valid[0].id, name: valid[0].name };
        rememberLastBatch(nextLast);
        setLastBatch(nextLast);
      } else {
        clearLastBatch();
        setLastBatch(null);
      }
      // Resolve batch label or default first-time workspace to the latest active project
      setActiveScope((curr) => {
        if (curr.kind === 'batch') {
          const found = valid.find((b) => b.id === curr.batchId);
          if (found && found.name !== curr.label) {
            const updated: WorkspaceScope = { kind: 'batch', batchId: found.id, label: found.name };
            saveWorkspaceScope(updated);
            return updated;
          }
          if (!found && valid.length > 0 && !new URLSearchParams(window.location.search).get('batch_id')) {
            const fallback: WorkspaceScope = { kind: 'batch', batchId: valid[0].id, label: valid[0].name };
            saveWorkspaceScope(fallback);
            return fallback;
          }
          return curr;
        }
        if (!scopeAutoInitialized.current && curr.kind === 'all' && valid.length > 0) {
          scopeAutoInitialized.current = true;
          const initial: WorkspaceScope = { kind: 'batch', batchId: valid[0].id, label: valid[0].name };
          saveWorkspaceScope(initial);
          return initial;
        }
        return curr;
      });
    } catch {
      // ignore non-critical sidebar fetch
    }
  }, []);

  const handleBatchesChanged = useCallback(() => {
    void refreshTasks();
    void refreshRecentBatches();
  }, [refreshTasks, refreshRecentBatches]);

  const handleScopeBatchChange = useCallback((batch: { id: string; name: string; count?: number } | null) => {
    if (!batch) return;
    const next: WorkspaceScope = { kind: 'batch', batchId: batch.id, label: batch.name };
    setActiveScope(next);
    saveWorkspaceScope(next);
    setLastBatch({ id: batch.id, name: batch.name });
    if (typeof batch.count === 'number') setActiveBatchPhotoCount(batch.count);
  }, []);

  const refreshSkillSync = useCallback(async () => {
    try {
      const res = await api('/skills/sync-status');
      setSkillSyncStatus(res);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (page === 'models') void refreshSkillSync();
  }, [page, refreshSkillSync]);

  const handleBatchListLoaded = useCallback((items: BatchSummary[], effectiveTotal?: number) => {
    const valid = items.filter((batch) => !batch.is_empty_shell && batch.images > 0);
    setRecentBatches(valid);
    setEffectiveBatchTotal(effectiveTotal ?? valid.length);
    const saved = readLastBatch();
    if (saved && valid.some((batch) => batch.id === saved.id)) setLastBatch(saved);
  }, []);

  const saveSidebarRename = useCallback(
    async (batch: BatchSummary) => {
      const nextName = renamingSidebarDraft.trim();
      if (!nextName || nextName === batch.name) {
        setRenamingSidebarId(null);
        return;
      }
      try {
        const updated = await api('/batches/' + batch.id, 'PATCH', { name: nextName });
        setRenamingSidebarId(null);
        if (activeScope.kind === 'batch' && activeScope.batchId === batch.id) {
          const nextScope: WorkspaceScope = { kind: 'batch', batchId: batch.id, label: updated.name };
          setActiveScope(nextScope);
          saveWorkspaceScope(nextScope);
        }
        if (lastBatch?.id === batch.id) {
          const nextLast = { id: batch.id, name: updated.name };
          rememberLastBatch(nextLast);
          setLastBatch(nextLast);
        }
        notify(t('项目名称已更新', 'Project renamed'), 'success');
        void refreshRecentBatches();
      } catch (error) {
        notify(errorMessage(error), 'error');
      }
    },
    [renamingSidebarDraft, activeScope, lastBatch, notify, t, refreshRecentBatches],
  );

  const openDeleteBatch = useCallback(
    async (batch: BatchSummary) => {
      if (deleteBatchBusy) return;
      setDeleteBatchBusy(true);
      setDeleteBatchError('');
      setDeleteBatchReports(false);
      setDeleteBatchRemovePhotos(false);
      try {
        const preview = await api('/batches/delete-preview', 'POST', { batch_ids: [batch.id] });
        setDeleteBatchPreview(preview);
      } catch (error) {
        notify(errorMessage(error), 'error');
      } finally {
        setDeleteBatchBusy(false);
      }
    },
    [deleteBatchBusy, notify],
  );

  const confirmDeleteBatch = useCallback(async () => {
    if (!deleteBatchPreview || deleteBatchBusy) return;
    setDeleteBatchBusy(true);
    setDeleteBatchError('');
    try {
      const removedIds: string[] = (deleteBatchPreview.batches ?? []).map((b: any) => b.id);
      const result = await api('/batches/remove', 'POST', {
        batch_ids: removedIds,
        delete_reports: deleteBatchReports,
        remove_from_library: deleteBatchRemovePhotos,
      });
      setDeleteBatchPreview(null);
      setDeleteBatchReports(false);
      setDeleteBatchRemovePhotos(false);
      const remaining = recentBatches.filter((b) => !removedIds.includes(b.id));
      if (remaining.length === 0) {
        clearLastBatch();
        setLastBatch(null);
      } else if (lastBatch && removedIds.includes(lastBatch.id)) {
        const nextLast = { id: remaining[0].id, name: remaining[0].name };
        rememberLastBatch(nextLast);
        setLastBatch(nextLast);
      }
      if (activeScope.kind === 'batch' && removedIds.includes(activeScope.batchId)) {
        if (remaining.length > 0) {
          switchScope({ kind: 'batch', batchId: remaining[0].id, label: remaining[0].name });
        } else {
          switchScope({ kind: 'all' });
        }
      }
      if (focusBatchId && removedIds.includes(focusBatchId)) {
        setFocusBatchId(remaining[0]?.id ?? null);
      }
      const removedBatchCount = result.removed_batch_ids?.length ?? removedIds.length;
      const libCount = result.removed_library_assets ?? 0;
      const libSuffix = libCount > 0 ? t(`，并从照片库移出 ${libCount} 张照片`, `, removed ${libCount} photo(s) from library`) : '';
      notify(
        deleteBatchReports && result.deleted_report_files?.length
          ? t(
              `已移除 ${removedBatchCount} 个项目并删除本地报告${libSuffix}（磁盘原图安全保留）`,
              `Removed ${removedBatchCount} project(s) & reports${libSuffix} (originals kept)`,
            )
          : t(
              `已从项目列表移除${libSuffix}（磁盘原图与评分缓存均已保留）`,
              `Removed from project list${libSuffix} (originals & cached scores kept)`,
            ),
        'success',
      );
      void refreshRecentBatches();
      void refreshTasks();
      setLibraryRevision((v) => v + 1);
    } catch (error) {
      setDeleteBatchError(errorMessage(error));
    } finally {
      setDeleteBatchBusy(false);
    }
  }, [
    deleteBatchPreview,
    deleteBatchBusy,
    deleteBatchReports,
    deleteBatchRemovePhotos,
    recentBatches,
    lastBatch,
    activeScope,
    focusBatchId,
    switchScope,
    notify,
    t,
    refreshRecentBatches,
    refreshTasks,
  ]);

  useEffect(() => {
    void refreshRecentBatches();
    Promise.all([api('/nodes'), api('/models'), api('/settings'), api('/usage-modes')])
      .then(([n, m, s, u]) => {
        setCatalog(n);
        setModels(m);
        setSettings(s);
        setUsageModes(u);
        setPreset(u.find((mode: UsageMode) => mode.id === (s.usage_mode ?? 'local'))?.default_preset ?? 'both');
        const qrInfo = m.find((x: any) => x.id === 'qrealign');
        const apInfo = m.find((x: any) => x.id === 'aesthetic_predictor');
        const qrOk = Boolean(qrInfo?.files_ready && !qrInfo?.missing_packages?.length);
        const apOk = Boolean(apInfo?.files_ready && !apInfo?.missing_packages?.length);
        if (Array.isArray(s.default_quick_aesthetic_models) && s.default_quick_aesthetic_models.length) {
          const configured = s.default_quick_aesthetic_models as AestheticId[];
          const readyOnly = configured.filter((id) => (id === 'qrealign' ? qrOk : apOk));
          if (readyOnly.length) {
            setAestheticModels(readyOnly);
          } else if (apOk && !qrOk) {
            setAestheticModels(['aesthetic_predictor']);
          } else {
            setAestheticModels(configured);
          }
        } else if (apOk && !qrOk) {
          setAestheticModels(['aesthetic_predictor']);
        }
        if (s.default_quick_qrealign_size) {
          setQSize(s.default_quick_qrealign_size);
        }
      })
      .catch((e) => notify(errorMessage(e), 'error'));
  }, [notify, refreshRecentBatches]);

  // Keep URL clean when leaving Batches page
  useEffect(() => {
    if (page !== 'exports') {
      setFocusBatchOnlyMissing(false);
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has('batch_id')) {
          url.searchParams.delete('batch_id');
          window.history.replaceState({}, '', url.pathname + url.search);
        }
      } catch {
        // ignore
      }
      const saved = readLastBatch();
      if (saved && recentBatches.some((b) => b.id === saved.id)) {
        setLastBatch(saved);
      } else if (recentBatches.length > 0) {
        setLastBatch({ id: recentBatches[0].id, name: recentBatches[0].name });
      } else {
        clearLastBatch();
        setLastBatch(null);
      }
    }
  }, [page, recentBatches]);

  // Detect when a quick-scored / launched job finishes to surface a one-click "查看本批结果" or partial-failure banner
  useEffect(() => {
    if (!watchedJobId) return;
    const target = jobs.find((j) => j.id === watchedJobId);
    if (!target) return;
    if (['completed', 'partial_failed'].includes(target.status) && target.batch_id) {
      const isPartial = target.status === 'partial_failed' || (target.errors?.length ?? 0) > 0;
      let missingSummary = '';
      if (isPartial && target.errors?.length) {
        const nodeMap = new Map((target.plan?.nodes ?? []).map((n: any) => [n.id, n]));
        const byModel = new Map<string, Set<string>>();
        for (const err of target.errors) {
          const n = nodeMap.get(err.node_id);
          const ntype = n?.type ?? '';
          const modelLabel =
            ntype === 'aesthetic_predictor_score'
              ? 'AP V2.5'
              : ntype === 'aesthetic_score'
                ? 'Q-ReAlign'
                : ntype === 'quality_score'
                  ? 'TOPIQ'
                  : ntype || err.node_id || '评分';
          const set = byModel.get(modelLabel) ?? new Set<string>();
          set.add(err.asset_id ?? err.message ?? '1');
          byModel.set(modelLabel, set);
        }
        missingSummary = [...byModel.entries()].map(([m, s]) => `${s.size} 张缺 ${m} 分`).join('、');
      }
      setCompletedBanner({
        batchId: target.batch_id,
        name: target.name,
        total: target.total,
        isPartial,
        missingSummary,
        failedCount: target.errors?.length ?? 0,
      });
      rememberLastBatch({ id: target.batch_id, name: target.name });
      setLastBatch({ id: target.batch_id, name: target.name });
      void refreshRecentBatches();
      setWatchedJobId(null);
    } else if (['failed', 'cancelled'].includes(target.status)) {
      setWatchedJobId(null);
    }
  }, [jobs, watchedJobId, refreshRecentBatches]);

  useEffect(() => {
    if (reportIds) {
      let live = true;
      api('/batches?limit=100')
        .then((result) => {
          if (live) setBatchChoices((result.items ?? []).filter((b: any) => b.images > 0));
        })
        .catch((e) => {
          if (live) notify(errorMessage(e), 'error');
        });
      return () => {
        live = false;
      };
    }
  }, [reportIds, notify]);

  const reportPlan = useMemo(
    () =>
      reportIds?.length && reportBatchId && (reportLocation !== 'custom' || reportDirectory.trim())
        ? {
            name: '导出选片表',
            ...(reportBatchId !== 'new' ? { batch_id: reportBatchId } : {}),
            scope: { image_ids: reportIds, input_policy: 'as_selected' },
            nodes: [
              {
                id: 'report',
                type: 'export_report',
                inputs: { images: 'input.images' },
                params: {
                  location: reportLocation,
                  ...(reportLocation === 'custom' ? { destination: reportDirectory.trim() } : {}),
                  include_original: reportRelated,
                  include_related: reportRelated,
                },
              },
            ],
          }
        : null,
    [reportIds, reportBatchId, reportLocation, reportDirectory, reportRelated],
  );
  const reportCheckKey = reportPlan ? JSON.stringify(reportPlan) : '';
  const reportChecking = Boolean(reportPlan && reportCheck.key !== reportCheckKey);

  useEffect(() => {
    if (!reportPlan) return;
    let live = true;
    const timer = window.setTimeout(async () => {
      try {
        await api('/plans/validate', 'POST', reportPlan);
        if (live) setReportCheck({ key: reportCheckKey, error: '' });
      } catch (e) {
        if (live) setReportCheck({ key: reportCheckKey, error: errorMessage(e) });
      }
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [reportPlan, reportCheckKey]);

  const parentId = active?.parent_id;
  useEffect(() => {
    const activeId = detailTarget.current;
    if (page !== 'library' || !activeId) return;
    let live = true;
    const sequence = detailSequence.current;
    api<Asset>('/assets/' + activeId)
      .then((detail) => {
        if (live && sequence === detailSequence.current) {
          setActive((current) => (current?.id === activeId ? detail : current));
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [page, libraryRevision, detailRevision, photoProgress]);

  useEffect(() => {
    setParentAsset(null);
    if (!parentId) return;
    let live = true;
    api<Asset>('/assets/' + parentId)
      .then((detail) => {
        if (live) setParentAsset(detail);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [parentId, detailRevision, photoProgress]);

  const loadDetail = useCallback(
    async (id: string, nextTab?: DetailTab) => {
      const sequence = ++detailSequence.current;
      detailTarget.current = id;
      setDetailLoading(true);
      if (nextTab) setDetailTab(nextTab);
      try {
        const detail = await api<Asset>('/assets/' + id);
        if (sequence !== detailSequence.current) return;
        setActive(detail);
        setTagDraft(
          detail.tags
            .filter((t) => t.source === 'manual')
            .map((t) => t.label)
            .join('，'),
        );
      } catch (e) {
        if (sequence === detailSequence.current) {
          detailTarget.current = active?.id ?? null;
          notify(errorMessage(e), 'error');
        }
      } finally {
        if (sequence === detailSequence.current) setDetailLoading(false);
      }
    },
    [active?.id, notify],
  );

  useEffect(() => {
    if (!pendingPageEdge.current || !assets.length) return;
    const edge = pendingPageEdge.current;
    pendingPageEdge.current = null;
    const target = edge === 'first' ? assets[0] : assets[assets.length - 1];
    if (target) void loadDetail(target.id);
  }, [assets, loadDetail]);

  const closeDetail = useCallback((restoreFocus = true) => {
    detailSequence.current++;
    detailTarget.current = null;
    setActive(null);
    setViewerOpen(false);
    setDetailLoading(false);
    if (restoreFocus) {
      window.setTimeout(() => {
        if (detailTrigger.current?.isConnected) detailTrigger.current.focus();
      }, 0);
    }
  }, []);

  useEffect(() => {
    if (!active || page !== 'library') {
      document.documentElement.classList.remove('detail-sheet-open');
      return;
    }
    const media = window.matchMedia('(max-width:900px)');
    const panel = detailCloseRef.current?.closest<HTMLElement>('.detail-panel');
    const sync = () => {
      const mobileDrawer = media.matches;
      document.documentElement.classList.toggle('detail-sheet-open', mobileDrawer);
      if (mobileDrawer) panel?.focus();
    };
    const trap = (event: KeyboardEvent) => {
      if (!media.matches || event.key !== 'Tab' || hasOpenDialog() || !panel) return;
      const items = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
      if (!items.length) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const activeElement = document.activeElement;
      if (!panel.contains(activeElement) || activeElement === panel) {
        event.preventDefault();
        (event.shiftKey ? items[items.length - 1] : items[0]).focus();
        return;
      }
      if (event.shiftKey && activeElement === items[0]) {
        event.preventDefault();
        items[items.length - 1].focus();
      } else if (!event.shiftKey && activeElement === items[items.length - 1]) {
        event.preventDefault();
        items[0].focus();
      }
    };
    sync();
    media.addEventListener('change', sync);
    document.addEventListener('keydown', trap, true);
    return () => {
      media.removeEventListener('change', sync);
      document.removeEventListener('keydown', trap, true);
      document.documentElement.classList.remove('detail-sheet-open');
    };
  }, [active?.id, page]);

  useEffect(() => {
    document.documentElement.classList.toggle('nav-open', navOpen);
    return () => document.documentElement.classList.remove('nav-open');
  }, [navOpen]);

  useEffect(() => {
    if (navOpen) navCloseRef.current?.focus();
    else if (navWasOpen.current) navToggleRef.current?.focus();
    navWasOpen.current = navOpen;
    if (!navOpen || !window.matchMedia('(max-width:900px)').matches) return;
    const panel = navRef.current;
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !panel || hasOpenDialog()) return;
      const items = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
      if (!items.length) {
        event.preventDefault();
        return;
      }
      const activeEl = document.activeElement;
      if (!panel.contains(activeEl)) {
        event.preventDefault();
        (event.shiftKey ? items[items.length - 1] : items[0]).focus();
        return;
      }
      if (event.shiftKey && activeEl === items[0]) {
        event.preventDefault();
        items[items.length - 1].focus();
      } else if (!event.shiftKey && activeEl === items[items.length - 1]) {
        event.preventDefault();
        items[0].focus();
      }
    };
    document.addEventListener('keydown', trap, true);
    return () => document.removeEventListener('keydown', trap, true);
  }, [navOpen]);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || hasOpenDialog()) return;
      if (navOpen) {
        setNavOpen(false);
        return;
      }
      if (page === 'library' && detailTarget.current) closeDetail();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [navOpen, page, closeDetail]);

  const chosen = selected.size ? [...selected] : active ? [active.id] : [];

  const displayedAssets = useMemo(() => {
    if (!focusImportOnly || !recentImport?.ids.length) return assets;
    const idSet = new Set(recentImport.ids);
    const filtered = assets.filter((a) => idSet.has(a.id));
    return filtered.length ? filtered : assets;
  }, [assets, focusImportOnly, recentImport]);

  const toggle = useCallback(
    (id: string, shiftKey = false) => {
      setSelected((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastToggledId.current) {
          const startIdx = displayedAssets.findIndex((a) => a.id === lastToggledId.current);
          const endIdx = displayedAssets.findIndex((a) => a.id === id);
          if (startIdx >= 0 && endIdx >= 0) {
            const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
            const shouldSelect = !prev.has(id);
            for (let i = lo; i <= hi; i++) {
              shouldSelect ? next.add(displayedAssets[i].id) : next.delete(displayedAssets[i].id);
            }
            return next;
          }
        }
        next.has(id) ? next.delete(id) : next.add(id);
        return next;
      });
      lastToggledId.current = id;
    },
    [displayedAssets],
  );

  const allCurrentPageSelected = displayedAssets.length > 0 && displayedAssets.every((a) => selected.has(a.id));
  const toggleCurrentPage = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allCurrentPageSelected) {
        displayedAssets.forEach((a) => next.delete(a.id));
      } else {
        displayedAssets.forEach((a) => next.add(a.id));
      }
      return next;
    });
  };

  useEffect(() => {
    compareRequest.current++;
    setCompareAssets(null);
    setCompareLoading(false);
  }, [page, selected]);

  async function openCompare() {
    const ids = [...selected];
    const request = ++compareRequest.current;
    setCompareLoading(true);
    try {
      const params = new URLSearchParams({ view: 'all', ids: ids.join(','), limit: String(ids.length) });
      const { items } = await api<{ items: Asset[] }>('/assets?' + params);
      if (request !== compareRequest.current) return;
      const byId = new Map(items.map((asset) => [asset.id, asset]));
      const chosen = ids.flatMap((id) => {
        const asset = byId.get(id);
        return asset ? [asset] : [];
      });
      if (chosen.length !== ids.length) {
        throw new Error(t('部分已选照片已移出图库，请重新勾选后对比。', 'Some selected photos are no longer in the library. Select them again to compare.'));
      }
      setCompareAssets(chosen);
    } catch (error) {
      if (request === compareRequest.current) notify(errorMessage(error), 'error');
    } finally {
      if (request === compareRequest.current) setCompareLoading(false);
    }
  }

  const keep = useCallback(
    async (asset: Asset) => {
      try {
        const updated = await api<Asset>('/assets/' + asset.id, 'PATCH', { selected: !asset.selected });
        setActive((current) => (current?.id === asset.id ? { ...current, selected: updated.selected } : current));
        setAssets((prev) => prev.map((a) => (a.id === asset.id ? { ...a, selected: updated.selected } : a)));
        setCompareAssets((current) => current?.map((item) => item.id === asset.id ? { ...item, selected: updated.selected } : item) ?? null);
        setKeepPulseId(asset.id);
        window.setTimeout(() => setKeepPulseId((curr) => (curr === asset.id ? null : curr)), 320);
        if (onlyKept && !updated.selected) setLibraryRevision((value) => value + 1);
      } catch (e) {
        notify(errorMessage(e), 'error');
      }
    },
    [notify, onlyKept],
  );

  function openImport() {
    setImportResult(null);
    setImportError('');
    setImportOpen(true);
  }

  async function submitImport(endpoint: string, body: unknown, labelHint = '') {
    if (importBusy) return;
    setImportBusy(true);
    setImportError('');
    setImportResult(null);
    try {
      const result = await api<ImportResult>(endpoint, 'POST', body);
      setImportResult(result);
      setImportOpen(result.skipped_count > 0);
      if (result.imported > 0 && result.asset_ids?.length) {
        const importLabel = labelHint || t('新导入照片', 'Imported Photos');
        setRecentImport({
          ids: result.asset_ids,
          count: result.imported,
          label: importLabel,
        });
        const nextScope: WorkspaceScope = { kind: 'import', ids: result.asset_ids, label: importLabel };
        setActiveScope(nextScope);
        saveWorkspaceScope(nextScope);
        setFocusImportOnly(true);
        setLibraryView('source');
        setSortBy('newest');
        setOnlyKept(false);
        setQuery('');
        setQueryDraft('');
        setScoreState('all');
        setScoreRange(defaultScoreRange);
        setAppliedRange(defaultScoreRange);
        setOffset(0);
        setPage('library');
        void refreshRecentBatches();
      }
      notify(
        t(
          `已导入 ${result.imported} 张${result.skipped_count ? `，跳过 ${result.skipped_count} 项` : ''}`,
          `Imported ${result.imported}${result.skipped_count ? `, skipped ${result.skipped_count}` : ''}`,
        ),
        result.imported > 0 ? 'success' : 'info',
      );
      setLibraryRevision((value) => value + 1);
    } catch (e) {
      setImportError(errorMessage(e));
      setImportOpen(true);
    } finally {
      setImportBusy(false);
    }
  }

  function importFiles(files: FileList | File[]) {
    if (!files.length) return;
    const form = new FormData();
    Array.from(files).forEach((file) => form.append('files', file));
    void submitImport('/import/upload', form, t('上传照片', 'Uploaded Photos'));
  }

  async function runQuickScore(ids: string[], labelHint?: string) {
    if (!ids.length) {
      notify(t('先选择需要评分的照片', 'Select photos first'));
      return;
    }
    if (usageMode === 'external') {
      notify(t('当前为外部Agent模式，不启动本地评分模型；可在批次页直接请 Agent 看图复核。', 'External Agent mode uses no local scorers.'), 'info');
      return;
    }
    const defaultPreset = usageMode === 'cpu' ? 'quality' : 'both';
    const configuredAesthetics: AestheticId[] =
      Array.isArray(settings.default_quick_aesthetic_models) && settings.default_quick_aesthetic_models.length
        ? settings.default_quick_aesthetic_models
        : aestheticModels;
    const configuredSize: 'mini' | 'lite' | 'pro' = usageMode === 'cpu' ? 'mini' : settings.default_quick_qrealign_size ?? qSize;
    const today = new Date().toISOString().slice(0, 10);
    const autoName = `${(labelHint || t('快速初筛', 'Quick Score')).trim()} · ${today}`;
    setPlanBusy(true);
    try {
      const presetRes = await api<{ nodes: Node[] }>('/plans/preset', 'POST', {
        preset: defaultPreset,
        image_ids: ids,
        size: configuredSize,
        aesthetic_model: configuredAesthetics[0] ?? 'qrealign',
        aesthetic_models: configuredAesthetics,
      });
      const reuseActiveBatch = Boolean(activeBatchId && activeScope.kind === 'batch' && !labelHint);
      const plan = {
        name: autoName,
        ...(reuseActiveBatch ? { batch_id: activeBatchId } : {}),
        scope: { type: 'selected_images', image_ids: ids, crop_ids: [], input_policy: inputPolicy },
        nodes: presetRes.nodes,
        requested_outputs: [],
      };
      const validation = await api('/plans/validate', 'POST', plan);
      const missing = validation.readiness.find((m: any) => !m.files_ready || m.missing_packages.length || m.runtime_notes.length);
      if (missing) {
        throw new Error(`${missing.label} 尚未就绪：${[...missing.missing, ...missing.missing_packages, ...missing.runtime_notes].join('；')}`);
      }
      const created = await api<Job>('/jobs', 'POST', plan);
      setWatchedJobId(created.id);
      setRecentImport(null);
      setFocusImportOnly(false);
      setCompletedBanner(null);
      if (created.batch_id) {
        const nextLabel = reuseActiveBatch && activeScope.kind === 'batch' ? activeScope.label : autoName;
        const promoted: WorkspaceScope = { kind: 'batch', batchId: created.batch_id, label: nextLabel };
        setActiveScope(promoted);
        saveWorkspaceScope(promoted);
        rememberLastBatch({ id: created.batch_id, name: nextLabel });
        setLastBatch({ id: created.batch_id, name: nextLabel });
        setActiveBatchPhotoCount(ids.length);
        setFocusBatchId(created.batch_id);
        setPage('exports');
      }
      notify(
        reuseActiveBatch && activeScope.kind === 'batch'
          ? t(`已追加到项目「${activeScope.label}」并开始评分（${ids.length} 张），评分期间即可看图、标星和对比`, `Scoring appended to "${activeScope.label}" (${ids.length} photos)`)
          : t(`已进入项目「${autoName}」并开始快速评分（${ids.length} 张），边评边选`, `Entered project "${autoName}" & started quick scoring (${ids.length})`),
        'success',
      );
      void refreshTasks();
      void refreshRecentBatches();
    } catch (e) {
      notify(errorMessage(e), 'error');
    } finally {
      setPlanBusy(false);
    }
  }

  async function chooseFolder() {
    setImportBusy(true);
    setImportError('');
    try {
      const result = await api<{ path: string | null }>('/import/choose-directory', 'POST');
      if (result.path) {
        setDirectory(result.path);
        setImportResult(null);
      }
    } catch (e) {
      setImportError(errorMessage(e));
    } finally {
      setImportBusy(false);
    }
  }

  async function fetchPreset(
    nextPreset: string,
    ids: string[],
    policy: CachePolicy,
    nextAesthetics: AestheticId[] = aestheticModels,
    nextSize: 'mini' | 'lite' | 'pro' = qSize,
  ) {
    const sequence = ++presetSequence.current;
    setPreset(nextPreset);
    setNodes([]);
    setJsonError('');
    setPresetLoading(true);
    try {
      const plan = await api<{ nodes: Node[] }>('/plans/preset', 'POST', {
        preset: nextPreset,
        image_ids: ids,
        size: nextSize,
        aesthetic_model: nextAesthetics[0] ?? 'qrealign',
        aesthetic_models: nextAesthetics,
      });
      if (sequence !== presetSequence.current) return;
      setNodes(plan.nodes.map((n) => (catalog.find((c) => c.type === n.type)?.model ? { ...n, cache_policy: policy } : n)));
    } catch (e) {
      if (sequence === presetSequence.current) notify(errorMessage(e), 'error');
    } finally {
      if (sequence === presetSequence.current) setPresetLoading(false);
    }
  }

  function openComposer(nextPreset = preset, ids = chosen) {
    if (!allowsPreset(nextPreset)) {
      notify(t('当前使用方式不启用这个本地模型，请在模型设置切换使用方式', 'Current usage mode disables this local model.'), 'error');
      return;
    }
    if (!ids.length) {
      notify(t('先选择需要处理的图片', 'Select photos first'));
      return;
    }
    setCachePolicy('reuse');
    setBatchName(presetName(nextPreset));
    setAppendToActiveBatch(Boolean(activeBatchId));
    setComposerIds(ids);
    setComposerMode('simple');
    setAdvanced(false);
    setComposer(true);
    void fetchPreset(nextPreset, ids, 'reuse', aestheticModels, qSize);
  }

  function closeComposer() {
    presetSequence.current++;
    setPresetLoading(false);
    setComposer(false);
  }

  function applyPreset(nextPreset: string) {
    setBatchName((current) => (current === presetName(preset) ? presetName(nextPreset) : current));
    void fetchPreset(nextPreset, composerIds, cachePolicy, aestheticModels, qSize);
  }

  function toggleAestheticChoice(model: AestheticId) {
    const exists = aestheticModels.includes(model);
    if (exists && aestheticModels.length === 1) {
      notify(t('至少保留一个审美评分模型', 'Keep at least one aesthetic model selected'));
      return;
    }
    const next = exists ? aestheticModels.filter((m) => m !== model) : [...aestheticModels, model];
    setAestheticModels(next);
    if (composer && AESTHETIC_PRESETS.has(preset)) {
      void fetchPreset(preset, composerIds, cachePolicy, next, qSize);
    }
  }

  function changeQSize(nextSize: 'mini' | 'lite' | 'pro') {
    setQSize(nextSize);
    setNodes((prev) =>
      prev.map((n) => (['aesthetic_score', 'crop_aesthetic_recheck'].includes(n.type) ? { ...n, params: { ...n.params, size: nextSize } } : n)),
    );
  }

  function applyNodeDraft() {
    try {
      const parsed = parseNodeDraft(jsonDraft);
      setJsonError('');
      setNodes(parsed);
      return parsed;
    } catch (e) {
      setJsonError(errorMessage(e));
      return null;
    }
  }

  function submitComposer() {
    const draft = advanced && composerMode === 'advanced' ? applyNodeDraft() : nodes;
    if (draft) void startPlan(draft);
  }

  async function selectAllResults() {
    if (!total) {
      notify(t('当前筛选下没有照片', 'No photos match current filters'));
      return;
    }
    setSelectingAll(true);
    try {
      const params = new URLSearchParams({
        q: query,
        selected: String(onlyKept),
        view: libraryView,
        sort: sortBy,
        score_state: scoreState,
        ...scoreRangeParams(appliedRange),
        ...scopeQueryParams(),
      });
      const result = await api('/assets/ids?' + params);
      setSelected(new Set(result.ids));
      notify(t(`已选择当前范围内的 ${result.ids.length} 张照片`, `Selected all ${result.ids.length} photos in scope`), 'success');
    } catch (e) {
      notify(errorMessage(e), 'error');
    } finally {
      setSelectingAll(false);
    }
  }

  async function startPlan(customNodes = nodes, ids = composerIds, cropIds: string[] = []) {
    setPlanBusy(true);
    try {
      const useComposer = composer && !cropIds.length;
      const attachBatchId = activeBatchId && (!useComposer || appendToActiveBatch) ? activeBatchId : undefined;
      const plannedNodes =
        useComposer && autoReport && !customNodes.some((n) => n.type === 'export_report')
          ? [
              ...customNodes,
              {
                id: 'final_report_' + Date.now().toString(36),
                type: 'export_report',
                inputs: { images: 'input.images' },
                params: { location: 'source', include_related: true },
                after: customNodes.map((n) => n.id),
              },
            ]
          : customNodes;
      const plan = {
        name: useComposer ? batchName.trim() || presetName(preset) : t('独立图片操作', 'Single Image Action'),
        ...(attachBatchId ? { batch_id: attachBatchId } : {}),
        scope: { type: 'selected_images', image_ids: ids, crop_ids: cropIds, input_policy: cropIds.length ? 'as_selected' : inputPolicy },
        nodes: plannedNodes,
        requested_outputs: [],
      };
      const validation = await api('/plans/validate', 'POST', plan);
      const missing = validation.readiness.find((m: any) => !m.files_ready || m.missing_packages.length || m.runtime_notes.length);
      if (missing) {
        throw new Error(`${missing.label} 尚未就绪：${[...missing.missing, ...missing.missing_packages, ...missing.runtime_notes].join('；')}`);
      }
      const created = await api<Job>('/jobs', 'POST', plan);
      setWatchedJobId(created.id);
      setCompletedBanner(null);
      if (!attachBatchId && created.batch_id) {
        const nextLabel = plan.name;
        const promoted: WorkspaceScope = { kind: 'batch', batchId: created.batch_id, label: nextLabel };
        setActiveScope(promoted);
        saveWorkspaceScope(promoted);
        rememberLastBatch({ id: created.batch_id, name: nextLabel });
        setLastBatch({ id: created.batch_id, name: nextLabel });
        void refreshRecentBatches();
      }
      notify(
        t(
          `任务已加入队列${validation.input_mappings?.length ? `，${validation.input_mappings.length} 张使用标准化副本` : ''}${validation.excluded_inputs?.length ? `，${validation.excluded_inputs.length} 张参考图不参评` : ''}`,
          `Job queued (${ids.length} photos)`,
        ),
        'success',
      );
      if (useComposer) closeComposer();
      void refreshTasks();
      return true;
    } catch (e) {
      notify(errorMessage(e), 'error');
      return false;
    } finally {
      setPlanBusy(false);
    }
  }

  function openReport(ids = chosen) {
    setReportBatchId('');
    setBatchChoices([]);
    setReportCheck({ key: '', error: '' });
    setReportIds([...ids]);
  }

  async function exportReviewReport() {
    if (!reportPlan || reportChecking || reportCheck.error) return;
    setPlanBusy(true);
    try {
      const job = await api<Job>('/jobs', 'POST', reportPlan);
      setReportIds(null);
      setFocusBatchId(job.batch_id ?? null);
      setPage('exports');
      notify(t('报告已加入队列', 'Report export queued'), 'success');
      void refreshTasks();
    } catch (e) {
      setReportCheck({ key: reportCheckKey, error: errorMessage(e) });
    } finally {
      setPlanBusy(false);
    }
  }

  function addNode(type: string) {
    const def = catalog.find((n) => n.type === type);
    const inputs: Record<string, string> = {};
    for (const [port, kind] of Object.entries(def.inputs)) {
      const previous = [...nodes].reverse().find((n) => Object.values(catalog.find((c) => c.type === n.type)?.outputs ?? {}).includes(kind));
      const output = previous ? Object.entries(catalog.find((c) => c.type === previous.type).outputs).find(([, k]) => k === kind)?.[0] : null;
      inputs[port] = previous && output ? `${previous.id}.${output}` : kind === 'images' ? 'input.images' : 'input.boxes';
    }
    setNodes([
      ...nodes,
      {
        id: `node${Date.now().toString(36)}`,
        type,
        inputs,
        params: ['aesthetic_score', 'crop_aesthetic_recheck'].includes(type) ? { size: qSize } : {},
        after: type === 'export_report' ? nodes.map((n) => n.id) : [],
      },
    ]);
  }

  function inputOptions(kind: string) {
    const options = kind === 'images' ? ['input.images'] : kind === 'boxes' ? ['input.boxes'] : [];
    for (const n of nodes) {
      const d = catalog.find((c) => c.type === n.type);
      for (const [port, k] of Object.entries(d?.outputs ?? {})) {
        if (k === kind) options.push(`${n.id}.${port}`);
      }
    }
    return options;
  }

  async function control(job: Job, action: string) {
    try {
      await api(`/jobs/${job.id}/${action}`, 'POST');
      void refreshTasks();
      if (jobDetail?.id === job.id) {
        const next = await api<Job>('/jobs/' + job.id);
        setJobDetail(next);
      }
    } catch (e) {
      notify(errorMessage(e), 'error');
    }
  }

  async function openJobDetail(jobId: string) {
    try {
      setJobDetail(await api<Job>('/jobs/' + jobId));
    } catch (e) {
      notify(errorMessage(e), 'error');
    }
  }

  async function applyUsageMode(mode: UsageMode) {
    setSettingsBusy(true);
    try {
      const next = await api('/settings', 'PATCH', { usage_mode: mode.id });
      setSettings(next);
      setPreset(mode.default_preset);
      setQSize('mini');
      setNodes([]);
      closeComposer();
      setAdvanced(false);
      setModels(await api('/models'));
      notify(t('已切换为 ' + mode.label + '，没有启动任务', `Switched to ${mode.label}`), 'success');
    } catch (e) {
      notify(errorMessage(e), 'error');
    } finally {
      setSettingsBusy(false);
    }
  }

  async function saveSettings() {
    setSettingsBusy(true);
    try {
      const { effective_device, effective_gguf_profiles, ...rawPayload } = settings;
      const sanitizedProfiles: Record<string, any> = {};
      if (rawPayload.gguf_model_profiles) {
        for (const [key, prof] of Object.entries<any>(rawPayload.gguf_model_profiles)) {
          const nextProf = { ...prof };
          if (nextProf.gpu_layers !== undefined && nextProf.gpu_layers !== 'auto') {
            nextProf.gpu_layers = Math.max(0, Math.min(999, Math.round(Number(nextProf.gpu_layers) || 0)));
          }
          sanitizedProfiles[key] = nextProf;
        }
      }
      const payload = {
        ...rawPayload,
        ...(rawPayload.gguf_model_profiles ? { gguf_model_profiles: sanitizedProfiles } : {}),
        gguf_idle_seconds: Math.max(0, Math.min(300, Math.round(Number(rawPayload.gguf_idle_seconds ?? 0)))),
        gguf_context: Math.max(512, Math.min(32768, Math.round(Number(rawPayload.gguf_context ?? 4096)))),
      };
      setSettings(await api('/settings', 'PATCH', payload));
      setModels(await api('/models'));
      notify(t('设置已保存，下次模型加载生效', 'Settings saved'), 'success');
    } catch (e) {
      notify(errorMessage(e), 'error');
    } finally {
      setSettingsBusy(false);
    }
  }

  async function removeSelectedAssets() {
    if (!removeAssetIds.length) return;
    const ids = [...removeAssetIds];
    let removedCount = 0;
    const removedSoFar = new Set<string>();
    try {
      for (let start = 0; start < ids.length; start += 500) {
        const chunk = ids.slice(start, start + 500);
        const result = await api('/assets/remove', 'POST', { image_ids: chunk });
        removedCount += result.removed;
        chunk.forEach((id) => removedSoFar.add(id));
      }
      setRemoveAssetIds([]);
      setSelected((prev) => new Set([...prev].filter((id) => !removedSoFar.has(id))));
      if (detailTarget.current && removedSoFar.has(detailTarget.current)) closeDetail(false);
      setOffset(0);
      notify(t(`已从照片库移除 ${removedCount} 张；原图文件仍保留`, `Removed ${removedCount} from library; source files kept`), 'success');
      refresh();
    } catch (e) {
      if (removedSoFar.size > 0) {
        setSelected((prev) => new Set([...prev].filter((id) => !removedSoFar.has(id))));
        refresh();
      }
      throw e;
    }
  }

  async function refreshModels() {
    setSettingsBusy(true);
    try {
      const [nextModels, nextSettings] = await Promise.all([api('/models'), api('/settings')]);
      setModels(nextModels);
      setSettings(nextSettings);
      setAdviceRevision((v) => v + 1);
      notify(t('模型状态已刷新', 'Model status refreshed'), 'success');
    } catch (e) {
      notify(errorMessage(e), 'error');
    } finally {
      setSettingsBusy(false);
    }
  }

  async function cancelRunningJob() {
    if (!cancelJob) return;
    const updated = await api<Job>('/jobs/' + cancelJob.id + '/cancel', 'POST');
    const cancelledId = cancelJob.id;
    setCancelJob(null);
    if (jobDetail?.id === cancelledId) {
      try {
        setJobDetail(await api<Job>('/jobs/' + cancelledId));
      } catch {
        // ignore
      }
    }
    notify(
      updated.status === 'cancelling'
        ? t('已请求取消，等待当前步骤安全停止…', 'Cancellation requested…')
        : t('任务已取消', 'Job cancelled'),
      'success',
    );
    void refreshTasks();
  }

  async function saveTags() {
    if (!active) return;
    try {
      await api('/assets/' + active.id, 'PATCH', {
        tags: tagDraft
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setDetailRevision((value) => value + 1);
      notify(t('人工标签已保存', 'Tags saved'), 'success');
    } catch (e) {
      notify(errorMessage(e), 'error');
    }
  }

  const running =
    jobs.find((j) => j.status === 'running') ??
    jobs.find((j) => j.status === 'reviewing') ??
    jobs.find((j) => ['queued', 'pausing', 'awaiting_agent'].includes(j.status));
  const openJobId = jobDetail?.id;
  const openJobRunning = Boolean(jobDetail && activeJobStatuses.has(jobDetail.status));

  useEffect(() => {
    if (!openJobId || !openJobRunning) return;
    let live = true;
    let inFlight = false;
    const timer = window.setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await api<Job>('/jobs/' + openJobId);
        if (live) setJobDetail((current) => (current?.id === openJobId ? next : current));
      } catch {
        // ignore
      } finally {
        inFlight = false;
      }
    }, 2500);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [openJobId, openJobRunning]);

  const activeIndex = active ? assets.findIndex((a) => a.id === active.id) : -1;
  const previousAsset = activeIndex > 0 ? assets[activeIndex - 1] : null;
  const nextAsset = activeIndex >= 0 && activeIndex < assets.length - 1 ? assets[activeIndex + 1] : null;
  const canStepPrev = Boolean(previousAsset) || (activeIndex === 0 && offset > 0);
  const canStepNext = Boolean(nextAsset) || (activeIndex === assets.length - 1 && offset + 48 < total);

  const stepPhoto = useCallback(
    (dir: -1 | 1) => {
      if (dir === -1) {
        if (previousAsset) {
          void loadDetail(previousAsset.id);
        } else if (activeIndex === 0 && offset > 0) {
          pendingPageEdge.current = 'last';
          setOffset(Math.max(0, offset - 48));
        }
      } else {
        if (nextAsset) {
          void loadDetail(nextAsset.id);
        } else if (activeIndex === assets.length - 1 && offset + 48 < total) {
          pendingPageEdge.current = 'first';
          setOffset(offset + 48);
        }
      }
    },
    [previousAsset, nextAsset, activeIndex, offset, assets.length, total, loadDetail],
  );

  useEffect(() => {
    if (!active || page !== 'library') return;
    const listener = (event: KeyboardEvent) => {
      if (hasOpenDialog()) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input,textarea,select,[contenteditable="true"]')) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'ArrowLeft' && canStepPrev) {
        event.preventDefault();
        stepPhoto(-1);
      } else if (event.key === 'ArrowRight' && canStepNext) {
        event.preventDefault();
        stepPhoto(1);
      } else if (target?.closest('button,a,summary,[role="button"]')) {
        return;
      } else if (event.key === ' ' && !event.repeat) {
        event.preventDefault();
        void keep(active);
      } else if (event.key.toLowerCase() === 'x' && !event.repeat) {
        event.preventDefault();
        toggle(active.id);
      } else if (event.key.toLowerCase() === 'f' && !event.repeat) {
        event.preventDefault();
        setViewerOpen(true);
      } else if (event.key === '?') {
        event.preventDefault();
        notify(
          t(
            '快捷键：←/→ 切图（自动翻页）· F 高清原尺寸核查 · Space 保留 · X 勾选 · Esc 关闭',
            'Shortcuts: ←/→ Navigate · F 1:1 Viewer · Space Keep · X Select · Esc Close',
          ),
        );
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [active, canStepPrev, canStepNext, stepPhoto, page, keep, toggle, notify, lang]);

  const utilityPage = page === 'jobs' || page === 'models' || page === 'exports';
  const utilityTitles: Record<string, string> = {
    jobs: t('评审任务', 'Review Jobs'),
    models: t('模型与设置', 'Models & Settings'),
    exports: t('批次与报告', 'Batches & Reports'),
  };
  const utilitySubtitles: Record<string, string> = {
    jobs: t('按节点查看进度、缓存与异常，暂停或继续。', 'Monitor node progress, cache reuse, pause or resume jobs.'),
    models: t('检测本机权重、短测验证与运行参数设置。', 'Inspect local model files, calibrate hardware, and tune runtime.'),
    exports: t('按批次查看评分、最终复核、重命名与离线报告。', 'Browse isolated batches, reviews, and offline HTML/CSV reports.'),
  };

  const scoreRangeIsActive = rangeActive(scoreRange);
  const composerModelReadiness = useMemo(() => {
    const needed = new Set(nodes.map((n) => catalog.find((c) => c.type === n.type)?.model).filter(Boolean));
    return [...needed].map((id) => {
      if (id === 'qrealign') {
        const tier = qrealignTiers.find((tr) => tr.size === qSize);
        return { id, label: formatModelName('qrealign', qSize), ready: Boolean(tier?.ready) };
      }
      const m = models.find((row) => row.id === id);
      const ready = Boolean(m?.files_ready && !m.missing_packages?.length && !m.runtime_notes?.length);
      return { id, label: m?.label ?? id, ready };
    });
  }, [nodes, catalog, models, qrealignTiers, qSize]);

  // Distinct per-model scores for the open detail photo
  const activeDetailScores = useMemo(() => {
    if (!active?.assessments?.length) return [];
    const seen = new Set<string>();
    const list: { key: string; task: string; model_id: string; size?: string | null; score: number }[] = [];
    for (const row of active.assessments) {
      if (row.score === null || row.score === undefined) continue;
      const size = row.provenance?.size ?? null;
      const key = `${row.task}:${row.model_id}:${size ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ key, task: row.task, model_id: row.model_id, size, score: row.score });
    }
    return list;
  }, [active]);

  const activeAestheticRow = active?.assessments?.find((a) => a.task === 'aesthetic_score' && a.score !== null);
  const activeEvidence = active?.assessments?.filter((a) => a.evidence?.text) ?? [];
  const activeRenditions = active?.crops?.filter((c) => c.rendition_id) ?? [];

  const handleDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files') || hasOpenDialog()) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragOverlay(true);
  };
  const handleDragLeave = (e: React.DragEvent) => {
    if (!dragOverlay) return;
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragOverlay(false);
  };
  const handleDragOver = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('Files') && !hasOpenDialog()) e.preventDefault();
  };
  const handleDrop = (e: React.DragEvent) => {
    dragDepth.current = 0;
    setDragOverlay(false);
    if (hasOpenDialog()) return;
    e.preventDefault();
    if (e.dataTransfer.files.length) {
      setPage('library');
      importFiles(e.dataTransfer.files);
    }
  };

  const navItems: [any, string, string][] = [
    [Images, 'library', t('照片库', 'Library')],
    [ArrowDownToLine, 'exports', t('选片与导出', 'Pick & Export')],
    [Settings2, 'models', t('模型与设置', 'Models')],
  ];

  const themeChoices: { id: Theme; label: string }[] = [
    { id: 'obsidian', label: t('暗房黑金', 'Obsidian Amber') },
    { id: 'light', label: t('浅色看片台', 'Light Studio') },
    { id: 'sage', label: t('胶片墨绿', 'Sage Darkroom') },
  ];

  const showAestheticOptions = AESTHETIC_PRESETS.has(preset) || nodes.some((n) => ['aesthetic_score', 'crop_aesthetic_recheck', 'aesthetic_predictor_score', 'crop_predictor_recheck'].includes(n.type));

  return (
    <div
      className="app-shell"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <a className="skip-link" href="#main-content">
        {t('跳到主要内容', 'Skip to main content')}
      </a>
      {dragOverlay && (
        <div className="drop-overlay" aria-live="polite">
          <div className="drop-overlay-frame">
            <Upload size={34} />
            <strong>{t('松手导入照片到工作台', 'Drop photos to import')}</strong>
            <span>{t('支持 JPG / PNG / 单页 TIFF · 原图只读不修改', 'JPG / PNG / Single-page TIFF · Read-only originals')}</span>
          </div>
        </div>
      )}
      {navOpen && <button className="nav-backdrop" aria-hidden="true" tabIndex={-1} onClick={() => setNavOpen(false)} />}
      <aside ref={navRef} className={navOpen ? 'sidebar nav-open' : 'sidebar'}>
        <button ref={navCloseRef} className="icon-btn nav-close" aria-label={t('关闭导航菜单', 'Close navigation')} onClick={() => setNavOpen(false)}>
          <X size={18} />
        </button>
        <div className="brand">
          <span className="brand-mark">
            <Aperture size={24} />
          </span>
          <div>
            FRAME<small>{t('图片评审工作台', 'Photo Review Studio')}</small>
          </div>
          <span className="version">LOCAL</span>
        </div>
        <div className="workspace-label">{t('个人工作空间', 'Workspace')}</div>
        <nav id="primary-nav" aria-label={t('主导航', 'Primary navigation')}>
          {navItems.map(([Icon, id, label]) => (
            <button
              key={id}
              aria-current={page === id ? 'page' : undefined}
              className={page === id ? 'nav-item active' : 'nav-item'}
              onClick={() => {
                setPage(id);
                if (id === 'exports') {
                  setFocusBatchId(activeBatchId);
                }
                setNavOpen(false);
              }}
            >
              <Icon size={17} />
              {label}
              {id === 'library' && <span className="nav-count tabular">{total}</span>}
              {id === 'exports' && effectiveBatchTotal > 0 && <span className="nav-count tabular">{effectiveBatchTotal}</span>}
            </button>
          ))}
        </nav>
        {recentBatches.length > 0 && (
          <div className="sidebar-section sidebar-batches">
            <span>{t('我的审片项目', 'Review Projects')}</span>
            {recentBatches.slice(0, 5).map((b) => (
              <div
                key={b.id}
                className="sidebar-batch-row"
                onContextMenu={(e) => {
                  e.preventDefault();
                  void openDeleteBatch(b);
                }}
              >
                {renamingSidebarId === b.id ? (
                  <div className="sidebar-rename-inline">
                    <input
                      autoFocus
                      maxLength={160}
                      value={renamingSidebarDraft}
                      onChange={(e) => setRenamingSidebarDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveSidebarRename(b);
                        if (e.key === 'Escape') setRenamingSidebarId(null);
                      }}
                      onBlur={() => void saveSidebarRename(b)}
                    />
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      className={activeScope.kind === 'batch' && activeScope.batchId === b.id ? 'sidebar-batch-item on' : 'sidebar-batch-item'}
                      title={`${b.name}（${t('双击重命名 · 右键或 Delete 删除', 'Double-click to rename · Right-click or Delete to remove')}）`}
                      onClick={() => {
                        switchScope({ kind: 'batch', batchId: b.id, label: b.name });
                        if (page === 'models' || page === 'jobs') setPage('library');
                        setNavOpen(false);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setRenamingSidebarId(b.id);
                        setRenamingSidebarDraft(b.name);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Delete' || e.key === 'Backspace') {
                          e.preventDefault();
                          void openDeleteBatch(b);
                        }
                      }}
                    >
                      <span className="sidebar-batch-name">{b.name}</span>
                      <small className="tabular">{b.images}</small>
                    </button>
                    <button
                      type="button"
                      className="row-trash-btn row-rename-btn"
                      title={t('重命名项目', 'Rename project')}
                      aria-label={t(`重命名项目 ${b.name}`, `Rename project ${b.name}`)}
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenamingSidebarId(b.id);
                        setRenamingSidebarDraft(b.name);
                      }}
                    >
                      <Pencil size={12} />
                    </button>
                    <button
                      type="button"
                      className="row-trash-btn"
                      title={t('删除项目（不删原图）', 'Remove project (keeps originals)')}
                      aria-label={t(`删除项目 ${b.name}`, `Remove project ${b.name}`)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void openDeleteBatch(b);
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="sidebar-section">
          <span>{t('快捷视图', 'Quick Views')}</span>
          <button
            className={!onlyKept && activeScope.kind === 'all' && page === 'library' ? 'filter-item on' : 'filter-item'}
            onClick={() => {
              setOnlyKept(false);
              switchScope({ kind: 'all' });
              setPage('library');
              setNavOpen(false);
            }}
          >
            <Grid2X2 size={14} />
            {t('全部照片总库', 'All Photos')}
          </button>
          <button
            className={onlyKept && page === 'library' ? 'filter-item on' : 'filter-item'}
            onClick={() => {
              setOnlyKept(true);
              setPage('library');
              setOffset(0);
              setNavOpen(false);
            }}
          >
            <Star size={14} />
            {t('人工保留', 'Kept / Starred')}
          </button>
          <button
            className={page === 'jobs' ? 'filter-item on sidebar-secondary-nav' : 'filter-item sidebar-secondary-nav'}
            onClick={() => {
              setPage('jobs');
              setNavOpen(false);
            }}
          >
            <Workflow size={14} />
            {t('评审任务队列', 'Job Queue')}
            {running && <i className="pulse" />}
          </button>
        </div>
        <div className="sidebar-note">
          <ShieldCheck size={17} />
          <p>
            {t('原图始终只读', 'Originals Stay Read-Only')}
            <small>
              {t('评分、评语与裁剪候选独立保存于本地', 'Scores, critiques & crops are stored separately locally.')}
            </small>
          </p>
        </div>
        <div className="sidebar-bottom">
          <span className="status-dot" />
          {currentMode?.label ?? t('本地模型', 'Local Models')} · {t('离线优先', 'Offline-first')}
          <small>Frame Review / v0.1</small>
        </div>
      </aside>

      <main className="main-shell" id="main-content">
        <header className="topbar">
          <div className="topbar-left">
            <button
              ref={navToggleRef}
              className="icon-btn nav-toggle"
              aria-label={t('打开导航菜单', 'Open navigation')}
              aria-expanded={navOpen}
              aria-controls="primary-nav"
              onClick={() => setNavOpen(true)}
            >
              <Menu size={19} />
            </button>
            <WorkspaceSwitcher
              scope={activeScope}
              batches={recentBatches}
              folders={folders}
              recentImport={recentImport}
              allPhotoCount={allPhotoCount}
              scopePhotoCount={(() => {
                if (activeScope.kind === 'batch') {
                  if (focusBatchId === activeScope.batchId && activeBatchPhotoCount !== null) return activeBatchPhotoCount;
                  const match = recentBatches.find((b) => b.id === activeScope.batchId);
                  if (match) return match.images;
                  return page === 'library' && loaded ? total : null;
                }
                if (activeScope.kind === 'import') return activeScope.ids.length;
                if (activeScope.kind === 'folder') {
                  return folders.find((f) => f.path === activeScope.path)?.count ?? (page === 'library' && loaded ? total : null);
                }
                return allPhotoCount ?? (loaded ? total : null);
              })()}
              onSelect={(next) => {
                if (next.kind === 'batch') {
                  const m = recentBatches.find((b) => b.id === next.batchId);
                  setActiveBatchPhotoCount(m ? m.images : null);
                } else {
                  setActiveBatchPhotoCount(null);
                }
                switchScope(next);
                if (next.kind === 'batch' && page === 'exports') {
                  setFocusBatchId(next.batchId);
                } else if (next.kind !== 'batch' && page === 'exports') {
                  setPage('library');
                }
              }}
              onImportNew={openImport}
              onDeleteBatch={(b) => void openDeleteBatch(b)}
            />
          </div>
          <div className="header-actions">
            <span className={worker ? 'worker-status' : 'worker-status warning'}>
              <span />
              {worker ? t('处理引擎在线', 'Engine Online') : t('处理引擎未连接', 'Engine Offline')}
            </span>
            <div className="theme-dots" role="group" aria-label={t('界面主题配色', 'Color Theme')}>
              {themeChoices.map((choice) => (
                <button
                  key={choice.id}
                  type="button"
                  className={theme === choice.id ? 'theme-dot-btn active' : 'theme-dot-btn'}
                  title={choice.label}
                  aria-label={choice.label}
                  aria-pressed={theme === choice.id}
                  onClick={() => setTheme(choice.id)}
                >
                  <i className={`theme-swatch ${choice.id}`} />
                </button>
              ))}
            </div>
            <button
              type="button"
              className="topbar-pill"
              title={t('切换为英文界面', 'Switch to Chinese')}
              onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}
            >
              <Globe size={13} />
              {lang === 'zh' ? 'EN' : '中文'}
            </button>
            <button className="icon-btn mobile-import" title={t('导入照片', 'Import Photos')} aria-label={t('导入照片', 'Import Photos')} onClick={openImport}>
              <Upload size={15} />
              <span>{t('导入', 'Import')}</span>
            </button>
            <button
              className="icon-btn"
              title={t('快捷键与操作说明', 'Keyboard Shortcuts')}
              aria-label={t('操作说明', 'Help')}
              onClick={() =>
                notify(
                  t(
                    '快捷键：←/→ 切图（自动翻页）· F 高清原尺寸核查 · Space 保留 · X 勾选 · Shift+点击连选',
                    'Shortcuts: ←/→ Navigate · F 1:1 Viewer · Space Keep · X Select · Shift+Click Range',
                  ),
                )
              }
            >
              <CircleHelp size={17} />
            </button>
            <div className="avatar" aria-hidden="true">
              P
            </div>
          </div>
        </header>

        <div className={`page-content ${selected.size > 0 && page === 'library' ? 'has-dock' : ''}`}>
          {page !== 'models' && usageModes.length > 0 && (
            <SetupAdvice refreshKey={adviceRevision} current={usageMode} modes={usageModes} busy={settingsBusy} onApply={applyUsageMode} />
          )}

          {completedBanner && (
            <section className={`import-action-banner ${completedBanner.isPartial ? 'is-warn' : 'is-done'}`} aria-live="polite">
              <div>
                <strong>
                  {completedBanner.isPartial
                    ? t(`部分完成：${completedBanner.name}`, `Partially Completed: ${completedBanner.name}`)
                    : t(`评审完成：${completedBanner.name}`, `Review Complete: ${completedBanner.name}`)}
                </strong>
                <span>
                  {completedBanner.isPartial
                    ? t(
                        `已处理 ${completedBanner.total} 张，其中 ${completedBanner.missingSummary || `${completedBanner.failedCount} 项失败`}。点进去直接定位缺分照片并可仅补跑失败项。`,
                        `${completedBanner.total} processed with missing scores (${completedBanner.missingSummary || completedBanner.failedCount}). Open to inspect & retry missing.`,
                      )
                    : t(`已完成 ${completedBanner.total} 张照片评分，现在可以按模型排序、标星保留并导出。`, `${completedBanner.total} photos scored. Ready to pick keepers & export.`)}
                </span>
              </div>
              <div className="banner-actions">
                <button
                  className="primary"
                  onClick={() => {
                    setFocusBatchId(completedBanner.batchId);
                    setFocusBatchOnlyMissing(Boolean(completedBanner.isPartial));
                    setCompletedBanner(null);
                    setPage('exports');
                  }}
                >
                  {completedBanner.isPartial ? t('定位缺分照片', 'Inspect Missing') : t('查看本批结果', 'View Batch Results')} <ArrowRight size={14} />
                </button>
                <button className="icon-btn" aria-label={t('关闭提示', 'Dismiss')} onClick={() => setCompletedBanner(null)}>
                  <X size={16} />
                </button>
              </div>
            </section>
          )}

          {!recentImport && !completedBanner && page === 'library' && activeScope.kind !== 'all' && (
            <section className="scope-banner-bar" aria-label={t('当前工作范围', 'Active Workspace Scope')}>
              <div className="scope-banner-info">
                <span className="continue-label">
                  {activeScope.kind === 'batch'
                    ? t('当前项目', 'Active Project')
                    : activeScope.kind === 'folder'
                      ? t('源文件夹', 'Folder')
                      : t('本次导入', 'Import')}
                </span>
                <b>{activeScope.label}</b>
                <span className="tabular">
                  {t(`仅展示本范围内 ${total} 张照片（单图评分/复核自动归入本项目，不产生碎片批次）`, `Scoped to ${total} photos in this project`)}
                </span>
              </div>
              <div className="banner-actions">
                {activeScope.kind === 'batch' && (
                  <button
                    type="button"
                    className="primary"
                    onClick={() => {
                      setFocusBatchId(activeScope.batchId);
                      setPage('exports');
                    }}
                  >
                    {t('进入选片与导出', 'Open Pick & Export')} <ArrowRight size={14} />
                  </button>
                )}
                <button type="button" className="secondary" onClick={() => switchScope({ kind: 'all' })}>
                  {t('切回全部照片总库', 'View All Photos')}
                </button>
              </div>
            </section>
          )}

          {!recentImport && !completedBanner && activeScope.kind === 'all' && lastBatch && page === 'library' && (
            <section className="continue-batch-bar" aria-label={t('继续上次选片', 'Continue last batch')}>
              <div className="continue-batch-info">
                <span className="continue-label">{t('上次项目', 'Last Project')}</span>
                <b>{lastBatch.name}</b>
              </div>
              <div className="banner-actions">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => switchScope({ kind: 'batch', batchId: lastBatch.id, label: lastBatch.name })}
                >
                  {t('只看该项目照片', 'Focus This Project')}
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    switchScope({ kind: 'batch', batchId: lastBatch.id, label: lastBatch.name }, true);
                  }}
                >
                  {t('继续选片与导出', 'Continue Picking')} <ArrowRight size={14} />
                </button>
              </div>
            </section>
          )}

          {recentImport && page === 'library' && (
            <section className="import-action-banner" aria-live="polite">
              <div>
                <strong>
                  {t(`本次导入 ${recentImport.count} 张`, `Imported ${recentImport.count} photos`)} · {recentImport.label}
                </strong>
                <span>
                  {usageMode === 'external'
                    ? t(
                        '当前为外部 Agent / 纯手动模式（不启动本地模型）：可直接点图人工选片，或一键请外部 Agent 看图复核。',
                        'External Agent / Manual mode: pick keepers manually below or send directly to an external Agent.',
                      )
                    : focusImportOnly
                      ? t('下方已自动聚焦本次导入的照片；直接点击「快速评分」即可开跑并自动建批。', 'Showing only this import below. Click Quick Score to start immediately.')
                      : t('直接点击「快速评分」按默认模型开跑并自动建批；也可先预览或按需检查扫描边框。', 'Click Quick Score to start immediately with default models, or preview first.')}
                </span>
              </div>
              <div className="banner-actions">
                {usageMode === 'external' ? (
                  <>
                    <button className="primary" onClick={() => setAgentReviewIds(recentImport.ids)}>
                      <Bot size={14} />
                      {t(`请 Agent 看图 (${recentImport.count} 张)`, `Ask Agent to Review (${recentImport.count})`)}
                    </button>
                    <button
                      className="secondary"
                      onClick={() => {
                        setFocusImportOnly(true);
                        if (recentImport.ids[0]) void loadDetail(recentImport.ids[0]);
                      }}
                    >
                      <Star size={14} />
                      {t('开始人工选片', 'Start Picking')}
                    </button>
                  </>
                ) : (
                  <>
                    <button className="primary" disabled={planBusy} onClick={() => void runQuickScore(recentImport.ids, recentImport.label)}>
                      {planBusy ? <LoaderCircle size={14} className="spin" /> : <Zap size={14} />}
                      {t(`快速评分 ${recentImport.count} 张`, `Quick Score (${recentImport.count})`)}
                    </button>
                    <button className="secondary" onClick={() => openComposer('both', recentImport.ids)}>
                      {t('更多选项…', 'More Options…')}
                    </button>
                  </>
                )}
                <button
                  className="secondary"
                  onClick={() => {
                    if (activeScope.kind === 'import') {
                      switchScope({ kind: 'all' });
                    } else {
                      switchScope({ kind: 'import', ids: recentImport.ids, label: recentImport.label });
                    }
                  }}
                >
                  {activeScope.kind === 'import' ? t('查看全部照片总库', 'Show All Photos') : t('只看本次导入', 'Focus This Import')}
                </button>
                <button className="secondary" onClick={() => setPreparationIds(recentImport.ids)}>
                  {t('检查方向/边框', 'Check Borders')}
                </button>
                <button
                  className="icon-btn"
                  aria-label={t('关闭提示', 'Dismiss')}
                  onClick={() => {
                    setRecentImport(null);
                    setFocusImportOnly(false);
                  }}
                >
                  <X size={16} />
                </button>
              </div>
            </section>
          )}

          {running && (
            <section className="active-task-banner" aria-label={t('当前任务进度', 'Active Job Progress')}>
              <div className="active-task-head">
                <b>{running.name}</b>
                <div className="active-task-links">
                  {['running', 'queued'].includes(running.status) && (
                    <button className="text-btn" onClick={() => control(running, 'pause')}>
                      <Pause size={13} />
                      {t('暂停', 'Pause')}
                    </button>
                  )}
                  <button className="text-btn" onClick={() => void openJobDetail(running.id)}>
                    {t('查看任务详情', 'Inspect Job')}
                  </button>
                </div>
              </div>
              <TaskProgress progress={running.progress} />
            </section>
          )}

          <div className={utilityPage ? 'page-heading compact' : 'page-heading library-heading'}>
            <div className="heading-title-block">
              <h1>{utilityPage ? utilityTitles[page] : t('照片库', 'Photo Library')}</h1>
              <p>
                {utilityPage
                  ? utilitySubtitles[page]
                  : libraryView === 'source'
                    ? t('源文件只读保留；默认评测优先使用已确认的标准化副本。', 'Originals are read-only; evaluations prefer confirmed standardized copies.')
                    : libraryView === 'prepared'
                      ? t('标准化评测副本独立评测，旧分数不继承。', 'Standardized copies are scored independently.')
                      : t('联系表与参考图单列保存，不参与照片评分和推荐。', 'Contact sheets & references are excluded from photo scoring.')}
              </p>
            </div>
            <div className="heading-actions">
              {page === 'library' && (
                <>
                  <button className="secondary import-action" onClick={openImport}>
                    <FolderOpen size={15} />
                    {t('导入照片', 'Import')}
                  </button>
                  {selected.size === 0 && chosen.length > 0 && (
                    usageMode === 'external' ? (
                      <button className="primary" onClick={() => setAgentReviewIds(chosen)}>
                        <Bot size={15} />
                        {t('请 Agent 看图', 'Ask Agent')}
                      </button>
                    ) : (
                      <button
                        className="primary"
                        disabled={planBusy}
                        onClick={() => void runQuickScore(chosen)}
                      >
                        <Zap size={15} />
                        {t('快速评分', 'Quick Score')}
                      </button>
                    )
                  )}
                </>
              )}
              {page === 'jobs' && (
                <button className="secondary context-action" onClick={() => refreshTasks()}>
                  <RefreshCw size={15} />
                  {t('刷新任务', 'Refresh')}
                </button>
              )}
              {page === 'models' && (
                <button className="secondary context-action" disabled={settingsBusy} onClick={refreshModels}>
                  <RefreshCw size={15} className={settingsBusy ? 'spin' : ''} />
                  {t('重新检测', 'Rescan Models')}
                </button>
              )}
            </div>
          </div>

          {page === 'library' && (
            <>
              {loaded && total === 0 && !query && !onlyKept && scoreState === 'all' && !rangeActive(appliedRange) && libraryView === 'source' && activeScope.kind === 'all' ? null : (
                <div className="library-controls">
                  <div className="search">
                    <Search size={15} aria-hidden="true" />
                    <input
                      type="search"
                      aria-label={t('搜索文件名', 'Search filename')}
                      autoComplete="off"
                      placeholder={t('搜索文件名…', 'Search filename…')}
                      value={queryDraft}
                      onChange={(e) => setQueryDraft(e.target.value)}
                    />
                    {queryDraft && (
                      <button
                        className="search-clear"
                        type="button"
                        aria-label={t('清除搜索', 'Clear search')}
                        onClick={() => {
                          setQueryDraft('');
                          setQuery('');
                          setOffset(0);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    className={onlyKept ? 'control-pill active' : 'control-pill'}
                    aria-pressed={onlyKept}
                    onClick={() => {
                      setOnlyKept(!onlyKept);
                      setOffset(0);
                    }}
                  >
                    <Star size={14} fill={onlyKept ? 'currentColor' : 'none'} />
                    {t('人工保留', 'Kept')}
                  </button>

                  <label className="control-select">
                    <span>{t('评分', 'Status')}</span>
                    <select
                      aria-label={t('按评分状态筛选', 'Filter by score status')}
                      value={scoreState}
                      onChange={(e) => {
                        const next = e.target.value;
                        setScoreState(next);
                        if (next === 'unscored' && rangeActive(scoreRange)) {
                          setScoreRange(defaultScoreRange);
                        }
                        setOffset(0);
                      }}
                    >
                      <option value="all">{t('全部状态', 'All')}</option>
                      <option value="scored">{t('已有评分', 'Scored')}</option>
                      <option value="unscored">{t('未评分', 'Unscored')}</option>
                    </select>
                  </label>

                  <button
                    type="button"
                    className={scoreFilterOpen || scoreRangeIsActive || libraryView !== 'source' ? 'control-pill active' : 'control-pill'}
                    aria-expanded={scoreFilterOpen}
                    onClick={() => setScoreFilterOpen((v) => !v)}
                  >
                    <SlidersHorizontal size={14} />
                    {scoreRangeIsActive
                      ? `${formatModelName(scoreRange.metric === 'quality' ? 'topiq_nr' : scoreRange.metric, null, true)} ${scoreRange.min}–${scoreRange.max}`
                      : libraryView !== 'source'
                        ? libraryView === 'prepared'
                          ? t('筛选 · 标准化副本', 'Filter · Standardized')
                          : t('筛选 · 参考图', 'Filter · References')
                        : t('筛选', 'Filter')}
                    {scoreRangeIsActive && (
                      <span
                        className="pill-clear"
                        role="button"
                        tabIndex={0}
                        aria-label={t('重置分数区间', 'Reset score range')}
                        onClick={(e) => {
                          e.stopPropagation();
                          setScoreRange(defaultScoreRange);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            e.stopPropagation();
                            setScoreRange(defaultScoreRange);
                          }
                        }}
                      >
                        ×
                      </span>
                    )}
                  </button>

                  <label className="control-select">
                    <span>{t('排序', 'Sort')}</span>
                    <select
                      aria-label={t('照片排序', 'Sort photos')}
                      value={sortBy}
                      onChange={(e) => {
                        setSortBy(e.target.value);
                        setOffset(0);
                      }}
                    >
                      {sortOptions.map(([id, label]) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="controls-right">
                    {selected.size > 0 && selected.size >= total && total > 0 ? (
                      <button type="button" className="text-btn select-all-link" onClick={() => setSelected(new Set())}>
                        <X size={14} />
                        {t(`取消全选 (${selected.size})`, `Deselect All (${selected.size})`)}
                      </button>
                    ) : (
                      <>
                        <button type="button" className="text-btn select-all-link" disabled={selectingAll || !total} onClick={selectAllResults}>
                          {selectingAll ? <LoaderCircle size={13} className="spin" /> : <CheckCheck size={14} />}
                          {focusImportOnly && recentImport
                            ? t(`全选本次导入 (${recentImport.ids.length})`, `Select Import (${recentImport.ids.length})`)
                            : `${t('全选', 'Select All')} ${total > 0 ? `(${total})` : ''}`}
                        </button>
                        {selected.size > 0 && (
                          <button type="button" className="text-btn" onClick={() => setSelected(new Set())}>
                            {t('取消选择', 'Clear')}
                          </button>
                        )}
                      </>
                    )}
                    <button className="icon-btn" aria-label={t('刷新照片库', 'Refresh library')} title={t('刷新照片库', 'Refresh library')} onClick={() => setLibraryRevision((value) => value + 1)}>
                      <RefreshCw size={15} />
                    </button>
                  </div>
                </div>
              )}

              {scoreFilterOpen && (
                <div className="score-filter-drawer">
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                    <label className="control-select">
                      <span>{t('版本视图', 'Asset View')}</span>
                      <select
                        aria-label={t('照片版本视图', 'Asset View')}
                        value={libraryView}
                        onChange={(e) => {
                          setLibraryView(e.target.value);
                          setFocusImportOnly(false);
                          setOffset(0);
                          setSelected(new Set());
                          closeDetail(false);
                          setAssets([]);
                          setLoaded(false);
                          setLoadError('');
                        }}
                      >
                        <option value="source">{t('源文件（默认）', 'Originals (default)')}</option>
                        <option value="prepared">{t('标准化副本', 'Standardized')}</option>
                        <option value="references">{t('参考图', 'References')}</option>
                      </select>
                    </label>
                  </div>
                  <ScoreFilter
                    value={scoreRange}
                    onChange={(next) => {
                      setScoreRange(next);
                      if (rangeActive(next) && scoreState === 'unscored') setScoreState('all');
                    }}
                    showSort={false}
                    compact
                  />
                </div>
              )}

              <div className={active ? 'library-layout detail-open' : 'library-layout'}>
                <section className="photo-area">
                  {loadError && assets.length > 0 && (
                    <div className="inline-error" role="alert">
                      <span>{t('照片刷新失败：', 'Refresh failed: ')}{loadError}</span>
                      <button onClick={refreshLibrary}>{t('重试', 'Retry')}</button>
                    </div>
                  )}
                  {!loaded && !loadError ? (
                    <LibrarySkeleton />
                  ) : loadError && !assets.length ? (
                    <LibraryError message={loadError} onRetry={refreshLibrary} />
                  ) : assets.length === 0 ? (
                    <LibraryEmpty
                      query={query}
                      onlyKept={onlyKept}
                      view={libraryView}
                      scoreState={scoreState}
                      scoreFiltered={rangeActive(appliedRange)}
                      onImport={openImport}
                      onClear={() => {
                        setQueryDraft('');
                        setQuery('');
                        setOnlyKept(false);
                        setScoreState('all');
                        setScoreRange(defaultScoreRange);
                        setOffset(0);
                      }}
                      onShowSource={() => {
                        setLibraryView('source');
                        setOffset(0);
                      }}
                    />
                  ) : (
                    <>
                      <div className="photo-grid">
                        {displayedAssets.map((asset) => {
                          const isChecked = selected.has(asset.id);
                          const isFocused = active?.id === asset.id;
                          const needsPrepReview = asset.metadata_json?.input_standardization?.decision?.status === 'needs_review';
                          const cardScores =
                            asset.model_scores && asset.model_scores.length > 0
                              ? asset.model_scores
                              : Object.entries(asset.scores ?? {}).map(([task, s]) => ({
                                  task,
                                  model_id: s.model_id,
                                  size: s.size,
                                  score: s.score,
                                }));

                          return (
                            <article key={asset.id} className={`photo-card static-controls ${isChecked ? 'checked' : ''} ${isFocused ? 'focused' : ''}`}>
                              <button
                                className="photo-open"
                                aria-label={t(`查看 ${asset.name} 的详情`, `Inspect ${asset.name}`)}
                                onClick={(e) => {
                                  if (e.shiftKey) {
                                    e.preventDefault();
                                    toggle(asset.id, true);
                                    return;
                                  }
                                  detailTrigger.current = e.currentTarget;
                                  void loadDetail(asset.id);
                                }}
                                onDoubleClick={(e) => {
                                  e.preventDefault();
                                  detailTrigger.current = e.currentTarget;
                                  void loadDetail(asset.id).then(() => setViewerOpen(true));
                                }}
                              />
                              <div className="photo-image">
                                <AssetImage loading="lazy" src={`/api/assets/${asset.id}/image`} alt={asset.name} width={asset.width} height={asset.height} />
                                <button
                                  className="check-photo"
                                  aria-label={t('选择 ', 'Select ') + asset.name}
                                  aria-pressed={isChecked}
                                  title={t('点击勾选 · Shift+点击范围连选', 'Click to select · Shift+Click for range')}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggle(asset.id, e.shiftKey);
                                  }}
                                >
                                  {isChecked ? <Check size={14} /> : <Square size={14} />}
                                </button>
                                <button
                                  className={`keep-photo ${asset.selected ? 'kept' : ''} ${keepPulseId === asset.id ? 'pulse-pop' : ''}`}
                                  aria-label={t('人工保留 ', 'Keep ') + asset.name}
                                  aria-pressed={asset.selected}
                                  title={t('人工保留', 'Keep / Star')}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void keep(asset);
                                  }}
                                >
                                  <Star size={15} fill={asset.selected ? 'currentColor' : 'none'} />
                                </button>
                                <span className="image-format">
                                  {asset.metadata_json?.rendition_kind === 'standardized' ? t('标准化', 'STD') : asset.format.toUpperCase()}
                                </span>
                                {asset.tags?.length > 0 && (
                                  <span className="card-tag-dot" title={asset.tags.map((tag) => tag.label).join('、')}>
                                    {asset.tags[0].label}
                                    {asset.tags.length > 1 ? ` +${asset.tags.length - 1}` : ''}
                                  </span>
                                )}
                              </div>
                              <div className="photo-info">
                                <h3 title={asset.name}>{asset.name}</h3>
                                {needsPrepReview && <span className="input-review-badge">{t('已自动处理 · 待复核', 'Auto-prepped · Needs check')}</span>}
                                <div className="photo-scores tabular">
                                  {cardScores.length > 0 ? (
                                    cardScores.map((s) => (
                                      <span
                                        key={`${s.task}-${s.model_id}`}
                                        className="score-tag"
                                        title={`${s.task === 'technical_quality' ? t('技术画质', 'Quality') : t('整体审美', 'Aesthetic')} · ${formatModelName(s.model_id, s.size)}`}
                                      >
                                        {formatModelName(s.model_id, s.size, true)} <b>{s.score.toFixed(1)}</b>
                                      </span>
                                    ))
                                  ) : (
                                    <span>{t('未评分', 'Unscored')}</span>
                                  )}
                                  <span className="dimensions">
                                    {asset.width}×{asset.height}
                                  </span>
                                </div>
                                {(() => {
                                  const rawLlmList = asset.llm_reviews?.length ? asset.llm_reviews : asset.llm_review ? [asset.llm_review] : [];
                                  const llmList = rawLlmList.filter((lr) => isAgentReviewRecord(lr));
                                  const humanList = (() => {
                                    const out: any[] = [];
                                    const seen = new Set<string>();
                                    for (const rv of [...(asset.human_reviews ?? []), ...rawLlmList]) {
                                      if (!isHumanReviewRecord(rv)) continue;
                                      const key = rv.id ? String(rv.id) : `${rv.reviewer_id || rv.source}|${rv.created_at}|${rv.observation || ''}`;
                                      if (seen.has(key)) continue;
                                      seen.add(key);
                                      out.push(rv);
                                    }
                                    return out;
                                  })();
                                  if (!llmList.length && !humanList.length) return null;
                                  const formatVerdict = (v?: string) =>
                                    v === 'keep'
                                      ? t('建议保留', 'Keep')
                                      : v === 'compare'
                                        ? t('建议比较', 'Compare')
                                        : v === 'skip'
                                          ? t('暂不入选', 'Skip')
                                          : t('已点评', 'Reviewed');
                                  return (
                                    <div className="photo-llm-row" onClick={(e) => e.stopPropagation()}>
                                      {llmList.map((lr, idx) => (
                                        <details key={`${lr.id ?? lr.model}-${idx}`} className={`card-llm-dropdown v-${lr.verdict || 'pending'}`}>
                                          <summary title={`${t('点击展开详情 · 评价模型', 'Click to expand · Model')}: ${lr.source}`}>
                                            ✦ {lr.model} · {formatVerdict(lr.verdict)}
                                          </summary>
                                          <div className="card-llm-body">
                                            {lr.recommendation && (
                                              <p>
                                                <b>{t('建议', 'Rec')}:</b> {lr.recommendation}
                                              </p>
                                            )}
                                            {lr.observation && <p>{lr.observation}</p>}
                                            <small>
                                              {lr.source} · {new Date(lr.created_at).toLocaleString()}
                                            </small>
                                          </div>
                                        </details>
                                      ))}
                                      {humanList.map((hr, idx) => {
                                        const author = humanReviewAuthor(hr, t('本机用户', 'Local User'));
                                        const purposeLabel = hr.review_purpose === 'spot_check' ? t('人工抽查', 'Spot Check') : t('人工核查', 'Human');
                                        return (
                                          <details key={`human-${hr.id ?? author}-${idx}`} className={`card-llm-dropdown card-human-dropdown v-${hr.verdict || 'pending'}`}>
                                            <summary title={`${purposeLabel} · ${hr.source || author}`}>
                                              {purposeLabel} · {author} · {formatVerdict(hr.verdict)}
                                            </summary>
                                            <div className="card-llm-body">
                                              {hr.observation && <p>{hr.observation}</p>}
                                              {hr.evidence_scope && (
                                                <small>
                                                  {t('查看范围', 'Scope')}: {hr.evidence_scope}
                                                </small>
                                              )}
                                              <small>
                                                {hr.source || author}
                                                {hr.reviewer_id ? ` · ${hr.reviewer_id}` : ''} · {new Date(hr.created_at).toLocaleString()}
                                              </small>
                                            </div>
                                          </details>
                                        );
                                      })}
                                    </div>
                                  );
                                })()}
                              </div>
                            </article>
                          );
                        })}
                      </div>
                      <div className="pagination tabular">
                        <span>
                          {t(
                            `显示 ${offset + 1}–${Math.min(offset + 48, total)} / 共 ${total} 张`,
                            `Showing ${offset + 1}–${Math.min(offset + 48, total)} of ${total}`,
                          )}
                        </span>
                        <button aria-label={t('上一页', 'Previous page')} disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 48))}>
                          <ArrowLeft size={15} />
                        </button>
                        <button aria-label={t('下一页', 'Next page')} disabled={offset + 48 >= total} onClick={() => setOffset(offset + 48)}>
                          <ArrowRight size={15} />
                        </button>
                      </div>
                    </>
                  )}
                </section>

                {active && <button className="detail-backdrop" aria-hidden="true" tabIndex={-1} onClick={() => closeDetail()} />}
                {active && (
                  <aside className={`detail-panel ${detailLoading ? 'is-loading' : ''}`} aria-label={t('照片详情', 'Photo Details')} tabIndex={-1}>
                    <div className="detail-top">
                      <span className="detail-index tabular">{activeIndex >= 0 ? `${offset + activeIndex + 1} / ${total}` : t('照片详情', 'Details')}</span>
                      <div className="detail-nav">
                        <button className="icon-btn" aria-label={t('上一张照片', 'Previous photo')} disabled={!canStepPrev} onClick={() => stepPhoto(-1)}>
                          <ArrowLeft size={16} />
                        </button>
                        <button className="icon-btn" aria-label={t('下一张照片', 'Next photo')} disabled={!canStepNext} onClick={() => stepPhoto(1)}>
                          <ArrowRight size={16} />
                        </button>
                        <button ref={detailCloseRef} className="icon-btn" aria-label={t('关闭照片详情', 'Close panel')} onClick={() => closeDetail()}>
                          <X size={16} />
                        </button>
                      </div>
                    </div>

                    <div
                      className="detail-preview"
                      onClick={() => setViewerOpen(true)}
                      title={t('点击查看高清整图与 1:1 原尺寸局部（快捷键 F）', 'Click for Hi-Res & 1:1 RGB inspection (Key F)')}
                    >
                      <AssetImage key={active.id} loading="eager" src={`/api/assets/${active.id}/image`} alt={active.name} width={active.width} height={active.height} />
                      {detailLoading && (
                        <span className="detail-preview-spinner" aria-hidden="true">
                          <LoaderCircle size={18} className="spin" />
                        </span>
                      )}
                      <button
                        type="button"
                        className="icon-btn preview-zoom-btn"
                        aria-label={t('高清整图与原尺寸局部核查', 'Hi-Res & 1:1 Region Viewer')}
                        onClick={(e) => {
                          e.stopPropagation();
                          setViewerOpen(true);
                        }}
                      >
                        <Maximize2 size={15} />
                      </button>
                    </div>

                    <ReviewImageViewer key={'view-' + active.id} asset={active} open={viewerOpen} onOpenChange={setViewerOpen} hideTrigger />

                    <div className="detail-header-block">
                      <h2>{active.name}</h2>
                      <p className="detail-meta tabular">
                        {active.width} × {active.height} · {active.format.toUpperCase()}
                        {active.metadata_json?.rendition_kind === 'standardized'
                          ? t(' · 当前查看：标准化评测副本', ' · Viewing: Standardized Copy')
                          : active.parent_id
                            ? t(' · 当前查看：裁剪候选', ' · Viewing: Crop Candidate')
                            : t(' · 当前查看：原图', ' · Viewing: Original')}
                      </p>
                      {active.versions && active.versions.length > 1 && (
                        <div className="version-switcher" role="group" aria-label={t('同一张照片的不同版本', 'Photo versions')}>
                          {active.versions.map((ver, idx) => {
                            const label =
                              ver.kind === 'standardized'
                                ? t('标准化副本', 'Standardized')
                                : ver.kind === 'crop'
                                  ? t(`裁剪 #${idx}`, `Crop #${idx}`)
                                  : t('原图', 'Original');
                            return (
                              <button
                                key={ver.id}
                                type="button"
                                className={ver.id === active.id ? 'chip-btn active' : 'chip-btn'}
                                onClick={() => ver.id !== active.id && void loadDetail(ver.id)}
                              >
                                {label}
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <div className="detail-quick-bar">
                        <button
                          className={`keep-pill ${active.selected ? 'selected' : ''} ${keepPulseId === active.id ? 'pulse-pop' : ''}`}
                          onClick={() => void keep(active)}
                        >
                          <Star size={14} fill={active.selected ? 'currentColor' : 'none'} />
                          {active.selected ? t('已人工保留', 'Kept') : t('标记保留', 'Keep')}
                        </button>
                        <button className={selected.has(active.id) ? 'select-pill selected' : 'select-pill'} onClick={() => toggle(active.id)}>
                          {selected.has(active.id) ? <Check size={14} /> : <Square size={14} />}
                          {selected.has(active.id) ? t('已勾选', 'Selected') : t('勾选此图', 'Select')}
                        </button>
                        <button className="icon-btn" title={t('高清整图 / 1:1 局部 (F)', '1:1 Region Viewer (F)')} aria-label="1:1 Viewer" onClick={() => setViewerOpen(true)}>
                          <Maximize2 size={15} />
                        </button>
                      </div>
                    </div>

                    {active.metadata_json?.input_standardization?.decision?.issues?.length > 0 && (
                      <p className="preparation-warning">{active.metadata_json.input_standardization.decision.issues.join('；')}</p>
                    )}

                    <div className="detail-tabs" role="tablist" aria-label={t('照片详情分区', 'Detail tabs')}>
                      <button type="button" role="tab" aria-selected={detailTab === 'overview'} className={detailTab === 'overview' ? 'active' : ''} onClick={() => setDetailTab('overview')}>
                        {t('概览', 'Overview')}
                      </button>
                      <button type="button" role="tab" aria-selected={detailTab === 'review'} className={detailTab === 'review' ? 'active' : ''} onClick={() => setDetailTab('review')}>
                        {t('深度复核', 'Review')}
                      </button>
                      <button type="button" role="tab" aria-selected={detailTab === 'crop'} className={detailTab === 'crop' ? 'active' : ''} onClick={() => setDetailTab('crop')}>
                        {t('裁剪与版本', 'Crop & Ver')}
                        {activeRenditions.length > 0 && <span className="tab-badge">{activeRenditions.length}</span>}
                      </button>
                    </div>

                    {detailTab === 'overview' && (
                      <div className="detail-tab-panel">
                        {activeDetailScores.length > 0 ? (
                          <div className="score-pair">
                            {activeDetailScores.map((s) => (
                              <Score
                                key={s.key}
                                label={s.task === 'technical_quality' ? t('技术画质', 'Quality') : t('整体审美', 'Aesthetic')}
                                modelLabel={formatModelName(s.model_id, s.size, true)}
                                value={s.score}
                              />
                            ))}
                          </div>
                        ) : (
                          <div className="score-pair">
                            <Score label={t('技术画质', 'Quality')} modelLabel="TOPIQ" value={undefined} />
                            <Score label={t('整体审美', 'Aesthetic')} modelLabel="QR / AP" value={undefined} />
                          </div>
                        )}
                        {parentAsset && active.metadata_json?.rendition_kind !== 'standardized' && (
                          <p className="crop-hint">
                            {(() => {
                              const afterRow = activeAestheticRow;
                              const beforeRow = parentAsset.assessments?.find(
                                (a) =>
                                  a.task === 'aesthetic_score' &&
                                  a.score !== null &&
                                  a.model_id === afterRow?.model_id &&
                                  a.provenance?.checkpoint_hash === afterRow?.provenance?.checkpoint_hash &&
                                  a.provenance?.size === afterRow?.provenance?.size,
                              );
                              const before = beforeRow?.score;
                              const after = afterRow?.score;
                              return before !== undefined && after !== undefined
                                ? `${formatModelName(afterRow.model_id, afterRow.provenance?.size, true)} ${t('分差', 'delta')} ${after - before > 0 ? '+' : ''}${(after - before).toFixed(1)} · ${t('原图', 'Orig')} ${before.toFixed(1)} / ${t('候选', 'Crop')} ${after.toFixed(1)}`
                                : t('原图与候选尚未都有同模型审美分。', 'Original & crop need matching model scores to compare.');
                            })()}
                          </p>
                        )}
                        <div className="detail-actions">
                          <button className="secondary" onClick={() => openComposer('quality', [active.id])}>
                            {t('只评画质', 'Quality Only')}
                          </button>
                          <button className="secondary" onClick={() => openComposer('aesthetic', [active.id])}>
                            {t('只评审美', 'Aesthetic Only')}
                          </button>
                          <button className="secondary" onClick={() => openComposer('both', [active.id])}>
                            {t('画质 + 审美', 'Quality + Aesthetic')}
                          </button>
                          <button className="secondary" onClick={() => openComposer('crop', [active.id])}>
                            <Crop size={14} />
                            {t('AI 裁剪建议', 'AI Crop')}
                          </button>
                        </div>
                        <div className="evidence-list">
                          {(() => {
                            const rawLlm = active.llm_reviews ?? [];
                            const activeAgentReviews = rawLlm.filter((lr) => isAgentReviewRecord(lr));
                            const activeHumanReviews = (() => {
                              const out: any[] = [];
                              const seen = new Set<string>();
                              for (const rv of [...(active.human_reviews ?? []), ...rawLlm]) {
                                if (!isHumanReviewRecord(rv)) continue;
                                const key = rv.id ? String(rv.id) : `${rv.reviewer_id || rv.source}|${rv.created_at}|${rv.observation || ''}`;
                                if (seen.has(key)) continue;
                                seen.add(key);
                                out.push(rv);
                              }
                              return out;
                            })();
                            const formatVerdict = (v?: string, fallbackZh = '已点评', fallbackEn = 'Reviewed') =>
                              v === 'keep'
                                ? t('建议保留', 'Keep')
                                : v === 'compare'
                                  ? t('建议比较', 'Compare')
                                  : v === 'skip'
                                    ? t('暂不入选', 'Skip')
                                    : t(fallbackZh, fallbackEn);
                            return (
                              <>
                                {activeAgentReviews.length > 0 && (
                                  <div className="detail-llm-section">
                                    <span className="detail-llm-heading">
                                      {t(`大模型看图建议（${activeAgentReviews.length} 个模型 · 点开看详细）`, `LLM Visual Reviews (${activeAgentReviews.length} model(s))`)}
                                    </span>
                                    {activeAgentReviews.map((lr, idx) => (
                                      <details key={`${lr.id ?? lr.model}-${idx}`} className={`detail-llm-dropdown v-${lr.verdict || 'pending'}`}>
                                        <summary>
                                          <span className="review-model-badge">✦ {lr.model}</span>
                                          <span className="detail-llm-verdict">{formatVerdict(lr.verdict)}</span>
                                        </summary>
                                        <div className="detail-llm-body">
                                          <small>
                                            {lr.source} · {new Date(lr.created_at).toLocaleString()}
                                            {lr.saw_images ? ` · ${t('已看图', 'Viewed')}` : ''}
                                          </small>
                                          {lr.recommendation && (
                                            <p>
                                              <b>{t('建议', 'Recommendation')}：</b>
                                              {lr.recommendation}
                                            </p>
                                          )}
                                          {lr.observation && <p>{lr.observation}</p>}
                                          {lr.score_review && (
                                            <p>
                                              <b>{t('评分复核', 'Score check')}：</b>
                                              {lr.score_review}
                                            </p>
                                          )}
                                          {lr.conflicts && (
                                            <p>
                                              <b>{t('模型分歧', 'Conflicts')}：</b>
                                              {lr.conflicts}
                                            </p>
                                          )}
                                          {lr.evidence_scope && (
                                            <small>
                                              {t('证据范围', 'Scope')}：{lr.evidence_scope}
                                              {lr.confidence && lr.confidence !== 'unknown' ? ` · ${t('置信度', 'Confidence')}：${lr.confidence}` : ''}
                                            </small>
                                          )}
                                        </div>
                                      </details>
                                    ))}
                                  </div>
                                )}
                                {activeHumanReviews.length > 0 && (
                                  <div className="detail-llm-section">
                                    <span className="detail-llm-heading">
                                      {t(`人工核查（${activeHumanReviews.length} 条 · 点开看详细）`, `Human Reviews (${activeHumanReviews.length})`)}
                                    </span>
                                    {activeHumanReviews.map((hr, idx) => {
                                      const author = humanReviewAuthor(hr, t('本机用户', 'Local User'));
                                      const purposeLabel = hr.review_purpose === 'spot_check' ? t('人工抽查', 'Spot Check') : t('人工核查', 'Human Review');
                                      const rawSource = hr.source || author;
                                      return (
                                        <details key={`human-${hr.id ?? author}-${idx}`} className={`detail-llm-dropdown detail-human-dropdown v-${hr.verdict || 'pending'}`}>
                                          <summary title={rawSource}>
                                            <span className="review-human-badge">{purposeLabel}</span>
                                            <span className="review-human-author">{author}</span>
                                            <span className="detail-llm-verdict">{formatVerdict(hr.verdict, '已核查', 'Checked')}</span>
                                          </summary>
                                          <div className="detail-llm-body">
                                            <small>
                                              {rawSource}
                                              {hr.reviewer_id ? ` · ${hr.reviewer_id}` : ''} · {new Date(hr.created_at).toLocaleString()}
                                              {hr.saw_images ? ` · ${t('已看图', 'Viewed')}` : ''}
                                            </small>
                                            {hr.observation && <p>{hr.observation}</p>}
                                            {hr.evidence_scope && (
                                              <p>
                                                <b>{t('查看范围', 'Scope')}：</b>
                                                {hr.evidence_scope}
                                              </p>
                                            )}
                                            {hr.confidence && hr.confidence !== 'unknown' && (
                                              <small>
                                                {t('置信度', 'Confidence')}：{hr.confidence}
                                              </small>
                                            )}
                                            {hr.recommendation && (
                                              <p>
                                                <b>{t('备注', 'Note')}：</b>
                                                {hr.recommendation}
                                              </p>
                                            )}
                                          </div>
                                        </details>
                                      );
                                    })}
                                  </div>
                                )}
                                {activeEvidence.map((a) => (
                                  <details className="detail-llm-dropdown" key={a.id}>
                                    <summary>
                                      <span className="review-model-badge">{formatModelName(a.model_id, a.provenance?.size)}</span>
                                      <span className="detail-llm-verdict">{t('文字点评（点开看详细）', 'Critique')}</span>
                                    </summary>
                                    <div className="detail-llm-body">
                                      <p>{a.evidence.text}</p>
                                    </div>
                                  </details>
                                ))}
                                {!active.assessments?.length && !activeAgentReviews.length && !activeHumanReviews.length && (
                                  <div className="not-reviewed">
                                    <Sparkles size={16} />
                                    <p>
                                      {t('尚未运行评审', 'Not yet evaluated')}
                                      <small>{t('点击上方快捷按钮，或切到“深度复核”记录人工核查与看图点评。', 'Run models above or open Review tab for Qwen / Agent critique.')}</small>
                                    </p>
                                  </div>
                                )}
                              </>
                            );
                          })()}
                        </div>
                        <div className="tag-editor">
                          <label htmlFor="detail-tag-input">{t('人工标签（回车保存）', 'Manual Tags (Enter to save)')}</label>
                          <div className="tag-input-row">
                            <input
                              id="detail-tag-input"
                              placeholder={t('逗号分隔，例如：待复核，旅拍', 'Comma separated, e.g. hero, travel')}
                              value={tagDraft}
                              onChange={(e) => setTagDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void saveTags();
                                }
                              }}
                            />
                            <button className="secondary" onClick={() => void saveTags()}>
                              {t('保存', 'Save')}
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    {detailTab === 'review' && (
                      <div className="detail-tab-panel">
                        <HumanReviewPanel key={'human-' + active.id} imageId={active.id} name={active.name} batchId={activeBatchId ?? undefined} defaultOpen onChanged={refreshTasks} />
                        <QwenReviewPanel key={'qwen-' + active.id} imageIds={[active.id]} batchId={activeBatchId ?? undefined} onChanged={refreshTasks} />
                        <ReviewRequestPanel key={'agent-' + active.id + ':' + (activeBatchId ?? '')} imageIds={[active.id]} batchId={activeBatchId ?? undefined} onChanged={() => { void refreshTasks(); void refreshRecentBatches(); }} />
                      </div>
                    )}

                    {detailTab === 'crop' && (
                      <div className="detail-tab-panel">
                        {active.parent_id && (
                          <button className="secondary full" onClick={() => void loadDetail(active.parent_id!)}>
                            <ArrowLeft size={14} />
                            {active.metadata_json?.rendition_kind === 'standardized' ? t('查看源文件', 'Open Original') : t('返回评测原图', 'Back to Parent')}
                          </button>
                        )}
                        {(!active.parent_id || active.metadata_json?.rendition_kind === 'standardized') && (
                          <button className="secondary full prepare-detail" onClick={() => setPreparationIds([active.id])}>
                            <Settings2 size={14} />
                            {t('方向、扫描边框与版本整理', 'Orientation, Borders & Versions')}
                          </button>
                        )}
                        <CropEditor
                          key={'crop-' + active.id}
                          asset={active}
                          usageMode={usageMode}
                          models={models}
                          defaultOpen
                          onNotify={(message, tone = 'error') => notify(message, tone)}
                          onRun={startPlan}
                          onReload={() => setDetailRevision((value) => value + 1)}
                          onSelect={(id) => void loadDetail(id)}
                        />
                        <ContentLinks key={'content-' + active.id} imageId={active.id} />
                      </div>
                    )}

                    <div className="detail-footer">
                      <p className="detail-shortcuts">
                        <kbd>←</kbd>
                        <kbd>→</kbd> {t('切图', 'Nav')} <span>·</span> <kbd>F</kbd> 1:1 <span>·</span> <kbd>Space</kbd> {t('保留', 'Keep')} <span>·</span> <kbd>X</kbd>{' '}
                        {t('勾选', 'Select')} <span>·</span> <kbd>Esc</kbd> {t('关闭', 'Close')}
                      </p>
                      <button className="text-btn detail-remove danger-text" onClick={() => setRemoveAssetIds([active.id])}>
                        <Trash2 size={13} />
                        {t('从照片库移除', 'Remove from Library')}
                      </button>
                      <p className="source-note">
                        <ShieldCheck size={13} />
                        {t('模型分数仅供参考，最终决定权在你。', 'Model scores are advisory; final selection is always yours.')}
                      </p>
                    </div>
                  </aside>
                )}
              </div>

              {selected.size > 0 && (
                <div className="selection-dock" role="region" aria-label={t('批量操作栏', 'Batch actions')}>
                  <div className="dock-summary">
                    <span className="dock-count tabular">
                      <CheckCheck size={15} />
                      {t('已勾选', 'Checked')} <b>{selected.size}</b> {t('张（不影响★保留）', '')}
                    </span>
                    <button type="button" className="dock-link" onClick={toggleCurrentPage}>
                      {allCurrentPageSelected ? t('取消本页', 'Unselect Page') : t('全选本页', 'Select Page')}
                    </button>
                    <button type="button" className="dock-link" onClick={() => setSelected(new Set())}>
                      {t('取消全选', 'Deselect All')}
                    </button>
                  </div>
                  <div className="dock-actions">
                    {selected.size >= 2 && selected.size <= 4 && (
                      <button type="button" className="secondary" disabled={compareLoading} onClick={() => void openCompare()}>
                        {compareLoading ? <LoaderCircle className="spin" size={14} /> : <Columns2 size={14} />}
                        <span>{t('并排对比', 'Compare')}</span>
                      </button>
                    )}
                    {usageMode !== 'external' && (
                      <button type="button" className="secondary" onClick={() => setAgentReviewIds([...selected])}>
                        <Bot size={14} />
                        <span>{selected.size > 1 ? t(`Agent 批量看图`, `Agent Review`) : t(`Agent 看图`, `Agent Review`)}</span>
                      </button>
                    )}
                    {usageMode !== 'external' && (
                      <button type="button" className="secondary" onClick={() => setQwenIds([...selected])}>
                        <Sparkles size={14} />
                        <span>{t('Qwen点评', 'Qwen')}</span>
                      </button>
                    )}
                    <button type="button" className="secondary" onClick={() => setPreparationIds([...selected])}>
                      <Settings2 size={14} />
                      <span>{t('输入整理', 'Prepare')}</span>
                    </button>
                    <button type="button" className="secondary" onClick={() => openReport([...selected])}>
                      <ArrowDownToLine size={14} />
                      <span>{t('导出', 'Export')}</span>
                    </button>
                    {usageMode !== 'external' && (
                      <button type="button" className="secondary" onClick={() => openComposer(preset, [...selected])}>
                        <span>{t('更多选项…', 'More…')}</span>
                      </button>
                    )}
                    <button type="button" className="secondary danger-text" onClick={() => setRemoveAssetIds([...selected])}>
                      <Trash2 size={14} />
                    </button>
                    {usageMode === 'external' ? (
                      <button type="button" className="primary" onClick={() => setAgentReviewIds([...selected])}>
                        <Bot size={14} />
                        {t(`请 Agent 看图 (${selected.size}张)`, `Agent Review (${selected.size})`)}
                      </button>
                    ) : (
                      <button type="button" className="primary" disabled={planBusy} onClick={() => void runQuickScore([...selected])}>
                        {planBusy ? <LoaderCircle size={14} className="spin" /> : <Zap size={14} />}
                        {t('快速评分', 'Quick Score')}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {compareAssets && (
                <CompareModal
                  items={compareAssets.map<CompareItem>((a) => ({
                      id: a.id,
                      name: a.name,
                      width: a.width,
                      height: a.height,
                      selected: a.selected,
                      scores: (a.model_scores ?? []).map((s) => ({ model_id: s.model_id, size: s.size, value: s.score })),
                    }))}
                  onToggleKeep={async (id) => {
                    const target = compareAssets.find((a) => a.id === id);
                    if (target) await keep(target);
                  }}
                  onClose={() => setCompareAssets(null)}
                />
              )}
            </>
          )}

          {page === 'jobs' && (
            <section className="jobs-list">
              {jobs.length === 0 ? (
                <div className="empty-section">
                  <Workflow size={35} />
                  <h2>{t('你的评审计划会出现在这里', 'Your review jobs will appear here')}</h2>
                  <p>{t('任务记录、异常与已完成结果会持久保存在本地。', 'Job logs, errors, and outputs are saved locally.')}</p>
                </div>
              ) : (
                jobs.map((job) => (
                  <article className="job-row" key={job.id}>
                    <span className={'job-icon ' + job.status}>
                      {job.status === 'running' ? <LoaderCircle size={20} className="spin" /> : job.status === 'completed' ? <Check size={20} /> : <Workflow size={20} />}
                    </span>
                    <div className="job-description">
                      <h3>{presets.find((p) => p[0] === job.name)?.[1] ?? job.name}</h3>
                      <p>
                        {new Date(job.created_at).toLocaleString()} · {job.active_node ?? `${Object.keys(job.outputs).length} ${t('项输出', 'outputs')}`}
                      </p>
                      {job.resume_unavailable_reason && <p title={job.resume_unavailable_reason}>{t('旧流程仅供查看，请选择照片新建任务。', 'Legacy job (read-only).')}</p>}
                      <TaskProgress progress={job.progress} />
                      {hasQwenReview(job) && (
                        <button className="text-btn" onClick={() => void openJobDetail(job.id)}>
                          {t('查看Qwen点评', 'View Qwen Critique')}
                        </button>
                      )}
                    </div>
                    <span className={'state-badge ' + job.status}>{statusLabel[job.status] ?? job.status}</span>
                    <span className="job-count tabular">{job.total ? `${job.completed}/${job.total}` : '—'}</span>
                    <div className="row-actions">
                      {['running', 'queued'].includes(job.status) && (
                        <button className="icon-btn" title={t('暂停任务', 'Pause')} aria-label={t('暂停任务', 'Pause')} onClick={() => control(job, 'pause')}>
                          <Pause size={16} />
                        </button>
                      )}
                      {!job.progress?.external && !job.resume_unavailable_reason && ['paused', 'failed', 'partial_failed'].includes(job.status) && (
                        <button className="icon-btn" title={t('继续或重试任务', 'Resume / Retry')} aria-label={t('继续或重试任务', 'Resume')} onClick={() => control(job, 'resume')}>
                          <Play size={16} />
                        </button>
                      )}
                      {['running', 'queued', 'paused', 'pausing', 'awaiting_agent', 'reviewing'].includes(job.status) && (
                        <button className="icon-btn" title={t('取消任务', 'Cancel')} aria-label={t('取消任务', 'Cancel')} onClick={() => setCancelJob(job)}>
                          <X size={16} />
                        </button>
                      )}
                      <button className="icon-btn" title={t('查看详情', 'Details')} aria-label={t('查看任务详情', 'Details')} onClick={() => void openJobDetail(job.id)}>
                        <ChevronRight size={18} />
                      </button>
                    </div>
                  </article>
                ))
              )}
            </section>
          )}

          {page === 'models' && (
            <>
              <SetupAdvice detailed refreshKey={adviceRevision} current={usageMode} modes={usageModes} busy={settingsBusy} onApply={applyUsageMode} />
              <UsageModes modes={usageModes} current={usageMode} busy={settingsBusy} onApply={applyUsageMode} />
              {skillSyncStatus && (
                <section className="skill-sync-card" aria-label={t('Agent 技能同步状态', 'Agent Skill Sync Status')}>
                  <div className="review-request-heading">
                    <div>
                      <h3>{t('Agent 技能同步状态（Frame → 本机 Agent）', 'Agent Skill Sync Status')}</h3>
                      <small>
                        {t(
                          '检测本机已安装 Agent 的 Frame 技能是否与项目最新版本一致；仅在你点击「同步」时更新 frame-review-* 技能目录，绝不修改任何 Agent 配置。',
                          'Checks whether installed Frame skills match this project version. Syncs only frame-review-* folders when you click Sync.',
                        )}
                      </small>
                    </div>
                    <button type="button" className="secondary" onClick={() => void refreshSkillSync()}>
                      <RefreshCw size={13} />
                      {t('重新检查', 'Recheck')}
                    </button>
                  </div>
                  <div className="skill-sync-list">
                    {(skillSyncStatus.targets ?? [])
                      .filter((tg: any) => tg.detected)
                      .map((tg: any) => {
                        const isBusy = skillSyncBusyId === tg.id;
                        return (
                          <div key={tg.id} className="skill-sync-row">
                            <div className="skill-sync-info">
                              <b>{tg.label}</b>
                              <span className={`state-badge ${tg.status === 'synced' ? 'completed' : tg.status === 'outdated' ? 'running' : ''}`}>
                                {tg.status === 'synced'
                                  ? t('已同步', 'Synced')
                                  : tg.status === 'outdated'
                                    ? t('有更新', 'Update Available')
                                    : t('未安装技能', 'Not Installed')}
                              </span>
                              <small>
                                {tg.status === 'synced'
                                  ? t(`全部 ${tg.total_skills} 个 Frame 技能均为最新`, `All ${tg.total_skills} Frame skills up to date`)
                                  : tg.status === 'outdated'
                                    ? t(
                                        `待更新：${[...(tg.outdated ?? []).map((x: any) => x.skill), ...(tg.missing ?? [])].join('、')}`,
                                        `Outdated: ${[...(tg.outdated ?? []).map((x: any) => x.skill), ...(tg.missing ?? [])].join(', ')}`,
                                      )
                                    : tg.skills_dir}
                              </small>
                            </div>
                            {tg.status !== 'synced' && (
                              <button
                                type="button"
                                className={tg.status === 'outdated' ? 'primary' : 'secondary'}
                                disabled={isBusy}
                                onClick={async () => {
                                  setSkillSyncBusyId(tg.id);
                                  try {
                                    const res = await api('/skills/sync', 'POST', { target_id: tg.id });
                                    setSkillSyncStatus(res.status);
                                    notify(t(`已将最新 Frame 技能同步到 ${tg.label}`, `Synced Frame skills to ${tg.label}`), 'success');
                                  } catch (e) {
                                    notify(errorMessage(e), 'error');
                                  } finally {
                                    setSkillSyncBusyId(null);
                                  }
                                }}
                              >
                                {isBusy ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}
                                {tg.status === 'outdated' ? t('同步更新', 'Sync Update') : t('安装技能', 'Install Skills')}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    {!(skillSyncStatus.targets ?? []).some((tg: any) => tg.detected) && (
                      <p className="modal-note">{t('本机暂未检测到常见 Agent 技能目录。', 'No standard local Agent skill folders detected.')}</p>
                    )}
                  </div>
                </section>
              )}
              {usageMode === 'local' && <HardwareSettings models={models} onChanged={refreshModels} />}
              {usageMode === 'external' ? (
                <p className="usage-guidance">{t('本模式不需要本地模型权重。可直接使用照片库、手动裁剪与报告功能。', 'No local model weights required in External Agent mode.')}</p>
              ) : (
                <>
                  <div className="model-download-bar">
                    <div className="model-download-source">
                      <label className="check-label">
                        <input type="checkbox" checked={downloadMirror} onChange={(e) => setDownloadMirror(e.target.checked)} />
                        <span>{t('使用国内镜像 hf-mirror.com 加速下载（推荐）', 'Use hf-mirror.com mirror')}</span>
                      </label>
                      <small>{t('程序绝不后台自动下载，仅在你点击下方按钮时显式下载到 runtime/models/。', 'Never auto-downloads; weights are downloaded only when you click below.')}</small>
                    </div>
                    {models.some((m) => (m.id === 'topiq_nr' || m.id === 'qrealign') && !m.files_ready) && (
                      <button
                        type="button"
                        className="primary"
                        disabled={anyModelDownloading}
                        onClick={() => {
                          for (const mid of ['topiq_nr', 'qrealign']) {
                            const info = models.find((m) => m.id === mid);
                            if (info && !info.files_ready) void startModelDownload(mid);
                          }
                        }}
                      >
                        <ArrowDownToLine size={14} />
                        {t('一键下载推荐快速评分组合（TOPIQ + QR Mini）', 'Download Recommended Quick Pair')}
                      </button>
                    )}
                  </div>
                  <div className="models-grid">
                    {models
                      .filter((model) => allowsModel(model.id))
                      .map((model) => {
                        const dl = modelDownloads[model.id];
                        const isDownloading = dl?.status === 'downloading' || dl?.status === 'cancelling';
                        return (
                          <article className="model-card" key={model.id}>
                            <div className="model-heading">
                              <span className="model-symbol">{model.id === 'framelite' ? <Crop size={20} /> : <Aperture size={20} />}</span>
                              <span className={model.verified ? 'state-badge completed' : model.files_ready ? 'state-badge completed' : 'state-badge'}>
                                {model.verified ? t('本机已验证', 'Verified') : model.files_ready ? t('文件已准备', 'Ready') : t('缺少文件', 'Missing')}
                              </span>
                            </div>
                            <h3>{model.label}</h3>
                            {model.id === 'qwen' ? (
                              <b className="model-badge-rec">{t('文字点评首推', 'Recommended Critique')}</b>
                            ) : model.id === 'qinsight' ? (
                              <b className="model-badge-opt">{t('可选补充诊断 · 通常更慢', 'Optional · Slower')}</b>
                            ) : null}
                            {model.available_sizes && (
                              <div className="local-models-strip">
                                {model.available_sizes.map((tier: any) => (
                                  <span key={tier.size} className={tier.ready ? 'readiness-pill ok' : 'readiness-pill warn'}>
                                    <i />
                                    {tier.label} · {tier.files_ready ? t('已下载', 'Installed') : t('未下载', 'Missing')}
                                  </span>
                                ))}
                              </div>
                            )}
                            <p>
                              {model.paths.map((p: string) => (
                                <code key={p}>{p}</code>
                              ))}
                            </p>
                            {model.missing.length > 0 && <div className="model-warning">{t('缺少：', 'Missing: ')}{model.missing.join('，')}</div>}
                            {model.missing_packages.length > 0 && <div className="model-warning">{t('依赖未齐：', 'Missing packages: ')}{model.missing_packages.join('，')}</div>}
                            {model.runtime_notes.map((n: string) => (
                              <div className="model-warning" key={n}>
                                {n}
                              </div>
                            ))}
                            {isDownloading && (
                              <div className="model-dl-progress">
                                <div className="model-dl-head tabular">
                                  <span>
                                    {t(`正在下载 (${dl.file_index}/${dl.file_total})`, `Downloading (${dl.file_index}/${dl.file_total})`)} · {dl.percent}%
                                  </span>
                                  <button type="button" className="text-btn danger-text" onClick={() => void cancelModelDownload(model.id)}>
                                    {t('取消', 'Cancel')}
                                  </button>
                                </div>
                                <div className="score-track">
                                  <i style={{ width: `${Math.max(2, dl.percent)}%` }} />
                                </div>
                                <small className="tabular">
                                  {dl.current_file}
                                  {dl.total_bytes > 0 ? ` · ${(dl.downloaded_bytes / 1048576).toFixed(1)} / ${(dl.total_bytes / 1048576).toFixed(1)} MB` : ''}
                                </small>
                              </div>
                            )}
                            {dl?.status === 'failed' && dl.error && (
                              <div className="model-warning" role="alert">
                                {t('下载失败：', 'Download failed: ')}{dl.error}
                              </div>
                            )}
                            {!model.files_ready && !isDownloading && model.download_size_hint && (
                              <button
                                type="button"
                                className="secondary model-dl-btn"
                                onClick={() => void startModelDownload(model.id)}
                              >
                                <ArrowDownToLine size={14} />
                                {dl?.status === 'failed'
                                  ? t(`重试下载（${model.download_size_hint}）`, `Retry Download (${model.download_size_hint})`)
                                  : t(`手动下载此模型（${model.download_size_hint}）`, `Download Weights (${model.download_size_hint})`)}
                              </button>
                            )}
                            <small>{model.verification?.message ?? t('运行时按任务加载，当前未启用的模型不占显存。', 'Loaded on demand; idle models use no VRAM.')}</small>
                          </article>
                        );
                      })}
                  </div>
                </>
              )}
              {usageMode === 'local' && (
                <section className="settings-panel">
                  <h2>
                    <Settings2 size={18} />
                    {t('本地运行设置', 'Local Runtime Settings')}
                  </h2>
                  <p>
                    {t(
                      `运行中的任务请先暂停。当前实际设备：${settings.effective_device ?? settings.device ?? 'cuda'}。`,
                      `Pause active jobs before changing runtime. Effective device: ${settings.effective_device ?? settings.device ?? 'cuda'}.`,
                    )}
                  </p>
                  <div className="settings-form">
                    <label className="wide">
                      {t('默认「快速评分」审美模型（配置一次后，主界面一键开跑）', 'Default Quick-Score Aesthetic Models')}
                      <div className="aesthetic-model-grid">
                        {(['qrealign', 'aesthetic_predictor'] as const).map((mid) => {
                          const currentList: string[] = settings.default_quick_aesthetic_models ?? ['qrealign'];
                          const checked = currentList.includes(mid);
                          const isReady = mid === 'qrealign' ? qrAnyTierReady : apReady;
                          return (
                            <label key={mid} className={`aesthetic-option-card ${checked ? 'selected' : ''} ${!isReady ? 'is-missing' : ''}`}>
                              <div className="aesthetic-option-top">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={!isReady && !checked}
                                  onChange={() => {
                                    if (checked && currentList.length === 1) return;
                                    const next = checked ? currentList.filter((x) => x !== mid) : [...currentList, mid];
                                    setSettings({ ...settings, default_quick_aesthetic_models: next });
                                    setAestheticModels(next as AestheticId[]);
                                  }}
                                />
                                <span>{mid === 'qrealign' ? 'Q-ReAlign' : 'Aesthetic Predictor V2.5'}</span>
                                <span className={isReady ? 'readiness-pill ok' : 'readiness-pill warn'}>
                                  <i />
                                  {isReady ? t('已安装', 'Ready') : t('未下载', 'Missing')}
                                </span>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    </label>
                    <label>
                      {t('默认 Q-ReAlign 档位', 'Default Q-ReAlign Tier')}
                      <select
                        value={settings.default_quick_qrealign_size ?? 'mini'}
                        onChange={(e) => {
                          const val = e.target.value as 'mini' | 'lite' | 'pro';
                          setSettings({ ...settings, default_quick_qrealign_size: val });
                          setQSize(val);
                        }}
                      >
                        {qrealignTiers.map((tier) => (
                          <option key={tier.size} value={tier.size} disabled={!tier.files_ready}>
                            {tier.label} {tier.files_ready ? t('（本机已安装）', '(Installed)') : t('（未下载 · 不可选）', '(Missing)')}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {t('本地模式设备', 'Compute Device')}
                      <select disabled={usageMode !== 'local'} value={settings.device ?? 'cuda'} onChange={(e) => setSettings({ ...settings, device: e.target.value })}>
                        <option value="cuda">NVIDIA CUDA</option>
                        <option value="cpu">{t('CPU（较慢）', 'CPU (slower)')}</option>
                      </select>
                    </label>
                    <label className="wide">
                      llama-server.exe {t('路径', 'Path')}
                      <input
                        disabled={usageMode !== 'local'}
                        value={settings.llama_executable ?? ''}
                        onChange={(e) => setSettings({ ...settings, llama_executable: e.target.value })}
                        placeholder={t('支持多模态的本地 llama.cpp 服务程序', 'Multimodal llama.cpp server binary path')}
                      />
                    </label>
                    {[
                      ['qwen', t('Qwen GPU 层数', 'Qwen GPU Layers')],
                      ['qinsight', t('Q-Insight GPU 层数', 'Q-Insight GPU Layers')],
                    ].map(([id, label]) => {
                      const rawLayers = settings.gguf_model_profiles?.[id]?.gpu_layers ?? settings.gguf_gpu_layers ?? 24;
                      const isAuto = rawLayers === 'auto';
                      return (
                        <label key={id}>
                          <span>
                            {label} {isAuto ? t('（自动分配）', '(auto)') : ''}
                          </span>
                          <input
                            type="number"
                            min="0"
                            max="999"
                            step="1"
                            placeholder={isAuto ? 'auto' : undefined}
                            disabled={usageMode !== 'local' || settings.hardware_auto_enabled}
                            value={isAuto ? '' : rawLayers}
                            onChange={(e) => {
                              const raw = e.target.value.trim();
                              const nextVal = raw === '' ? 'auto' : Math.max(0, Math.min(999, Math.round(Number(raw))));
                              if (nextVal !== 'auto' && !Number.isFinite(nextVal)) return;
                              setSettings({
                                ...settings,
                                gguf_model_profiles: {
                                  ...settings.gguf_model_profiles,
                                  [id]: { ...settings.gguf_model_profiles?.[id], gpu_layers: nextVal },
                                },
                              });
                            }}
                          />
                        </label>
                      );
                    })}
                    <label>
                      {t('模型保温（秒，0 为关闭）', 'Keep-Alive Idle (sec)')}
                      <input
                        type="number"
                        min="0"
                        max="300"
                        step="1"
                        disabled={usageMode !== 'local'}
                        value={settings.gguf_idle_seconds ?? 0}
                        onChange={(e) => setSettings({ ...settings, gguf_idle_seconds: Math.round(Number(e.target.value) || 0) })}
                      />
                    </label>
                    <label>
                      {t('GGUF 上下文', 'GGUF Context')}
                      <input
                        type="number"
                        min="512"
                        max="32768"
                        step="512"
                        disabled={usageMode !== 'local'}
                        value={settings.gguf_context ?? 4096}
                        onChange={(e) => setSettings({ ...settings, gguf_context: Math.round(Number(e.target.value) || 4096) })}
                      />
                    </label>
                  </div>
                  <button className="primary" disabled={settingsBusy} onClick={saveSettings}>
                    {settingsBusy ? t('正在保存…', 'Saving…') : t('保存运行设置', 'Save Settings')}
                  </button>
                </section>
              )}
            </>
          )}

          {page === 'exports' && (
            <BatchBrowser
              onNotify={notify}
              onChanged={handleBatchesChanged}
              initialId={focusBatchId}
              initialOnlyMissing={focusBatchOnlyMissing}
              usageMode={usageMode}
              onScopeBatchChange={handleScopeBatchChange}
              onBatchListLoaded={handleBatchListLoaded}
            />
          )}
        </div>

        <footer className="footer">
          <span>
            <ShieldCheck size={13} />
            {t('原图只读 · 模型按需加载 · 结果保存在本地', 'Read-only originals · On-demand models · Local storage')}
          </span>
          <span>
            {t('先观察，再决定。', 'Observe first, decide last.')} <span className="footer-dot">✦</span>
          </span>
        </footer>
      </main>

      <input
        ref={uploadRef}
        type="file"
        accept=".jpg,.jpeg,.png,.tif,.tiff"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) importFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {reportIds && (
        <Modal title={t('导出照片评审选片表', 'Export Review Sheet')} onClose={() => setReportIds(null)}>
          <p className="modal-note">
            {t(
              `已选 ${reportIds.length} 张图片。只导出所选批次明确使用的结果，不重跑模型。`,
              `${reportIds.length} photos selected. Exports only explicit batch results without re-running models.`,
            )}
          </p>
          <label className="field-label">
            {t('结果批次', 'Result Batch')}
            <select value={reportBatchId} onChange={(e) => setReportBatchId(e.target.value)}>
              <option value="">{t('请选择要导出的批次', 'Select a batch')}</option>
              <option value="new">{t('新建仅照片报告（不带其他批次评分）', 'New photo-only sheet (no prior batch scores)')}</option>
              {batchChoices.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}（{b.images} {t('张', 'imgs')}）
                </option>
              ))}
            </select>
          </label>
          <label className="field-label">
            {t('保存位置', 'Output Location')}
            <select value={reportLocation} onChange={(e) => setReportLocation(e.target.value)}>
              <option value="source">{t('原照片所在文件夹', 'Source Photo Folder')}</option>
              <option value="project">{t('项目的 outputs 文件夹', 'Project outputs/ Folder')}</option>
              <option value="custom">{t('指定文件夹', 'Custom Directory')}</option>
            </select>
          </label>
          {reportLocation === 'custom' && (
            <label className="field-label">
              {t('报告目录', 'Target Directory')}
              <input value={reportDirectory} onChange={(e) => setReportDirectory(e.target.value)} placeholder="D:\Photos\Reports" />
            </label>
          )}
          <label className="check-label">
            <input type="checkbox" checked={reportRelated} onChange={(e) => setReportRelated(e.target.checked)} />
            {t('包含本批次关联的实际图片版本，分别列行', 'Include related renditions in this batch as separate rows')}
          </label>
          {reportChecking && <p role="status">{t('正在检查批次和保存位置…', 'Validating batch & destination…')}</p>}
          {!reportChecking && reportPlan && reportCheck.error && (
            <p className="field-error" role="alert">
              {reportCheck.error}
            </p>
          )}
          <div className="modal-bottom">
            <button className="secondary" disabled={planBusy} onClick={() => setReportIds(null)}>
              {t('返回', 'Cancel')}
            </button>
            <button className="primary" disabled={planBusy || !reportPlan || reportChecking || Boolean(reportCheck.error)} onClick={exportReviewReport}>
              {planBusy ? <LoaderCircle size={16} className="spin" /> : <ArrowDownToLine size={16} />}
              {t('导出选片表', 'Export')}
            </button>
          </div>
        </Modal>
      )}

      {importOpen && (
        <Modal
          title={t('导入你的照片', 'Import Photos')}
          onClose={() => {
            if (!importBusy) setImportOpen(false);
          }}
        >
          <button className="upload-zone" disabled={importBusy} onClick={() => uploadRef.current?.click()}>
            <Upload size={28} />
            <b>{t('选择照片或截图', 'Select Photos or Screenshots')}</b>
            <span>{t('也可以直接拖入窗口 · 支持 JPG / PNG / TIFF', 'Or drag & drop anywhere · JPG / PNG / TIFF')}</span>
          </button>
          <div className="divider-text">{t('或从本机目录导入', 'Or scan a local directory')}</div>
          <label className="field-label" htmlFor="import-directory">
            {t('原图目录', 'Source Directory')}
          </label>
          <div className="import-directory-row">
            <input
              id="import-directory"
              placeholder="D:\Photos\2026Trip"
              value={directory}
              disabled={importBusy}
              onChange={(e) => {
                setDirectory(e.target.value);
                setImportError('');
                setImportResult(null);
              }}
            />
            <button className="secondary" disabled={importBusy} onClick={chooseFolder}>
              <FolderOpen size={16} />
              {t('浏览文件夹', 'Browse')}
            </button>
          </div>
          <p className="modal-note">{t('目录会递归扫描。支持 JPG、PNG 和单页 TIFF，原文件保持只读。', 'Scans recursively. Original files remain untouched.')}</p>
          {importBusy && (
            <p role="status" className="modal-note">
              {t('正在等待文件夹选择或处理导入…', 'Waiting for folder selection or importing…')}
            </p>
          )}
          {importError && (
            <p role="alert" className="field-error">
              {importError}
            </p>
          )}
          {importResult && importResult.skipped_count > 0 && (
            <details className="import-skipped" open>
              <summary>
                {t(`已导入 ${importResult.imported} 张，跳过 ${importResult.skipped_count} 项`, `Imported ${importResult.imported}, skipped ${importResult.skipped_count}`)}
              </summary>
              <ul>
                {importResult.skipped.map(({ name, reason }, index) => (
                  <li key={index}>
                    <b>{name}</b>
                    <span>{reason}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <button
            className="primary full"
            disabled={importBusy || !directory.trim()}
            onClick={() => {
              const trimmed = directory.trim();
              const folderLabel = trimmed.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || trimmed;
              void submitImport('/import/directory', { path: trimmed, recursive: true }, folderLabel);
            }}
          >
            {importBusy ? <LoaderCircle size={16} className="spin" /> : <FolderOpen size={16} />}
            {t('导入本地目录', 'Import Directory')}
          </button>
        </Modal>
      )}

      {composer && (
        <Modal title={t('开始评审', 'Configure Review Job')} className="composer-modal" onClose={closeComposer}>
          <div className="composer-intro">
            {activeBatchId && activeScope.kind === 'batch' && (
              <label className="check-label">
                <input type="checkbox" checked={appendToActiveBatch} onChange={(e) => setAppendToActiveBatch(e.target.checked)} />
                {t(`追加到当前项目「${activeScope.label}」（不新建碎片批次）`, `Append to active project "${activeScope.label}"`)}
              </label>
            )}
            {(!activeBatchId || !appendToActiveBatch) && (
              <label className="field-label">
                {t('新项目 / 批次名称', 'New Project / Batch Name')}
                <input value={batchName} maxLength={160} onChange={(e) => setBatchName(e.target.value)} placeholder={t('例如 2026胶卷 · 第一轮审片', 'e.g. Film Roll 01 · Pass 1')} />
              </label>
            )}
            <label className="check-label">
              <input type="checkbox" checked={inputPolicy === 'current'} onChange={(e) => setInputPolicy(e.target.checked ? 'current' : 'as_selected')} />
              {t('优先使用已确认的标准化输入', 'Prefer confirmed standardized copies')}
            </label>
            <div className="composer-badges">
              <span className="composer-pill">
                {composerIds.length} {t('张已选图片 · 建立独立批次', 'photos selected · isolated batch')}
              </span>
              <span className="composer-pill muted">{currentMode?.label ?? t('本地模型', 'Local')}</span>
            </div>
            {models.length > 0 && (
              <div className="local-models-strip" aria-label={t('本机已检测模型', 'Detected local models')}>
                {models
                  .filter((m) => allowsModel(m.id))
                  .map((m) => {
                    const ready = Boolean(m.files_ready && !m.missing_packages?.length && !m.runtime_notes?.length);
                    return (
                      <span key={m.id} className={ready ? 'readiness-pill ok' : 'readiness-pill warn'}>
                        <i />
                        {formatModelName(m.id, m.size, true)} {ready ? t('已就绪', 'Ready') : t('缺文件', 'Missing')}
                      </span>
                    );
                  })}
              </div>
            )}
          </div>

          {showAestheticOptions && (
            <div className="composer-model-box">
              <strong>{t('审美评分模型（可单选或同时启用双模型对比，分数分开展示不平均）', 'Aesthetic Models (select one or BOTH for side-by-side comparison)')}</strong>
              <div className="aesthetic-model-grid">
                <label className={`aesthetic-option-card ${aestheticModels.includes('qrealign') ? 'selected' : ''} ${!qrAnyTierReady ? 'is-missing' : ''}`}>
                  <div className="aesthetic-option-top">
                    <input
                      type="checkbox"
                      checked={aestheticModels.includes('qrealign')}
                      disabled={!qrAnyTierReady && !aestheticModels.includes('qrealign')}
                      onChange={() => toggleAestheticChoice('qrealign')}
                    />
                    <span>Q-ReAlign</span>
                    <span className={qrSelectedTierReady ? 'readiness-pill ok' : 'readiness-pill warn'}>
                      <i />
                      {qrSelectedTierReady ? t('已安装', 'Ready') : t('未下载', 'Missing')}
                    </span>
                    {!qrAnyTierReady && (
                      <button
                        type="button"
                        className="text-btn"
                        onClick={(e) => {
                          e.preventDefault();
                          closeComposer();
                          setPage('models');
                        }}
                      >
                        {t('去下载 →', 'Download →')}
                      </button>
                    )}
                  </div>
                  <small>{t('多模态审美评分，支持 Mini / Lite / Pro 档位切换。', 'Multimodal aesthetic scorer with Mini / Lite / Pro tiers.')}</small>
                </label>

                <label className={`aesthetic-option-card ${aestheticModels.includes('aesthetic_predictor') ? 'selected' : ''} ${!apReady ? 'is-missing' : ''}`}>
                  <div className="aesthetic-option-top">
                    <input
                      type="checkbox"
                      checked={aestheticModels.includes('aesthetic_predictor')}
                      disabled={!apReady && !aestheticModels.includes('aesthetic_predictor')}
                      onChange={() => toggleAestheticChoice('aesthetic_predictor')}
                    />
                    <span>Aesthetic Predictor V2.5</span>
                    <span className={apReady ? 'readiness-pill ok' : 'readiness-pill warn'}>
                      <i />
                      {apReady ? t('已安装', 'Ready') : t('未下载', 'Missing')}
                    </span>
                    {!apReady && (
                      <button
                        type="button"
                        className="text-btn"
                        onClick={(e) => {
                          e.preventDefault();
                          closeComposer();
                          setPage('models');
                        }}
                      >
                        {t('去下载 →', 'Download →')}
                      </button>
                    )}
                  </div>
                  <small>{t('SigLIP 审美预测器（原始 1–10 分，显示 ×10）。', 'SigLIP aesthetic scorer (1–10 raw, displayed ×10).')}</small>
                </label>
              </div>

              {aestheticModels.includes('qrealign') && (
                <div className="tier-picker" role="group" aria-label={t('Q-ReAlign 档位选择', 'Q-ReAlign Tier')}>
                  <span>{t('Q-ReAlign 档位：', 'Q-ReAlign Tier:')}</span>
                  {qrealignTiers.map((tier) => (
                    <button
                      key={tier.size}
                      type="button"
                      className={`tier-chip ${qSize === tier.size ? 'active' : ''} ${tier.ready ? 'ready' : ''}`}
                      disabled={!tier.files_ready || (usageMode === 'cpu' && tier.size !== 'mini')}
                      onClick={() => changeQSize(tier.size)}
                      title={tier.files_ready ? t('本机权重已就绪', 'Local weights installed') : t('本机未下载此档位权重，不可选', 'Weights not installed locally')}
                    >
                      <i className="dot" />
                      {tier.label}
                      <small>{tier.files_ready ? t('已装', 'OK') : t('未装', 'N/A')}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="composer-mode-switch">
            <button type="button" className={composerMode === 'simple' ? 'active' : ''} aria-pressed={composerMode === 'simple'} onClick={() => setComposerMode('simple')}>
              {t('快速开始', 'Quick Presets')}
            </button>
            <button type="button" className={composerMode === 'advanced' ? 'active' : ''} aria-pressed={composerMode === 'advanced'} onClick={() => setComposerMode('advanced')}>
              {t('高级自定义', 'Custom Pipeline')}
            </button>
          </div>

          {composerMode === 'simple' ? (
            <div className="quick-presets-wrap">
              <div className="quick-presets">
                {quickPresets
                  .filter(([id]) => allowsPreset(id))
                  .map(([id, label, description]) => (
                    <button
                      type="button"
                      key={id}
                      className={preset === id ? 'quick-preset active' : 'quick-preset'}
                      aria-pressed={preset === id}
                      onClick={() => applyPreset(id)}
                    >
                      <b>{label}</b>
                      <span>{description}</span>
                    </button>
                  ))}
              </div>
              <div className="quick-summary-bar">
                <p className="quick-summary">
                  {t(
                    `将处理 ${composerIds.length} 张照片 · ${presetLoading ? '正在加载流程…' : `当前流程 ${nodes.length} 个节点`}`,
                    `${composerIds.length} photos · ${presetLoading ? 'Loading…' : `${nodes.length} nodes`}`,
                  )}
                </p>
                {composerModelReadiness.length > 0 && (
                  <div className="readiness-pills">
                    {composerModelReadiness.map((m) => (
                      <span key={m.id} className={m.ready ? 'readiness-pill ok' : 'readiness-pill warn'}>
                        <i />
                        {m.label} {m.ready ? t('就绪', 'Ready') : t('未就绪', 'Missing')}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="composer-controls">
                <label>
                  {t('快捷预设', 'Preset')}
                  <select value={preset} onChange={(e) => applyPreset(e.target.value)}>
                    {presets
                      .filter(([id]) => allowsPreset(id))
                      .map(([id, label]) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              <div className="node-list">
                {nodes.map((node, index) => {
                  const def = catalog.find((n) => n.type === node.type);
                  return (
                    <div className="node-editor" key={node.id}>
                      <div className="node-heading">
                        <span className="node-index">{String(index + 1).padStart(2, '0')}</span>
                        <div>
                          <b>{def?.label ?? node.type}</b>
                          <small>{def?.model ? formatModelName(def.model, node.params?.size) : t('本地处理 · 无模型', 'Local · No model')}</small>
                        </div>
                        <button className="icon-btn" title={t('移除此节点', 'Remove node')} aria-label={t('移除此节点', 'Remove node')} onClick={() => setNodes(nodes.filter((n) => n.id !== node.id))}>
                          <Trash2 size={15} />
                        </button>
                      </div>
                      <div className="node-inputs">
                        {Object.entries(node.inputs).map(([port, ref]) => (
                          <label key={port}>
                            {port === 'images' ? t('图片来源', 'Images') : port === 'boxes' ? t('裁剪框来源', 'Boxes') : t('评分来源', 'Scores')}
                            <select
                              value={ref}
                              onChange={(e) =>
                                setNodes(nodes.map((n) => (n.id === node.id ? { ...n, inputs: { ...n.inputs, [port]: e.target.value } } : n)))
                              }
                            >
                              {inputOptions(def?.inputs[port])
                                .filter((r) => !r.startsWith(node.id + '.'))
                                .map((r) => (
                                  <option key={r} value={r}>
                                    {r === 'input.images' ? t('本次选中图片', 'Selected Images') : r === 'input.boxes' ? t('指定人工框', 'Manual Boxes') : r}
                                  </option>
                                ))}
                            </select>
                          </label>
                        ))}
                      </div>
                      {node.type === 'export_report' && (
                        <label className="node-param">
                          {t('报告位置', 'Location')}
                          <select
                            value={node.params.location ?? 'project'}
                            onChange={(e) =>
                              setNodes(nodes.map((n) => (n.id === node.id ? { ...n, params: { ...n.params, location: e.target.value } } : n)))
                            }
                          >
                            <option value="project">{t('项目 outputs', 'Project outputs')}</option>
                            <option value="source">{t('原照片文件夹', 'Source folder')}</option>
                            <option value="custom">{t('指定目录', 'Custom')}</option>
                          </select>
                        </label>
                      )}
                      {node.type === 'export_report' && node.params.location === 'custom' && (
                        <label className="node-param">
                          {t('报告目录', 'Directory')}
                          <input
                            value={node.params.destination ?? ''}
                            onChange={(e) =>
                              setNodes(nodes.map((n) => (n.id === node.id ? { ...n, params: { ...n.params, destination: e.target.value } } : n)))
                            }
                          />
                        </label>
                      )}
                      {node.type === 'export_crops' && (
                        <label className="node-param">
                          {t('目标目录', 'Destination')}
                          <input
                            value={node.params.destination ?? ''}
                            onChange={(e) =>
                              setNodes(nodes.map((n) => (n.id === node.id ? { ...n, params: { ...n.params, destination: e.target.value } } : n)))
                            }
                            placeholder={t('明确的新导出目录', 'Explicit new export directory')}
                          />
                        </label>
                      )}
                      {['crop_aesthetic_recheck', 'crop_predictor_recheck'].includes(node.type) && (
                        <label className="check-label">
                          <input
                            type="checkbox"
                            checked={Boolean(node.params.compare_original)}
                            onChange={(e) =>
                              setNodes(
                                nodes.map((n) => (n.id === node.id ? { ...n, params: { ...n.params, compare_original: e.target.checked } } : n)),
                              )
                            }
                          />
                          {t('与原图比较，缺基线时才补算', 'Compare with original (compute baseline if missing)')}
                        </label>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="add-node">
                <Plus size={16} />
                <select value="" disabled={presetLoading} onChange={(e) => addNode(e.target.value)}>
                  <option value="" disabled>
                    {t('添加一个独立节点…', 'Add a node…')}
                  </option>
                  {visibleCatalog.map((n) => (
                    <option key={n.type} value={n.type}>
                      {n.label} · {n.model ?? t('无模型', 'No model')}
                    </option>
                  ))}
                </select>
              </div>
              <button
                className="text-btn"
                disabled={presetLoading}
                onClick={() => {
                  setJsonError('');
                  setJsonDraft(JSON.stringify(nodes, null, 2));
                  setAdvanced(!advanced);
                }}
              >
                {advanced ? t('收起', 'Hide') : t('查看', 'Inspect')} {t('结构化计划', 'JSON Plan')} <ChevronDown size={13} className={advanced ? 'chevron-rotated' : ''} />
              </button>
              {advanced && (
                <textarea
                  className="json-editor"
                  aria-label={t('结构化节点计划', 'Structured JSON Plan')}
                  rows={12}
                  value={jsonDraft}
                  aria-invalid={Boolean(jsonError)}
                  onChange={(e) => {
                    setJsonDraft(e.target.value);
                    setJsonError('');
                  }}
                />
              )}
              {jsonError && advanced && (
                <p className="field-error" role="alert">
                  {jsonError}
                </p>
              )}
            </>
          )}

          {!presetLoading && (
            <CachePolicySelect
              value={cachePolicy}
              onChange={(value) => {
                setCachePolicy(value);
                setNodes((previous) => previous.map((n) => (catalog.find((c) => c.type === n.type)?.model ? { ...n, cache_policy: value } : n)));
              }}
            />
          )}
          <label className="check-label">
            <input type="checkbox" checked={autoReport} disabled={nodes.some((n) => n.type === 'export_report')} onChange={(e) => setAutoReport(e.target.checked)} />
            {t('完成后自动导出选片表到原照片目录', 'Auto-export review sheet to source folder on completion')}
          </label>
          <div className="modal-bottom">
            <span>
              <ShieldCheck size={14} />
              {t('保留原图 · 不自动增加评分', 'Originals preserved · Explicit nodes only')}
            </span>
            <button className="primary" disabled={planBusy || presetLoading || !nodes.length} onClick={submitComposer}>
              {planBusy ? <LoaderCircle size={16} className="spin" /> : <Play size={15} />}
              {t('校验并运行', 'Validate & Run')}
            </button>
          </div>
        </Modal>
      )}

      {preparationIds && (
        <Modal title={t('输入整理 · 方向与有效区域', 'Input Preparation · Orientation & Borders')} className="preparation-modal" onClose={() => setPreparationIds(null)}>
          <PreparationPanel
            imageIds={preparationIds}
            onNotify={notify}
            onApplied={() => {
              setPreparationIds(null);
              setLibraryView('prepared');
              setSelected(new Set());
              closeDetail(false);
              setOffset(0);
              refresh();
              notify(t('评测副本已生成；不确定项已标记，尚未重新评分', 'Standardized copies created.'), 'success');
            }}
            onOpen={(id) => {
              setPreparationIds(null);
              setLibraryView('prepared');
              setSelected(new Set());
              void loadDetail(id);
            }}
          />
        </Modal>
      )}

      {qwenIds && (
        <Modal title={t('所选照片 · Qwen点评', 'Selected Photos · Qwen Critique')} onClose={() => setQwenIds(null)}>
          <p className="modal-note">
            {t(
              `本次已选 ${qwenIds.length} 个图片版本${activeScope.kind === 'batch' ? `，结果追加到当前项目「${activeScope.label}」` : ''}。`,
              `${qwenIds.length} selected photo versions will be critiqued.`,
            )}
          </p>
          <QwenReviewPanel imageIds={qwenIds} batchId={activeBatchId ?? undefined} defaultEnabled onChanged={refreshTasks} />
        </Modal>
      )}

      {agentReviewIds && (
        <Modal
          title={
            agentReviewIds.length > 1
              ? t(`请 Agent 批量看图 · ${agentReviewIds.length} 张`, `Batch Agent Visual Review · ${agentReviewIds.length} photos`)
              : t(`请 Agent 看图复核 · 1 张`, `Agent Visual Review · 1 photo`)
          }
          className="composer-modal"
          onClose={() => setAgentReviewIds(null)}
        >
          <p className="modal-note">
            {t(
              `将这 ${agentReviewIds.length} 张照片打包成 1 条复核请求${activeScope.kind === 'batch' ? `并归入当前项目「${activeScope.label}」` : '并自动建批'}；Agent 会按每包 4–6 张逐张看图并实时回传进度与结论（不重跑本地模型）。`,
              `Packs all ${agentReviewIds.length} photos into 1 review request; the Agent inspects 4–6 per pack and streams progress live.`,
            )}
          </p>
          <ReviewRequestPanel
            imageIds={agentReviewIds}
            batchId={activeBatchId ?? undefined}
            defaultOpenSetup
            onChanged={() => {
              void refreshTasks();
              void refreshRecentBatches();
            }}
          />
        </Modal>
      )}

      {jobDetail && (
        <Modal title={t('任务运行详情', 'Job Details')} onClose={() => setJobDetail(null)}>
          <div className="detail-job-header">
            <b>{presets.find((p) => p[0] === jobDetail.name)?.[1] ?? jobDetail.name}</b>
            <span className={'state-badge ' + jobDetail.status}>{statusLabel[jobDetail.status] ?? jobDetail.status}</span>
          </div>
          <TaskProgress progress={jobDetail.progress} />
          <div className="action-row job-detail-actions">
            {['running', 'queued'].includes(jobDetail.status) && (
              <button className="secondary" onClick={() => control(jobDetail, 'pause')}>
                <Pause size={14} />
                {t('暂停任务', 'Pause')}
              </button>
            )}
            {!jobDetail.progress?.external && !jobDetail.resume_unavailable_reason && ['paused', 'failed', 'partial_failed'].includes(jobDetail.status) && (
              <button className="primary" onClick={() => control(jobDetail, 'resume')}>
                <Play size={14} />
                {t('继续 / 重试', 'Resume')}
              </button>
            )}
            {['running', 'queued', 'paused', 'pausing', 'awaiting_agent', 'reviewing'].includes(jobDetail.status) && (
              <button className="secondary danger-text" onClick={() => setCancelJob(jobDetail)}>
                <X size={14} />
                {t('取消任务', 'Cancel')}
              </button>
            )}
          </div>
          {hasQwenReview(jobDetail) && <QwenJobResults job={jobDetail} />}
          {jobDetail.progress?.external && jobDetail.batch_id && (
            <button
              className="primary full"
              onClick={() => {
                setFocusBatchId(jobDetail.batch_id!);
                setJobDetail(null);
                setPage('exports');
              }}
            >
              {t('查看复核进度、指令和点评', 'Open Batch Review & Progress')}
            </button>
          )}
          {jobDetail.batch_id && (
            <p className="modal-note">
              {t('所属批次：', 'Batch: ')}
              <button
                className="text-btn"
                onClick={() => {
                  setFocusBatchId(jobDetail.batch_id!);
                  setJobDetail(null);
                  setPage('exports');
                }}
              >
                {jobDetail.batch_id}
              </button>
            </p>
          )}
          {jobDetail.runs?.map((run) => (
            <div className="run-row" key={run.id}>
              <b>{run.node_id}</b>
              <span className={'state-badge ' + run.status}>{statusLabel[run.status] ?? run.status}</span>
              <small>{JSON.stringify(run.metrics, null, 2)}</small>
            </div>
          ))}
          {jobDetail.errors.map((error, i) => (
            <div className="error-block" key={i}>
              <b>{error.node_id}</b>
              <p>{error.message}</p>
            </div>
          ))}
          <button
            className="secondary full"
            onClick={async () => {
              try {
                const next = await api<Job>('/jobs/' + jobDetail.id);
                setJobDetail((current) => (current?.id === next.id ? next : current));
              } catch (e) {
                notify(errorMessage(e), 'error');
              }
            }}
          >
            {t('刷新详情', 'Refresh')}
          </button>
        </Modal>
      )}

      {deleteBatchPreview && (
        <Modal
          title={t(`删除审片项目`, `Delete Review Project`)}
          onClose={() => {
            if (!deleteBatchBusy) {
              setDeleteBatchPreview(null);
              setDeleteBatchError('');
            }
          }}
        >
          <ul style={{ margin: '0 0 12px', paddingLeft: 18 }}>
            {(deleteBatchPreview.batches ?? []).map((b: any) => (
              <li key={b.id}>
                <b>{b.name}</b>
                <small style={{ display: 'block', color: 'var(--ink-soft)' }}>{b.id}</small>
              </li>
            ))}
          </ul>
          <label className="check-label" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <input
              type="radio"
              name="sidebar-batch-delete-mode"
              checked={!deleteBatchReports}
              disabled={deleteBatchBusy}
              onChange={() => setDeleteBatchReports(false)}
            />
            {t('只移除项目记录，保留本地报告文件', 'Remove project record only, keep exported report files')}
          </label>
          <label className="check-label" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <input
              type="radio"
              name="sidebar-batch-delete-mode"
              checked={deleteBatchReports}
              disabled={deleteBatchBusy}
              onChange={() => setDeleteBatchReports(true)}
            />
            {t(
              `同时删除已登记的本地报告（${deleteBatchPreview.report_count ?? 0} 份）`,
              `Also delete registered local reports (${deleteBatchPreview.report_count ?? 0})`,
            )}
          </label>
          {(deleteBatchPreview.exclusive_asset_count ?? 0) > 0 && (
            <label className="check-label" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <input
                type="checkbox"
                checked={deleteBatchRemovePhotos}
                disabled={deleteBatchBusy}
                onChange={(e) => setDeleteBatchRemovePhotos(e.target.checked)}
              />
              {t(
                `同时把仅属于该项目的 ${deleteBatchPreview.exclusive_asset_count} 张照片从照片库移出（不删磁盘原图）`,
                `Also remove ${deleteBatchPreview.exclusive_asset_count} project-only photo(s) from library (keeps disk originals)`,
              )}
            </label>
          )}
          <p className="modal-note">
            {t(
              '磁盘原图、模型和共用评分缓存始终保留，绝不会删除电脑硬盘里的原始照片。被其他项目共用的照片也不会移出照片库。',
              'Disk originals, models, and cached scores are always kept safe. Photos shared with other projects stay in the library.',
            )}
          </p>
          {deleteBatchReports && (
            <>
              {(deleteBatchPreview.directories ?? []).length > 0 && (
                <>
                  <p className="batch-warning">
                    {t('将实际删除以下独立报告目录，无法撤销：', 'These standalone report folders will be permanently deleted:')}
                  </p>
                  <ul style={{ margin: '6px 0 10px', paddingLeft: 18 }}>
                    {deleteBatchPreview.directories.map((p: string) => (
                      <li key={p}>
                        <code>{p}</code>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {(deleteBatchPreview.blocked ?? []).map((b: any) => (
                <p className="batch-warning" key={b.directory}>
                  {b.directory}：{b.reason}
                </p>
              ))}
            </>
          )}
          {deleteBatchPreview.note && <p className="modal-note">{deleteBatchPreview.note}</p>}
          {deleteBatchError && (
            <p role="alert" className="field-error">
              {deleteBatchError}
            </p>
          )}
          <div className="action-row" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
            <button
              type="button"
              className="secondary"
              disabled={deleteBatchBusy}
              onClick={() => {
                setDeleteBatchPreview(null);
                setDeleteBatchError('');
              }}
            >
              {t('保留项目', 'Keep Project')}
            </button>
            <button
              type="button"
              className="danger-solid"
              disabled={deleteBatchBusy || (deleteBatchReports && (deleteBatchPreview.blocked ?? []).length > 0)}
              onClick={() => void confirmDeleteBatch()}
            >
              {deleteBatchBusy
                ? t('正在处理…', 'Removing…')
                : deleteBatchReports
                  ? t('删除项目及报告', 'Delete Project & Reports')
                  : t('确认移除项目', 'Remove Project')}
            </button>
          </div>
        </Modal>
      )}

      {removeAssetIds.length > 0 && (
        <ConfirmDialog
          title={
            removeAssetIds.length === 1
              ? t('从照片库移除这张照片？', 'Remove this photo from library?')
              : t(`从照片库移除这 ${removeAssetIds.length} 张照片？`, `Remove ${removeAssetIds.length} photos from library?`)
          }
          confirmLabel={t('移出照片库', 'Remove')}
          cancelLabel={t('保留照片', 'Keep')}
          onClose={() => setRemoveAssetIds([])}
          onConfirm={removeSelectedAssets}
        >
          <p>{t('只从照片库中移除，不删除磁盘原图、评分或任务历史。', 'Removes from library view only; disk originals & history remain intact.')}</p>
        </ConfirmDialog>
      )}

      {cancelJob && (
        <ConfirmDialog
          title={t('取消这个评审任务？', 'Cancel this review job?')}
          confirmLabel={t('取消任务', 'Cancel Job')}
          confirmTone="neutral"
          cancelLabel={t('继续运行', 'Keep Running')}
          onClose={() => setCancelJob(null)}
          onConfirm={cancelRunningJob}
        >
          <p>
            {presets.find((p) => p[0] === cancelJob.name)?.[1] ?? cancelJob.name} · {cancelJob.completed}/{cancelJob.total || '—'}
          </p>
          <p className="modal-note">{t('已完成的节点和缓存会保留；未完成的节点会停止。', 'Completed nodes & cache are preserved; remaining work stops.')}</p>
        </ConfirmDialog>
      )}

      {toast && (
        <div className={`toast ${toast.tone}`} role={toast.tone === 'error' ? 'alert' : 'status'} aria-live={toast.tone === 'error' ? 'assertive' : 'polite'} aria-atomic="true">
          <span>{toast.message}</span>
          <button aria-label={t('关闭提示', 'Dismiss')} onClick={() => setToast(null)}>
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
