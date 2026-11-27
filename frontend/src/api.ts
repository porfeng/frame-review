let token = '';
let tokenPromise: Promise<string> | null = null;

async function ensureToken(forceRefresh = false): Promise<string> {
  if (token && !forceRefresh) return token;
  if (!tokenPromise || forceRefresh) {
    tokenPromise = fetch('/api/session')
      .then(async (res) => {
        if (!res.ok) throw new Error('无法获取本地会话凭据');
        const data = await res.json();
        token = data.token ?? '';
        return token;
      })
      .finally(() => {
        tokenPromise = null;
      });
  }
  return tokenPromise;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let modalLockCount = 0;
export function lockModalScroll(): () => void {
  modalLockCount += 1;
  document.documentElement.classList.add('modal-open');
  let released = false;
  return () => {
    if (released) return;
    released = true;
    modalLockCount = Math.max(0, modalLockCount - 1);
    if (modalLockCount === 0) {
      document.documentElement.classList.remove('modal-open');
    }
  };
}

export async function api<T = any>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const needsToken = method !== 'GET';
  const perform = async (forceRefresh: boolean) => {
    const activeToken = needsToken ? await ensureToken(forceRefresh) : '';
    return fetch('/api' + path, {
      method,
      headers: {
        ...(needsToken ? { 'X-Review-Token': activeToken } : {}),
        ...(!(body instanceof FormData) && body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
  };

  let response = await perform(false);
  if (response.status === 401 && needsToken) {
    token = '';
    response = await perform(true);
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(typeof error.detail === 'string' ? error.detail : JSON.stringify(error.detail));
  }
  return response.json();
}

export type ModelScore = {
  task: string;
  model_id: string;
  score: number;
  assessment_id?: string;
  size?: string | null;
};

export type AssetVersion = {
  id: string;
  name: string;
  kind: string;
  width: number;
  height: number;
  selected: boolean;
};

export type LlmReviewBadge = {
  id?: string;
  model: string;
  source: string;
  reviewer_type?: 'human' | 'agent' | 'unknown' | string;
  reviewer_name?: string;
  reviewer_id?: string | null;
  review_purpose?: 'review' | 'spot_check' | string;
  verdict: string;
  saw_images: boolean;
  observation?: string;
  score_review?: string;
  conflicts?: string;
  recommendation?: string;
  evidence_scope?: string;
  confidence?: string;
  created_at: string;
  count: number;
};

export type Asset = {
  id: string;
  name: string;
  width: number;
  height: number;
  format: string;
  selected: boolean;
  parent_id: string | null;
  tags: any[];
  scores: Record<string, { score: number; model_id: string; size?: string | null }>;
  model_scores?: ModelScore[];
  llm_reviews?: LlmReviewBadge[];
  llm_review?: LlmReviewBadge | null;
  human_reviews?: LlmReviewBadge[];
  versions?: AssetVersion[];
  assessments?: any[];
  crops?: any[];
  metadata_json: any;
  preparation?: any;
};

export function isHumanReviewRecord(rv?: { reviewer_type?: string | null; source?: string | null; reviewer_id?: string | null } | null): boolean {
  if (!rv) return false;
  if (rv.reviewer_type === 'human') return true;
  if (rv.reviewer_type === 'agent') return false;
  if (typeof rv.reviewer_id === 'string' && rv.reviewer_id.startsWith('human:')) return true;
  return typeof rv.source === 'string' && rv.source.includes('人工核查');
}

export function isAgentReviewRecord(rv?: { reviewer_type?: string | null; source?: string | null; reviewer_id?: string | null } | null): boolean {
  if (!rv) return false;
  return rv.reviewer_type === 'agent';
}

export function humanReviewAuthor(rv?: { reviewer_name?: string | null; sourceText?: string | null; source?: string | null } | null, fallback = '本机用户'): string {
  const name = (rv?.reviewer_name || '').trim();
  if (name) return name;
  const raw = (rv?.sourceText || rv?.source || '').trim();
  if (!raw) return fallback;
  return raw.replace(/\s*·\s*人工核查\s*$/, '').trim() || fallback;
}

export function formatReviewerModel(source?: string | null, reviewerName?: string | null, modelLabel?: string | null): string {
  if (modelLabel?.trim()) return modelLabel.trim();
  const raw = (reviewerName || source || '').trim();
  if (!raw) return 'LLM';
  const modelRe = /(gemini[\w.\-\s]{0,20}|gpt[\w.\-\s]{0,16}|claude[\w.\-\s]{0,20}|deepseek[\w.\-\s]{0,20}|qwen[\w.\-\s]{0,16}|o[134][-\w]{0,10}|codex[\w.\-\s]{0,14}|llama[\w.\-\s]{0,16})/i;
  const paren = raw.match(/[（(]([^）)]{2,36})[）)]/);
  if (paren) {
    const inner = paren[1].trim();
    if (modelRe.test(inner) && !inner.toLowerCase().includes('skill') && !inner.includes('读图')) {
      return inner.slice(0, 24);
    }
  }
  const m = raw.match(modelRe);
  if (m) {
    const cleaned = m[1].split(/[（([,，;；/]/)[0].trim();
    if (cleaned) return cleaned.slice(0, 24);
  }
  const base = raw.split(/[（([,，;；]/)[0].trim();
  return (base || raw).slice(0, 22);
}

export type Node = {
  id: string;
  type: string;
  inputs: Record<string, string>;
  params: Record<string, any>;
  model_ids?: string[];
  after?: string[];
  cache_policy?: 'reuse' | 'refresh';
};

export type Job = {
  id: string;
  batch_id?: string;
  name: string;
  status: string;
  active_node: string | null;
  completed: number;
  total: number;
  errors: any[];
  outputs: Record<string, any>;
  created_at: string;
  updated_at: string;
  progress?: any;
  runs?: any[];
  resume_unavailable_reason?: string | null;
  plan?: { nodes: Node[] };
  asset_ids?: string[];
};
