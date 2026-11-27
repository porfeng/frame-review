import { AlertTriangle, Images, Search } from 'lucide-react';

export function LibrarySkeleton() {
  return (
    <div className="photo-grid skeleton-grid" role="status" aria-label="正在读取照片">
      {Array.from({ length: 8 }).map((_, index) => (
        <div className="skeleton-card" key={index} aria-hidden="true">
          <span />
          <i />
          <i />
        </div>
      ))}
      <span className="sr-only">正在读取照片…</span>
    </div>
  );
}

export function LibraryError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="library-error" role="alert">
      <AlertTriangle size={28} aria-hidden="true" />
      <h2>照片没有加载出来</h2>
      <p>{message}</p>
      <button className="secondary" onClick={onRetry}>重新加载</button>
    </div>
  );
}

export function LibraryEmpty({
  query,
  onlyKept,
  view,
  scoreState,
  scoreFiltered = false,
  onImport,
  onClear,
  onShowSource,
}: {
  query: string;
  onlyKept: boolean;
  view: string;
  scoreState: string;
  scoreFiltered?: boolean;
  onImport: () => void;
  onClear: () => void;
  onShowSource: () => void;
}) {
  const filtered = Boolean(query.trim() || onlyKept || scoreState !== 'all' || scoreFiltered);
  if (filtered) {
    return (
      <div className="empty-library">
        <div className="empty-art"><span /><span /><span /><Search size={38} /></div>
        <h2>没有找到匹配的照片</h2>
        <p>
          {query.trim()
            ? <>没有与“{query.trim()}”匹配的文件名。</>
            : scoreFiltered
              ? '当前评分区间内没有符合条件的照片，可以调整或重置范围。'
              : scoreState === 'scored'
                ? '当前范围内还没有已评分的照片。'
                : scoreState === 'unscored'
                  ? '当前范围内没有未评分的照片。'
                  : '当前“人工保留”筛选下还没有照片。'}
        </p>
        <button className="secondary" onClick={onClear}>清除搜索和筛选</button>
      </div>
    );
  }
  if (view === 'references') {
    return (
      <div className="empty-library">
        <div className="empty-art"><span /><span /><span /><Images size={38} /></div>
        <h2>还没有联系表或参考图</h2>
        <p>导入联系表或参考资料后，它们会单独显示在这里，不参与照片评分。</p>
        <button className="primary" onClick={onImport}>导入文件</button>
      </div>
    );
  }
  if (view === 'prepared') {
    return (
      <div className="empty-library">
        <div className="empty-art"><span /><span /><span /><Images size={38} /></div>
        <h2>还没有标准化输入</h2>
        <p>先在源文件中选中照片，使用“输入整理”生成评测副本。</p>
        <button className="secondary" onClick={onShowSource}>查看源文件</button>
      </div>
    );
  }
  return (
    <div className="empty-library">
      <div className="empty-art"><span /><span /><span /><Images size={38} /></div>
      <h2>从你的第一批照片开始</h2>
      <p>拖入照片或选择本地目录。<br />支持 JPG、PNG 和普通单页 TIFF；RAW 后续接入。</p>
      <button className="primary" onClick={onImport}>导入照片</button>
      <small>不会修改、移动或删除原图</small>
    </div>
  );
}
