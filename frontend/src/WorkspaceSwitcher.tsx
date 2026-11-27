import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, FolderOpen, Images, Layers, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useUI } from './i18n';

export type WorkspaceScope =
  | { kind: 'all' }
  | { kind: 'import'; ids: string[]; label: string }
  | { kind: 'batch'; batchId: string; label: string }
  | { kind: 'folder'; path: string; label: string };

export type FolderEntry = {
  path: string;
  label: string;
  count: number;
  latest_at: string;
};

export type BatchSummary = {
  id: string;
  name: string;
  images: number;
  status?: string;
  assessments?: number;
  reports?: number;
  is_empty_shell?: boolean;
};

const SCOPE_KEY = 'frame-workspace-scope-v1';

export function readSavedScope(): WorkspaceScope | null {
  try {
    const raw = localStorage.getItem(SCOPE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.kind === 'all') return { kind: 'all' };
    if (parsed?.kind === 'batch' && parsed.batchId && parsed.label) {
      return { kind: 'batch', batchId: String(parsed.batchId), label: String(parsed.label) };
    }
    if (parsed?.kind === 'folder' && parsed.path && parsed.label) {
      return { kind: 'folder', path: String(parsed.path), label: String(parsed.label) };
    }
    if (parsed?.kind === 'import' && Array.isArray(parsed.ids) && parsed.ids.length > 0 && parsed.label) {
      return { kind: 'import', ids: parsed.ids.map(String), label: String(parsed.label) };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function saveWorkspaceScope(scope: WorkspaceScope) {
  try {
    localStorage.setItem(SCOPE_KEY, JSON.stringify(scope));
  } catch {
    // ignore storage errors
  }
}

export function WorkspaceSwitcher({
  scope,
  batches,
  folders,
  recentImport,
  allPhotoCount,
  scopePhotoCount,
  onSelect,
  onImportNew,
  onDeleteBatch,
}: {
  scope: WorkspaceScope;
  batches: BatchSummary[];
  folders: FolderEntry[];
  recentImport: { ids: string[]; count: number; label: string } | null;
  allPhotoCount: number | null;
  scopePhotoCount: number | null;
  onSelect: (next: WorkspaceScope) => void;
  onImportNew: () => void;
  onDeleteBatch?: (batch: BatchSummary) => void;
}) {
  const { t } = useUI();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const currentTitle =
    scope.kind === 'batch'
      ? scope.label
      : scope.kind === 'import'
        ? `${t('本次导入', 'Import')}: ${scope.label}`
        : scope.kind === 'folder'
          ? scope.label
          : t('全部照片总库', 'All Photos');

  const currentTag =
    scope.kind === 'batch'
      ? t('当前项目', 'Project')
      : scope.kind === 'import'
        ? t('待评新图', 'New Import')
        : scope.kind === 'folder'
          ? t('文件夹', 'Folder')
          : t('总库', 'All');

  const choose = (next: WorkspaceScope) => {
    setOpen(false);
    onSelect(next);
  };

  return (
    <div ref={wrapRef} className="workspace-switcher">
      <button
        type="button"
        className={`workspace-switcher-btn ${scope.kind !== 'all' ? 'is-scoped' : ''}`}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ws-tag">{currentTag}</span>
        <strong className="ws-name" title={currentTitle}>
          {currentTitle}
        </strong>
        {scopePhotoCount !== null && <span className="ws-count tabular">{scopePhotoCount}</span>}
        <ChevronDown size={14} className={open ? 'chevron-rotated' : ''} />
      </button>

      {open && (
        <div className="workspace-menu" role="menu" aria-label={t('切换当前审查项目或范围', 'Switch Active Project / Scope')}>
          <button
            type="button"
            className="workspace-menu-action"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onImportNew();
            }}
          >
            <Plus size={14} />
            <span>{t('导入新照片（开启新项目）…', 'Import New Photos (New Project)…')}</span>
          </button>

          {recentImport && recentImport.ids.length > 0 && (
            <div className="workspace-menu-group">
              <div className="workspace-menu-heading">{t('本次导入（未建批）', 'Current Import')}</div>
              <button
                type="button"
                role="menuitem"
                className={scope.kind === 'import' ? 'workspace-menu-item active' : 'workspace-menu-item'}
                onClick={() => choose({ kind: 'import', ids: recentImport.ids, label: recentImport.label })}
              >
                <Sparkles size={14} />
                <span className="ws-item-label">{recentImport.label}</span>
                <small className="tabular">{recentImport.ids.length}</small>
                {scope.kind === 'import' && <Check size={13} />}
              </button>
            </div>
          )}

          {batches.length > 0 && (
            <div className="workspace-menu-group">
              <div className="workspace-menu-heading">{t('我的审片项目（按批次隔离）', 'Review Projects (Batches)')}</div>
              {batches.slice(0, 12).map((b) => {
                const isActive = scope.kind === 'batch' && scope.batchId === b.id;
                return (
                  <div
                    key={b.id}
                    className={`workspace-menu-row ${isActive ? 'active' : ''}`}
                    onContextMenu={(e) => {
                      if (!onDeleteBatch) return;
                      e.preventDefault();
                      setOpen(false);
                      onDeleteBatch(b);
                    }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className={isActive ? 'workspace-menu-item active' : 'workspace-menu-item'}
                      title={b.name}
                      onClick={() => choose({ kind: 'batch', batchId: b.id, label: b.name })}
                      onKeyDown={(e) => {
                        if ((e.key === 'Delete' || e.key === 'Backspace') && onDeleteBatch) {
                          e.preventDefault();
                          setOpen(false);
                          onDeleteBatch(b);
                        }
                      }}
                    >
                      <Layers size={14} />
                      <span className="ws-item-label">{b.name}</span>
                      <small className="tabular">{b.images}</small>
                      {isActive && <Check size={13} />}
                    </button>
                    {onDeleteBatch && (
                      <button
                        type="button"
                        className="row-trash-btn"
                        aria-label={t(`删除项目 ${b.name}`, `Delete ${b.name}`)}
                        title={t('删除此项目（右键或 Delete 键也可触发）', 'Delete project (or right-click / Delete key)')}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpen(false);
                          onDeleteBatch(b);
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {folders.length > 0 && (
            <div className="workspace-menu-group">
              <div className="workspace-menu-heading">{t('按源文件夹查看', 'Source Folders')}</div>
              {folders.slice(0, 8).map((f) => {
                const isActive = scope.kind === 'folder' && scope.path === f.path;
                return (
                  <button
                    key={f.path}
                    type="button"
                    role="menuitem"
                    className={isActive ? 'workspace-menu-item active' : 'workspace-menu-item'}
                    title={f.path}
                    onClick={() => choose({ kind: 'folder', path: f.path, label: f.label })}
                  >
                    <FolderOpen size={14} />
                    <span className="ws-item-label">{f.label}</span>
                    <small className="tabular">{f.count}</small>
                    {isActive && <Check size={13} />}
                  </button>
                );
              })}
            </div>
          )}

          <div className="workspace-menu-group workspace-menu-foot">
            <button
              type="button"
              role="menuitem"
              className={scope.kind === 'all' ? 'workspace-menu-item active' : 'workspace-menu-item'}
              onClick={() => choose({ kind: 'all' })}
            >
              <Images size={14} />
              <span className="ws-item-label">{t('全部照片总库', 'All Photos Archive')}</span>
              {allPhotoCount !== null && <small className="tabular">{allPhotoCount}</small>}
              {scope.kind === 'all' && <Check size={13} />}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
